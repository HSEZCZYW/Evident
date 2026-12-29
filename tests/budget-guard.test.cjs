'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { DatabaseSync } = require('node:sqlite')
const budget = require('../desktop/usage-budget.cjs')
const { createRoomBudget } = require('../desktop/room-budget.cjs')

function memoryDb() {
  const db = new DatabaseSync(':memory:')
  budget.attach(db)
  return db
}

function price(db, provider, model, input, output, extra = {}) {
  return budget.setPrice(db, { provider, model, inputPerMillion: input, outputPerMillion: output, ...extra })
}

function tempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-budget-guard-'))
  const file = path.join(dir, 'usage.sqlite')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout=5000')
  budget.attach(db)
  t.after(() => {
    try { db.close() } catch {}
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  return { dir, file, db }
}

test('结算费用超过预留在严格预算下全额记录并可见告警，随后禁止继续超限请求', () => {
  const db = memoryDb()
  price(db, 'custom', 'm', 1, 1)
  budget.setLimits(db, { scope: 'project', scopeId: 'p1', amountMicros: 500, strict: true })
  const res = budget.reserve(db, {
    projectId: 'p1', requestId: 'over', step: 0, provider: 'custom', model: 'm', upperBoundMicros: 100,
  })
  assert.equal(res.reservedMicros, 100)
  const settled = budget.settle(db, res.id, {
    usage: { promptTokens: 200, completionTokens: 100, totalTokens: 300, estimated: false },
  })
  assert.equal(settled.costMicros, 300, '实际超额必须全额入账')
  assert.equal(settled.heldMicros, 300, '预算占用必须按实际金额计入')
  assert.equal(settled.overageMicros, 200)
  assert.ok(settled.warnings.some((item) => /超过预留/.test(item)))
  assert.ok(settled.warning)

  const status = budget.budgetStatus(db, { projectId: 'p1' })[0]
  assert.equal(status.usedMicros, 300)
  assert.equal(status.overageMicros, 200)
  assert.equal(status.exhausted, false)
  assert.ok(status.warnings.some((item) => /超过预留/.test(item)))
  const summary = budget.summarize(db, { projectId: 'p1' })
  assert.equal(summary.api.knownCostMicros, 300)
  assert.equal(summary.api.overageMicros, 200)
  assert.equal(summary.api.overageRequests, 1)
  assert.match(summary.api.warning, /超过预留/)

  // 再有预留 250 会使总额 550 超出 500，必须拦截（即使上界很小也不能绕过）
  assert.throws(() => budget.reserve(db, {
    projectId: 'p1', requestId: 'next', step: 0, provider: 'custom', model: 'm', upperBoundMicros: 250,
  }), (error) => error.code === 'BUDGET_EXCEEDED')
  // 超额结算到恰好用尽预算后，上界 0 的请求也必须被拒绝
  const res2 = budget.reserve(db, {
    projectId: 'p1', requestId: 'fill', step: 0, provider: 'custom', model: 'm', upperBoundMicros: 200,
  })
  const filled = budget.settle(db, res2.id, { usage: { promptTokens: 200, completionTokens: 0, estimated: false } })
  assert.equal(filled.costMicros, 200)
  assert.throws(() => budget.reserve(db, {
    projectId: 'p1', requestId: 'zero-upper', step: 0, provider: 'custom', model: 'm', upperBoundMicros: 0,
  }), (error) => error.code === 'BUDGET_EXCEEDED')
  const status2 = budget.budgetStatus(db, { projectId: 'p1' })[0]
  assert.equal(status2.overspentMicros, 0)
  assert.equal(status2.exhausted, true)
  db.close()
})

test('严格模式缺可靠上界不发请求，未知用量保留占用，零预算零付费请求', () => {
  const db = memoryDb()
  price(db, 'custom', 'm', 1, 1)
  budget.setLimits(db, { scope: 'project', scopeId: 'strict', amountMicros: 1_000_000, strict: true })
  assert.throws(() => budget.reserve(db, {
    projectId: 'strict', requestId: 'no-out', provider: 'custom', model: 'm',
    messages: [{ role: 'user', content: '只有消息没有最大输出' }],
  }), (error) => error.code === 'UPPER_BOUND_UNKNOWN')
  assert.throws(() => budget.reserve(db, {
    projectId: 'strict', requestId: 'no-both', provider: 'custom', model: 'm',
  }), (error) => error.code === 'UPPER_BOUND_UNKNOWN')
  assert.equal(budget.listRecords(db, { projectId: 'strict' }).length, 0)

  // 显式上界与按 token 计算的上界同时存在时取较大者，避免压低上界绕过严格预留
  const bounded = budget.reserve(db, {
    projectId: 'strict', requestId: 'max-bound', provider: 'custom', model: 'm',
    upperBoundMicros: 1, promptTokensUpperBound: 500, maxOutputTokens: 100,
  })
  assert.equal(bounded.reservedMicros, 600)

  // 缺 usage 的失败请求保留预留占用且费用未知，不写成 0
  const failed = budget.reserve(db, {
    projectId: 'strict', requestId: 'unknown', provider: 'custom', model: 'm', upperBoundMicros: 700,
  })
  const unknown = budget.settle(db, failed.id, { status: 'failed', errorCode: 'http_429' })
  assert.equal(unknown.costMicros, null)
  assert.equal(unknown.heldMicros, 700)
  assert.ok(unknown.warnings.some((item) => /未知|保留/.test(item)))
  // 已占用 600+700=1300，剩余额度不足时后续请求被拦截
  assert.throws(() => budget.reserve(db, {
    projectId: 'strict', requestId: 'blocked', provider: 'custom', model: 'm', upperBoundMicros: 1_000_000,
  }), (error) => error.code === 'BUDGET_EXCEEDED')

  // 零预算即使上界为 0 也禁止付费请求
  budget.setLimits(db, { scope: 'project', scopeId: 'zero', amountMicros: 0, strict: true })
  assert.throws(() => budget.reserve(db, {
    projectId: 'zero', requestId: 'z', provider: 'custom', model: 'm', upperBoundMicros: 0,
  }), (error) => error.code === 'BUDGET_EXCEEDED')
  assert.equal(budget.listRecords(db, { projectId: 'zero' }).length, 0)
  db.close()
})

test('非严格模式缺价格或上界放行但明确告警且不少记账', () => {
  const db = memoryDb()
  budget.setLimits(db, { scope: 'project', scopeId: 'loose', amountMicros: 1000, strict: false })
  const noPrice = budget.reserve(db, {
    projectId: 'loose', requestId: 'np', provider: 'custom', model: 'missing-price',
  })
  assert.equal(noPrice.billing, 'api')
  assert.ok(noPrice.warnings.some((item) => /价格未知/.test(item)))
  const done = budget.settle(db, noPrice.id, {
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, estimated: false },
  })
  assert.equal(done.costMicros, null, '未知费用不能记成零')
  assert.equal(done.costStatus, 'unknown')
  assert.ok(done.warnings.some((item) => /可能超额/.test(item) || /费用未知/.test(item)))

  price(db, 'custom', 'm', 1, 1)
  const noBound = budget.reserve(db, {
    projectId: 'loose', requestId: 'nb', provider: 'custom', model: 'm',
  })
  assert.equal(noBound.reservedMicros, 0)
  assert.ok(noBound.warnings.some((item) => /上界未知/.test(item)))
  const summary = budget.summarize(db, { projectId: 'loose' })
  assert.equal(summary.api.unknownCostRequests, 1)
  assert.equal(summary.api.knownCostMicros, 0)
  assert.ok(summary.api.warning)
  db.close()
})

test('计费路径不能通过 billing 覆盖、默认连接或切换返回型号绕过预算', () => {
  const db = memoryDb()
  price(db, 'deepseek', 'deepseek-flash', 1, 1)
  price(db, 'openai', 'gpt', 1, 1)
  price(db, 'custom', 'm', 10, 10)
  price(db, 'custom', 'cheap', 1, 1)
  price(db, 'custom', 'expensive', 20, 20)
  budget.setLimits(db, { scope: 'project', scopeId: 'p1', amountMicros: 0, strict: true })

  // 付费提供方自称本地或订阅不得跳过金额上限
  assert.throws(() => budget.reserve(db, {
    projectId: 'p1', requestId: 'b1', provider: 'deepseek', model: 'deepseek-flash', billing: 'local',
    upperBoundMicros: 10,
  }), (error) => error.code === 'BUDGET_EXCEEDED')
  assert.throws(() => budget.reserve(db, {
    projectId: 'p1', requestId: 'b2', provider: 'openai', model: 'gpt', billing: 'subscription',
    upperBoundMicros: 10,
  }), (error) => error.code === 'BUDGET_EXCEEDED')
  assert.throws(() => budget.reserve(db, {
    projectId: 'p1', requestId: 'b3', provider: 'custom', model: 'm', billing: 'local',
    upperBoundMicros: 10,
  }), (error) => error.code === 'BUDGET_EXCEEDED')

  // 聊天室默认连接路径（custom connection）不能把付费 API 当作本地免费
  const roomBudget = createRoomBudget({ db })
  const blocked = roomBudget.authorize({
    project: 'p1', target: 'room-api', text: 'hi',
    connection: { id: 'room-api', model: 'm', baseUrl: 'http://127.0.0.1:1/v1', maxTokens: 10 },
  })
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.code, 'BUDGET_EXCEEDED')
  const local = roomBudget.authorize({ project: 'p1', target: 'dsh', text: 'hi' })
  assert.equal(local.allowed, true)
  assert.equal(local.billing, 'subscription')

  // 切换模型：结算返回更便宜的型号不能低于配置型号的报价
  budget.setLimits(db, { scope: 'project', scopeId: 'p2', amountMicros: 10_000, strict: true })
  const swap = budget.reserve(db, {
    projectId: 'p2', requestId: 'swap', provider: 'custom', model: 'm', upperBoundMicros: 1_000,
  })
  const cheaper = budget.settle(db, swap.id, {
    usage: { promptTokens: 100, completionTokens: 0, estimated: false }, reportedModel: 'cheap',
  })
  assert.equal(cheaper.reportedModel, 'cheap')
  assert.equal(cheaper.costMicros, 1_000, '不能因返回便宜型号而少记账')
  assert.ok(cheaper.overageMicros >= 0)

  // 返回更贵型号：实际超额全额记录并告警
  const swap2 = budget.reserve(db, {
    projectId: 'p2', requestId: 'swap2', provider: 'custom', model: 'm', upperBoundMicros: 1_000,
  })
  const pricier = budget.settle(db, swap2.id, {
    usage: { promptTokens: 100, completionTokens: 0, estimated: false }, reportedModel: 'expensive',
  })
  assert.equal(pricier.costMicros, 2_000)
  assert.equal(pricier.overageMicros, 1_000)
  assert.ok(pricier.warnings.some((item) => /超过预留/.test(item)))

  // 切换到无价格型号：费用保持未知，占用不低于配置报价
  budget.setLimits(db, { scope: 'project', scopeId: 'p3', amountMicros: 10_000, strict: true })
  const unpriced = budget.reserve(db, {
    projectId: 'p3', requestId: 'unpriced', provider: 'custom', model: 'm', upperBoundMicros: 50,
  })
  const unknown = budget.settle(db, unpriced.id, {
    usage: { promptTokens: 100, completionTokens: 0, estimated: false }, reportedModel: 'no-such-model',
  })
  assert.equal(unknown.costMicros, null)
  assert.equal(unknown.costStatus, 'unknown')
  assert.equal(unknown.heldMicros, 1_000)
  assert.ok(unknown.warnings.length > 0)
  db.close()
})

test('并发预留包含在途占用，不超卖；释放差额后才可继续', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-budget-guard-'))
  const file = path.join(dir, 'usage.sqlite')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout=5000')
  budget.attach(db)
  const db2 = new DatabaseSync(file)
  db2.exec('PRAGMA busy_timeout=5000')
  budget.attach(db2)
  t.after(() => {
    try { db2.close() } catch {}
    try { db.close() } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
  })
  price(db, 'custom', 'm', 1, 1)
  budget.setLimits(db, { scope: 'project', scopeId: 'race', amountMicros: 1000, strict: true })
  const first = budget.reserve(db, {
    projectId: 'race', requestId: 'a', provider: 'custom', model: 'm', upperBoundMicros: 700,
  })
  assert.equal(first.reservedMicros, 700)
  assert.throws(() => budget.reserve(db2, {
    projectId: 'race', requestId: 'b', provider: 'custom', model: 'm', upperBoundMicros: 400,
  }), (error) => error.code === 'BUDGET_EXCEEDED')
  const second = budget.reserve(db2, {
    projectId: 'race', requestId: 'c', provider: 'custom', model: 'm', upperBoundMicros: 300,
  })
  assert.equal(second.reservedMicros, 300)
  budget.settle(db, first.id, { usage: { promptTokens: 500, completionTokens: 0, estimated: false } })
  // 实际 500 + 在途 300 = 800，剩余 200
  assert.throws(() => budget.reserve(db, {
    projectId: 'race', requestId: 'd', provider: 'custom', model: 'm', upperBoundMicros: 201,
  }), (error) => error.code === 'BUDGET_EXCEEDED')
  const ok = budget.reserve(db, {
    projectId: 'race', requestId: 'e', provider: 'custom', model: 'm', upperBoundMicros: 200,
  })
  assert.equal(ok.reservedMicros, 200)
})

test('其他存活进程的预留不会被启动/退出对账误撤或误标，进程退出后保留占用并标中断', async (t) => {
  const db = memoryDb()
  price(db, 'custom', 'm', 1, 1)
  budget.setLimits(db, { scope: 'project', scopeId: 'p1', amountMicros: 10_000, strict: true })
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore', windowsHide: true,
  })
  t.after(() => {
    if (child.exitCode === null) {
      try { child.kill() } catch {}
    }
  })
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(child.exitCode, null, '子进程应保持存活')
  // 父进程创建一条本进程预留，再把另一条预留标记为仍存活的另一进程
  const own = budget.reserve(db, {
    projectId: 'p1', requestId: 'own', provider: 'custom', model: 'm', upperBoundMicros: 100,
  })
  const other = budget.reserve(db, {
    projectId: 'p1', requestId: 'other', provider: 'custom', model: 'm', upperBoundMicros: 200,
  })
  db.prepare('UPDATE usage_records SET pid=? WHERE id=?').run(child.pid, other.id)

  // 模拟应用启动/房间初始化或退出时对账：存活子进程的预留必须原样保留
  const roomBudget = createRoomBudget({ db })
  assert.ok(roomBudget)
  const future = Date.now() + 24 * 60 * 60 * 1000
  const liveResult = budget.reconcile(db, { staleAfterMs: 0, now: future })
  assert.equal(liveResult.count, 1, '只应处理本进程的陈旧预留')
  assert.equal(liveResult.interrupted[0].id, own.id)
  const otherRow = budget.getRecord(db, other.id)
  assert.equal(otherRow.status, 'reserved')
  assert.equal(otherRow.heldMicros, 200, '存活进程预留不得被清空')
  assert.equal(roomBudget.status('p1').usedMicros, 300)
  assert.equal(budget.budgetStatus(db, { projectId: 'p1' })[0].usedMicros, 300)

  // 子进程退出后对账：转为 interrupted，但保留原预留占用与未知费用
  if (child.exitCode === null) {
    await new Promise((resolve) => {
      child.once('exit', resolve)
      child.kill()
    })
  }
  const deadResult = budget.reconcile(db, { staleAfterMs: 60_000, now: Date.now() })
  assert.equal(deadResult.count, 1)
  assert.equal(deadResult.interrupted[0].id, other.id)
  assert.equal(deadResult.interrupted[0].status, 'interrupted')
  assert.equal(deadResult.interrupted[0].heldMicros, 200)
  assert.equal(deadResult.interrupted[0].costMicros, null)
  assert.equal(budget.budgetStatus(db, { projectId: 'p1' })[0].usedMicros, 300)
  db.close()
})

test('预算告警在房间状态与 IPC 快照中可见', (t) => {
  const { db } = tempDb(t)
  price(db, 'custom', 'm', 1, 1)
  budget.setLimits(db, { scope: 'project', scopeId: 'p1', amountMicros: 250, strict: true })
  const room = createRoomBudget({ db })
  const auth = room.authorize({
    project: 'p1', target: 'api', jobId: 'j1', text: 'hi',
    connection: { id: 'api', model: 'm', maxTokens: 100 },
  })
  assert.equal(auth.allowed, true)
  assert.ok(auth.reservation.reservedMicros > 0)
  const settled = room.settle({
    reservation: auth.reservation, project: 'p1', jobId: 'j1',
    status: 'completed', usage: { promptTokens: 200, completionTokens: 200, totalTokens: 400, estimated: false },
  })
  assert.equal(settled.costMicros, 400)
  assert.equal(settled.costStatus, 'actual')
  const state = room.status('p1')
  assert.equal(state.overageMicros, settled.overageMicros)
  assert.ok(state.overageMicros > 0)
  assert.equal(state.exhausted, true)
  assert.ok(state.warnings.some((item) => /超过预留/.test(item)))
  assert.match(state.label, /超过预留/)
  assert.equal(state.limits[0].overspentMicros, 150)

  const blocked = room.authorize({
    project: 'p1', target: 'api', jobId: 'j2', text: 'again',
    connection: { id: 'api', model: 'm', maxTokens: 100 },
  })
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.code, 'BUDGET_EXCEEDED')
})
