const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const budget = require('../desktop/usage-budget.cjs')

function memoryDb() {
  const db = new DatabaseSync(':memory:')
  budget.attach(db)
  budget.attach(db)
  return db
}

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-usage-'))
  return { dir, file: path.join(dir, 'usage.sqlite') }
}

function price(db, input = 1, output = 1, extra = {}) {
  return budget.setPrice(db, { provider: 'custom', model: 'm', inputPerMillion: input, outputPerMillion: output, ...extra })
}

function limits(db, overrides = {}) {
  return budget.setLimits(db, { scope: 'project', scopeId: 'p1', amountMicros: 1_000_000, ...overrides })
}

function reserve(db, overrides = {}) {
  return budget.reserve(db, {
    requestId: 'req-1', step: 0, projectId: 'p1', stage: 'assistant',
    provider: 'custom', model: 'm', upperBoundMicros: 100, ...overrides,
  })
}

test('价格与限额可编辑，价格带版本且迁移可重复', () => {
  const db = memoryDb()
  const saved = price(db, 2, 4, { cacheReadPerMillion: 0.5, cacheWritePerMillion: 1, version: 'p1' })
  assert.equal(saved.inputPerMillion, 2)
  assert.equal(saved.outputPerMillion, 4)
  assert.equal(saved.cacheReadPerMillion, 0.5)
  assert.equal(saved.version, 'p1')
  assert.equal(budget.getPrice(db, { provider: 'custom', model: 'm' }).version, 'p1')
  assert.equal(budget.getPrice(db, { provider: 'custom', model: 'missing' }), null)
  price(db, 3, 5, { version: 'p2' })
  assert.equal(budget.listPrices(db).length, 1)
  assert.equal(budget.getPrice(db, { provider: 'custom', model: 'm' }).version, 'p2')
  assert.equal(budget.removePrice(db, { provider: 'custom', model: 'm' }).removed, true)

  const limit = budget.setLimits(db, {
    scope: 'project', scopeId: 'p1', period: 'month', amount: 1.5, strict: true,
    maxRequests: 10, maxSteps: 4, maxRetries: 1,
  })
  assert.equal(limit.amountMicros, 1_500_000)
  assert.equal(limit.maxRequests, 10)
  assert.equal(limit.maxSteps, 4)
  assert.equal(limit.maxRetries, 1)
  assert.equal(budget.getLimit(db, { scope: 'project', scopeId: 'p1', period: 'month' }).amount, 1.5)
  assert.equal(budget.listLimits(db).length, 1)
  assert.equal(budget.removeLimits(db, { scope: 'project', scopeId: 'p1', period: 'month' }).removed, true)
  assert.equal(budget.listLimits(db).length, 0)
  assert.throws(() => budget.setLimits(db, { scope: 'bad' }), /预算范围无效/)
  assert.throws(() => budget.setLimits(db, { scope: 'project', amount: -1 }), /预算金额无效/)
  assert.throws(() => budget.setPrice(db, { provider: 'custom', model: 'm', inputPerMillion: null, outputPerMillion: 1 }), /输入价格无效/)
  db.close()
})

test('缓存计价不重复累计，无法确定费用时返回未知而不是零', () => {
  const cached = budget.quoteCost(
    { promptTokens: 100, completionTokens: 20, cacheReadTokens: 60, estimated: false },
    { inputPerMillion: 1, outputPerMillion: 2, cacheReadPerMillion: 0.1, cacheWritePerMillion: null },
  )
  assert.equal(cached, 86) // 40*1 + 60*0.1 + 20*2
  assert.equal(budget.quoteCost(
    { promptTokens: 100, completionTokens: 0, cacheReadTokens: 120, estimated: false },
    { inputPerMillion: 1, outputPerMillion: 1, cacheReadPerMillion: 0.1 },
  ), null)
  assert.equal(budget.quoteCost(
    { promptTokens: 100, completionTokens: 0, cacheReadTokens: 40, estimated: false },
    { inputPerMillion: 1, outputPerMillion: 1, cacheReadPerMillion: null },
  ), null)
  assert.equal(budget.quoteCost(
    { totalTokens: 100, estimated: false },
    { inputPerMillion: 1, outputPerMillion: 1, cacheReadPerMillion: null, cacheWritePerMillion: null },
  ), null)
  assert.equal(budget.quoteCost(
    { totalTokens: 100, estimated: false },
    { inputPerMillion: 1, outputPerMillion: 1, cacheReadPerMillion: 1, cacheWritePerMillion: 1 },
  ), 100)
  assert.equal(budget.quoteCost(
    { totalTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, estimated: false },
    { inputPerMillion: 1, outputPerMillion: 1, cacheReadPerMillion: null },
  ), 100)
  assert.equal(budget.quoteCost(
    { totalTokens: 100, estimated: false },
    { inputPerMillion: 1, outputPerMillion: 2, cacheReadPerMillion: null },
  ), null)
  assert.equal(budget.quoteCost(
    { promptTokens: 10, estimated: false },
    { inputPerMillion: 1, outputPerMillion: 1 },
  ), null)
  assert.equal(budget.quoteCost(null, { inputPerMillion: 1, outputPerMillion: 1 }), null)
})

test('预留后按实际对账，100+200=300，价格版本随请求快照保留', () => {
  const db = memoryDb()
  price(db, 2, 4, { version: 'p1' })
  limits(db, { amountMicros: 10_000 })
  const first = reserve(db, { requestId: 'turn', step: 0 })
  assert.equal(first.status, 'reserved')
  assert.equal(first.reservedMicros, 100)
  assert.equal(first.heldMicros, 100)
  assert.equal(first.priceVersion, 'p1')
  assert.equal(first.pricing.version, 'p1')
  const settled = budget.settle(db, first.id, {
    usage: { promptTokens: 100, completionTokens: 50, estimated: false },
    reportedModel: 'm',
    durationMs: 123,
  })
  assert.equal(settled.status, 'completed')
  assert.equal(settled.usageStatus, 'actual')
  assert.equal(settled.costMicros, 400) // 100*2 + 50*4
  assert.equal(settled.costStatus, 'actual')
  assert.equal(settled.heldMicros, 400)
  assert.equal(settled.durationMs, 123)
  // 幂等：重复对账不会重复计费
  const again = budget.settle(db, first.id, { usage: { promptTokens: 9999, completionTokens: 9999, estimated: false } })
  assert.equal(again.costMicros, 400)

  // 第二、三步：100 + 200 = 300 tokens
  price(db, 1, 1, { version: 'p2' })
  limits(db, { scope: 'project', scopeId: 'p2', amountMicros: 10_000 })
  const s1 = reserve(db, { projectId: 'p2', requestId: 'sum', step: 0 })
  const s2 = reserve(db, { projectId: 'p2', requestId: 'sum', step: 1 })
  budget.settle(db, s1.id, { usage: { promptTokens: 60, completionTokens: 40, estimated: false } })
  budget.settle(db, s2.id, { usage: { promptTokens: 120, completionTokens: 80, estimated: false } })
  const summary = budget.summarize(db, { projectId: 'p2' })
  assert.equal(summary.api.totalTokens, 300)
  assert.equal(summary.api.promptTokens, 180)
  assert.equal(summary.api.completionTokens, 120)
  assert.equal(summary.api.knownCostMicros, 300)
  assert.equal(summary.api.knownCost, 0.0003)
  const records = budget.listRecords(db, { projectId: 'p2' })
  assert.equal(records[0].priceVersion, 'p2')
  // p1 记录保留原价版本与金额
  const p1Record = budget.listRecords(db, { projectId: 'p1' })[0]
  assert.equal(p1Record.priceVersion, 'p1')
  assert.equal(p1Record.costMicros, 400)
  db.close()
})

test('缺 usage 标估算，失败无 usage 保留预留占用且费用为未知而非零', () => {
  const db = memoryDb()
  price(db, 1, 1)
  limits(db, { amountMicros: 10_000 })
  const estimated = reserve(db, { requestId: 'est', step: 0 })
  const est = budget.settle(db, estimated.id, {
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, estimated: true },
  })
  assert.equal(est.usageStatus, 'estimated')
  assert.equal(est.costStatus, 'estimated')
  assert.equal(est.costMicros, 15)

  const failed = reserve(db, { requestId: 'failed', step: 0, upperBoundMicros: 700 })
  const unknown = budget.settle(db, failed.id, { status: 'failed', errorCode: 'http_429', usage: null })
  assert.equal(unknown.status, 'failed')
  assert.equal(unknown.usageStatus, 'unknown')
  assert.equal(unknown.costStatus, 'unknown')
  assert.equal(unknown.costMicros, null)
  assert.equal(unknown.cost, null)
  assert.equal(unknown.promptTokens, null)
  assert.equal(unknown.heldMicros, 700)
  assert.equal(unknown.errorCode, 'http_429')

  // 只返回 prompt 无法计价：用量字段如实保存，但费用未知。
  price(db, 1, 2)
  const partial = reserve(db, { requestId: 'partial', step: 0 })
  const partialSettled = budget.settle(db, partial.id, { usage: { promptTokens: 10, estimated: false } })
  assert.equal(partialSettled.usageStatus, 'actual')
  assert.equal(partialSettled.promptTokens, 10)
  assert.equal(partialSettled.completionTokens, null)
  assert.equal(partialSettled.costStatus, 'unknown')
  assert.equal(partialSettled.costMicros, null)
  assert.equal(partialSettled.heldMicros, 100)

  const summary = budget.summarize(db, { projectId: 'p1' })
  assert.equal(summary.api.unknownUsageRequests, 1)
  assert.equal(summary.api.estimatedUsageRequests, 1)
  assert.equal(summary.api.unknownCostRequests, 2)
  assert.equal(summary.api.estimatedCostMicros, 15)
  assert.equal(summary.api.knownCostMicros, 15)
  assert.equal(summary.heldMicros, 15 + 700 + 100)
  db.close()
})

test('零预算零付费请求，严格预算下价格或上界未知暂停，本地/订阅不受金额门槛阻断', () => {
  const db = memoryDb()
  price(db, 1, 1)
  limits(db, { scope: 'project', scopeId: 'zero', amountMicros: 0, strict: true })
  assert.throws(() => reserve(db, { projectId: 'zero', requestId: 'z1' }), (error) => {
    assert.equal(error.name, 'BudgetError')
    assert.equal(error.code, 'BUDGET_EXCEEDED')
    assert.deepEqual(error.options.map((item) => item.id), ['local', 'narrow', 'wait'])
    assert.match(error.message, /预算不足/)
    return true
  })
  assert.equal(budget.listRecords(db, { projectId: 'zero' }).length, 0)

  // 本地模型可在零预算下继续
  const local = budget.reserve(db, {
    projectId: 'zero', requestId: 'z-local', provider: 'mock', model: 'mock-research', upperBoundMicros: 999,
  })
  assert.equal(local.billing, 'local')
  const localDone = budget.settle(db, local.id, { usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20, estimated: false } })
  assert.equal(localDone.costStatus, 'local')
  assert.equal(localDone.costMicros, 0)
  assert.equal(localDone.heldMicros, 0)

  // 订阅模式不要求价格，也不从订阅 token 推算付费额度
  limits(db, { scope: 'task', scopeId: 'sub-task', amountMicros: 0, strict: true })
  const sub = budget.reserve(db, {
    projectId: 'zero', taskId: 'sub-task', requestId: 'z-sub', provider: 'custom', model: 'unknown-model',
    billing: 'subscription', upperBoundMicros: 500,
  })
  assert.equal(sub.billing, 'subscription')
  const subDone = budget.settle(db, sub.id, { usage: { promptTokens: 300, completionTokens: 200, totalTokens: 500, estimated: false } })
  assert.equal(subDone.costStatus, 'subscription')
  assert.equal(subDone.costMicros, null)
  assert.equal(subDone.heldMicros, 0)
  const subSummary = budget.summarize(db, { projectId: 'zero' })
  assert.equal(subSummary.subscription.requests, 1)
  assert.equal(subSummary.subscription.totalTokens, 500)
  assert.equal(subSummary.api.knownCostMicros, 0)
  assert.equal(subSummary.local.requests, 1)

  // 严格预算下价格未知暂停，且不产生记录
  limits(db, { scope: 'project', scopeId: 'strict-unknown', amountMicros: 1_000_000, strict: true })
  assert.throws(() => reserve(db, {
    projectId: 'strict-unknown', requestId: 'u1', model: 'no-price',
  }), (error) => error.code === 'PRICE_UNKNOWN' && /价格未知/.test(error.message))
  assert.equal(budget.listRecords(db, { projectId: 'strict-unknown' }).length, 0)

  // 非严格预算允许价格未知，但费用保持未知
  limits(db, { scope: 'project', scopeId: 'loose', amountMicros: 1_000_000, strict: false })
  const loose = reserve(db, { projectId: 'loose', requestId: 'l1', model: 'no-price' })
  const looseDone = budget.settle(db, loose.id, { usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, estimated: false } })
  assert.equal(looseDone.costMicros, null)
  assert.equal(looseDone.costStatus, 'unknown')
  assert.equal(looseDone.heldMicros, 0)

  // 严格预算下上界未知暂停
  limits(db, { scope: 'project', scopeId: 'nobound', amountMicros: 1_000_000, strict: true })
  assert.throws(() => budget.reserve(db, {
    projectId: 'nobound', requestId: 'b1', provider: 'custom', model: 'm',
  }), (error) => error.code === 'UPPER_BOUND_UNKNOWN' && /上界未知/.test(error.message))
  const bounded = budget.reserve(db, {
    projectId: 'nobound', requestId: 'b2', provider: 'custom', model: 'm', upperBoundMicros: 50,
  })
  assert.equal(bounded.reservedMicros, 50)

  // 只限制请求数、不限制金额时，价格未知不阻断
  budget.setLimits(db, { scope: 'project', scopeId: 'countonly', maxRequests: 5 })
  const countOnly = reserve(db, { projectId: 'countonly', requestId: 'c1', model: 'no-price' })
  assert.equal(countOnly.billing, 'api')
  assert.equal(countOnly.reservedMicros, 0)
  db.close()
})

test('并发争抢不超卖：两个连接共享预算，释放后可继续预留', async (t) => {
  const { dir, file } = tempFile()
  const db1 = new DatabaseSync(file)
  const db2 = new DatabaseSync(file)
  t.after(() => db1.close())
  t.after(() => db2.close())
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  db1.exec('PRAGMA busy_timeout=5000')
  db2.exec('PRAGMA busy_timeout=5000')
  budget.attach(db1)
  budget.attach(db2)
  price(db1, 1, 1)
  budget.setLimits(db1, { scope: 'project', scopeId: 'race', amountMicros: 1000, strict: true })

  const meta = (requestId) => ({
    requestId, projectId: 'race', provider: 'custom', model: 'm', upperBoundMicros: 600,
  })
  const results = await Promise.allSettled([
    Promise.resolve().then(() => budget.reserve(db1, meta('a'))),
    Promise.resolve().then(() => budget.reserve(db2, meta('b'))),
  ])
  const fulfilled = results.filter((item) => item.status === 'fulfilled')
  const rejected = results.filter((item) => item.status === 'rejected')
  assert.equal(fulfilled.length, 1)
  assert.equal(rejected.length, 1)
  assert.equal(rejected[0].reason.code, 'BUDGET_EXCEEDED')
  const winner = fulfilled[0].value
  assert.equal(budget.listRecords(db2, { projectId: 'race' }).length, 1)

  // 按实际较小金额结算后释放差额，另一连接可成功预留
  budget.settle(db1, winner.id, { usage: { promptTokens: 400, completionTokens: 0, estimated: false } })
  const second = budget.reserve(db2, { ...meta('c'), upperBoundMicros: 600 })
  assert.equal(second.heldMicros, 600)
  const status = budget.budgetStatus(db2, { projectId: 'race' })[0]
  assert.equal(status.usedMicros, 1000)
  assert.equal(status.spentMicros, 400)
  assert.equal(status.pendingMicros, 600)
  assert.equal(status.remainingMicros, 0)
  assert.equal(status.exhausted, true)
  assert.throws(() => budget.reserve(db1, { ...meta('d'), upperBoundMicros: 1 }), (error) => error.code === 'BUDGET_EXCEEDED')
})

test('请求数、最大步数、重试上限与项目周期预算分别生效', () => {
  const db = memoryDb()
  price(db, 1, 1)
  // 单次请求最大步数
  budget.setLimits(db, { scope: 'request', scopeId: 'steps', maxSteps: 1 })
  const step0 = reserve(db, { requestId: 'steps', step: 0, upperBoundMicros: 0 })
  budget.settle(db, step0.id, { usage: { promptTokens: 1, completionTokens: 0, estimated: false } })
  assert.throws(() => reserve(db, { requestId: 'steps', step: 1, upperBoundMicros: 0 }),
    (error) => error.code === 'STEP_LIMIT' && /最大步数/.test(error.message))
  assert.equal(budget.maxStepsFor(db, { requestId: 'steps' }), 1)

  // 任务请求数上限
  budget.setLimits(db, { scope: 'task', scopeId: 'task-req', maxRequests: 1 })
  const reqA = reserve(db, { taskId: 'task-req', requestId: 'ta', upperBoundMicros: 0 })
  budget.settle(db, reqA.id, { usage: { promptTokens: 1, completionTokens: 0, estimated: false } })
  assert.throws(() => reserve(db, { taskId: 'task-req', requestId: 'tb', upperBoundMicros: 0 }),
    (error) => error.code === 'REQUEST_LIMIT')

  // 重试上限：首次重试允许，第二次重试被拒；普通请求不受影响
  budget.setLimits(db, { scope: 'task', scopeId: 'task-retry', maxRetries: 1 })
  const plain = reserve(db, { taskId: 'task-retry', requestId: 'plain', upperBoundMicros: 0 })
  budget.settle(db, plain.id, { usage: { promptTokens: 1, completionTokens: 0, estimated: false } })
  const retry1 = reserve(db, { taskId: 'task-retry', requestId: 'r1', retry: true, upperBoundMicros: 0 })
  budget.settle(db, retry1.id, { usage: { promptTokens: 1, completionTokens: 0, estimated: false } })
  assert.throws(() => reserve(db, { taskId: 'task-retry', requestId: 'r2', retry: true, upperBoundMicros: 0 }),
    (error) => error.code === 'RETRY_LIMIT' && /重试/.test(error.message))

  // 项目周期：日/月/周期分别统计
  const project = 'periodic'
  budget.setLimits(db, { scope: 'project', scopeId: project, period: 'day', amountMicros: 500, strict: true })
  budget.setLimits(db, { scope: 'project', scopeId: project, period: 'month', amountMicros: 1000, strict: true })
  budget.setLimits(db, { scope: 'project', scopeId: project, period: 'cycle', amountMicros: 2000, strict: true })
  const day1 = reserve(db, {
    projectId: project, requestId: 'd1', upperBoundMicros: 300, now: '2026-01-15T10:00:00.000Z',
  })
  budget.settle(db, day1.id, {
    usage: { promptTokens: 200, completionTokens: 100, estimated: false }, now: '2026-01-15T10:00:01.000Z',
  })
  // 第二天不受日限额已用影响，但月/周期仍累计
  const day2a = reserve(db, {
    projectId: project, requestId: 'd2a', upperBoundMicros: 300, now: '2026-01-16T10:00:00.000Z',
  })
  assert.equal(day2a.reservedMicros, 300)
  // 同一天再预留 300 超过日限额 500（已用 300 + 300 > 500）
  assert.throws(() => reserve(db, {
    projectId: project, requestId: 'd2b', upperBoundMicros: 300, now: '2026-01-16T10:00:01.000Z',
  }), (error) => error.code === 'BUDGET_EXCEEDED' && error.details.period === 'day')

  const status = budget.budgetStatus(db, { projectId: project, now: '2026-01-16T12:00:00.000Z' })
  const byPeriod = Object.fromEntries(status.map((row) => [row.period, row]))
  assert.equal(byPeriod.day.usedMicros, 300) // 1 月 16 日预留中的 300
  assert.equal(byPeriod.month.usedMicros, 600) // 1 月 15 日已结算 300 + 16 日预留 300
  assert.equal(byPeriod.cycle.usedMicros, 600)
  assert.equal(byPeriod.cycle.remainingMicros, 1400)
  db.close()
})

test('重启对账把失联预留标为 interrupted，保留预留占用且可再次按实际结算', () => {
  const db = memoryDb()
  price(db, 1, 1)
  limits(db, { amountMicros: 10_000 })
  const live = reserve(db, { requestId: 'restart-1', upperBoundMicros: 700 })
  assert.equal(budget.reconcile(db, { staleAfterMs: 60_000 }).count, 0)
  // 模拟进程崩溃后重启：原进程号不再存活
  db.prepare('UPDATE usage_records SET pid=? WHERE id=?').run(999999, live.id)
  const result = budget.reconcile(db, { staleAfterMs: 60_000 })
  assert.equal(result.count, 1)
  const interrupted = result.interrupted[0]
  assert.equal(interrupted.status, 'interrupted')
  assert.equal(interrupted.usageStatus, 'unknown')
  assert.equal(interrupted.costStatus, 'unknown')
  assert.equal(interrupted.costMicros, null)
  assert.equal(interrupted.heldMicros, 700)
  assert.equal(interrupted.errorCode, 'interrupted')
  assert.equal(budget.summarize(db, { projectId: 'p1' }).api.unknownCostRequests, 1)
  assert.equal(budget.budgetStatus(db, { projectId: 'p1' })[0].usedMicros, 700)

  // 重启后拿到实际用量，可再次对账，只计一次
  const settled = budget.settle(db, live.id, { status: 'failed', usage: { promptTokens: 100, completionTokens: 20, estimated: false } })
  assert.equal(settled.status, 'failed')
  assert.equal(settled.costMicros, 120)
  assert.equal(settled.heldMicros, 120)
  assert.equal(settled.usageStatus, 'actual')
  assert.equal(budget.settle(db, live.id, { usage: null }).costMicros, 120)

  // 仍在运行且超过租约阈值的记录也会被对账中断
  const stale = reserve(db, { requestId: 'restart-2', step: 1, upperBoundMicros: 50 })
  const future = Date.now() + 2 * 60 * 60 * 1000
  const staleResult = budget.reconcile(db, { staleAfterMs: 60_000, now: future })
  assert.equal(staleResult.count, 1)
  assert.equal(staleResult.interrupted[0].id, stale.id)
  db.close()
})

test('复核单独计费、订阅与 GPU 分开汇总，计量包装器成功与失败都落账', async () => {
  const db = memoryDb()
  price(db, 1, 1)
  limits(db, { scope: 'task', scopeId: 't-review', amountMicros: 1_000_000 })
  const assistant = reserve(db, {
    taskId: 't-review', requestId: 'turn-a', stage: 'assistant', upperBoundMicros: 100,
  })
  budget.settle(db, assistant.id, { usage: { promptTokens: 60, completionTokens: 40, estimated: false } })
  const review = reserve(db, {
    taskId: 't-review', requestId: 'review-1', stage: 'review', upperBoundMicros: 300,
  })
  budget.settle(db, review.id, { usage: { promptTokens: 150, completionTokens: 100, estimated: false } })
  const summary = budget.summarize(db, { taskId: 't-review' })
  assert.equal(summary.api.requests, 2)
  assert.equal(summary.api.knownCostMicros, 350)
  assert.equal(summary.byStage.assistant.api.costMicros, 100)
  assert.equal(summary.byStage.review.api.costMicros, 250)
  assert.equal(summary.byStage.review.api.requests, 1)
  assert.equal(budget.listRecords(db, { taskId: 't-review' })[0].requestId, 'turn-a')
  assert.equal(budget.listRecords(db, { taskId: 't-review' })[1].requestId, 'review-1')

  // 计量包装器：成功、带估算用量的失败、无用量失败
  const ok = await budget.meter(db, {
    taskId: 't-meter', requestId: 'meter-ok', stage: 'analysis', provider: 'custom', model: 'm', upperBoundMicros: 50,
  }, async () => ({ usage: { promptTokens: 10, completionTokens: 5, estimated: false }, reportedModel: 'm' }))
  assert.equal(ok.usage.promptTokens, 10)
  const okRecord = budget.listRecords(db, { taskId: 't-meter' })[0]
  assert.equal(okRecord.status, 'completed')
  assert.equal(okRecord.totalTokens, 15)
  assert.equal(okRecord.costMicros, 15)
  await assert.rejects(budget.meter(db, {
    taskId: 't-meter', requestId: 'meter-fail', stage: 'analysis', provider: 'custom', model: 'm', upperBoundMicros: 80,
  }, async () => {
    throw Object.assign(Error('已取消生成'), { cancelled: true, usage: { promptTokens: 4, completionTokens: 0, estimated: true } })
  }), /取消/)
  const failedRecord = budget.listRecords(db, { taskId: 't-meter' })[1]
  assert.equal(failedRecord.status, 'cancelled')
  assert.equal(failedRecord.usageStatus, 'estimated')
  assert.equal(failedRecord.costStatus, 'estimated')
  assert.equal(failedRecord.costMicros, 4)
  assert.equal(failedRecord.heldMicros, 4)

  // GPU 时间与模型费用分开
  budget.recordResource(db, { projectId: 'p1', taskId: 't-review', kind: 'gpu', device: 'cuda:0', seconds: 120, cost: 0.5 })
  const withGpu = budget.summarize(db, { projectId: 'p1' })
  assert.equal(withGpu.gpu.count, 1)
  assert.equal(withGpu.gpu.seconds, 120)
  assert.equal(withGpu.gpu.costMicros, 500_000)
  assert.equal(withGpu.api.knownCostMicros, 350) // t-meter 未绑定项目，不混入 p1
  db.close()
})

test('用量账本不保存提示词、回复正文或错误原文', () => {
  const db = memoryDb()
  price(db, 1, 1)
  limits(db, { amountMicros: 10_000 })
  const secret = 'PRIVATE-PROMPT-RAW-TEXT-98765'
  const reservation = reserve(db, {
    requestId: 'raw-check', upperBoundMicros: 10, messages: [{ role: 'user', content: secret }],
  })
  budget.settle(db, reservation.id, {
    usage: { promptTokens: 1, completionTokens: 1, estimated: false },
    errorCode: 'http_429',
  })
  const rows = db.prepare('SELECT * FROM usage_records').all()
  const dump = JSON.stringify(rows)
  assert.equal(dump.includes(secret), false)
  assert.equal(dump.includes('PRIVATE-PROMPT'), false)
  assert.equal(dump.includes('Bearer'), false)
  db.close()
})
