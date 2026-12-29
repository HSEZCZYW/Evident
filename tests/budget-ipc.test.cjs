const test = require('node:test')
const assert = require('node:assert/strict')
const { Store } = require('../desktop/store.cjs')
const budgetIpc = require('../desktop/budget-ipc.cjs')
const budget = require('../desktop/usage-budget.cjs')

function setup(t) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const project = store.create('预算界面项目')
  return { store, project }
}

test('budget-ipc 快照可编辑限额与价格，空金额不误存为零预算', (t) => {
  const { store, project } = setup(t)
  const initial = budgetIpc.handle({ op: 'state', projectId: project.id }, { store })
  assert.equal(initial.projectId, project.id)
  assert.equal(initial.summary.records, 0)
  assert.deepEqual(initial.options.map((item) => item.id), ['local', 'narrow', 'wait'])
  assert.equal(initial.limits.length, 0)
  assert.equal(initial.prices.length, 0)

  let saved = budgetIpc.handle({
    op: 'savePrice', projectId: project.id,
    provider: 'deepseek', model: 'deepseek-flash', inputPerMillion: '2', outputPerMillion: '4',
    cacheReadPerMillion: '', cacheWritePerMillion: '', version: 'p1',
  }, { store })
  assert.equal(saved.price.inputPerMillion, 2)
  assert.equal(saved.price.cacheReadPerMillion, null)
  assert.equal(saved.price.version, 'p1')

  saved = budgetIpc.handle({
    op: 'saveLimit', projectId: project.id,
    scope: 'project', scopeId: project.id, period: 'month', currency: 'USD',
    amount: '', strict: true, maxRequests: '5', maxSteps: '', maxRetries: '',
  }, { store })
  assert.equal(saved.limit.amountMicros, null, '空金额应表示不限金额，而不是零预算')
  assert.equal(saved.limit.maxRequests, 5)
  assert.equal(saved.state.limits.length, 1)
  assert.equal(saved.state.limits[0].status.amountMicros, null)

  saved = budgetIpc.handle({
    op: 'saveLimit', projectId: project.id,
    scope: 'project', scopeId: project.id, period: 'cycle', currency: 'USD',
    amount: '1.5', strict: true, maxRequests: null, maxSteps: '4', maxRetries: '1',
  }, { store })
  assert.equal(saved.limit.amountMicros, 1_500_000)
  const status = saved.state.limits.find((row) => row.period === 'cycle').status
  assert.equal(status.remainingMicros, 1_500_000)
  assert.equal(status.exhausted, false)

  const price = saved.state.prices[0]
  assert.equal(price.provider, 'deepseek')
  saved = budgetIpc.handle({ op: 'removePrice', projectId: project.id, provider: price.provider, model: price.model }, { store })
  assert.equal(saved.removed, true)
  assert.equal(saved.state.prices.length, 0)
  saved = budgetIpc.handle({ op: 'removeLimit', projectId: project.id, scope: 'project', scopeId: project.id, period: 'month' }, { store })
  assert.equal(saved.removed, true)
  assert.equal(saved.state.limits.length, 1)
  assert.throws(() => budgetIpc.handle({ op: 'unknown' }, { store }), /未知用量预算操作/)
  assert.throws(() => budgetIpc.handle({ op: 'state' }, {}), /数据库不可用/)
})

test('budget-ipc 计量辅助调用：实际用量、缺 usage 估算、零预算与未知价格请求前暂停', async (t) => {
  const { store, project } = setup(t)
  budgetIpc.handle({
    op: 'savePrice', projectId: project.id,
    provider: 'deepseek', model: 'deepseek-flash', inputPerMillion: 2, outputPerMillion: 4, version: 'v1',
  }, { store })
  budgetIpc.handle({
    op: 'saveLimit', projectId: project.id,
    scope: 'project', scopeId: project.id, period: 'cycle', amount: '1', strict: true,
  }, { store })

  const messages = [{ role: 'user', content: '分析结果' }]
  const meta = {
    projectId: project.id, taskId: 'task-1', stage: 'analysis', provider: 'deepseek', model: 'deepseek-flash',
    messages, promptTokensUpperBound: 100, maxOutputTokens: 100,
  }
  const payload = await budgetIpc.metered(store.db, meta, async () => ({
    model: 'deepseek-flash',
    usage: { prompt_tokens: 60, completion_tokens: 40, total_tokens: 100 },
    choices: [{ message: { content: '完成' } }],
  }), { answerOf: (json) => json.choices[0].message.content })
  assert.equal(payload.choices[0].message.content, '完成')
  let records = budgetIpc.handle({ op: 'state', projectId: project.id }, { store }).records
  assert.equal(records.length, 1)
  assert.equal(records[0].stage, 'analysis')
  assert.equal(records[0].requestId, records[0].id.split('#')[0])
  assert.equal(records[0].reportedModel, 'deepseek-flash')
  assert.equal(records[0].usageStatus, 'actual')
  assert.equal(records[0].costStatus, 'actual')
  assert.equal(records[0].costMicros, 280)
  assert.equal(records[0].totalTokens, 100)

  // 缺 usage 的响应标记为估算，并按估算计费而不是未知或零
  await budgetIpc.metered(store.db, { ...meta, requestId: 'missing-usage', stage: 'plot' }, async () => ({
    model: 'deepseek-flash',
    choices: [{ message: { content: '无用量字段' } }],
  }))
  records = budgetIpc.handle({ op: 'state', projectId: project.id }, { store }).records
  const estimated = records.find((row) => row.requestId === 'missing-usage')
  assert.equal(estimated.usageStatus, 'estimated')
  assert.equal(estimated.costStatus, 'estimated')
  assert.equal(estimated.costMicros, estimated.promptTokens * 2 + estimated.completionTokens * 4)
  assert.ok(estimated.costMicros > 0)
  assert.equal(estimated.stage, 'plot')

  // 严格零预算：请求前暂停且不执行工作、不落账
  budgetIpc.handle({
    op: 'saveLimit', projectId: project.id,
    scope: 'project', scopeId: project.id, period: 'cycle', amount: '0', strict: true,
  }, { store })
  let calls = 0
  await assert.rejects(budgetIpc.metered(store.db, { ...meta, requestId: 'zero' }, async () => {
    calls += 1
    return {}
  }), (error) => {
    assert.equal(error.code, 'BUDGET_EXCEEDED')
    assert.equal(error.paused, true)
    assert.deepEqual(error.options.map((item) => item.id), ['local', 'narrow', 'wait'])
    return true
  })
  assert.equal(calls, 0)
  assert.equal(budgetIpc.handle({ op: 'state', projectId: project.id }, { store }).records.length, 2)

  // 严格预算下价格未知也请求前暂停
  budgetIpc.handle({ op: 'removePrice', projectId: project.id, provider: 'deepseek', model: 'deepseek-flash' }, { store })
  budgetIpc.handle({
    op: 'saveLimit', projectId: project.id,
    scope: 'project', scopeId: project.id, period: 'cycle', amount: '1', strict: true,
  }, { store })
  await assert.rejects(budgetIpc.metered(store.db, { ...meta, requestId: 'no-price' }, async () => {
    calls += 1
    return {}
  }), (error) => {
    assert.equal(error.code, 'PRICE_UNKNOWN')
    return true
  })
  assert.equal(calls, 0)
})

test('budget-ipc 失败保留预留占用且费用未知，reconcile 对账中断记录', async (t) => {
  const { store, project } = setup(t)
  budgetIpc.handle({
    op: 'savePrice', projectId: project.id,
    provider: 'deepseek', model: 'deepseek-flash', inputPerMillion: 2, outputPerMillion: 4,
  }, { store })
  budgetIpc.handle({
    op: 'saveLimit', projectId: project.id,
    scope: 'project', scopeId: project.id, period: 'cycle', amount: '1', strict: true,
  }, { store })
  const messages = [{ role: 'user', content: '失败调用' }]
  await assert.rejects(budgetIpc.metered(store.db, {
    projectId: project.id, stage: 'analysis', provider: 'deepseek', model: 'deepseek-flash',
    messages, promptTokensUpperBound: 100, maxOutputTokens: 100,
  }, async () => {
    throw Error('本地模拟网络失败')
  }), /本地模拟网络失败/)
  const state = budgetIpc.handle({ op: 'state', projectId: project.id }, { store })
  assert.equal(state.records.length, 1)
  assert.equal(state.records[0].status, 'failed')
  assert.equal(state.records[0].usageStatus, 'unknown')
  assert.equal(state.records[0].costMicros, null)
  assert.equal(state.records[0].cost, null)
  assert.ok(state.records[0].heldMicros > 0)
  assert.equal(state.summary.api.unknownCostRequests, 1)
  assert.equal(state.summary.api.knownCostMicros, 0)

  const reservation = budget.reserve(store.db, {
    requestId: 'restart', step: 0, projectId: project.id, stage: 'assistant',
    provider: 'deepseek', model: 'deepseek-flash', upperBoundMicros: 50,
  })
  assert.equal(reservation.status, 'reserved')
  const result = budgetIpc.reconcile(store.db, { staleAfterMs: 0, now: Date.now() + 3600_000 })
  assert.equal(result.count, 1)
  assert.equal(result.interrupted[0].status, 'interrupted')
  assert.equal(result.interrupted[0].costMicros, null)
})
