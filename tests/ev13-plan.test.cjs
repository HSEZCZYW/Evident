'use strict'
// EV13 · 可控自动分工纵向路径的自动化测试。
// 走 bin/group.cjs 注册的 group plan / group audit 命令处理函数；HTTP 只注入 mock fetch，
// 项目/预算/群库用真实 SQLite 与合成数据；不访问真实密钥、真实群、真实模型。
const test = require('node:test')
const assert = require('node:assert/strict')
const os = require('node:os')
const path = require('node:path')
const fs = require('node:fs')

const group = require('../desktop/evident-group.cjs')
const plan = require('../desktop/evident-plan.cjs')
const { Store } = require('../desktop/store.cjs')
const groupFactory = require('../bin/group.cjs')

const G = 'g-evident'
const T = 't-thread'

function makeProject(overrides = {}) {
  return {
    id: 'proj-a', name: '项目 A', example: false,
    runs: [], papers: [], tasks: [], studies: [], plans: [], snapshots: [], claims: [], journals: [],
    manuscript: '', directions: {}, continuity: { rules: [], checkpoints: [] },
    ...overrides,
  }
}

function cliError(code, message) {
  const error = new Error(message)
  error.code = code
  error.exitCode = code === 'USAGE' ? 2 : 1
  return error
}

function makeCommands() {
  return groupFactory({
    CliError: cliError,
    parseArgs: () => {},
    requireOption: (o, n) => { if (o[n] === undefined || o[n] === '') throw cliError('USAGE', '缺 ' + n); return o[n] },
    resolveProject: () => {},
  })
}

function ctxFor(db, ctxStore, values) {
  return { db, store: ctxStore, json: false, parsed: { values, positionals: [] } }
}

function tempProjectDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev13-plan-'))
  const db = path.join(dir, 'research.sqlite')
  const store = new Store(db, { recoverJobs: false })
  const id = store.create('EV13 合成').id
  const project = store.get(id)
  store.close()
  const ctxStore = {
    get(pid) { if (pid === id) return project; const e = new Error('not found'); e.code = 'PROJECT_NOT_FOUND'; throw e },
    jobs() { return [] },
  }
  const groupDb = path.join(dir, 'evident-group.sqlite')
  const planDb = path.join(dir, 'evident-plan.sqlite')
  return { dir, db, id, project, ctxStore, groupDb, planDb, cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} } }
}

// 注入 mock fetch：返回入站消息 + 记录发出的消息（供 send 去重回读）。
function makeFetch(inbound, { groupId = G, threadId = T, memberIds = ['bot-grok', 'bot-ds'], bots = [{ id: 'bot-grok', name: 'Grok Build' }, { id: 'bot-ds', name: 'DeepSeek' }], postDelay = 0 } = {}) {
  const sent = []
  let idc = 0
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const fetchImpl = async (url, opts = {}) => {
    const ok = (data) => ({ ok: true, status: 200, json: async () => data })
    if (url.endsWith('/api/bots?messages=0')) return ok({ groups: [{ id: groupId, threadId, memberIds }], bots })
    if (url.includes('/api/groups/' + groupId + '/messages') && (opts.method || 'GET') === 'POST') {
      if (postDelay > 0) await sleep(postDelay)
      const body = JSON.parse(opts.body)
      const m = { role: 'user', kind: 'text', id: 'out-' + (++idc), text: body.text, sendId: body.sendId, mentions: body.mentions || [] }
      sent.push(m)
      return ok({ id: m.id })
    }
    if (url.includes('/api/threads/' + threadId + '/messages')) return ok({ messages: [...inbound, ...sent] })
    return ok({})
  }
  return { fetchImpl, sent }
}

function withHttpEnv(fetchImpl, work) {
  const realFetch = globalThis.fetch
  process.env.EVIDENT_OM_ORIGIN = 'http://127.0.0.1:9'
  process.env.EVIDENT_OM_TOKEN = 'tok'
  globalThis.fetch = fetchImpl
  return Promise.resolve()
    .then(work)
    .finally(() => {
      globalThis.fetch = realFetch
      delete process.env.EVIDENT_OM_ORIGIN
      delete process.env.EVIDENT_OM_TOKEN
    })
}

const INBOUND = (rows) => rows.map((text, i) => ({ role: 'user', kind: 'text', id: 'msg-' + (i + 1), text, sendId: 'in-' + (i + 1), mentions: [] }))

// 分工分类：普通 → DeepSeek；复杂 → Grok 指挥 DeepSeek；重大 → 询问 GPT。
test('classify：普通/复杂/重大分别路由 DeepSeek / Grok Build / GPT', () => {
  assert.equal(plan.classify('跑一下实验').executor, 'DeepSeek')
  const complex = plan.classify('重构这块架构并设计多步方案')
  assert.equal(complex.executor, 'Grok Build')
  assert.equal(complex.handoffTo, 'DeepSeek')
  assert.equal(plan.classify('这是重大决策，需要验收批准').executor, 'GPT')
})

// 低额度：订阅余量低于保留值 → subscription_low，建议交接 Grok。
test('CLI group plan：低额度（余量 < 保留值）暂停并建议交接 Grok', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const bind = commands.find((c) => c.name === 'group bind')
  const run = commands.find((c) => c.name === 'group plan')
  try {
    bind.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, project: t.id, apply: true }))
    const { fetchImpl } = makeFetch(INBOUND(['跑一下实验']))
    await withHttpEnv(fetchImpl, async () => {
      const r = await run.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, authorized: true, reserve: '10', 'subscription-remaining': '5' }))
      assert.equal(r.data.applied, false)
      const a = r.data.assignments[0]
      assert.ok(a.blocks.some((b) => b.gate === 'subscription_low'), JSON.stringify(a.blocks))
      assert.equal(a.wouldExecute, false)
    })
  } finally { t.cleanup() }
})

// 未知额度：订阅余量未知 → subscription_unknown，不得视为有余额。
test('CLI group plan：未知额度拒绝，不当成有余额', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const bind = commands.find((c) => c.name === 'group bind')
  const run = commands.find((c) => c.name === 'group plan')
  try {
    bind.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, project: t.id, apply: true }))
    const { fetchImpl } = makeFetch(INBOUND(['跑一下实验']))
    await withHttpEnv(fetchImpl, async () => {
      const r = await run.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, authorized: true, 'subscription-unknown': true }))
      const a = r.data.assignments[0]
      assert.ok(a.blocks.some((b) => b.gate === 'subscription_unknown'), JSON.stringify(a.blocks))
      assert.equal(a.wouldExecute, false)
    })
  } finally { t.cleanup() }
})

// 未授权：不派发、不占去重槽。
test('CLI group plan：未授权拒绝派发', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const bind = commands.find((c) => c.name === 'group bind')
  const run = commands.find((c) => c.name === 'group plan')
  try {
    bind.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, project: t.id, apply: true }))
    const { fetchImpl } = makeFetch(INBOUND(['跑一下实验']))
    await withHttpEnv(fetchImpl, async () => {
      const r = await run.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, 'subscription-remaining': '100' }))
      const a = r.data.assignments[0]
      assert.ok(a.blocks.some((b) => b.gate === 'permission'), JSON.stringify(a.blocks))
      assert.equal(a.wouldExecute, false)

      // --apply 仍不派发
      const x = await run.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, 'subscription-remaining': '100', apply: true }))
      assert.equal(x.data.dispatched.length, 0)
      assert.ok(x.data.audited.some((e) => e.action === 'blocked'))
    })
  } finally { t.cleanup() }
})

// 交接：复杂任务 executor=Grok Build、handoffTo=DeepSeek 写入状态与审计。
test('CLI group plan：复杂任务交接，执行者与接收者写入状态和审计', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const bind = commands.find((c) => c.name === 'group bind')
  const run = commands.find((c) => c.name === 'group plan')
  const audit = commands.find((c) => c.name === 'group audit')
  try {
    bind.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, project: t.id, apply: true }))
    const { fetchImpl, sent: msgsForRoute } = makeFetch(INBOUND(['重构这块架构']))
    await withHttpEnv(fetchImpl, async () => {
      const r = await run.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, authorized: true, 'subscription-remaining': '100', apply: true }))
      const a = r.data.assignments[0]
      assert.equal(a.executor, 'Grok Build')
      assert.equal(a.handoffTo, 'DeepSeek')
      assert.equal(a.route, 'grok')
      assert.deepEqual(msgsForRoute[0].mentions, ['bot-grok'])
      assert.match(msgsForRoute[0].text, /^@Grok Build .*DeepSeek/)
      assert.equal(r.data.dispatched.length, 1)

      const s = group.openGroupStore(t.groupDb)
      const msg = group.getGroupMessage(s, a.sendId)
      s.close()
      assert.equal(msg.executor, 'Grok Build')
      assert.equal(msg.handoffTo, 'DeepSeek')

      const aud = audit.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T }))
      assert.equal(aud.data.assignments[0].executor, 'Grok Build')
      assert.equal(aud.data.assignments[0].handoffTo, 'DeepSeek')
      assert.ok(aud.data.audit.some((e) => e.action === 'dispatched'))
    })
  } finally { t.cleanup() }
})

// 重启去重：同一入站消息即使游标丢失，重跑也不重复派发（messages 表稳定 ID 去重）。
test('CLI group plan：重启去重，重复入站消息不重复派发', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const bind = commands.find((c) => c.name === 'group bind')
  const run = commands.find((c) => c.name === 'group plan')
  try {
    bind.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, project: t.id, apply: true }))
    const { fetchImpl } = makeFetch(INBOUND(['跑一下实验']))
    await withHttpEnv(fetchImpl, async () => {
      const first = await run.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, authorized: true, 'subscription-remaining': '100', apply: true }))
      assert.equal(first.data.dispatched.length, 1)

      // 模拟重启后游标丢失：清空游标，同一入站消息再次出现。
      const gs = group.openGroupStore(t.groupDb)
      gs.prepare('DELETE FROM cursors').run()
      gs.close()

      const second = await run.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, authorized: true, 'subscription-remaining': '100', apply: true }))
      assert.equal(second.data.dispatched.length, 0)
      assert.ok(second.data.audited.some((e) => e.action === 'duplicate'), JSON.stringify(second.data.audited))
    })
  } finally { t.cleanup() }
})

// 长历史缺口：增量回读达到窗口上限 → gap=true，不得假装读完。
test('CLI group plan：长历史窗口满时明示缺口', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const bind = commands.find((c) => c.name === 'group bind')
  const run = commands.find((c) => c.name === 'group plan')
  try {
    bind.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, project: t.id, apply: true }))
    const inbound = INBOUND(['任务一', '任务二', '任务三'])
    const { fetchImpl } = makeFetch(inbound)
    await withHttpEnv(fetchImpl, async () => {
      const r = await run.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, authorized: true, 'subscription-remaining': '100', window: '3' }))
      assert.equal(r.data.gap, true)
    })
  } finally { t.cleanup() }
})

// 货币预算 0（strict）：仍走 budgetStatus(db,{projectId})，拒绝派发。
test('CLI group plan：货币预算 0 拒绝派发', async () => {
  const t = tempProjectDb()
  const { DatabaseSync } = require('node:sqlite')
  const { attach, setLimits } = require('../desktop/usage-budget.cjs')
  const bdb = new DatabaseSync(t.db)
  try { attach(bdb); setLimits(bdb, { scope: 'project', scopeId: t.id, amount: 0, strict: true }) } finally { bdb.close() }

  const commands = makeCommands()
  const bind = commands.find((c) => c.name === 'group bind')
  const run = commands.find((c) => c.name === 'group plan')
  try {
    bind.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, project: t.id, apply: true }))
    const { fetchImpl } = makeFetch(INBOUND(['跑一下实验']))
    await withHttpEnv(fetchImpl, async () => {
      const r = await run.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, authorized: true, 'subscription-remaining': '100', apply: true }))
      assert.equal(r.data.dispatched.length, 0)
      assert.ok(r.data.quota.money.exhausted, JSON.stringify(r.data.quota.money))
    })
  } finally { t.cleanup() }
})

// 游标不在历史窗口：gap=true、不派发、游标不前移，不把整页当成新消息。
test('CLI group plan：游标不在历史窗口时不派发、不前移、明示缺口', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const bind = commands.find((c) => c.name === 'group bind')
  const run = commands.find((c) => c.name === 'group plan')
  try {
    bind.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, project: t.id, apply: true }))
    const gs = group.openGroupStore(t.groupDb)
    gs.prepare('INSERT INTO cursors(group_id,thread_id,cursor,at) VALUES(?,?,?,?)').run(G, T, 'cursor-not-in-window', new Date().toISOString())
    gs.close()

    const { fetchImpl } = makeFetch(INBOUND(['任务一', '任务二', '任务三']))
    await withHttpEnv(fetchImpl, async () => {
      const r = await run.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, authorized: true, 'subscription-remaining': '100', apply: true }))
      assert.equal(r.data.gap, true)
      assert.equal(r.data.gapReason, '游标不在历史窗口内，未补读')
      assert.equal(r.data.assignments.length, 0)
      assert.equal(r.data.dispatched.length, 0)

      const check = group.openGroupStore(t.groupDb)
      const row = check.prepare('SELECT cursor FROM cursors WHERE group_id=? AND thread_id=?').get(G, T)
      check.close()
      assert.equal(row.cursor, 'cursor-not-in-window')
    })
  } finally { t.cleanup() }
})

// 三本账分开：quota.tokens 存在，订阅余量仍是传入的余量，Token 合计不写进订阅余量。
test('CLI group plan：quota.tokens 与订阅余量、货币预算分开', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const bind = commands.find((c) => c.name === 'group bind')
  const run = commands.find((c) => c.name === 'group plan')
  try {
    bind.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, project: t.id, apply: true }))
    const { fetchImpl } = makeFetch(INBOUND(['跑一下实验']))
    await withHttpEnv(fetchImpl, async () => {
      const r = await run.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, authorized: true, 'subscription-remaining': '100' }))
      assert.equal(r.data.quota.tokens.known, true)
      assert.ok(r.data.quota.tokens.subscription)
      assert.ok(r.data.quota.tokens.api)
      assert.equal(r.data.quota.subscription.remaining, 100)
      assert.notEqual(r.data.quota.subscription.remaining, r.data.quota.tokens.subscription.totalTokens)
    })
  } finally { t.cleanup() }
})

// 非法订阅余量：声明已知但数字非法 → 按未知拒绝。
test('CLI group plan：非法订阅余量按未知拒绝', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const bind = commands.find((c) => c.name === 'group bind')
  const run = commands.find((c) => c.name === 'group plan')
  try {
    bind.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, project: t.id, apply: true }))
    const { fetchImpl } = makeFetch(INBOUND(['跑一下实验']))
    await withHttpEnv(fetchImpl, async () => {
      const r = await run.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, authorized: true, 'subscription-remaining': 'abc' }))
      const a = r.data.assignments[0]
      assert.equal(a.wouldExecute, false)
      assert.ok(a.blocks.some((b) => b.gate === 'subscription_unknown'), JSON.stringify(a.blocks))
    })
  } finally { t.cleanup() }
})

// 超时：文本不报成功、只派发第一条；续跑只派剩余那条、不重复派发第一条。
test('CLI group plan：超时暂停不报成功，续跑只派未完成的', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const bind = commands.find((c) => c.name === 'group bind')
  const run = commands.find((c) => c.name === 'group plan')
  try {
    bind.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, project: t.id, apply: true }))
    const { fetchImpl } = makeFetch(INBOUND(['任务一', '任务二']), { postDelay: 200 })
    await withHttpEnv(fetchImpl, async () => {
      const first = await run.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, authorized: true, 'subscription-remaining': '100', 'timeout-ms': '50', apply: true }))
      assert.equal(first.data.timedOut, true)
      assert.equal(first.data.dispatched.length, 1)
      assert.ok(!first.text.includes('已执行'), first.text)

      const second = await run.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, authorized: true, 'subscription-remaining': '100', 'timeout-ms': '60000', apply: true }))
      assert.equal(second.data.timedOut, false)
      assert.equal(second.data.dispatched.length, 1)

      const gs = group.openGroupStore(t.groupDb)
      const msgs = group.listGroupMessages(gs)
      gs.close()
      assert.equal(msgs.length, 2)
    })
  } finally { t.cleanup() }
})

async function checkPlan(t, fixture, check) {
  const commands = makeCommands()
  const ctx = (values) => ctxFor(t.db, t.ctxStore, { group: G, thread: T, ...values })
  try {
    commands.find((c) => c.name === 'group bind').run(ctx({ project: t.id, apply: true }))
    const command = commands.find((c) => c.name === 'group plan')
    const run = (values = {}) => command.run(ctx({ authorized: true, 'subscription-remaining': '80', apply: true, ...values }))
    await withHttpEnv(fixture.fetchImpl, () => check(run))
  } finally { t.cleanup() }
}

test('计划只定向派发用户新任务，跳过机器人、回执和已经点名的消息，同文不同 ID 分开处理', async () => {
  const rows = INBOUND(['DeepSeek 单测', 'DeepSeek 单测', '@Poppy 请看', '@everyone', '机器人回话', '回执'])
  rows[4].role = 'bot'
  rows[5].sendId = 'ev12-echo'
  const fixture = makeFetch(rows)
  await checkPlan(tempProjectDb(), fixture, async (run) => {
    const r = await run()
    assert.equal(new Set(r.data.dispatched).size, 2)
    assert.deepEqual(fixture.sent.map((m) => m.mentions), [['bot-ds'], ['bot-ds']])
    assert.ok(fixture.sent.every((m) => m.text === '@DeepSeek DeepSeek 单测'))
    assert.equal((await run()).data.dispatched.length, 0)
  })
})

test('保留值边界、零余额、非法百分比和错误保留值均不发出消息', async () => {
  const fixture = makeFetch(INBOUND(['检查']))
  await checkPlan(tempProjectDb(), fixture, async (run) => {
    for (const value of ['0', '101', '-1', ' ', 'Infinity']) {
      assert.equal((await run({ 'subscription-remaining': value })).data.applied, false)
    }
    assert.equal((await run({ reserve: '80' })).data.applied, false)
    await assert.rejects(run({ reserve: 'bad' }), /reserve/)
    assert.equal(fixture.sent.length, 0)
  })
})

test('项目交接阻断规则生效，解除后可续跑；缺少 GPT 时不唤起 Poppy', async () => {
  const t = tempProjectDb()
  const fixture = makeFetch(INBOUND(['设计方案', '重大决策']), {
    memberIds: ['g', 'd', 'p'], bots: [{id:'g', name:'Grok Build'}, {id:'d', name:'DeepSeek'}, {id:'p', name:'Poppy'}],
  })
  t.project.continuity = { rules: [{ taskId: '', kind: 'block', action: 'handoff', text: '暂停交接' }] }
  await checkPlan(t, fixture, async (run) => {
    const first = await run()
    assert.ok(first.data.assignments[0].blocks.some((b) => b.gate === 'memory'))
    assert.equal(fixture.sent.length, 0)
    t.project.continuity.rules = []
    const second = await run()
    assert.ok(second.data.assignments[1].blocks.some((b) => b.gate === 'recipient'))
    assert.deepEqual(fixture.sent.map((m) => m.mentions), [['g']])
    assert.doesNotMatch(second.text, /^已执行/)
  })
})

test('并发执行同一线程只能有一次真实 POST', async () => {
  const fixture = makeFetch(INBOUND(['检查']), { postDelay: 80 })
  await checkPlan(tempProjectDb(), fixture, async (run) => {
    const [first, second] = await Promise.allSettled([run(), run()])
    assert.equal(first.status, 'fulfilled')
    assert.equal(second.status, 'rejected')
    assert.match(second.reason.message, /正在执行/)
    assert.equal(fixture.sent.length, 1)
    assert.equal((await run()).data.dispatched.length, 0)
  })
})

test('首条失败时限制三次尝试，不越过失败任务，恢复后按顺序派发', async () => {
  const fixture = makeFetch(INBOUND(['第一件', '第二件']))
  const send = fixture.fetchImpl
  let attempts = 0
  fixture.fetchImpl = async (url, opts) => {
    if (opts.method === 'POST' && ++attempts <= 3) throw Error('offline')
    return send(url, opts)
  }
  await checkPlan(tempProjectDb(), fixture, async (run) => {
    const failed = await run()
    assert.equal(attempts, 3)
    assert.equal(failed.data.applied, false)
    assert.equal(failed.data.audited[0].action, 'failed')
    assert.doesNotMatch(failed.text, /^已执行/)
    assert.equal((await run()).data.dispatched.length, 2)
    assert.deepEqual(fixture.sent.map((m) => m.text), ['@DeepSeek 第一件', '@DeepSeek 第二件'])
  })
})
