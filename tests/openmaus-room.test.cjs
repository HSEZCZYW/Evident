'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Store } = require('../desktop/store.cjs')
const { main } = require('../bin/evident.cjs')

const ROOT = path.resolve(__dirname, '..')

async function loadModules() {
  const [roomModule, engineModule] = await Promise.all([
    import('../desktop/openmaus-room.mjs'),
    import('../desktop/openmaus-engine.mjs'),
  ])
  return { ...roomModule, ...engineModule }
}

async function invoke(argv, env = {}) {
  const saved = {}
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key]
    process.env[key] = value
  }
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
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  const text = chunks.join('')
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { code, text, json }
}

async function waitTerminal(room, projectId, turnId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = await room.handle({ id: projectId, op: 'state' })
    const turn = state.turns.find((item) => item.id === turnId)
    if (turn && ['answered', 'failed', 'cancelled'].includes(turn.status)) return turn
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('OpenMaus test turn did not settle')
}

test('vendored OpenMaus subset keeps license, pinned SHA and excludes enterprise', () => {
  const dir = path.join(ROOT, 'vendor', 'openmaus')
  assert.ok(fs.existsSync(path.join(dir, 'LICENSE')))
  assert.ok(fs.existsSync(path.join(dir, 'NOTICE')))
  assert.ok(fs.existsSync(path.join(dir, 'LICENSING.md')))
  assert.ok(fs.existsSync(path.join(dir, 'UPSTREAM.md')))
  assert.ok(fs.existsSync(path.join(dir, 'server', 'runtime', 'runtime.ts')))
  assert.ok(fs.existsSync(path.join(dir, 'server', 'runtime', 'store.ts')))
  assert.ok(fs.existsSync(path.join(dir, 'frontend', 'embedded-chat.html')))
  assert.ok(fs.existsSync(path.join(dir, 'frontend', 'embedded-chat.mjs')))
  assert.equal(fs.existsSync(path.join(dir, 'enterprise')), false)
  const upstream = fs.readFileSync(path.join(dir, 'UPSTREAM.md'), 'utf8')
  assert.match(upstream, /0\.1\.223/)
  assert.match(upstream, /1aa6f5fc2855e8fad4aafe66b96208a261b2a83d/)
  assert.match(upstream, /Apache License 2\.0/)
  // Formal code must not point at the ignored .local directory.
  for (const file of [
    'desktop/openmaus-room.mjs',
    'desktop/openmaus-engine.mjs',
    'src/OpenMausRoom.jsx',
    'vendor/openmaus/frontend/embedded-chat.mjs',
  ]) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8')
    assert.doesNotMatch(text, /\.local[\\/]/, file + ' must not depend on .local')
  }
})

test('OpenMaus runtime mock covers send, return, history restore and cancel', async (t) => {
  const { createOpenMausRoom, createMockEngine } = await loadModules()
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-openmaus-unit-'))
  const storePath = path.join(work, 'openmaus-room.sqlite')
  t.after(() => fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 }))
  const projectId = 'synthetic-project'

  let room = await createOpenMausRoom({
    storePath,
    engine: createMockEngine({ reply: '合成回复：{text}' }),
    timerMs: 20,
  })
  const sent = await room.handle({ id: projectId, op: 'send', text: '合成问题一' })
  assert.equal(sent.turns.length, 1)
  assert.equal(sent.turns[0].question, '合成问题一')
  assert.equal(sent.turns[0].runtimeStatus === 'running' || sent.turns[0].runtimeStatus === 'queued', true)
  const returned = await room.handle({ id: projectId, op: 'wait', turnId: sent.turnId, timeoutMs: 5000 })
  assert.equal(returned.turn.status, 'answered')
  assert.equal(returned.turn.reply, '合成回复：合成问题一')
  room.dispose()

  // History restore: a fresh service instance on the same persisted store.
  room = await createOpenMausRoom({
    storePath,
    engine: createMockEngine({ reply: '第二次：{text}' }),
    timerMs: 20,
  })
  const restored = await room.handle({ id: projectId, op: 'history' })
  assert.equal(restored.turns.length, 1)
  assert.equal(restored.turns[0].question, '合成问题一')
  assert.equal(restored.turns[0].reply, '合成回复：合成问题一')
  assert.equal(restored.runtime.version, '0.1.223')
  assert.equal(restored.runtime.sha, '1aa6f5fc2855e8fad4aafe66b96208a261b2a83d')

  // Cancel path with a slow local mock engine.
  room.dispose()
  room = await createOpenMausRoom({
    storePath,
    engine: createMockEngine({ delayMs: 4000 }),
    timerMs: 20,
  })
  const slow = await room.handle({ id: projectId, op: 'send', text: '合成取消问题' })
  const cancelled = await room.handle({ id: projectId, op: 'cancel', turnId: slow.turnId })
  assert.equal(cancelled.cancelled, true)
  const cancelledTurn = cancelled.turns.find((turn) => turn.id === slow.turnId)
  assert.equal(cancelledTurn.status, 'cancelled')
  assert.equal(cancelledTurn.runtimeStatus, 'cancelled')
  room.dispose()
})

test('CLI uses the OpenMaus runtime via local mock for send, return, history and cancel', async (t) => {
  const { createOpenMausRoom, createMockEngine } = await loadModules()
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-openmaus-cli-'))
  const dbPath = path.join(work, 'research.sqlite')
  let store
  t.after(() => {
    try { store?.close() } catch {}
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 })
  })
  store = new Store(dbPath)
  const project = store.create('OpenMaus CLI')
  store.pref('current', project.id)
  const env = {
    EVIDENT_OPENMAUS_ENGINE: 'mock',
    EVIDENT_OPENMAUS_MOCK_REPLY: 'CLI 模拟回复：{text}',
    EVIDENT_CHAT_BACKEND: 'openmaus',
  }

  const sent = await invoke(['--db', dbPath, 'room', 'send', '--target', 'auto', '--text', '合成 CLI 问题', '--apply', '--json'], env)
  assert.equal(sent.code, 0, sent.text)
  assert.equal(sent.json.data.backend, 'openmaus')
  assert.equal(sent.json.data.job.turnStatus, 'answered')
  assert.equal(sent.json.data.job.reply, 'CLI 模拟回复：合成 CLI 问题')
  const jobId = sent.json.data.jobId

  // Separate CLI process-style invocation restores history from the persisted store.
  const listed = await invoke(['--db', dbPath, 'room', 'list', '--json'], env)
  assert.equal(listed.code, 0, listed.text)
  assert.equal(listed.json.data.backend, 'openmaus')
  assert.equal(listed.json.data.turns.length, 1)
  assert.equal(listed.json.data.turns[0].reply, 'CLI 模拟回复：合成 CLI 问题')
  const shown = await invoke(['--db', dbPath, 'room', 'show', '--id', jobId, '--json'], env)
  assert.equal(shown.code, 0, shown.text)
  assert.equal(shown.json.data.job.question, '合成 CLI 问题')

  // A running turn (simulating the background worker's persisted assignment)
  // is cancelled by a separate CLI invocation through the same store.
  const storePath = path.join(work, 'openmaus-room.sqlite')
  const running = await createOpenMausRoom({
    storePath,
    engine: createMockEngine({ delayMs: 4000 }),
    timerMs: 20,
  })
  try {
    const started = await running.handle({ id: project.id, op: 'send', text: '合成 CLI 取消' })
    assert.equal(started.turns.at(-1).runtimeStatus === 'running' || started.turns.at(-1).runtimeStatus === 'queued', true)
    const stopped = await invoke(['--db', dbPath, 'room', 'stop', '--id', started.turnId, '--apply', '--json'], env)
    assert.equal(stopped.code, 0, stopped.text)
    assert.equal(stopped.json.data.backend, 'openmaus')
    assert.equal(stopped.json.data.stopped, true)
    assert.equal(stopped.json.data.job.turnStatus, 'cancelled')
    const after = await running.handle({ id: project.id, op: 'state' })
    assert.equal(after.turns.find((turn) => turn.id === started.turnId).status, 'cancelled')
  } finally {
    running.dispose()
  }
})

test('vendored native chat frontend mounts, sends, restores history and cancels against the runtime', async (t) => {
  const { createOpenMausRoom, readOpenMausState, createMockEngine } = await loadModules()
  const savedDocument = globalThis.document
  class FakeElement {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase()
      this.children = []
      this.parent = null
      this.attrs = {}
      this.className = ''
      this.textContent = ''
      this.hidden = false
      this.value = ''
      this.scrollTop = 0
      this.scrollHeight = 0
      this.clientHeight = 0
      const self = this
      this.classList = {
        add: (name) => { if (!self.className.split(' ').includes(name)) self.className = (self.className + ' ' + name).trim() },
        remove: (name) => { self.className = self.className.split(' ').filter((x) => x !== name).join(' ') },
      }
    }
    setAttribute(key, value) {
      this.attrs[key] = String(value)
      if (key === 'hidden') this.hidden = true
      if (key === 'class') this.className = String(value)
    }
    append(...nodes) {
      for (const node of nodes) {
        if (node == null) continue
        node.parent = this
        this.children.push(node)
      }
    }
    insertBefore(node, reference) {
      node.parent = this
      const index = reference ? this.children.indexOf(reference) : -1
      if (index < 0) this.children.push(node)
      else this.children.splice(index, 0, node)
      return node
    }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes) }
    remove() {
      if (!this.parent) return
      const index = this.parent.children.indexOf(this)
      if (index >= 0) this.parent.children.splice(index, 1)
      this.parent = null
    }
    get childElementCount() { return this.children.length }
    get lastElementChild() { return this.children[this.children.length - 1] || null }
    requestSubmit() { if (this.onsubmit) this.onsubmit({ preventDefault() {} }) }
  }
  globalThis.document = { createElement: (tag) => new FakeElement(tag) }
  t.after(() => { globalThis.document = savedDocument })
  const find = (el, predicate) => {
    if (predicate(el)) return el
    for (const child of el.children || []) {
      const hit = find(child, predicate)
      if (hit) return hit
    }
    return null
  }
  const { mountOpenMausChat } = await import('../vendor/openmaus/frontend/embedded-chat.mjs')
  const room = await createOpenMausRoom({ storePath: ':memory:', engine: createMockEngine({ reply: 'UI 模拟：{text}' }), timerMs: 10 })
  t.after(() => room.dispose())
  const invoke = (action, data) => {
    assert.equal(action, 'openmausRoom')
    return room.handle(data)
  }
  const root = new FakeElement('div')
  const controller = mountOpenMausChat(root, {
    invoke,
    subscribe: () => () => {},
    projectId: 'ui-project',
    projectName: '合成 UI 项目',
  })
  const turns = () => find(root, (el) => el.attrs.id === 'omb-turns').children.map((p) => p.className + ':' + p.textContent)
  const waitFor = async (wanted) => {
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      if (wanted()) return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.fail('UI did not reach expected state: ' + JSON.stringify(turns()))
  }
  const question = find(root, (el) => el.attrs.id === 'omb-question')
  const form = find(root, (el) => el.attrs.id === 'omb-ask')
  question.value = '前端合成问题'
  form.onsubmit({ preventDefault() {} })
  await waitFor(() => turns().includes('reply:UI 模拟：前端合成问题'))
  assert.equal(find(root, (el) => el.attrs.id === 'omb-cancel').hidden, true)
  controller.destroy()

  // History restore: remount against the same persisted service state.
  const remount = new FakeElement('div')
  const restored = mountOpenMausChat(remount, {
    invoke,
    subscribe: () => () => {},
    projectId: 'ui-project',
    projectName: '合成 UI 项目',
  })
  await waitFor(() => find(remount, (el) => el.attrs.id === 'omb-turns').children
    .some((p) => p.textContent.includes('UI 模拟：前端合成问题')))
  restored.destroy()

  // Cancel through the frontend button against a slow deterministic engine.
  room.dispose()
  const slow = await createOpenMausRoom({ storePath: ':memory:', engine: createMockEngine({ delayMs: 4000 }), timerMs: 10 })
  t.after(() => slow.dispose())
  const ui = new FakeElement('div')
  const live = mountOpenMausChat(ui, {
    invoke: (action, data) => slow.handle(data),
    subscribe: () => () => {},
    projectId: 'ui-cancel',
    projectName: '取消项目',
  })
  find(ui, (el) => el.attrs.id === 'omb-question').value = '前端取消问题'
  find(ui, (el) => el.attrs.id === 'omb-ask').onsubmit({ preventDefault() {} })
  await waitFor(() => find(ui, (el) => el.attrs.id === 'omb-cancel').hidden === false)
  find(ui, (el) => el.attrs.id === 'omb-cancel').onclick()
  await waitFor(() => find(ui, (el) => el.attrs.id === 'omb-turns').children
    .some((p) => p.className === 'note' && p.textContent === '已取消'))
  live.destroy()
  assert.equal((await readOpenMausState(path.join(os.tmpdir(), 'definitely-missing-openmaus.sqlite'), 'x')), null)
})
