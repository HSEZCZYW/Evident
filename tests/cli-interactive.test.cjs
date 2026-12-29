'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { spawn, execFile } = require('node:child_process')
const { once } = require('node:events')
const { promisify } = require('node:util')
const { createInterface } = require('node:readline')
const { setTimeout: delay } = require('node:timers/promises')
const { DatabaseSync } = require('node:sqlite')
const { Store } = require('../desktop/store.cjs')
const agent = require('../desktop/agent/index.cjs')
const { createRoom } = require('../desktop/model-room.cjs')

const cli = path.resolve(__dirname, '..', 'bin', 'evident.cjs')

async function setup(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-cli-interactive-'))
  const db = path.join(dir, 'research.sqlite')
  const codex = path.join(dir, 'codex')
  const env = { ...process.env, CODEX_HOME: codex }
  delete env.EVIDENT_MODEL_API_KEY
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const args = (...pieces) => [cli, ...pieces, '--db', db, '--json']
  async function run(pieces, { code = 0, key } = {}) {
    let stdout
    try {
      const result = await promisify(execFile)(process.execPath, args(...pieces), {
        env: key ? { ...env, EVIDENT_MODEL_API_KEY: key } : env, timeout: 25000, maxBuffer: 2 * 1024 ** 2,
      })
      stdout = result.stdout
      assert.equal(code, 0, stdout)
    } catch (error) {
      assert.equal(error.code, code, error.stdout || error.stderr || error.message)
      stdout = error.stdout
    }
    const result = JSON.parse(stdout)
    assert.equal(result.ok, code === 0, stdout)
    return result.ok ? result.data : result.error
  }
  const { project } = await run(['project', 'create', '--name', name, '--apply'])
  return { dir, db, codex, env, run, args, project }
}

async function serverFor(t, handle) {
  const server = http.createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    handle(JSON.parse(body), response, request)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return 'http://127.0.0.1:' + server.address().port + '/v1'
}

function answer(response, message) {
  response.setHeader('Content-Type', 'application/json')
  response.end(JSON.stringify({ choices: [{ message }] }))
}

async function until(work, attempts = 50) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const result = await work()
    if (result) return result
    await delay(100)
  }
  throw Error('等待操作状态超时')
}

test('terminal exec previews, has structured output and records applied commands', async (t) => {
  const { dir, run } = await setup(t, 'Terminal')
  const command = ['terminal', 'exec', '--cwd', dir, '--command', 'echo evident-cli-output']
  assert.equal((await run(command)).applied, false)
  assert.deepEqual((await run(['terminal', 'settings'])).history, [])
  const result = await run([...command, '--apply'])
  assert.match(result.stdout, /evident-cli-output/)
  assert.equal(result.code, 0)
  assert.equal((await run(['terminal', 'settings'])).history[0].text, 'echo evident-cli-output')
  const error = await run(['terminal', 'exec', '--command', 'exit 7', '--apply'], { code: 1 })
  assert.equal(error.code, 'TERMINAL_EXIT')
  assert.equal(error.details.code, 7)
})

test('a CLI PTY receives more than one JSONL input in the same shell', async (t) => {
  const { dir, args, env } = await setup(t, 'PTY')
  const child = spawn(process.execPath, args('terminal', 'open', '--cwd', dir, '--apply'), {
    env, windowsHide: true,
  })
  const closed = once(child, 'close', { signal: AbortSignal.timeout(18000) })
  t.after(() => { if (child.exitCode === null) child.kill() })
  const lines = createInterface({ input: child.stdout })
  const messages = []
  let opened = false
  let started = false
  let continued = false
  let finished = false
  let output = ''
  const win = process.platform === 'win32'
  const input = (command) => child.stdin.write(JSON.stringify({ op: 'input', data: command + '\r' }) + '\n')
  lines.on('line', (line) => {
    const message = JSON.parse(line)
    messages.push(message)
    if (message.event === 'opened') opened = true
    if (message.event !== 'output') return
    output += message.data.text
    if (opened && !started && (win ? /> /.test(output) : /[$#] /.test(output))) {
      started = true
      input(win ? '$fixture = "PTY"; [Console]::WriteLine($fixture + "-ready")' : 'fixture=PTY; echo "$fixture-ready"')
    }
    if (!continued && output.includes('PTY-ready')) {
      continued = true
      input(win ? '[Console]::WriteLine($fixture + "-fixture-ok")' : 'echo "$fixture-fixture-ok"')
    }
    if (!finished && output.includes('PTY-fixture-ok')) {
      finished = true
      input('exit')
    }
  })
  const [code] = await closed.catch(() => { throw Error('PTY 未退出：' + JSON.stringify(messages).slice(-3500)) })
  assert.equal(code, 0, JSON.stringify(messages).slice(-2000))
  const text = messages.filter((entry) => entry.event === 'output').map((entry) => entry.data.text).join('')
  assert.match(text, /PTY-fixture-ok/)
  assert.equal(messages.at(-1).data.exitCode, 0)
})

test('CLI chat persists a proposed write and applies only the explicitly confirmed operation once', async (t) => {
  const { run, project } = await setup(t, 'Chat')
  const url = await serverFor(t, (body, response) => {
    if (body.messages.some((message) => message.role === 'tool')) answer(response, { content: '请确认计划' })
    else answer(response, { content: '', tool_calls: [{ id: 'plan-1', type: 'function', function: {
      name: 'save_plan', arguments: JSON.stringify({ title: '合成计划', text: '检查合成实验' }),
    } }] })
  })
  await run(['chat', 'config', '--provider', 'custom', '--base-url', url, '--model', 'fixture', '--stream', 'off', '--apply'])
  const req = ['chat', 'send', '--text', '保存一份合成计划', '--mode', 'agent']
  assert.equal((await run(req)).applied, false)
  assert.deepEqual((await run(['chat', 'list'])).sessions, [])
  const received = await run([...req, '--apply'], { key: 'synthetic-chat-key' })
  const trace = received.message.tools[0]
  assert.equal(trace.status, 'pending')
  const confirm = ['chat', 'confirm', '--session', received.sessionId, '--message', received.message.id, '--tool', trace.id]
  assert.equal((await run(confirm)).applied, false)
  assert.deepEqual((await run(['plan', 'list'])).plans, [])
  await run([...confirm, '--apply'])
  await run([...confirm, '--apply'], { code: 1 })
  assert.equal((await run(['plan', 'list'])).plans.length, 1)
  const show = await run(['history', 'show', '--source', 'chat', '--id', received.sessionId, '--project', project.id])
  assert.equal(show.messages.find((message) => message.role === 'assistant').tools[0].status, 'done')
})

test('two background jobs reach the same room connection together and one can be stopped independently', async (t) => {
  const { run, db, project, env } = await setup(t, 'Room')
  // This test covers the retained legacy room backend; the default room
  // backend is OpenMaus (tests/openmaus-room.test.cjs).
  env.EVIDENT_CHAT_BACKEND = 'legacy'
  const requests = new Map()
  const url = await serverFor(t, (body, response, request) => {
    assert.equal(request.headers.authorization, 'Bearer synthetic-room-key')
    requests.set(body.messages[0].content, response)
  })
  const { connections: [connection] } = await run(['room', 'connect', '--name', 'Fixture', '--base-url', url,
    '--model', 'fixture', '--apply'], { key: 'synthetic-room-key' })
  assert.equal((await run(['room', 'models'])).connections[0].hasKey, true)
  const send = (text) => run(['room', 'send', '--target', connection.id, '--text', text, '--background', '--apply'])
  const first = await send('First fixture')
  const second = await send('Second fixture')
  await until(() => requests.size === 2)
  const opening = new Store(db)
  const reopened = createRoom({
    db: opening.db, providers: { status: () => ({}) }, notify: () => {},
  })
  assert.equal((await reopened.handle({ op: 'state', id: project.id })).jobs.filter((job) => job.status === 'running').length, 2)
  opening.close()
  await run(['room', 'stop', '--id', first.jobId, '--apply'])
  const secondResponse = [...requests].find(([prompt]) => prompt.includes('Second fixture'))[1]
  answer(secondResponse, { content: 'parallel second reply' })
  const list = await until(async () => {
    const { jobs } = await run(['room', 'list'])
    return jobs.every((job) => job.status !== 'running') && jobs
  })
  assert.equal(list.find((job) => job.id === first.jobId).status, 'interrupted')
  assert.equal(list.find((job) => job.id === second.jobId).result.text, 'parallel second reply')
  const log = await run(['history', 'show', '--source', 'room', '--id', second.jobId])
  assert.equal(log.projectName, 'Room')
  assert.equal(log.job.result.meta.model, 'fixture')
  assert.equal(log.job.result.meta.origin, 'cli')
  assert.equal(log.job.result.meta.label, 'Fixture')
})

test('standalone conversations retain per-turn identity, use no project tools, and stay outside the current project', async (t) => {
  const { run, project } = await setup(t, 'Private project A')
  const url = await serverFor(t, (body, response) => {
    assert.equal(body.tools, undefined)
    assert.doesNotMatch(JSON.stringify(body.messages), /Private project A/)
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ model: body.model + '-v1', reasoning_effort: body.reasoning_effort,
      choices: [{ message: { content: 'fixture response' } }] }))
  })
  const config = (model, effort) => run(['chat','config','--provider','custom','--base-url',url,
    '--model',model,'--effort',effort,'--stream','off','--apply'])
  await config('alpha','high')
  const send = ['chat','send','--no-project','--text','一个普通问题']
  await run([...send, '--task','task-a'], { code: 2 })
  await run([...send, project.id], { code: 2 })
  assert.equal((await run(send)).applied, false)
  const { sessionId } = await run([...send,'--apply'], { key: 'test-only' })
  await config('beta','low')
  await run([...send,'--session',sessionId,'--apply'], { key: 'test-only' })
  assert.equal((await run(['chat','list'])).sessions.length, 0)
  const session = await run(['history','show','--source','chat','--id',sessionId,'--no-project'])
  assert.equal(session.projectName, '非项目聊天')
  assert.equal(session.title, '一个普通问题')
  assert.deepEqual(session.messages.filter(m => m.role === 'assistant').map(({ meta }) =>
    [meta.model, meta.reportedModel, meta.reportedEffort, meta.origin]), [
    ['alpha','alpha-v1','high','cli'], ['beta','beta-v1','low','cli'],
  ])
  const index = await run(['history','list'])
  assert.equal(index.projects.find(p => p.id === session.projectId).conversations[0].meta.model, 'beta')
  assert.equal(index.projects.find(p => p.id === project.id).conversations.length, 0)
  await run(['chat','show','--session',sessionId], { code: 1 })
})

test('standalone background room tasks persist separately and keep their original connection profile', async (t) => {
  const { run, env } = await setup(t, 'Room scope')
  env.EVIDENT_CHAT_BACKEND = 'legacy'
  const url = await serverFor(t, (_body, response) => answer(response, { content: 'Hello' }))
  const connect = ['room','connect','--no-project','--base-url',url,'--apply']
  const { connections: [connection] } = await run([...connect,'--name','Foo','--model','foo'], { key: 'synthetic-room-key' })
  const { jobId } = await run(['room','send','--no-project','--target',connection.id,'--text','Test','--background','--apply'])
  await run(['room','wait','--no-project','--id',jobId,'--timeout','10'])
  await run([...connect,'--id',connection.id,'--name','Bar','--model','bar'])
  const { job } = await run(['history','show','--source','room','--id',jobId,'--no-project'])
  assert.equal(job.result.meta.model,'foo')
  assert.equal(job.result.meta.label,'Foo')
  assert.equal((await run(['room','list'])).jobs.length,0)
})

test('a second CLI process can cancel an active chat request without desktop startup recovering it', async (t) => {
  const { run, args, env, project, db } = await setup(t, 'Stop chat')
  const url = await serverFor(t, () => {})
  await run(['chat', 'config', '--provider', 'custom', '--base-url', url, '--model', 'fixture', '--stream', 'off', '--apply'])
  const child = spawn(process.execPath, args('chat', 'send', '--text', 'Wait for mock', '--events', '--apply'), {
    env: { ...env, EVIDENT_MODEL_API_KEY: 'fixture-chat-key' }, windowsHide: true,
  })
  const closed = once(child, 'close', { signal: AbortSignal.timeout(18000) })
  const lines = createInterface({ input: child.stdout })
  t.after(() => { if (child.exitCode === null) child.kill() })
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(12000) })
  const start = JSON.parse(line)
  assert.equal(start.event, 'start')
  const desktop = new Store(db)
  agent.attach(desktop)
  assert.equal((await agent.handle({ op: 'getSession', id: project.id, sessionId: start.data.sessionId }, { store: desktop }))
    .messages.at(-1).status, 'streaming')
  desktop.close()
  await run(['chat', 'stop', '--request', start.data.requestId, '--apply'])
  assert.equal((await closed)[0], 1)
  const saved = await run(['chat', 'show', '--session', start.data.sessionId])
  assert.equal(saved.messages.at(-1).status, 'cancelled')
})

test('the project history shows only visible messages from a local Codex rollout', async (t) => {
  const { run, codex, dir } = await setup(t, 'Projects')
  const folder = path.join(codex, 'sessions')
  fs.mkdirSync(folder, { recursive: true })
  const file = path.join(folder, 'rollout-fixture.jsonl')
  const message = (role, type, text, phase) => ({ type: 'response_item', payload: {
    type: 'message', role, phase, content: [{ type, text }],
  } })
  fs.writeFileSync(file, [
    message('user', 'input_text', 'User question'),
    message('assistant', 'output_text', 'Visible reply', 'final_answer'),
    message('assistant', 'output_text', 'Internal trace', 'analysis'),
    message('developer', 'input_text', 'Internal prompt'),
    message('user', 'input_text', '<environment_context>hidden fixture'),
    { type: 'response_item', payload: { type: 'function_call_output', output: 'Raw tools' } },
  ].map(JSON.stringify).join('\n'))
  const db = new DatabaseSync(path.join(codex, 'state_5.sqlite'))
  db.exec('CREATE TABLE threads(id TEXT,cwd TEXT,title TEXT,updated_at INTEGER,rollout_path TEXT,agent_role TEXT,archived INTEGER)')
  const add = db.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,0)')
  add.run('fixture-thread', dir, 'Fixture chat', 1760000000, file, null)
  add.run('other-thread', dir, 'Worker chat', 1760000001, file, 'worker')
  db.close()
  const { projects: [group] } = await run(['history', 'list', '--source', 'codex'])
  assert.equal(group.directory, dir)
  assert.deepEqual(group.conversations.map((entry) => entry.id), ['fixture-thread'])
  const detail = await run(['history', 'show', '--source', 'codex', '--id', 'fixture-thread'])
  assert.deepEqual(detail.messages.map((entry) => entry.content), ['User question', 'Visible reply'])
})
