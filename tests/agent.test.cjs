const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { DatabaseSync } = require('node:sqlite')
const sessions = require('../desktop/agent/sessions.cjs')
const gateway = require('../desktop/agent/gateway.cjs')
const { redact } = require('../desktop/agent/secrets.cjs')

function memoryDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(
    'CREATE TABLE projects(id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE jobs(id TEXT PRIMARY KEY, project TEXT, data TEXT); CREATE TABLE prefs(key TEXT PRIMARY KEY,value TEXT)',
  )
  sessions.attachSessions(db)
  sessions.attachSessions(db)
  return db
}

test('会话迁移可重复执行，并按项目隔离', () => {
  const db = memoryDb()
  const a = sessions.createSession(db, 'proj-a', { title: 'A 对话' })
  const b = sessions.createSession(db, 'proj-b', { title: 'B 对话' })
  sessions.appendMessage(db, 'proj-a', a.id, { role: 'user', content: '分析 A', status: 'done' })
  assert.equal(sessions.listSessions(db, 'proj-a').length, 1)
  assert.equal(sessions.listSessions(db, 'proj-b')[0].id, b.id)
  assert.throws(() => sessions.getSession(db, 'proj-b', a.id), /找不到会话/)
  db.close()
})

test('会话可搜索、重命名、导出且不含密钥字段', () => {
  const db = memoryDb()
  const session = sessions.createSession(db, 'proj-a', { title: '配对分析' })
  sessions.appendMessage(db, 'proj-a', session.id, {
    role: 'user',
    content: '比较 Baseline 与 Variant',
    status: 'done',
  })
  sessions.renameSession(db, 'proj-a', session.id, '种子配对')
  assert.equal(sessions.listSessions(db, 'proj-a', 'variant').length, 1)
  const exported = sessions.exportSession(db, 'proj-a', session.id)
  exported.apiKey = 'sk-should-not-leak'
  const clean = sessions.exportSession(db, 'proj-a', session.id)
  assert.equal(clean.title, '种子配对')
  assert.equal(clean.apiKey, undefined)
  assert.equal(JSON.stringify(clean).includes('sk-'), false)
  db.close()
})

test('消息状态可更新为取消或完成', () => {
  const db = memoryDb()
  const session = sessions.createSession(db, 'proj-a')
  const message = sessions.appendMessage(db, 'proj-a', session.id, {
    role: 'assistant',
    content: '',
    status: 'streaming',
  })
  const done = sessions.updateMessage(db, 'proj-a', session.id, message.id, {
    content: '完成',
    status: 'done',
    usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5, estimated: false, apiKey: 'x' },
  })
  assert.equal(done.status, 'done')
  assert.equal(done.usage.totalTokens, 5)
  assert.equal(done.usage.apiKey, undefined)
  db.close()
})

test('SSE 解析增量文本并识别结束标记', () => {
  const first = gateway.parseSseChunk('data: {"choices":[{"delta":{"content":"你"}}]}\n')
  assert.equal(first.events[0].json.choices[0].delta.content, '你')
  const second = gateway.parseSseChunk(first.rest + 'data: [DONE]\n')
  assert.equal(second.events[0].done, true)
})

test('密钥形态字符串会被脱敏', () => {
  assert.equal(redact('Bearer sk-abcdefghijk and sk-1234567890abcd').includes('sk-'), false)
})

test('模拟模型可流式输出并报告真实 usage', async () => {
  const deltas = []
  const result = await gateway.complete({
    requestId: 'r1',
    settings: { provider: 'mock', stream: true },
    messages: [{ role: 'user', content: '当前 ACC 是多少' }],
    signal: new AbortController().signal,
    onDelta: (_piece, full) => deltas.push(full),
  })
  assert.match(result.text, /模拟模型已收到/)
  assert.equal(result.usage.estimated, false)
  assert.ok(deltas.length > 1)
  const fenced = await gateway.complete({
    requestId: 'r1b',
    settings: { provider: 'mock', stream: true },
    messages: [{ role: 'user', content: '请用代码块展示' }],
    signal: new AbortController().signal,
  })
  assert.match(fenced.text, /```checks\.md\n/)
})

test('取消后不再继续写入增量', async () => {
  const controller = new AbortController()
  const deltas = []
  const pending = gateway.complete({
    requestId: 'r2',
    settings: { provider: 'mock', stream: true },
    messages: [{ role: 'user', content: '请生成一段较长的说明文字以便中途取消' }],
    signal: controller.signal,
    onDelta: (_piece, full) => deltas.push(full),
  })
  controller.abort()
  await assert.rejects(pending, /取消/)
  const count = deltas.length
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(deltas.length, count)
})

test('兼容接口可读取本地模拟 SSE 服务', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"content":"配对"}}]}\n\n')
    res.write('data: {"choices":[{"delta":{"content":"完成"}}],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}\n\n')
    res.write('data: [DONE]\n\n')
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const result = await gateway.complete({
      requestId: 'r3',
      settings: {
        provider: 'custom',
        baseUrl: 'http://127.0.0.1:' + port + '/v1',
        model: 'local-mock',
        stream: true,
      },
      messages: [{ role: 'user', content: 'hi' }],
      apiKey: 'test-key',
      signal: new AbortController().signal,
    })
    assert.equal(result.text, '配对完成')
    assert.equal(result.usage.totalTokens, 6)
    assert.equal(result.usage.estimated, false)
  } finally {
    server.close()
  }
})

test('429 响应会给出明确错误', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json' })
    res.end('{"error":"rate"}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    await assert.rejects(
      gateway.complete({
        requestId: 'r4',
        settings: {
          provider: 'custom',
          baseUrl: 'http://127.0.0.1:' + port,
          model: 'local-mock',
          stream: false,
        },
        messages: [{ role: 'user', content: 'hi' }],
        apiKey: 'test-key',
        signal: new AbortController().signal,
      }),
      /429/,
    )
  } finally {
    server.close()
  }
})
