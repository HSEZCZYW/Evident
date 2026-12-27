'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { setImmediate } = require('node:timers/promises')
const { createRoom, apiEndpoint } = require('../desktop/model-room.cjs')
const { dshResult, codexResult, parseReview, createProviders, grokStatus } = require('../desktop/room-providers.cjs')

test('Grok discovery is offline and a simulated CLI only receives the requested read-only task', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-grok-offline-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const editor = path.join(root, process.platform === 'win32' ? 'grok-build.cmd' : 'grok-build')
  const cli = path.join(root, process.platform === 'win32' ? 'grok.exe' : 'grok')
  fs.writeFileSync(editor,'')
  assert.equal(grokStatus('', { PATH: root }, root).file, '')
  assert.equal(grokStatus('', { PATH: root }, root).editor, true)
  fs.writeFileSync(cli,'')
  assert.equal(grokStatus('', { GROK_BIN_DIR: root }, root).file, cli)
  let calls = 0
  let file
  const providers = createProviders({
    userData: root,
    runGrok: async (bin, argv, { env }) => {
      calls++
      assert.equal(bin,cli)
      file = argv[argv.indexOf('--prompt-file') + 1]
      assert.equal(fs.readFileSync(file,'utf8'),'offline fixture')
      assert.equal(argv.includes('offline fixture'),false)
      assert.equal(argv[argv.indexOf('--tools') + 1], 'read_file,grep,list_dir')
      assert.equal(env.EVIDENT_MODEL_API_KEY,undefined)
      return { code: 0, stdout: JSON.stringify({ text: 'OK', sessionId: 'mock', modelUsage: { 'demo-grok': {} },
        reasoningEffort: 'high', thought: 'do not store this' }) }
    },
  })
  assert.equal(providers.status(cli).grok,true)
  assert.equal(calls,0)
  const result = await providers.dispatch({ target: 'grok', text: 'offline fixture' },
    { grokPath: cli, signal: new AbortController().signal })
  assert.equal(calls,1)
  assert.equal(fs.existsSync(file),false)
  assert.deepEqual(result, { text: 'OK', session: 'mock', reportedModel: 'demo-grok', reportedEffort: 'high' })
})

function fixture(t, overrides = {}, extra = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE prefs(key TEXT PRIMARY KEY, value TEXT)')
  const calls = []
  const providers = {
    status: () => ({ dsh: true, codex: true, grok: true }),
    async dispatch(job) {
      calls.push(job.target)
      return { text: 'DSH result' }
    },
    async review(job, effort) {
      calls.push(effort)
      assert.equal(job.result.text, 'DSH result')
      return { verdict: 'pass', text: 'Verified' }
    },
    ...overrides,
  }
  const options = { db, providers, notify: () => {}, ...extra }
  const room = createRoom(options)
  t.after(() => db.close())
  return { room, calls, options, open: (fields) => room.handle({ id: 'A', ...fields }) }
}

async function settled(room, id = 'A') {
  for (let attempt = 0; attempt < 30; attempt++) {
    const state = await room.handle({ id, op: 'state' })
    if (!state.busyTargets.length) return state
    await setImmediate()
  }
  assert.fail('Room did not settle')
}

test('DSH is dispatched directly and a passing Medium result leaves High idle', async (t) => {
  const { room, calls, open, options } = fixture(t)
  const accepted = await open({ op: 'send', target: 'dsh', text: 'Work', reviewMode: 'auto' })
  assert.equal(accepted.jobs[0].status, 'running')
  const state = await settled(room)
  assert.deepEqual(calls, ['dsh', 'medium'])
  assert.equal(state.jobs[0].medium.verdict, 'pass')
  assert.equal(state.jobs[0].medium.meta.provider, 'codex')
  assert.equal(state.jobs[0].medium.meta.effort, 'medium')
  assert.equal(state.jobs[0].result.meta.provider, 'dsh')
  assert.ok(state.jobs[0].result.meta.finished)
  assert.equal(state.jobs[0].status, 'completed')
  const reopened = await createRoom(options).handle({ id: 'A', op: 'state' })
  assert.equal(reopened.jobs[0].result.text, 'DSH result')
  const other = await room.handle({ id: 'B', op: 'state' })
  assert.deepEqual(other.jobs, [])
  await assert.rejects(
    room.handle({
      id: 'B',
      op: 'send',
      target: 'codex',
      text: 'Review this',
      referenceId: accepted.jobs[0].id,
      referencePart: 'result',
    }),
    /找不到引用/,
  )
})

test('High runs once only on a structured escalation or an explicit review request', async (t) => {
  const reviews = []
  const { room, open } = fixture(t, {
    async review(job, effort) {
      reviews.push(effort)
      if (effort === 'high') assert.equal(job.medium.verdict, 'escalate')
      return { verdict: 'escalate', text: 'Conflicting evidence' }
    },
  })
  await open({ op: 'send', target: 'dsh', text: 'Automatic review', reviewMode: 'auto' })
  await settled(room)
  const accepted = await open({ op: 'send', target: 'dsh', text: 'Medium only', reviewMode: 'medium' })
  const jobId = accepted.jobs.at(-1).id
  await settled(room)
  assert.deepEqual(reviews, ['medium', 'high', 'medium'])
  await open({ op: 'review', jobId, effort: 'high' })
  await settled(room)
  assert.deepEqual(reviews, ['medium', 'high', 'medium', 'high'])
  await assert.rejects(open({ op: 'review', jobId, effort: 'high' }), /已完成/)
})

test('interrupting a review prevents escalation and preserves the DSH result', async (t) => {
  let release
  let markStarted
  const medium = new Promise((resolve) => {
    release = resolve
  })
  const started = new Promise((resolve) => {
    markStarted = resolve
  })
  const { room, open } = fixture(t, {
    review(_job, effort) {
      assert.equal(effort, 'medium')
      markStarted()
      return medium
    },
  })
  const accepted = await open({ op: 'send', target: 'dsh', text: 'Stop here', reviewMode: 'auto' })
  await started
  const returned = await open({ op: 'state' })
  assert.equal(returned.jobs[0].result.text, 'DSH result')
  assert.equal(returned.jobs[0].stage, 'medium')
  await open({ op: 'stop', jobId: accepted.jobs[0].id })
  release({ verdict: 'escalate', text: 'Too late' })
  const state = await settled(room)
  assert.equal(state.jobs[0].status, 'interrupted')
  assert.equal(state.jobs[0].result.text, 'DSH result')
  assert.equal(state.jobs[0].medium, undefined)
})

test('different models run in parallel and stopping a job keeps the other job running', async (t) => {
  const { promise, resolve } = Promise.withResolvers()
  const { room, open } = fixture(t, {
    async dispatch({ target }) {
      await promise
      return { text: target + ' reply' }
    },
  })
  const first = await open({ op: 'send', target: 'dsh', text: 'First' })
  const jobId = first.jobs[0].id
  const second = await open({ op: 'send', target: 'grok', text: 'Second' })
  assert.deepEqual(second.busyTargets, ['dsh', 'grok'])
  await room.handle({ id: 'B', op: 'stop', jobId })
  assert.equal((await open({ op: 'state' })).jobs[0].status, 'running')
  await open({ op: 'stop', jobId })
  resolve()
  const state = await settled(room)
  assert.equal(state.jobs[0].status, 'interrupted')
  assert.equal(state.jobs[1].result.text, 'grok reply')
})

test('two jobs on the same model start concurrently and cancelling one does not cancel the other', async (t) => {
  const { promise, resolve } = Promise.withResolvers()
  const started = []
  const { room, open } = fixture(t, {
    async dispatch(job) {
      started.push(job.id)
      await promise
      return { text: job.text + ' reply' }
    },
  })
  const first = await open({ op: 'send', target: 'dsh', text: 'First' })
  const second = await open({ op: 'send', target: 'dsh', text: 'Second' })
  assert.deepEqual(started, [first.jobId, second.jobId])
  await open({ op: 'stop', jobId: first.jobId })
  resolve()
  const state = await settled(room)
  assert.equal(state.jobs[0].status, 'interrupted')
  assert.equal(state.jobs[1].result.text, 'Second reply')
})

test('overlapping folders allow multiple readers and exclude writers across projects', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-room-lock-'))
  const child = path.join(root, 'child')
  fs.mkdirSync(child)
  t.after(() => {
    fs.rmdirSync(child)
    fs.rmdirSync(root)
  })
  let selection = root
  let gate = Promise.withResolvers()
  const { room, open } = fixture(
    t,
    {
      async dispatch() {
        await gate.promise
        return { text: 'Done' }
      },
    },
    { pickDirectory: () => selection },
  )
  const other = (fields) => room.handle({ id: 'B', ...fields })
  await open({ op: 'directory' })
  selection = child
  await other({ op: 'directory' })

  const reader = await open({ op: 'send', target: 'grok', text: 'Read', useDirectory: true })
  await assert.rejects(
    other({ op: 'send', target: 'dsh', text: 'Write', useDirectory: true, write: true }),
    /读写冲突/,
  )
  await other({ op: 'send', target: 'codex', text: 'Read', useDirectory: true })
  await open({ op: 'stop', jobId: reader.jobs[0].id })
  await assert.rejects(
    other({ op: 'send', target: 'dsh', text: 'Write', useDirectory: true, write: true }),
    /读写冲突/,
  )
  gate.resolve()
  await settled(room)
  await settled(room, 'B')

  gate = Promise.withResolvers()
  await other({ op: 'send', target: 'dsh', text: 'Write', useDirectory: true, write: true })
  await assert.rejects(open({ op: 'send', target: 'grok', text: 'Read', useDirectory: true }), /读写冲突/)
  gate.resolve()
  await settled(room, 'B')
})

test('an inconclusive review stops at Medium and a handoff adds the original task only on request', async (t) => {
  const { room, open } = fixture(t, {
    async review(_job, effort) {
      assert.equal(effort, 'medium')
      return parseReview('{"verdict":"inconclusive","summary":"Need reproducible output"}')
    },
  })
  const first = await open({ op: 'send', target: 'dsh', text: 'Assess the demo', reviewMode: 'auto' })
  const jobId = first.jobs[0].id
  const reviewed = await settled(room)
  assert.equal(reviewed.jobs[0].medium.verdict, 'inconclusive')
  assert.equal(reviewed.jobs[0].high, undefined)

  const forward = { op: 'send', text: 'Continue', referenceId: jobId, referencePart: 'medium' }
  const quoted = await open({ ...forward, target: 'grok' })
  assert.equal(quoted.jobs[1].reference, 'Need reproducible output')
  assert.deepEqual(quoted.jobs[1].referenceMeta, reviewed.jobs[0].medium.meta)
  const handedOff = await open({ ...forward, target: 'codex', includeReferenceTask: true })
  assert.equal(
    handedOff.jobs[2].reference,
    '原任务\nAssess the demo\n\n已回传的回复\nNeed reproducible output',
  )
  await settled(room)
})

test('runner completion and structured review are required, and custom endpoints validate transport', () => {
  const row = { runner_completed: true, exit_code: 0, reason: 'completed', answer: '42', tool_errors: 1 }
  assert.equal(dshResult({ code: 0, stdout: JSON.stringify(row) }).toolErrors, 1)
  assert.throws(() => dshResult({ code: 1, stdout: JSON.stringify(row) }), /运行失败/)
  assert.throws(() => codexResult({ code: 0, stdout: '{"type":"turn.failed"}', stderr: '' }), /未完成/)
  assert.throws(() => parseReview('Mention High in prose'), /有效结果/)
  assert.throws(() => parseReview('{"verdict":"escalate","summary":""}'), /缺少/)
  assert.equal(apiEndpoint('https://host.test/v1/'), 'https://host.test/v1')
  assert.equal(apiEndpoint('http://127.0.0.1:8000/v1'), 'http://127.0.0.1:8000/v1')
  assert.throws(() => apiEndpoint('http://host.test'))
  assert.throws(() => apiEndpoint('https://name:pass@host.test'))
})
