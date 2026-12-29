const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { Store } = require('../desktop/store.cjs')
const agent = require('../desktop/agent/index.cjs')
const { getSession, listSessions } = require('../desktop/agent/sessions.cjs')
const budget = require('../desktop/usage-budget.cjs')

function tool(name, args = {}) {
  return { id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }
}

function setup(t, fetchImpl, settings = {}) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const id = store.create('Usage 项目').id
  store.pref('agentSettings', JSON.stringify({
    provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1', model: 'm', stream: false, ...settings,
  }))
  const requests = []
  const wrapped = async (url, options) => {
    requests.push(JSON.parse(options.body))
    return fetchImpl(requests.length, url, options)
  }
  const send = (data = {}, signal) => agent.handle(
    { op: 'send', id, text: 'demo', ...data },
    { store, apiKey: 'mock', fetchImpl: wrapped, signal },
  )
  const latest = () => getSession(store.db, id, listSessions(store.db, id)[0].id).messages.at(-1)
  return { store, db: store.db, id, send, latest, requests }
}

function payloadFor(data, usage, stream = false) {
  const choice = stream ? { delta: data } : { message: data }
  return { choices: [choice], ...(usage === undefined ? {} : { usage }) }
}

function addTask(store, id, taskId) {
  store.change(id, { field: 'tasks', value: [{ id: taskId, title: 'Synthetic', path: 'mock', remote: false }] })
}

test('零预算阻止付费请求且不触网，本地模型仍可继续；账本不含原文', async (t) => {
  let calls = 0
  const { store, db, id, send, latest } = setup(t, async () => {
    calls += 1
    return Response.json(payloadFor({ content: '不应调用' }, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }))
  })
  budget.setPrice(db, { provider: 'custom', model: 'm', inputPerMillion: 1, outputPerMillion: 1, version: 'v1' })
  budget.setLimits(db, { scope: 'project', scopeId: id, amountMicros: 0, strict: true })

  const secret = 'PRIVATE-RAW-PROMPT-TEXT-2026'
  await assert.rejects(send({ text: secret }), (error) => {
    assert.equal(error.code, 'BUDGET_EXCEEDED')
    assert.equal(error.paused, true)
    assert.match(error.message, /预算不足/)
    assert.deepEqual(error.options.map((item) => item.id), ['local', 'narrow', 'wait'])
    return true
  })
  assert.equal(calls, 0)
  assert.equal(budget.listRecords(db, { projectId: id }).length, 0)
  const message = latest()
  assert.equal(message.status, 'error')
  assert.match(message.content, /预算不足/)
  assert.equal(message.meta.budgetPause.code, 'BUDGET_EXCEEDED')
  assert.equal(message.meta.budgetPause.options.length, 3)
  const dump = JSON.stringify(db.prepare('SELECT * FROM usage_records').all())
  assert.equal(dump.includes(secret), false)

  // 选择本地继续：零预算下模拟模型仍可完成，并单独记为 local
  store.pref('agentSettings', JSON.stringify({ provider: 'mock', model: 'mock-research', stream: false }))
  const local = await send({ text: '本地继续' })
  assert.equal(local.message.status, 'done')
  const records = budget.listRecords(db, { projectId: id })
  assert.equal(records.length, 1)
  assert.equal(records[0].billing, 'local')
  assert.equal(records[0].costStatus, 'local')
  assert.equal(records[0].costMicros, 0)
  const summary = budget.summarize(db, { projectId: id })
  assert.equal(summary.local.requests, 1)
  assert.equal(summary.api.requests, 0)
  assert.equal(summary.api.knownCostMicros, 0)
})

test('严格预算下价格未知在请求前暂停；非严格时允许但费用保持未知', async (t) => {
  let calls = 0
  const { db, id, send, latest } = setup(t, async () => {
    calls += 1
    return Response.json(payloadFor({ content: '价格未知也完成' }, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }))
  }, { model: 'no-price' })
  budget.setLimits(db, { scope: 'project', scopeId: id, amountMicros: 10_000_000, strict: true })
  await assert.rejects(send(), (error) => {
    assert.equal(error.code, 'PRICE_UNKNOWN')
    assert.equal(error.paused, true)
    assert.match(error.message, /价格未知/)
    return true
  })
  assert.equal(calls, 0)
  assert.equal(latest().meta.budgetPause.code, 'PRICE_UNKNOWN')
  assert.equal(budget.listRecords(db, { projectId: id }).length, 0)

  budget.setLimits(db, { scope: 'project', scopeId: id, amountMicros: 10_000_000, strict: false })
  const result = await send()
  assert.equal(result.message.status, 'done')
  assert.equal(calls, 1)
  const record = budget.listRecords(db, { projectId: id })[0]
  assert.equal(record.billing, 'api')
  assert.equal(record.usageStatus, 'actual')
  assert.equal(record.costStatus, 'unknown')
  assert.equal(record.costMicros, null)
  assert.equal(record.cost, null)
  const summary = budget.summarize(db, { projectId: id })
  assert.equal(summary.api.unknownCostRequests, 1)
  assert.equal(summary.api.knownCostMicros, 0)
})

test('研究助手每步往返 100+200=300 并逐笔记账，价格版本随请求保留', async (t) => {
  const { store, db, id, send, latest } = setup(t, async (n) => {
    if (n === 1) {
      return Response.json({
        model: 'm',
        ...payloadFor(
          { content: '', tool_calls: [tool('project_overview')] },
          { prompt_tokens: 60, completion_tokens: 40, total_tokens: 100 },
        ),
      })
    }
    return Response.json({
      model: 'm',
      ...payloadFor({ content: '核对完成' }, { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 }),
    })
  })
  addTask(store, id, 'task-1')
  budget.setPrice(db, { provider: 'custom', model: 'm', inputPerMillion: 3, outputPerMillion: 2, version: 'v-agent' })
  budget.setLimits(db, { scope: 'project', scopeId: id, amountMicros: 100_000_000, strict: true })
  const result = await send({ text: '私密请求原文-RAW-778899', taskId: 'task-1' })
  assert.equal(result.message.status, 'done')
  assert.equal(result.message.usage.totalTokens, 300)
  assert.equal(result.message.usage.promptTokens, 180)
  assert.equal(result.message.usage.completionTokens, 120)
  assert.equal(result.message.usage.estimated, false)
  assert.deepEqual(latest().meta.usageSteps.map((step) => step.totalTokens), [100, 200])
  const records = budget.listRecords(db, { projectId: id, taskId: 'task-1' })
  assert.equal(records.length, 2)
  assert.equal(records[0].stage, 'assistant')
  assert.equal(records[0].step, 0)
  assert.equal(records[0].costMicros, 260) // 60*3 + 40*2
  assert.equal(records[1].step, 1)
  assert.equal(records[1].costMicros, 520) // 120*3 + 80*2
  for (const record of records) {
    assert.equal(record.status, 'completed')
    assert.equal(record.usageStatus, 'actual')
    assert.equal(record.costStatus, 'actual')
    assert.equal(record.currency, 'USD')
    assert.equal(record.priceVersion, 'v-agent')
    assert.equal(record.provider, 'custom')
    assert.equal(record.model, 'm')
    assert.equal(record.reportedModel, 'm')
    assert.ok(Number.isFinite(record.durationMs))
  }
  const summary = budget.summarize(db, { projectId: id, taskId: 'task-1' })
  assert.equal(summary.api.totalTokens, 300)
  assert.equal(summary.api.knownCostMicros, 780)
  assert.equal(summary.byStage.assistant.api.costMicros, 780)
  const dump = JSON.stringify(db.prepare('SELECT * FROM usage_records').all())
  assert.equal(dump.includes('私密请求原文-RAW-778899'), false)
  assert.equal(dump.includes('核对完成'), false)
})

test('中途预算不足暂停时保留前序用量、检查点与本地/缩小/等待选项', async (t) => {
  const { store, db, id, send, latest, requests } = setup(t, async (n) => {
    if (n === 1) {
      return Response.json(payloadFor(
        { content: '', tool_calls: [tool('project_overview')] },
        { prompt_tokens: 40, completion_tokens: 60, total_tokens: 100 },
      ))
    }
    return Response.json(payloadFor({ content: '不应到达第二步' }, { prompt_tokens: 60, completion_tokens: 40, total_tokens: 100 }))
  })
  addTask(store, id, 'task-budget')
  budget.setPrice(db, { provider: 'custom', model: 'm', inputPerMillion: 1, outputPerMillion: 1 })
  budget.setLimits(db, { scope: 'task', scopeId: 'task-budget', maxRequests: 1 })
  await assert.rejects(send({ taskId: 'task-budget' }), (error) => {
    assert.equal(error.code, 'REQUEST_LIMIT')
    assert.equal(error.paused, true)
    assert.match(error.message, /请求数/)
    return true
  })
  assert.equal(requests.length, 1)
  const message = latest()
  assert.equal(message.status, 'error')
  assert.match(message.content, /请求数.*上限/)
  assert.equal(message.usage.totalTokens, 100)
  assert.equal(message.meta.budgetPause.code, 'REQUEST_LIMIT')
  assert.deepEqual(message.meta.budgetPause.options.map((item) => item.id), ['local', 'narrow', 'wait'])
  const records = budget.listRecords(db, { projectId: id, taskId: 'task-budget' })
  assert.equal(records.length, 1)
  assert.equal(records[0].status, 'completed')
  assert.equal(records[0].costMicros, 100)
})

test('后续请求失败保留前序用量，失败步骤按未知费用与预留占用入账', async (t) => {
  const { db, id, send, latest } = setup(t, async (n) => {
    if (n === 1) {
      return Response.json(payloadFor(
        { content: '', tool_calls: [tool('project_overview')] },
        { prompt_tokens: 60, completion_tokens: 40, total_tokens: 100 },
      ))
    }
    return new Response('', { status: 429 })
  })
  budget.setPrice(db, { provider: 'custom', model: 'm', inputPerMillion: 1, outputPerMillion: 1 })
  budget.setLimits(db, { scope: 'project', scopeId: id, amountMicros: 100_000_000, strict: true })
  await assert.rejects(send(), /429/)
  assert.equal(latest().status, 'error')
  assert.equal(latest().usage.totalTokens, 100)
  const records = budget.listRecords(db, { projectId: id })
  assert.equal(records.length, 2)
  assert.equal(records[0].status, 'completed')
  assert.equal(records[0].costMicros, 100)
  assert.equal(records[1].status, 'failed')
  assert.equal(records[1].usageStatus, 'unknown')
  assert.equal(records[1].costStatus, 'unknown')
  assert.equal(records[1].costMicros, null)
  assert.equal(records[1].heldMicros, records[1].reservedMicros)
  assert.ok(records[1].heldMicros > 0)
  assert.equal(records[1].errorCode, 'http_429')
  const summary = budget.summarize(db, { projectId: id })
  assert.equal(summary.api.knownCostMicros, 100)
  assert.equal(summary.api.unknownCostRequests, 1)
  assert.equal(summary.api.unknownUsageRequests, 1)
  assert.ok(summary.heldMicros > 100)
})

test('缺 usage 的响应标记为估算而非实测，并按估算计费', async (t) => {
  const { db, id, send } = setup(t, async () => Response.json({
    choices: [{ message: { content: '无用量字段的回复' } }],
  }))
  budget.setPrice(db, { provider: 'custom', model: 'm', inputPerMillion: 2, outputPerMillion: 2 })
  budget.setLimits(db, { scope: 'project', scopeId: id, amountMicros: 100_000_000, strict: true })
  const result = await send()
  assert.equal(result.message.status, 'done')
  assert.equal(result.usage.estimated, true)
  assert.ok(result.usage.promptTokens > 0)
  assert.ok(result.usage.completionTokens > 0)
  assert.equal(result.usage.totalTokens, result.usage.promptTokens + result.usage.completionTokens)
  const record = budget.listRecords(db, { projectId: id })[0]
  assert.equal(record.usageStatus, 'estimated')
  assert.equal(record.costStatus, 'estimated')
  assert.equal(record.costMicros, result.usage.totalTokens * 2)
  const summary = budget.summarize(db, { projectId: id })
  assert.equal(summary.api.estimatedUsageRequests, 1)
  assert.equal(summary.api.estimatedCostMicros, result.usage.totalTokens * 2)
})

test('缓存 token 解析入库且计价不重复累计', async (t) => {
  const { db, id, send } = setup(t, async () => Response.json(payloadFor(
    { content: '缓存命中' },
    { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 60 } },
  )))
  budget.setPrice(db, {
    provider: 'custom', model: 'm', inputPerMillion: 1, outputPerMillion: 2, cacheReadPerMillion: 0.1,
  })
  budget.setLimits(db, { scope: 'project', scopeId: id, amountMicros: 100_000_000, strict: true })
  const result = await send()
  assert.equal(result.message.status, 'done')
  assert.equal(result.usage.cacheReadTokens, 60)
  assert.equal(result.usage.promptTokens, 100)
  assert.equal(result.usage.completionTokens, 20)
  assert.equal(result.usage.totalTokens, 120)
  assert.equal(result.message.usage.cacheReadTokens, 60)
  const record = budget.listRecords(db, { projectId: id })[0]
  assert.equal(record.cacheReadTokens, 60)
  assert.equal(record.costMicros, 86) // 40*1 + 60*0.1 + 20*2
  assert.equal(record.costStatus, 'actual')
  assert.equal(budget.summarize(db, { projectId: id }).api.knownCostMicros, 86)
})

test('流式取消保留已发生估算用量，并以实际估算额而非全额预留占用预算', async (t) => {
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    sockets.add(res.socket)
    res.socket.on('close', () => sockets.delete(res.socket))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '部分输出' } }] }) + '\n\n')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy()
    server.close(resolve)
  }))
  const port = server.address().port
  const controller = new AbortController()
  let calls = 0
  const store = new Store(':memory:')
  t.after(() => store.close())
  const id = store.create('Stream 项目').id
  store.pref('agentSettings', JSON.stringify({
    provider: 'custom', baseUrl: 'http://127.0.0.1:' + port + '/v1', model: 'm', stream: true, maxTokens: 100,
  }))
  budget.setPrice(store.db, { provider: 'custom', model: 'm', inputPerMillion: 1, outputPerMillion: 1, cacheReadPerMillion: 0.1 })
  budget.setLimits(store.db, { scope: 'project', scopeId: id, amountMicros: 100_000_000, strict: true })
  const win = {
    isDestroyed: () => false,
    webContents: { send: (_channel, payload) => { if (payload && payload.type === 'delta') controller.abort() } },
  }
  const result = await agent.handle(
    { op: 'send', id, text: '流式取消测试' },
    { store, apiKey: 'mock', win, signal: controller.signal, fetchImpl: async (url, options) => {
      calls += 1
      return fetch(url, { ...options, signal: controller.signal })
    } },
  )
  assert.equal(result.cancelled, true)
  assert.equal(calls, 1)
  const latest = getSession(store.db, id, listSessions(store.db, id)[0].id).messages.at(-1)
  assert.equal(latest.status, 'cancelled')
  const record = budget.listRecords(store.db, { projectId: id })[0]
  assert.equal(record.status, 'cancelled')
  assert.equal(record.usageStatus, 'estimated')
  assert.equal(record.costStatus, 'estimated')
  assert.ok(record.promptTokens > 0)
  assert.ok(record.completionTokens > 0)
  assert.ok(record.costMicros > 0)
  assert.equal(record.heldMicros, record.costMicros)
  assert.ok(record.heldMicros < record.reservedMicros)
  const dump = JSON.stringify(store.db.prepare('SELECT * FROM usage_records').all())
  assert.equal(dump.includes('部分输出'), false)
})

test('复核单独计费并计入同一任务预算；最大步数上限接入模型循环', async (t) => {
  const { store, db, id, send } = setup(t, async () => Response.json(payloadFor(
    { content: '助手完成' }, { prompt_tokens: 40, completion_tokens: 60, total_tokens: 100 },
  )))
  addTask(store, id, 'task-review')
  budget.setPrice(db, { provider: 'custom', model: 'm', inputPerMillion: 1, outputPerMillion: 1 })
  await send({ taskId: 'task-review' })
  const assistantRecords = budget.listRecords(db, { taskId: 'task-review' })
  assert.equal(assistantRecords.length, 1)
  assert.equal(assistantRecords[0].costMicros, 100)
  assert.equal(assistantRecords[0].stage, 'assistant')

  // 助手结算后再收紧任务预算：复核预留 500 刚好可用，结算 150 后第二次复核被拦
  budget.setLimits(db, { scope: 'task', scopeId: 'task-review', amountMicros: 600, strict: true })
  const review = await budget.meter(db, {
    taskId: 'task-review', requestId: 'review-1', stage: 'review',
    provider: 'custom', model: 'm', messages: [{ role: 'user', content: '独立复核' }], maxOutputTokens: 10,
  }, async () => ({ usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, estimated: false }, reportedModel: 'm' }))
  assert.equal(review.usage.totalTokens, 150)
  const record = budget.listRecords(db, { requestId: 'review-1' })[0]
  assert.equal(record.stage, 'review')
  assert.equal(record.costMicros, 150)
  assert.notEqual(record.requestId, assistantRecords[0].requestId)
  const summary = budget.summarize(db, { taskId: 'task-review' })
  assert.equal(summary.byStage.assistant.api.costMicros, 100)
  assert.equal(summary.byStage.review.api.costMicros, 150)
  assert.equal(summary.api.knownCostMicros, 250)
  await assert.rejects(budget.meter(db, {
    taskId: 'task-review', requestId: 'review-2', stage: 'review',
    provider: 'custom', model: 'm', upperBoundMicros: 400,
  }, async () => ({ usage: { promptTokens: 1, completionTokens: 0, estimated: false } })), (error) => error.code === 'BUDGET_EXCEEDED')
  assert.equal(budget.listRecords(db, { requestId: 'review-2' }).length, 0)

  // 最大步数 = 1：工具调用后即为上限，不再发起第二步
  let calls = 0
  const limited = setup(t, async () => {
    calls += 1
    return Response.json(payloadFor(
      { content: '', tool_calls: [tool('project_overview')] },
      { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
    ))
  })
  budget.setPrice(limited.db, { provider: 'custom', model: 'm', inputPerMillion: 1, outputPerMillion: 1 })
  budget.setLimits(limited.db, { scope: 'project', scopeId: limited.id, maxSteps: 1 })
  const stepResult = await limited.send()
  assert.equal(stepResult.message.status, 'error')
  assert.match(stepResult.message.content, /上限/)
  assert.equal(calls, 1)
  assert.equal(budget.listRecords(limited.db, { projectId: limited.id }).length, 1)

  // 最大步数 = 0：请求前暂停，不触网
  let zeroCalls = 0
  const zero = setup(t, async () => {
    zeroCalls += 1
    return Response.json(payloadFor({ content: 'x' }, { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }))
  })
  budget.setPrice(zero.db, { provider: 'custom', model: 'm', inputPerMillion: 1, outputPerMillion: 1 })
  budget.setLimits(zero.db, { scope: 'project', scopeId: zero.id, maxSteps: 0 })
  await assert.rejects(zero.send(), (error) => error.code === 'STEP_LIMIT' && error.paused === true)
  assert.equal(zeroCalls, 0)
  assert.equal(budget.listRecords(zero.db, { projectId: zero.id }).length, 0)
})

test('连接测试也按独立阶段计量，不保存提示词或回复原文', async (t) => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const id = store.create('连接项目').id
  budget.setPrice(store.db, { provider: 'custom', model: 'm', inputPerMillion: 1, outputPerMillion: 2 })
  budget.setLimits(store.db, { scope: 'project', scopeId: id, amountMicros: 10_000_000, strict: true })
  const result = await agent.handle({
    op: 'testConnection', id,
    settings: { provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1', model: 'm', stream: false },
  }, {
    store,
    apiKey: 'test-key',
    fetchImpl: async () => Response.json(payloadFor({ content: '连接成功' }, { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 })),
  })
  assert.equal(result.ok, true)
  const record = budget.listRecords(store.db, { projectId: id })[0]
  assert.equal(record.stage, 'connection-test')
  assert.equal(record.status, 'completed')
  assert.equal(record.costMicros, 9) // 5*1 + 2*2
  assert.equal(record.usageStatus, 'actual')
})
