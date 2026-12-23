const test = require('node:test')
const assert = require('node:assert/strict')
const { Store } = require('../desktop/store.cjs')
const agent = require('../desktop/agent/index.cjs')
const sessions = require('../desktop/agent/sessions.cjs')
const tools = require('../desktop/agent/tools.cjs')

test('Agent 写入等待消息完成，确认时绑定原任务并只允许执行一次', async () => {
  const store = new Store(':memory:')
  const id = store.create('确认测试').id
  store.change(id, { field: 'tasks', value: [
    { id: 'a', title: 'A', path: 'a', remote: false }, { id: 'b', title: 'B', path: 'b', remote: false },
  ] })
  agent.attach(store)
  const session = sessions.createSession(store.db, id, { mode: 'agent' })
  const proposal = await tools.execute('save_study', {
    title: '试验', taskId: 'a', kind: 'custom', datasetArgument: 'dataset',
    datasets: [{ name: 'Demo', seeds: ['1'] }], variants: [{ method: 'Full', params: {} }],
  }, { store, projectId: id, mode: 'agent' })
  const message = sessions.appendMessage(store.db, id, session.id, {
    role: 'assistant', status: 'streaming', content: '待确认',
    tools: [{ ...proposal, id: 'write', status: 'pending' }],
  })
  const request = { op: 'confirmTool', id, sessionId: session.id, messageId: message.id, toolId: 'write', taskId: 'b' }
  await assert.rejects(() => agent.handle(request, { store }), /等待助手生成完成/)
  sessions.updateMessage(store.db, id, session.id, message.id, { status: 'done' })
  const results = await Promise.allSettled([agent.handle(request, { store }), agent.handle(request, { store })])
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
  assert.equal(store.get(id).studies.length, 1)
  assert.equal(store.get(id).studies[0].taskId, 'a')
  const after = sessions.getSession(store.db, id, session.id).messages[0]
  assert.equal(after.tools[0].status, 'done')
  assert.equal(after.tools[0].result.taskId, 'a')
  store.db.close()
})

test('重启恢复时处理中断的生成并撤销其待确认工具', () => {
  const store = new Store(':memory:')
  const id = store.create('恢复').id
  sessions.attachSessions(store.db)
  const session = sessions.createSession(store.db, id, {})
  sessions.appendMessage(store.db, id, session.id, { role: 'assistant', status: 'streaming',
    content: '部分回复', tools: [{ id: 'write', status: 'pending' }] })
  agent.attach(store)
  const message = sessions.getSession(store.db, id, session.id).messages[0]
  assert.equal(message.status, 'error')
  assert.equal(message.tools[0].status, 'denied')
  assert.match(message.content, /已中断/)
  store.db.close()
})
