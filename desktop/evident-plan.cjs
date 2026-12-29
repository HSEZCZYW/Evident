'use strict'
// EV13 · 可控自动分工：把 1.2 群聊 CLI 接到「可预览调度计划 → 明确授权执行 → 审计」的纵向路径。
//
// 复用既有域模块（禁止第二套）：
//   - evident-group.cjs：绑定/消息/游标/任务生命周期（dispatchGroupMessage、transitionGroupMessage、stableSendId）
//   - usage-budget.cjs：货币预算门槛（budgetStatus(db, { projectId })）
//   - continuity.mjs：记忆/约束（activeRules，阻断规则在交接/续跑时复用）
//
// 分工（不编造不存在的人）：普通任务 → DeepSeek；复杂任务 → Grok Build 指挥 DeepSeek；
// 重大决策 → 询问 GPT。额度三本账分开：订阅余量、Token 统计、货币预算。
// 未知订阅余量 ≠ 有余额，一律拒绝；低额度按用户可配置保留值暂停并建议交接 Grok，不打扰 Poppy。

const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { activeRules } = require('./continuity.mjs')
const group = require('./evident-group.cjs')

const PLAN_DB = 'evident-plan.sqlite'

const ROUTES = Object.freeze({
  deepseek: { route: 'deepseek', executor: 'DeepSeek', handoffTo: '', complexity: 'normal' },
  grok: { route: 'grok', executor: 'Grok Build', handoffTo: 'DeepSeek', complexity: 'complex' },
  gpt: { route: 'gpt', executor: 'GPT', handoffTo: '', complexity: 'major' },
})

const MAX_RETRIES = 3

function planDbPath(dbPath) {
  return path.join(path.dirname(path.resolve(dbPath)), PLAN_DB)
}

function openPlanStore(dbPath) {
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS plan_locks (
      group_id TEXT NOT NULL, thread_id TEXT NOT NULL, pid INTEGER NOT NULL,
      PRIMARY KEY (group_id,thread_id)
    );
    CREATE TABLE IF NOT EXISTS assignments (
      send_id TEXT PRIMARY KEY, group_id TEXT NOT NULL, thread_id TEXT NOT NULL, project_id TEXT NOT NULL,
      route TEXT NOT NULL, executor TEXT NOT NULL, handoff_to TEXT NOT NULL DEFAULT '',
      complexity TEXT NOT NULL, status TEXT NOT NULL, block_reason TEXT NOT NULL DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, send_id TEXT NOT NULL, action TEXT NOT NULL,
      route TEXT NOT NULL, executor TEXT NOT NULL, handoff_to TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '', at TEXT NOT NULL
    );
  `)
  return db
}

// 只锁本线程，不在 HTTP 请求期间持有 SQLite 写事务。异常退出后可由下一进程回收。
function acquirePlanLock(db, groupId, threadId) {
  const take = db.prepare('INSERT OR IGNORE INTO plan_locks VALUES(?,?,?)')
  const release = db.prepare('DELETE FROM plan_locks WHERE group_id=? AND thread_id=? AND pid=?')
  const owner = db.prepare('SELECT pid FROM plan_locks WHERE group_id=? AND thread_id=?').get(groupId, threadId)
  if (owner) {
    try { process.kill(owner.pid, 0) } catch (error) {
      if (error.code === 'ESRCH') release.run(groupId, threadId, owner.pid)
    }
  }
  if (!take.run(groupId, threadId, process.pid).changes) throw Error('本线程已有调度计划正在执行')
  return () => release.run(groupId, threadId, process.pid)
}

// 分工分类：按正文关键词分路由。普通 → DeepSeek；复杂 → Grok 指挥 DeepSeek；重大 → 询问 GPT。
function classify(text) {
  const t = String(text || '')
  if (/重大|决策|验收|审查|批准|关键|上线|发布/.test(t)) return ROUTES.gpt
  if (/复杂|重构|设计|架构|方案|多步|指挥|接管|迁移/.test(t)) return ROUTES.grok
  return ROUTES.deepseek
}

// 货币预算：复用 usage-budget.budgetStatus(db, { projectId })，预算 0（strict）仍拒绝。
function moneyGate(dbPath, projectId) {
  const db = new DatabaseSync(dbPath)
  const money = { known: false, exhausted: false, strict: false, remainingMicros: null, error: '' }
  try {
    const { attach, budgetStatus } = require('./usage-budget.cjs')
    attach(db)
    const limits = budgetStatus(db, { projectId })
    money.known = true
    money.exhausted = limits.some((limit) => limit.exhausted && limit.strict)
    money.strict = limits.some((limit) => limit.strict)
    const amountLimits = limits.filter((limit) => limit.amountMicros !== null)
    if (amountLimits.length) money.remainingMicros = Math.min(...amountLimits.map((limit) => limit.remainingMicros))
  } catch (error) {
    money.error = error && error.message ? error.message : String(error)
  } finally { db.close() }
  return money
}

// Token 统计：复用 usage-budget.summarize(db, { projectId })，subscription/api/local/unknown 四桶；
// 只做统计，不折算订阅余额、不计入货币预算。summarize 失败 → known:false，不影响货币/订阅门。
function tokenStats(dbPath, projectId) {
  const db = new DatabaseSync(dbPath)
  try {
    const { summarize } = require('./usage-budget.cjs')
    const summary = summarize(db, { projectId })
    return {
      known: true,
      records: summary.records,
      subscription: summary.subscription,
      api: summary.api,
      local: summary.local,
      unknown: summary.unknown,
    }
  } catch (error) {
    return { known: false, error: error && error.message ? error.message : String(error) }
  } finally { db.close() }
}

// 额度门槛：三本账。订阅余量未知（或声明已知但数字非法）→ 拒绝；低于保留值 → 低额度（暂停并建议交接 Grok）。
function quotaFor(dbPath, projectId, { subscription = null, reserve = 0 } = {}) {
  const money = moneyGate(dbPath, projectId)
  const tokens = tokenStats(dbPath, projectId)
  const sub = subscription && typeof subscription === 'object' ? subscription : {}
  const subKnown = sub.known === true
  const rawRemaining = sub.remaining
  const subRemainingValid = subKnown && Number.isFinite(rawRemaining) && rawRemaining >= 0 && rawRemaining <= 100
  const subRemaining = subRemainingValid ? Number(rawRemaining) : null

  const blocks = []
  if (money.error && !money.known) {
    blocks.push({ gate: 'budget', reason: '预算读取失败：' + money.error })
  } else if (money.exhausted) {
    blocks.push({ gate: 'budget', reason: '项目货币预算已用尽' })
  }
  if (!subKnown || (subKnown && !subRemainingValid)) {
    blocks.push({ gate: 'subscription_unknown', reason: '订阅余量未知，不得视为有余额' })
  } else if (!Number.isFinite(reserve) || reserve < 0 || reserve > 100 || subRemaining <= reserve) {
    blocks.push({ gate: 'subscription_low', reason: '订阅余量未高于有效保留值 ' + reserve, handToGrok: true })
  }
  return {
    money,
    tokens,
    subscription: { known: subRemainingValid, remaining: subRemaining, reserve },
    blocks,
  }
}

// 跳过自己发出的派发/回执/计划消息，避免自回复循环。
function isInbound(message) {
  const id = String((message && message.sendId) || '')
  if (/^(ev12-|r-|plan-|codex-)/.test(id)) return false
  const text = String((message && message.text) || '')
  if (text.startsWith('[ev12 ') || text.startsWith('[plan ')) return false
  // 已经点名的群消息由聊天室自行路由，避免再次唤起或广播。
  return Boolean(text.trim()) && !message.mentions?.length && !text.includes('@')
}

// 增量回读：只取游标之后的新消息。游标不在历史窗口 → 不把整页当新消息，gap=true、不派发、不推进游标；
// 游标在窗口内但这一页满 → 仍可派发本批，gap=true 提示可能还有更早的未读，游标只推到本批最后一条。
async function readNewMessages(store, http, { groupId, threadId, window = 50 }) {
  const saved = store.prepare('SELECT cursor FROM cursors WHERE group_id=? AND thread_id=?').get(groupId, threadId)
  const base = saved ? saved.cursor : ''
  const limit = Number.isInteger(window) && window > 0 ? window : 50
  const rw = await http.readWindow({ after: base, limit })
  const cursorFound = rw.cursorFound !== false
  const messages = Array.isArray(rw.messages) ? rw.messages : []
  const gap = !cursorFound || (!base && rw.full === true)
  const gapReason = !cursorFound ? '游标不在历史窗口内，未补读' : gap ? '首次读取已满窗口，可能存在更早消息' : ''
  return { base, messages, gap, gapReason, cursorFound, recipients: rw.recipients, window: limit }
}

// 生成可预览的调度计划（不写库、不派发）。
function buildPlan({ groupId, threadId, projectId, project, messages, recipients = [], authorized, quota, resuming }) {
  const assignments = messages.filter(isInbound).map((message) => {
    const cls = classify(message.text)
    // 按平台消息 ID 去重，用户有意重复发送的同文任务仍可分别处理。
    const messageId = String(message.id || '')
    const sendId = group.stableSendId({ groupId, threadId, text: messageId }).replace(/^ev12-/, 'plan-')
    const lookup = (name) => recipients.filter((bot) => bot.name === name)
    const targets = lookup(cls.executor)
    const blocks = []
    if (targets.length !== 1 || (cls.handoffTo && lookup(cls.handoffTo).length !== 1)) {
      blocks.push({ gate: 'recipient', reason: '没有唯一匹配的群成员，请人工确认收件人' })
    }
    const actions = ['all']
    if (cls.handoffTo) actions.push('handoff')
    if (resuming) actions.push('resume')
    if (actions.some((action) => activeRules(project, '', action).some((rule) => rule.kind === 'block'))) {
      blocks.push({ gate: 'memory', reason: '项目记忆规则禁止此次调度' })
    }
    const instruction = cls.handoffTo ? '请指挥 ' + cls.handoffTo + ' 执行并复核。' : ''
    const dispatchText = '@' + cls.executor + ' ' + instruction + message.text
    if (!authorized) blocks.push({ gate: 'permission', reason: '未授权本次派发' })
    for (const block of quota.blocks) blocks.push(block)
    return {
      sendId, messageId, groupId, threadId, projectId, text: message.text, dispatchText, recipientId: targets.length === 1 ? targets[0].id : '',
      route: cls.route, executor: cls.executor, handoffTo: cls.handoffTo, complexity: cls.complexity,
      blocks, wouldExecute: blocks.length === 0,
    }
  })
  return {
    groupId, threadId, projectId, assignments, count: assignments.length,
    executable: assignments.filter((a) => a.wouldExecute).length,
  }
}

// 持久化游标（复用 group 库 cursors，主键 group+thread；重启用游标续读）。
function saveCursor(store, { groupId, threadId, cursor, now }) {
  store.prepare('INSERT INTO cursors(group_id,thread_id,cursor,at) VALUES(?,?,?,?) ON CONFLICT(group_id,thread_id) DO UPDATE SET cursor=excluded.cursor, at=excluded.at')
    .run(groupId, threadId, cursor, now)
}

function recordAssignment(planStore, assignment, status, blockReason, attempts = 0) {
  planStore.prepare(`
    INSERT INTO assignments(send_id,group_id,thread_id,project_id,route,executor,handoff_to,complexity,status,block_reason,attempts,at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(send_id) DO UPDATE SET status=excluded.status, block_reason=excluded.block_reason, attempts=excluded.attempts, at=excluded.at
  `).run(
    assignment.sendId, assignment.groupId, assignment.threadId, assignment.projectId,
    assignment.route, assignment.executor, assignment.handoffTo, assignment.complexity,
    status, blockReason, attempts, new Date().toISOString(),
  )
}

function recordAudit(planStore, { sendId, action, route, executor, handoffTo, detail = '' }) {
  planStore.prepare('INSERT INTO audit(send_id,action,route,executor,handoff_to,detail,at) VALUES(?,?,?,?,?,?,?)')
    .run(sendId, action, route, executor, handoffTo, String(detail || ''), new Date().toISOString())
}

// 执行：拒绝不派发、不占去重槽；可执行项复用 dispatchGroupMessage（持久化去重 + 稳定 ID），
// 领取写入执行者/交接对象，逐条推进游标（超时留检查点，下一次从检查点续，不报成功）。
async function executePlan(store, planStore, {
  groupId, threadId, projectId, project, jobs = [], assignments = [], http = null,
  now = new Date().toISOString(), timeoutMs = 0,
}) {
  const start = Date.now()
  const dispatched = []
  const audited = []
  let timedOut = false
  for (const assignment of assignments) {
    if (timeoutMs > 0 && Date.now() - start >= timeoutMs) {
      timedOut = true
      break
    }
    if (assignment.blocks.length) {
      recordAssignment(planStore, assignment, 'blocked', assignment.blocks.map((b) => b.gate).join(','))
      recordAudit(planStore, { sendId: assignment.sendId, action: 'blocked', route: assignment.route, executor: assignment.executor, handoffTo: assignment.handoffTo, detail: assignment.blocks.map((b) => b.reason).join('；') })
      audited.push({ sendId: assignment.sendId, action: 'blocked', reason: assignment.blocks.map((b) => b.reason).join('；') })
      break
    }
    // 持久化去重：稳定 ID + messages 主键；重复不重派。派发失败按上限重试，超限记失败、不报成功。
    let result = null
    let attempts = 0
    while (attempts < MAX_RETRIES) {
      if (timeoutMs > 0 && Date.now() - start >= timeoutMs) { timedOut = true; break }
      attempts += 1
      try {
        result = await group.dispatchGroupMessage(store, {
          project, jobs, groupId, threadId, text: assignment.dispatchText, sendId: assignment.sendId,
          mentions: [assignment.recipientId], authorized: true, budget: { ok: true }, apply: true, http, now,
        })
        if (!result.dispatched && !result.duplicate) { result = null; throw Error('派发被拒绝') }
        break
      } catch (error) {
        const message = error && error.message ? error.message : String(error)
        recordAudit(planStore, { sendId: assignment.sendId, action: 'retry', route: assignment.route, executor: assignment.executor, handoffTo: assignment.handoffTo, detail: message })
        if (attempts >= MAX_RETRIES) {
          recordAssignment(planStore, assignment, 'failed', '派发失败', attempts)
          recordAudit(planStore, { sendId: assignment.sendId, action: 'failed', route: assignment.route, executor: assignment.executor, handoffTo: assignment.handoffTo, detail: message })
          audited.push({ sendId: assignment.sendId, action: 'failed', executor: assignment.executor, handoffTo: assignment.handoffTo, attempts })
        }
      }
    }
    if (!result) break
    if (result.duplicate) {
      recordAudit(planStore, { sendId: assignment.sendId, action: 'duplicate', route: assignment.route, executor: assignment.executor, handoffTo: assignment.handoffTo })
      audited.push({ sendId: assignment.sendId, action: 'duplicate', executor: assignment.executor, handoffTo: assignment.handoffTo })
      saveCursor(store, { groupId, threadId, cursor: assignment.messageId, now })
      continue
    }
    group.transitionGroupMessage(store, {
      sendId: assignment.sendId, action: 'claim', executor: assignment.executor, handoffTo: assignment.handoffTo, now,
    })
    recordAssignment(planStore, assignment, 'dispatched', '', attempts)
    recordAudit(planStore, { sendId: assignment.sendId, action: 'dispatched', route: assignment.route, executor: assignment.executor, handoffTo: assignment.handoffTo, detail: assignment.complexity })
    dispatched.push(assignment.sendId)
    audited.push({ sendId: assignment.sendId, action: 'dispatched', executor: assignment.executor, handoffTo: assignment.handoffTo })
    saveCursor(store, { groupId, threadId, cursor: assignment.messageId || assignment.sendId, now })
  }
  return { dispatched, audited, count: audited.length, timedOut }
}

function listAssignments(planStore, { groupId = '', threadId = '', projectId = '' } = {}) {
  const rows = groupId
    ? planStore.prepare('SELECT * FROM assignments WHERE group_id=? AND thread_id=? ORDER BY at DESC').all(groupId, threadId)
    : projectId
      ? planStore.prepare('SELECT * FROM assignments WHERE project_id=? ORDER BY at DESC').all(projectId)
      : planStore.prepare('SELECT * FROM assignments ORDER BY at DESC').all()
  return rows.map((row) => ({
    sendId: row.send_id, groupId: row.group_id, threadId: row.thread_id, projectId: row.project_id,
    route: row.route, executor: row.executor, handoffTo: row.handoff_to, complexity: row.complexity,
    status: row.status, blockReason: row.block_reason || '', attempts: row.attempts, at: row.at,
  }))
}

function listAudit(planStore, { groupId = '', threadId = '' } = {}) {
  const rows = groupId
    ? planStore.prepare('SELECT * FROM audit WHERE send_id IN (SELECT send_id FROM assignments WHERE group_id=? AND thread_id=?) ORDER BY id DESC').all(groupId, threadId)
    : planStore.prepare('SELECT * FROM audit ORDER BY id DESC').all()
  return rows.map((row) => ({
    id: row.id, sendId: row.send_id, action: row.action, route: row.route,
    executor: row.executor, handoffTo: row.handoff_to || '', detail: row.detail || '', at: row.at,
  }))
}

module.exports = {
  PLAN_DB, planDbPath, openPlanStore, acquirePlanLock,
  ROUTES, classify, quotaFor, moneyGate, isInbound,
  readNewMessages, buildPlan, executePlan,
  listAssignments, listAudit, saveCursor, recordAudit,
}
