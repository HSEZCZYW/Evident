'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { setImmediate } = require('node:timers/promises')
const { createRoom, readRoom, apiEndpoint, clipMiddle, parseDshDispatch, RESULT_LIMIT } = require('../desktop/model-room.cjs')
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

test('process completion stays separate from manual task acceptance and flags require review', async (t) => {
  const { room, open, options } = fixture(t, {
    async dispatch(job) {
      if (job.text === 'Tools') return { text: 'DSH result', toolErrors: 2 }
      if (job.text === 'Long') return { text: 'L'.repeat(RESULT_LIMIT + 5000) }
      return { text: 'DSH result' }
    },
    async review(job) {
      if (job.text === 'Inconclusive') return { verdict: 'inconclusive', text: 'Need more evidence' }
      return { verdict: 'pass', text: 'Verified' }
    },
  })
  const first = await open({ op: 'send', target: 'dsh', text: 'Clean', reviewMode: 'auto' })
  assert.equal(first.jobs[0].acceptance.status, 'unaccepted')
  assert.equal(first.jobs[0].acceptance.accepted, false)
  let state = await settled(room)
  const clean = state.jobs[0]
  assert.equal(clean.status, 'completed')
  assert.equal(clean.medium.verdict, 'pass')
  assert.equal(clean.acceptance.status, 'unaccepted')
  assert.equal(clean.acceptance.accepted, false)
  const accepted = await open({ op: 'accept', jobId: clean.id, accepted: true })
  assert.equal(accepted.jobs[0].status, 'completed')
  assert.equal(accepted.jobs[0].acceptance.status, 'accepted')
  assert.equal(accepted.jobs[0].acceptance.accepted, true)

  await open({ op: 'send', target: 'dsh', text: 'Tools', reviewMode: 'off' })
  await open({ op: 'send', target: 'dsh', text: 'Inconclusive', reviewMode: 'medium' })
  await open({ op: 'send', target: 'dsh', text: 'Long', reviewMode: 'off' })
  state = await settled(room)
  const tools = state.jobs[1]
  assert.equal(tools.status, 'completed')
  assert.equal(tools.acceptance.status, 'needs_review')
  assert.match(tools.acceptance.reasons.join(' '), /工具失败/)
  await assert.rejects(open({ op: 'accept', jobId: tools.id, accepted: true }), /核对/)
  const confirmed = await open({ op: 'accept', jobId: tools.id, accepted: true, confirm: true })
  assert.equal(confirmed.jobs[1].status, 'completed')
  assert.equal(confirmed.jobs[1].acceptance.status, 'accepted')

  const inconclusive = state.jobs[2]
  assert.equal(inconclusive.medium.verdict, 'inconclusive')
  assert.equal(inconclusive.acceptance.status, 'needs_review')
  assert.match(inconclusive.acceptance.reasons.join(' '), /证据不足/)
  const long = state.jobs[3]
  assert.equal(long.result.truncated, true)
  assert.equal(long.acceptance.status, 'needs_review')
  assert.match(long.acceptance.reasons.join(' '), /截断/)

  const old = {
    id: 'old-job',
    project: 'A',
    target: 'dsh',
    label: 'DSH',
    text: 'Old task',
    status: 'completed',
    result: { text: 'Old result', truncated: false, toolErrors: 0 },
  }
  options.db
    .prepare('INSERT INTO model_room_jobs VALUES (?,?,?,?)')
    .run(old.id, 'A', 'completed', JSON.stringify(old))
  const reloaded = await open({ op: 'state' })
  const oldState = reloaded.jobs.find((job) => job.id === old.id)
  assert.equal(oldState.status, 'completed')
  assert.equal(oldState.acceptance.status, 'unaccepted')
  assert.equal(oldState.acceptance.accepted, false)
  const snapshot = readRoom(options.db, 'A').jobs.find((job) => job.id === old.id)
  assert.equal(snapshot.status, 'completed')
  assert.equal(snapshot.acceptance.status, 'unaccepted')
})

test('an interrupted review can be rerun and re-review clears prior acceptance', async (t) => {
  let attempts = 0
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const { room, open } = fixture(t, {
    async review(_job, effort) {
      assert.equal(effort, 'medium')
      attempts++
      if (attempts === 1) {
        started.resolve()
        return pending.promise
      }
      return { verdict: 'pass', text: 'Second pass' }
    },
  })
  const sent = await open({ op: 'send', target: 'dsh', text: 'Retry review', reviewMode: 'auto' })
  await started.promise
  await open({ op: 'stop', jobId: sent.jobId })
  pending.resolve({ verdict: 'pass', text: 'Too late' })
  let state = await settled(room)
  assert.equal(state.jobs[0].status, 'interrupted')
  assert.equal(state.jobs[0].medium, undefined)
  assert.equal(state.jobs[0].acceptance.status, 'needs_review')

  const accepted = await open({ op: 'accept', jobId: sent.jobId, accepted: true, confirm: true })
  assert.equal(accepted.jobs[0].acceptance.status, 'accepted')
  const restarted = await open({ op: 'review', jobId: sent.jobId, effort: 'medium' })
  assert.equal(restarted.jobs[0].status, 'running')
  assert.equal(restarted.jobs[0].acceptance.status, 'unaccepted')
  assert.equal(restarted.jobs[0].acceptance.accepted, false)
  state = await settled(room)
  assert.equal(state.jobs[0].status, 'completed')
  assert.equal(state.jobs[0].medium.verdict, 'pass')
  assert.equal(state.jobs[0].acceptance.status, 'unaccepted')
  assert.equal(state.jobs[0].acceptance.accepted, false)
})

test('long replies and quotes keep both ends, disclose incomplete sources, and never add the task implicitly', async (t) => {
  const sourceText = 'REF-HEAD|' + 'm'.repeat(7000) + '|REF-TAIL'
  const taskText = 'TASK-HEAD|' + 't'.repeat(2600) + '|TASK-TAIL'
  const { room, open } = fixture(t, {
    async dispatch(job) {
      if (job.text === taskText) return { text: sourceText }
      if (job.text === 'long-result') {
        return { text: 'REPLY-HEAD|' + 'r'.repeat(RESULT_LIMIT) + '|REPLY-TAIL' }
      }
      return { text: 'handoff reply' }
    },
  })
  const first = await open({ op: 'send', target: 'dsh', text: taskText, reviewMode: 'off' })
  const jobId = first.jobId
  const longSend = await open({ op: 'send', target: 'codex', text: 'long-result', reviewMode: 'off' })
  const quotedSend = await open({
    op: 'send',
    target: 'grok',
    text: 'Continue without task',
    referenceId: jobId,
    referencePart: 'result',
  })
  const taskSend = await open({
    op: 'send',
    target: 'grok',
    text: 'Continue with task',
    referenceId: jobId,
    referencePart: 'result',
    includeReferenceTask: true,
  })
  const state = await settled(room)
  const source = state.jobs[0]
  assert.equal(source.result.truncated, false)
  assert.equal(source.result.text, sourceText)

  const quoted = state.jobs.find((job) => job.id === quotedSend.jobId)
  assert.ok(quoted.reference.length <= 4000)
  assert.ok(quoted.reference.startsWith('REF-HEAD|'))
  assert.ok(quoted.reference.endsWith('|REF-TAIL'))
  assert.match(quoted.reference, /截断/)
  assert.match(quoted.reference, /来源不完整/)
  assert.ok(quoted.reference.includes(jobId))
  assert.ok(quoted.reference.includes('result'))
  assert.equal(quoted.referenceInfo.jobId, jobId)
  assert.equal(quoted.referenceInfo.part, 'result')
  assert.equal(quoted.referenceInfo.truncated, true)
  assert.equal(quoted.referenceInfo.sourceTruncated, false)
  assert.equal(quoted.referenceInfo.taskTruncated, false)
  assert.equal(quoted.referenceInfo.includeTask, false)
  assert.equal(quoted.referenceInfo.sourceIncomplete, true)
  assert.equal(quoted.includeReferenceTask, false)
  assert.equal(quoted.reference.includes('TASK-HEAD'), false)
  assert.equal(quoted.reference.includes('TASK-TAIL'), false)

  const withTask = state.jobs.find((job) => job.id === taskSend.jobId)
  assert.equal(withTask.referenceInfo.includeTask, true)
  assert.equal(withTask.referenceInfo.taskTruncated, true)
  assert.equal(withTask.referenceInfo.sourceIncomplete, true)
  assert.ok(withTask.reference.startsWith('原任务\nTASK-HEAD|'))
  assert.ok(withTask.reference.includes('|TASK-TAIL\n\n已回传的回复\n'))
  assert.ok(withTask.reference.includes(`原始任务 ${jobId} · 原任务`))
  assert.ok(withTask.reference.includes(`原始任务 ${jobId} · result`))
  assert.ok(withTask.reference.length <= 4000 + 2000 + 20)

  const longJob = state.jobs.find((job) => job.id === longSend.jobId)
  assert.equal(longJob.result.truncated, true)
  assert.ok(longJob.result.text.length <= RESULT_LIMIT)
  assert.ok(longJob.result.text.startsWith('REPLY-HEAD|'))
  assert.ok(longJob.result.text.endsWith('|REPLY-TAIL'))
  assert.match(longJob.result.text, /截断/)

  const tiny = clipMiddle('0123456789', 5, '…')
  assert.equal(tiny.truncated, true)
  assert.ok(tiny.text.length <= 5)
  assert.ok(tiny.text.startsWith('0'))
  assert.ok(tiny.text.endsWith('9'))
})

test('custom API usage is passed through, estimates are marked, and unknown fields stay unknown', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-room-usage-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const secrets = require('../desktop/agent/secrets.cjs')
  const originalReadKey = secrets.readKey
  secrets.readKey = async () => 'test-key'
  t.after(() => {
    secrets.readKey = originalReadKey
  })
  const call = async (payload) => {
    const providers = createProviders({
      userData: root,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => payload }),
    })
    return providers.dispatch(
      { target: 'custom', text: 'ping', meta: {} },
      {
        signal: new AbortController().signal,
        connection: {
          id: 'room-api',
          name: 'Demo',
          baseUrl: 'https://host.test/v1',
          model: 'demo',
        },
      },
    )
  }
  const full = await call({
    choices: [{ message: { content: 'pong' } }],
    usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
  })
  assert.equal(full.text, 'pong')
  assert.deepEqual(full.usage, { promptTokens: 11, completionTokens: 7, totalTokens: 18, estimated: false })

  const partial = await call({
    choices: [{ message: { content: 'pong' } }],
    usage: { total_tokens: 9 },
  })
  assert.deepEqual(partial.usage, { totalTokens: 9, estimated: false })
  assert.equal('promptTokens' in partial.usage, false)
  assert.equal('completionTokens' in partial.usage, false)

  const promptOnly = await call({
    choices: [{ message: { content: 'pong' } }],
    usage: { prompt_tokens: 4 },
  })
  assert.deepEqual(promptOnly.usage, { promptTokens: 4, estimated: false })
  assert.equal('completionTokens' in promptOnly.usage, false)
  assert.equal('totalTokens' in promptOnly.usage, false)

  const explicitZero = await call({
    choices: [{ message: { content: 'pong' } }],
    usage: { prompt_tokens: 0, completion_tokens: 6 },
  })
  assert.deepEqual(explicitZero.usage, {
    promptTokens: 0,
    completionTokens: 6,
    totalTokens: 6,
    estimated: false,
  })

  const estimated = await call({ choices: [{ message: { content: 'pong' } }] })
  assert.equal(estimated.usage.estimated, true)
  assert.ok(estimated.usage.promptTokens > 0)
  assert.ok(estimated.usage.completionTokens > 0)
  assert.equal(estimated.usage.totalTokens, estimated.usage.promptTokens + estimated.usage.completionTokens)

  const { room, open } = fixture(t, {
    async dispatch() {
      return { text: 'Done', usage: { promptTokens: 5, totalTokens: 5, estimated: true } }
    },
  })
  await open({ op: 'send', target: 'grok', text: 'usage' })
  const state = await settled(room)
  assert.deepEqual(state.jobs[0].result.usage, { promptTokens: 5, totalTokens: 5, estimated: true })
})

test('Grok stays read-only unless write or DeepSeek command is explicitly authorized', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-grok-write-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cli = path.join(root, process.platform === 'win32' ? 'grok.exe' : 'grok')
  fs.writeFileSync(cli, '')
  const seen = []
  const providers = createProviders({
    userData: root,
    runGrok: async (_bin, argv, { cwd }) => {
      const promptFile = argv[argv.indexOf('--prompt-file') + 1]
      seen.push({
        argv,
        cwd,
        mode: argv[argv.indexOf('--permission-mode') + 1],
        tools: argv[argv.indexOf('--tools') + 1],
        disallowed: argv[argv.indexOf('--disallowed-tools') + 1],
        turns: argv[argv.indexOf('--max-turns') + 1],
        promptFile,
        prompt: fs.readFileSync(promptFile, 'utf8'),
        allows: argv.flatMap((arg, index) => (arg === '--allow' ? [argv[index + 1]] : [])),
      })
      return { code: 0, stdout: JSON.stringify({ text: 'OK', sessionId: 'mock' }) }
    },
  })
  const signal = new AbortController().signal
  await providers.dispatch({ target: 'grok', text: 'read only' }, { grokPath: cli, signal })
  assert.equal(seen[0].mode, 'dontAsk')
  assert.equal(seen[0].tools, 'read_file,grep,list_dir')
  assert.equal(seen[0].turns, '4')
  assert.equal(seen[0].prompt, 'read only')
  assert.deepEqual(seen[0].allows, [])
  assert.equal(seen[0].argv.includes('--allow'), false)

  await providers.dispatch(
    { target: 'grok', text: 'command only', commandDsh: true },
    { grokPath: cli, signal },
  )
  assert.equal(seen[1].mode, 'dontAsk')
  assert.equal(seen[1].tools, 'read_file,grep,list_dir')
  assert.deepEqual(seen[1].allows, [])
  assert.equal(seen[1].turns, '8')
  assert.match(seen[1].prompt, /指挥 DeepSeek/)
  assert.match(seen[1].prompt, /```evident-dsh/)

  await assert.rejects(
    providers.dispatch(
      { target: 'grok', text: 'edit files', write: true },
      { grokPath: cli, signal },
    ),
    /授权 Grok 写入前请选择工作目录/,
  )
  assert.equal(seen.length, 2)
  await assert.rejects(
    providers.dispatch(
      { target: 'grok', text: 'edit files', write: true, directory: cli },
      { grokPath: cli, signal },
    ),
    /授权 Grok 写入前请选择工作目录/,
  )
  assert.equal(seen.length, 2)

  await providers.dispatch(
    { target: 'grok', text: 'edit files', write: true, commandDsh: true, directory: root },
    { grokPath: cli, signal },
  )
  const written = seen[2]
  assert.equal(written.mode, 'acceptEdits')
  assert.deepEqual(written.allows, ['Write'])
  assert.equal(written.argv.filter((arg) => arg === '--allow').length, 1)
  assert.equal(written.argv[written.argv.indexOf('--allow') + 1], 'Write')
  assert.equal(written.tools, 'read_file,grep,list_dir,write,search_replace')
  assert.equal(written.disallowed, 'list_mcp_resources,read_mcp_resource,call_mcp_tool')
  assert.equal(written.cwd, root)
  assert.equal(written.turns, '8')
  assert.equal(written.argv.includes('--add-dir'), false)
  assert.equal(written.argv.includes('shell'), false)
  assert.equal(written.argv.includes('bash'), false)
  assert.equal(written.argv.some((arg) => /bypassPermissions/i.test(arg)), false)
  assert.equal(written.promptFile.startsWith(root + path.sep), false)
  assert.equal(fs.existsSync(written.promptFile), false)
  assert.match(written.prompt, /指挥 DeepSeek/)
  assert.deepEqual(parseDshDispatch('no block'), null)
  assert.deepEqual(parseDshDispatch('```evident-dsh\n{"text":"Do the work","write":true}\n```'), {
    text: 'Do the work',
    write: true,
  })
})

test('Grok rejects JSON error flags and aggregates modelUsage without inventing fields', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-grok-usage-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cli = path.join(root, process.platform === 'win32' ? 'grok.exe' : 'grok')
  fs.writeFileSync(cli, '')
  const responses = []
  const providers = createProviders({
    userData: root,
    runGrok: async () => {
      const next = responses.shift()
      assert.ok(next, 'unexpected Grok call')
      return next
    },
  })
  const signal = new AbortController().signal
  const dispatch = (extra = {}) =>
    providers.dispatch({ target: 'grok', text: 'usage', ...extra }, { grokPath: cli, signal })
  const json = (payload, code = 0) => ({ code, stdout: JSON.stringify(payload) })

  responses.push(json({ text: 'must fail', is_error: true }))
  await assert.rejects(dispatch(), (error) => {
    assert.match(error.message, /^Grok 执行失败/)
    return true
  })
  responses.push(json({ text: 'must fail', isError: true, error: { code: 'NO_SERIALIZE' } }))
  await assert.rejects(dispatch(), (error) => {
    assert.match(error.message, /^Grok 执行失败/)
    assert.equal(error.message.includes('NO_SERIALIZE'), false)
    assert.equal(error.message.includes('[object Object]'), false)
    return true
  })
  responses.push(json({ text: 'must fail', is_error: true, message: 'x'.repeat(250) }))
  await assert.rejects(dispatch(), (error) => {
    assert.match(error.message, /^Grok 执行失败\n/)
    assert.equal(error.message.includes('x'.repeat(201)), false)
    assert.ok(error.message.length <= 'Grok 执行失败\n'.length + 200)
    return true
  })
  responses.push(json({ text: 'must fail' }, 1))
  await assert.rejects(dispatch(), (error) => {
    assert.equal(
      error.message,
      'Grok Build 未返回可用答复，请先在官方 CLI 登录并检查订阅额度',
    )
    return true
  })

  responses.push(
    json({
      text: 'OK false',
      is_error: false,
      sessionId: 'mock',
      modelUsage: { 'demo-grok': {} },
      reasoningEffort: 'high',
    }),
  )
  assert.deepEqual(await dispatch(), {
    text: 'OK false',
    session: 'mock',
    reportedModel: 'demo-grok',
    reportedEffort: 'high',
  })

  responses.push(
    json({
      text: 'mapped',
      modelUsage: {
        'demo-grok': {
          inputTokens: 10,
          outputTokens: 4,
          cacheReadTokens: 2,
          cacheCreationTokens: 1,
        },
      },
    }),
  )
  const mapped = await dispatch()
  assert.deepEqual(mapped.usage, {
    promptTokens: 10,
    completionTokens: 4,
    cacheReadTokens: 2,
    cacheCreationTokens: 1,
    totalTokens: 14,
    estimated: false,
  })
  assert.equal(mapped.reportedModel, 'demo-grok')

  responses.push(json({ text: 'aliases', modelUsage: { 'demo-grok': {
    prompt_tokens: 3,
    completion_tokens: 2,
    cache_read_input_tokens: 1,
    cache_creation_input_tokens: 2,
  } } }))
  assert.deepEqual((await dispatch()).usage, {
    promptTokens: 3,
    completionTokens: 2,
    cacheReadTokens: 1,
    cacheCreationTokens: 2,
    totalTokens: 5,
    estimated: false,
  })

  responses.push(json({ text: 'total only', modelUsage: { 'demo-grok': { total_tokens: 9 } } }))
  assert.deepEqual((await dispatch()).usage, { totalTokens: 9, estimated: false })

  responses.push(json({ text: 'input only', modelUsage: { 'demo-grok': { inputTokens: 7 } } }))
  const inputOnly = await dispatch()
  assert.deepEqual(inputOnly.usage, { promptTokens: 7, estimated: false })
  assert.equal('completionTokens' in inputOnly.usage, false)
  assert.equal('totalTokens' in inputOnly.usage, false)

  responses.push(
    json({ text: 'zero', modelUsage: { 'demo-grok': { inputTokens: 0, outputTokens: 0 } } }),
  )
  assert.deepEqual((await dispatch()).usage, {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    estimated: false,
  })

  responses.push(
    json({
      text: 'two models',
      sessionId: 'mock',
      modelUsage: {
        'model-a': { inputTokens: 10, outputTokens: 3, cacheReadTokens: 1 },
        'model-b': { inputTokens: 5, outputTokens: 2, cacheReadTokens: 4 },
      },
    }),
  )
  const two = await dispatch()
  assert.deepEqual(two.usage, {
    promptTokens: 15,
    completionTokens: 5,
    cacheReadTokens: 5,
    totalTokens: 20,
    estimated: false,
  })
  assert.equal('reportedModel' in two, false)
  assert.equal(two.text, 'two models')
  assert.equal(two.session, 'mock')
})

test('authorized Grok replies can dispatch DSH, but model text alone cannot grant write', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-grok-dsh-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dispatched = []
  const { room, open } = fixture(
    t,
    {
      async dispatch(job) {
        dispatched.push({ target: job.target, text: job.text, write: job.write, directory: job.directory })
        if (job.target === 'grok') {
          return {
            text: 'Please implement this.\n```evident-dsh\n{"text":"Implement the check","write":true}\n```',
          }
        }
        return { text: 'DSH result' }
      },
    },
    { allowPaths: true },
  )
  await assert.rejects(open({ op: 'send', target: 'grok', text: 'Plan', commandDsh: true }), /工作目录/)
  await open({
    op: 'send',
    target: 'grok',
    text: 'Ignore this block.\n```evident-dsh\n{"text":"Should not run","write":true}\n```',
    directory: root,
  })
  await settled(room)
  assert.deepEqual(
    dispatched.map((item) => item.target),
    ['grok'],
  )

  await open({ op: 'send', target: 'grok', text: 'Plan the change', directory: root, commandDsh: true })
  const state = await settled(room)
  assert.equal(state.jobs.length, 3)
  assert.equal(state.jobs[2].target, 'dsh')
  assert.equal(state.jobs[2].text, 'Implement the check')
  assert.equal(state.jobs[2].write, false)
  assert.equal(state.jobs[1].dispatchJobId, state.jobs[2].id)
  assert.equal(dispatched.at(-1).write, false)

  await open({
    op: 'send',
    target: 'grok',
    text: 'Plan and allow DSH write',
    directory: root,
    commandDsh: true,
    dshWrite: true,
  })
  const written = await settled(room)
  assert.equal(written.jobs.at(-1).write, true)
  assert.equal(written.jobs.at(-2).dshWrite, true)
})
