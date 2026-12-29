'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { once } = require('node:events')
const { setImmediate } = require('node:timers/promises')
const { Store } = require('../desktop/store.cjs')
const { createRoom } = require('../desktop/model-room.cjs')
const { createProviders } = require('../desktop/room-providers.cjs')
const budget = require('../desktop/usage-budget.cjs')
const secrets = require('../desktop/agent/secrets.cjs')
const { main } = require('../bin/evident.cjs')

async function settled(room, id = 'P1') {
  for (let attempt = 0; attempt < 200; attempt++) {
    const state = await room.handle({ id, op: 'state' })
    if (!state.busyTargets.length) return state
    await setImmediate()
  }
  assert.fail('room did not settle')
}

function fixture(t, providers, extra = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE prefs(key TEXT PRIMARY KEY, value TEXT)')
  const calls = []
  const stub = {
    status: () => ({ dsh: true, codex: true, 'codex-design': true, grok: true }),
    async dispatch(job) {
      calls.push(job)
      return { text: job.target + ' reply' }
    },
    async review() {
      return { verdict: 'pass', text: 'ok' }
    },
    ...providers,
  }
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-route-safety-'))
  const room = createRoom({
    db, userData, providers: stub, notify: () => {}, allowPaths: extra.allowPaths === true,
  })
  t.after(() => {
    room.dispose()
    try {
      db.close()
    } catch {}
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 3 })
  })
  return { room, db, calls, open: (fields) => room.handle({ id: 'P1', ...fields }) }
}

test('executor timeout aborts underlying work but keeps directory write lock until it exits', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-route-lock-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  let releaseHang
  let signalSeen
  const dispatched = []
  const { room, db, open } = fixture(t, {
    async dispatch(job, context) {
      dispatched.push(job.text)
      if (job.text === 'hang') {
        signalSeen = context.signal
        return new Promise((resolve) => { releaseHang = resolve })
      }
      return { text: 'next ok' }
    },
  }, { allowPaths: true })
  budget.setLimits(db, { scope: 'project', scopeId: 'P1', maxRequests: 10 })

  const sent = await open({
    op: 'send', target: 'dsh', text: 'hang', directory: root, write: true, reviewMode: 'off', timeoutMs: 40,
  })
  const timedOut = await room.wait('P1', sent.jobId)
  assert.equal(timedOut.status, 'timeout')
  assert.equal(timedOut.errorKind, 'executor_timeout')
  assert.equal(signalSeen.aborted, true)
  assert.equal(timedOut.result, undefined)
  const timedOutRecord = budget.listRecords(db, { projectId: 'P1', taskId: sent.jobId })[0]
  assert.equal(timedOutRecord.status, 'failed')
  assert.equal(timedOutRecord.errorCode, 'timeout')
  assert.equal(timedOutRecord.billing, 'subscription')
  assert.equal(timedOutRecord.costMicros, null)

  const busy = await open({ op: 'state' })
  assert.ok(busy.busyTargets.includes('dsh'))
  await assert.rejects(
    open({ op: 'send', target: 'dsh', text: 'other write', directory: root, write: true, timeoutMs: 5000 }),
    /读写冲突/,
  )
  assert.deepEqual(dispatched, ['hang'])

  releaseHang({ text: 'late result' })
  const after = await settled(room)
  assert.equal(after.busyTargets.length, 0)
  const lateJob = after.jobs.find((job) => job.id === sent.jobId)
  assert.equal(lateJob.status, 'timeout')
  assert.equal(lateJob.result, undefined)
  const next = await open({
    op: 'send', target: 'dsh', text: 'next', directory: root, write: true, reviewMode: 'off', timeoutMs: 5000,
  })
  const done = await room.wait('P1', next.jobId)
  assert.equal(done.status, 'completed')
  assert.equal(done.result.text, 'next ok')
})

test('review timeout settles review separately while keeping completed dispatch usage', async (t) => {
  const { room, db, open } = fixture(t, {
    async dispatch() {
      return { text: 'DSH partial evidence' }
    },
    review() {
      return new Promise(() => {})
    },
  })
  budget.setLimits(db, { scope: 'project', scopeId: 'P1', maxRequests: 10 })
  const sent = await open({
    op: 'send', target: 'dsh', text: 'review timeout', reviewMode: 'medium', timeoutMs: 40,
  })
  const job = await room.wait('P1', sent.jobId)
  assert.equal(job.status, 'timeout')
  assert.equal(job.stage, 'medium')
  assert.equal(job.result.text, 'DSH partial evidence')
  assert.equal(job.budgetStages.dispatch.status, 'completed')
  assert.equal(job.budgetStages['review:medium'].status, 'failed')
  assert.equal(job.budgetStages['review:medium'].errorCode, 'timeout')
  const records = budget.listRecords(db, { projectId: 'P1', taskId: sent.jobId })
  assert.equal(records.length, 2)
  const dispatchRecord = records.find((record) => record.stage === 'dispatch')
  const reviewRecord = records.find((record) => record.stage === 'review')
  assert.equal(dispatchRecord.status, 'completed')
  assert.equal(reviewRecord.status, 'failed')
  assert.equal(reviewRecord.errorCode, 'timeout')
  assert.equal(reviewRecord.billing, 'subscription')
  assert.equal((await settled(room)).busyTargets.length, 0)
})

test('job.timeoutMs reaches providers, aborts signals, and custom API honors it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-route-provider-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const cli = path.join(root, process.platform === 'win32' ? 'grok.exe' : 'grok')
  fs.writeFileSync(cli, '')
  let seen = null
  const providers = createProviders({
    userData: root,
    runGrok: async (_bin, _argv, options) => {
      seen = { timeout: options.timeout, signal: options.signal }
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
      })
    },
  })
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE prefs(key TEXT PRIMARY KEY, value TEXT)')
  const room = createRoom({ db, userData: root, providers, notify: () => {}, allowPaths: true })
  t.after(() => {
    room.dispose()
    try { db.close() } catch {}
  })
  await room.handle({ id: 'P1', op: 'grok', file: cli })
  const sent = await room.handle({
    id: 'P1', op: 'send', target: 'grok', text: 'hang', timeoutMs: 40, reviewMode: 'off',
  })
  const job = await room.wait('P1', sent.jobId)
  assert.equal(job.status, 'timeout')
  assert.equal(seen.timeout, 40)
  assert.equal(seen.signal.aborted, true)
  const record = budget.listRecords(db, { projectId: 'P1', taskId: sent.jobId })[0]
  assert.equal(record.status, 'failed')
  assert.equal(record.errorCode, 'timeout')

  // 自定义 API 的请求信号也在 job.timeoutMs 到期时中止，不等待默认 90 秒。
  const originalRead = secrets.readKey
  secrets.readKey = async () => 'synthetic-key'
  t.after(() => { secrets.readKey = originalRead })
  let aborted = false
  const custom = createProviders({
    userData: root,
    fetchImpl: async (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        aborted = true
        reject(options.signal.reason || Error('aborted'))
      }, { once: true })
    }),
  })
  const started = Date.now()
  await assert.rejects(
    custom.dispatch(
      { target: 'custom', text: 'slow', meta: {}, timeoutMs: 30 },
      {
        signal: new AbortController().signal,
        connection: { id: 'api', name: 'Local API', baseUrl: 'http://127.0.0.1:1/v1', model: 'demo' },
      },
    ),
    /timeout|aborted|超时|请求失败/i,
  )
  assert.equal(aborted, true)
  assert.ok(Date.now() - started < 2000)
})

test('public lockedDirectory is rejected and Grok dispatch cannot escalate writes or hide subtask failure', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-route-dispatch-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const { room, open, calls } = fixture(t, {
    async dispatch(job) {
      if (job.target === 'grok') {
        if (job.text === 'fail') return { text: '```evident-dsh\n{"text":"fail subtask","write":true}\n```' }
        return { text: '```evident-dsh\n{"text":"write subtask","write":true}\n```' }
      }
      if (job.text === 'fail subtask') throw Error('DSH 运行失败（工具失败）')
      return { text: 'subtask done' }
    },
  }, { allowPaths: true })

  await assert.rejects(
    open({ op: 'send', target: 'grok', text: 'bypass', lockedDirectory: root, write: true }),
    (error) => {
      assert.equal(error.code, 'DIRECTORY_NOT_AUTHORIZED')
      assert.equal(error.kind, 'permission_denied')
      return /工作目录/.test(error.message)
    },
  )
  assert.equal(calls.length, 0)

  const blocked = await open({
    op: 'send', target: 'grok', text: 'write', directory: root, commandDsh: true, dshWrite: true, reviewMode: 'off',
  })
  const blockedParent = await room.wait('P1', blocked.jobId)
  assert.equal(blockedParent.status, 'completed')
  const writtenChild = await room.wait('P1', blockedParent.dispatchJobId)
  assert.equal(writtenChild.write, true)
  assert.equal(writtenChild.activeWrite, true)
  assert.equal(writtenChild.directory, fs.realpathSync(root))

  const failed = await open({
    op: 'send', target: 'grok', text: 'fail', directory: root, commandDsh: true, reviewMode: 'off',
  })
  const failedParent = await room.wait('P1', failed.jobId)
  assert.equal(failedParent.status, 'failed')
  assert.equal(failedParent.errorKind, 'dispatch_failed')
  assert.equal(failedParent.dispatchStatus, 'failed')
  assert.match(failedParent.dispatchError, /DSH 运行失败/)
  assert.match(failedParent.error, /子任务/)
  assert.match(failedParent.acceptance.reasons.join(' '), /DSH 子任务未成功完成或未回执/)
})

async function invoke(argv) {
  const chunks = []
  const original = process.stdout.write
  process.stdout.write = (chunk, ...rest) => {
    if (typeof chunk !== 'string') return original.call(process.stdout, chunk, ...rest)
    chunks.push(chunk)
    return true
  }
  let code
  try {
    code = await main(argv)
  } finally {
    process.stdout.write = original
  }
  const text = chunks.join('')
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { code, text, json }
}

test('CLI --apply shares default room budget with local mock API and grok --background flags still preview', async (t) => {
  // This test covers the retained legacy room backend and its budget ledger;
  // the default chat backend is OpenMaus (tests/openmaus-room.test.cjs).
  const previousBackend = process.env.EVIDENT_CHAT_BACKEND
  process.env.EVIDENT_CHAT_BACKEND = 'legacy'
  t.after(() => {
    if (previousBackend === undefined) delete process.env.EVIDENT_CHAT_BACKEND
    else process.env.EVIDENT_CHAT_BACKEND = previousBackend
  })
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-route-cli-'))
  const root = path.join(work, 'project')
  fs.mkdirSync(root)
  t.after(() => fs.rmSync(work, { recursive: true, force: true, maxRetries: 4 }))
  const dbPath = path.join(work, 'research.sqlite')
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      model: 'cli-actual',
      choices: [{ message: { content: 'cli mock reply' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections?.()
    server.close()
  })

  const originalHas = secrets.hasKey
  const originalRead = secrets.readKey
  const originalSave = secrets.saveKey
  secrets.hasKey = () => true
  secrets.readKey = async () => 'synthetic-key'
  secrets.saveKey = async () => ({ saved: true })
  t.after(() => {
    secrets.hasKey = originalHas
    secrets.readKey = originalRead
    secrets.saveKey = originalSave
  })

  let projectId
  let connectionId
  const store = new Store(dbPath)
  try {
    const project = store.create('Route CLI')
    projectId = project.id
    store.pref('current', projectId)
    const room = createRoom({
      db: store.db,
      userData: work,
      notify: () => {},
      providers: { status: () => ({}), async dispatch() { return { text: 'init' } } },
    })
    const state = await room.handle({
      op: 'saveConnection', id: projectId, name: 'Mock API', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
      model: 'cli-demo', key: 'synthetic-key',
    })
    connectionId = state.connections[0].id
    room.dispose()
    budget.setPrice(store.db, { provider: 'custom', model: 'cli-demo', inputPerMillion: 2, outputPerMillion: 4, version: 'cli-v1' })
    budget.setPrice(store.db, { provider: 'custom', model: 'cli-actual', inputPerMillion: 2, outputPerMillion: 4, version: 'cli-v1' })
    budget.setLimits(store.db, { scope: 'project', scopeId: projectId, amountMicros: 1_000_000, strict: true })
    const cli = path.join(work, process.platform === 'win32' ? 'grok.exe' : 'grok')
    fs.writeFileSync(cli, '')
    store.pref('model-room-grok', cli)
  } finally {
    store.close()
  }

  const sent = await invoke([
    'room', 'send', '--db', dbPath, '--target', connectionId, '--text', 'hello cli', '--apply', '--json',
  ])
  assert.equal(sent.code, 0)
  assert.equal(sent.json.ok, true)
  assert.equal(sent.json.data.applied, true)
  assert.equal(sent.json.data.job.status, 'completed')
  assert.equal(sent.json.data.job.result.text, 'cli mock reply')
  assert.equal(sent.json.data.job.budgetReservation.costMicros, 40) // 10*2 + 5*4

  const checkDb = new DatabaseSync(dbPath)
  try {
    const records = budget.listRecords(checkDb, { projectId })
    assert.equal(records.length, 1)
    assert.equal(records[0].stage, 'dispatch')
    assert.equal(records[0].billing, 'api')
    assert.equal(records[0].status, 'completed')
    assert.equal(records[0].costMicros, 40)
    assert.equal(records[0].reportedModel, 'cli-actual')
    const summary = budget.summarize(checkDb, { projectId })
    assert.equal(summary.api.knownCostMicros, 40)
  } finally {
    checkDb.close()
  }

  const preview = await invoke([
    'room', 'send', '--db', dbPath, '--target', 'grok', '--text', 'plan only', '--cwd', root,
    '--write', '--background', '--review', 'off', '--json',
  ])
  assert.equal(preview.code, 0)
  assert.equal(preview.json.data.applied, false)
  assert.equal(preview.json.data.target, 'grok')
  assert.equal(preview.json.data.write, true)
  assert.equal(preview.json.data.reviewMode, 'off')
  assert.equal(preview.json.data.directory, fs.realpathSync(root))
})
