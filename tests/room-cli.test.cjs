'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Store } = require('../desktop/store.cjs')
const { createRoom } = require('../desktop/model-room.cjs')
const { main } = require('../bin/evident.cjs')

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

test('CLI room status shares the room domain layer, supports --json/--id and previews timeout/lock flags', async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-room-cli-'))
  const dbPath = path.join(work, 'research.sqlite')
  // 固定本机 DSH 脚本探测，避免测试依赖宿主用户目录；Python 由既有测试环境提供。
  const codexHome = path.join(work, 'codex-home')
  fs.mkdirSync(path.join(codexHome, 'skills', 'dsh-collab', 'scripts'), { recursive: true })
  fs.writeFileSync(path.join(codexHome, 'skills', 'dsh-collab', 'scripts', 'dsh.py'), '')
  const previousCodexHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = codexHome
  let store
  t.after(() => {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousCodexHome
    try { store?.close() } catch {}
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 })
  })
  store = new Store(dbPath)
  const project = store.create('Room CLI')
  store.pref('current', project.id)
  const room = createRoom({
    db: store.db,
    userData: work,
    notify: () => {},
    providers: {
      status: () => ({ dsh: true, codex: true, grok: true, 'codex-design': true }),
      async dispatch() { return { text: 'ok' } },
      async review() { return { verdict: 'pass', text: 'ok' } },
    },
  })
  const sent = await room.handle({
    id: project.id, op: 'send', target: 'dsh', text: 'room status fixture', reviewMode: 'off', timeoutMs: 5000,
  })
  await room.wait(project.id, sent.jobId)
  await room.handle({ id: project.id, op: 'accept', jobId: sent.jobId, accepted: true })
  room.dispose()
  store.close()
  store = null

  const status = await invoke(['room', 'status', '--db', dbPath, '--json'])
  assert.equal(status.code, 0)
  assert.equal(status.json.ok, true)
  assert.equal(status.json.readOnly, true)
  assert.equal(status.json.command, 'room status')
  assert.equal(status.json.data.total, 1)
  assert.equal(status.json.data.counts.approved, 1)
  assert.equal(status.json.data.jobs[0].id, sent.jobId)
  assert.equal(status.json.data.jobs[0].taskState, 'approved')
  assert.equal(status.json.data.jobs[0].timeoutMs, 5000)
  assert.equal(status.json.data.budget.configured, false)
  assert.ok(status.json.data.models.some((item) => item.id === 'codex-design' && item.restricted))
  assert.ok(status.json.data.rules.length > 0)
  assert.equal(status.json.data.job, undefined)

  const selected = await invoke(['room', 'status', '--db', dbPath, '--json', '--id', sent.jobId])
  assert.equal(selected.code, 0)
  assert.equal(selected.json.data.job.id, sent.jobId)
  assert.equal(selected.json.data.job.rawStatus, 'completed')
  assert.equal(selected.json.data.job.taskState, 'approved')
  assert.equal(selected.json.data.job.verification.acceptance.accepted, true)
  assert.match(selected.json.data.job.recovery.nextStep, /无需重复执行/)

  const text = await invoke(['room', 'status', '--db', dbPath])
  assert.equal(text.code, 0)
  assert.match(text.text, /聊天室状态 · Room CLI/)
  assert.match(text.text, /已通过 1/)
  assert.match(text.text, /预算：/)

  const preview = await invoke([
    'room', 'send', '--db', dbPath, '--target', 'dsh', '--text', 'preview only',
    '--timeout', '30', '--lock', '--json',
  ])
  assert.equal(preview.code, 0)
  assert.equal(preview.json.data.applied, false)
  assert.equal(preview.json.data.target, 'dsh')
  assert.equal(preview.json.data.timeoutMs, 30000)
  assert.equal(preview.json.data.lockModel, true)

  const badTimeout = await invoke([
    'room', 'send', '--db', dbPath, '--target', 'dsh', '--text', 'bad timeout', '--timeout', '0', '--json',
  ])
  assert.equal(badTimeout.code, 2)
  assert.equal(badTimeout.json.ok, false)
  assert.equal(badTimeout.json.error.code, 'USAGE')

  const missing = await invoke(['room', 'status', '--db', dbPath, '--id', 'missing', '--json'])
  assert.equal(missing.code, 1)
  assert.equal(missing.json.ok, false)
})
