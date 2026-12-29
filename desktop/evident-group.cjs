'use strict'
// EV12 · OpenMaus 群聊线程 → 项目绑定 + 群消息任务生命周期。
//
// 复用既有域模块（禁止第二套）：
//   - continuity.mjs：记忆/约束(activeRules)、检查点、只读交接卡(buildHandoff)
//   - preflight.cjs：执行权限观测（authorized=false → permission block）
//   - usage-budget.cjs：预算门槛（由调用方经 budgetGateFor 提供 {ok,reason}）
//
// HTTP 收发可注入（默认 mockHttp 落群库），测试与 CLI 都不访问真实凭据、
// 不真实派发；正式收发沿 bin/evident-group.cjs 的同一消息路由与 sendId 去重语义。

const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { continuityState, buildHandoff, activeRules, stableHash, canonicalJson } = require('./continuity.mjs')

const GROUP_DB = 'evident-group.sqlite'
const MAX_TEXT = 10000
const MAX_ID = 200

const STATUS = Object.freeze({
  queued: 'queued', running: 'running', completed: 'completed',
  failed: 'failed', truncated: 'truncated', accepted: 'accepted', blocked: 'blocked',
})

// 终结态（不再进入 running），验收只允许 completed+evidence。
const TERMINAL = new Set(['completed', 'failed', 'truncated', 'accepted', 'blocked'])

function assertId(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_ID) throw new Error(label + ' 无效')
  return value.trim()
}

function groupDbPath(dbPath) {
  return path.join(path.dirname(path.resolve(dbPath)), GROUP_DB)
}

function openGroupStore(dbPath) {
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS bindings (
      group_id TEXT NOT NULL, thread_id TEXT NOT NULL, project_id TEXT NOT NULL, at TEXT NOT NULL,
      PRIMARY KEY (group_id, thread_id)
    );
    CREATE TABLE IF NOT EXISTS messages (
      send_id TEXT PRIMARY KEY, group_id TEXT NOT NULL, thread_id TEXT NOT NULL, project_id TEXT NOT NULL,
      text TEXT NOT NULL, status TEXT NOT NULL, evidence TEXT NOT NULL DEFAULT '', result TEXT NOT NULL DEFAULT '',
      mentions TEXT NOT NULL DEFAULT '', executor TEXT NOT NULL DEFAULT '', handoff_to TEXT NOT NULL DEFAULT '',
      reply_send_id TEXT NOT NULL DEFAULT '', reply_text TEXT NOT NULL DEFAULT '', at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS group_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT NOT NULL, thread_id TEXT NOT NULL,
      text TEXT NOT NULL, send_id TEXT NOT NULL, mentions TEXT NOT NULL DEFAULT '', at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cursors (group_id TEXT NOT NULL, thread_id TEXT NOT NULL, cursor TEXT NOT NULL, at TEXT NOT NULL,
      PRIMARY KEY (group_id, thread_id));
  `)
  // 旧库缺 R5 列（executor/handoff_to/reply_send_id/reply_text）时补列，避免 UPDATE/SELECT 崩溃。
  for (const [col, def] of [
    ['executor', "TEXT NOT NULL DEFAULT ''"],
    ['handoff_to', "TEXT NOT NULL DEFAULT ''"],
    ['reply_send_id', "TEXT NOT NULL DEFAULT ''"],
    ['reply_text', "TEXT NOT NULL DEFAULT ''"],
  ]) {
    const cols = db.prepare('PRAGMA table_info(messages)').all()
    if (!cols.some((c) => c.name === col)) db.exec('ALTER TABLE messages ADD COLUMN ' + col + ' ' + def)
  }
  return db
}

// ---------------------------------------------------------------------------
// 可注入的 mock HTTP（测试/无外部连接时的默认）：send 落群日志、read 按消息 id 回读。
// 正式收发走 bin/evident-group.cjs 的 createGroupClient（groups/{id}/messages、threads/{id}/messages）。
// ---------------------------------------------------------------------------
function mockHttp(store) {
  const now = () => new Date().toISOString()
  const idOf = (seq) => 'm-' + String(seq)
  const seqOf = (id) => { const n = Number(String(id || '').replace(/^m-/, '')); return Number.isInteger(n) ? n : 0 }
  return {
    send({ groupId, threadId, text, sendId, mentions = [] }) {
      const info = store.prepare('INSERT INTO group_log(group_id,thread_id,text,send_id,mentions,at) VALUES(?,?,?,?,?,?)')
        .run(groupId, threadId, text, sendId, JSON.stringify(mentions), now())
      return { id: idOf(Number(info.lastInsertRowid)), text, sendId }
    },
    read({ groupId, threadId, after = '' }) {
      const rows = store.prepare('SELECT seq, group_id AS groupId, thread_id AS threadId, text, send_id AS sendId, mentions FROM group_log WHERE group_id=? AND thread_id=? AND seq>? ORDER BY seq ASC')
        .all(groupId, threadId, seqOf(after))
      return rows.map((row) => ({ id: idOf(row.seq), groupId: row.groupId, threadId: row.threadId, text: row.text, sendId: row.sendId, mentions: JSON.parse(row.mentions || '[]') }))
    },
  }
}

// ---------------------------------------------------------------------------
// 绑定：groupId+threadId → projectId（持久化）。无隐式当前项目。
// ---------------------------------------------------------------------------
function bindGroup(store, { groupId, threadId, projectId, now = new Date().toISOString() }) {
  const g = assertId(groupId, 'groupId')
  const t = assertId(threadId, 'threadId')
  const p = assertId(projectId, 'projectId')
  const existing = store.prepare('SELECT project_id AS projectId FROM bindings WHERE group_id=? AND thread_id=?').get(g, t)
  if (existing) {
    if (existing.projectId === p) {
      // 同一对同一项目：幂等成功，不改库、不清游标。
      return { groupId: g, threadId: t, projectId: p, bound: true, unchanged: true }
    }
    const e = new Error('禁止跨项目改绑：该群聊线程已绑定另一项目')
    e.code = 'REBIND_REJECTED'
    throw e
  }
  const sameThread = store.prepare('SELECT group_id AS groupId FROM bindings WHERE thread_id=?').get(t)
  if (sameThread) {
    const e = new Error('禁止同一线程绑定到另一群：该线程已绑定 ' + sameThread.groupId)
    e.code = 'THREAD_BOUND_OTHER_GROUP'
    throw e
  }
  store.prepare('INSERT INTO bindings(group_id,thread_id,project_id,at) VALUES(?,?,?,?)').run(g, t, p, now)
  return { groupId: g, threadId: t, projectId: p, bound: true, at: now }
}

function resolveGroupProject(store, { groupId, threadId }) {
  const g = assertId(groupId, 'groupId')
  const t = assertId(threadId, 'threadId')
  const row = store.prepare('SELECT project_id AS projectId FROM bindings WHERE group_id=? AND thread_id=?').get(g, t)
  return row ? row.projectId : null
}

function listBindings(store) {
  return store.prepare('SELECT group_id AS groupId, thread_id AS threadId, project_id AS projectId, at FROM bindings ORDER BY at DESC').all()
}

// ---------------------------------------------------------------------------
// 精简摘要：真实记忆/约束 + 检查点 + （可选）只读交接卡，均复用 continuity.mjs。
// ---------------------------------------------------------------------------
function groupSummary(store, project, jobs = [], { taskId = '', studyId = '' } = {}) {
  if (!project || typeof project !== 'object') throw new Error('项目无效')
  const state = continuityState(project)
  const summary = {
    projectId: String(project.id || ''),
    projectName: String(project.name || ''),
    rules: state.rules.map((rule) => ({ id: rule.id, taskId: rule.taskId, action: rule.action, kind: rule.kind, text: rule.text })),
    checkpoints: state.checkpoints.map((cp) => ({ id: cp.id, taskId: cp.taskId, studyId: cp.studyId, goal: cp.goal, next: cp.next, signature: cp.signature })),
  }
  if (taskId || studyId) {
    const handoff = buildHandoff(project, jobs, { taskId, studyId })
    summary.handoff = {
      taskId, studyId, canShare: handoff.canShare, stale: handoff.stale,
      signature: handoff.signature, counts: handoff.counts, blocked: handoff.blocked,
    }
  }
  return summary
}

// ---------------------------------------------------------------------------
// 消息 → 任务：稳定 ID、持久化去重、权限/预算门槛、证据与人工验收。
// ---------------------------------------------------------------------------
function stableSendId({ groupId, threadId, text }) {
  return 'ev12-' + stableHash(canonicalJson({ g: groupId, t: threadId, x: String(text ?? '').trim() }))
}

function publicMessage(row) {
  if (!row) return null
  return {
    sendId: row.send_id, groupId: row.group_id, threadId: row.thread_id, projectId: row.project_id,
    text: row.text, status: row.status, evidence: row.evidence || '', result: row.result || '',
    mentions: JSON.parse(row.mentions || '[]'), executor: row.executor || '', handoffTo: row.handoff_to || '',
    replySendId: row.reply_send_id || '', replyText: row.reply_text || '', at: row.at,
  }
}

function getGroupMessage(store, sendId) {
  return publicMessage(store.prepare('SELECT * FROM messages WHERE send_id=?').get(assertId(sendId, 'sendId')))
}

function listGroupMessages(store, { threadId = '', projectId = '' } = {}) {
  const rows = threadId
    ? store.prepare('SELECT * FROM messages WHERE thread_id=? ORDER BY at DESC').all(threadId)
    : projectId
      ? store.prepare('SELECT * FROM messages WHERE project_id=? ORDER BY at DESC').all(projectId)
      : store.prepare('SELECT * FROM messages ORDER BY at DESC').all()
  return rows.map(publicMessage)
}

// 权限/预算门槛（复用 preflight.cjs 的 permission 观测；预算由调用方给出）。
function gatesFor(project, { authorized = false, budget = null, taskId = '', studyId = '' } = {}) {
  const { preflight } = require('./preflight.cjs')
  const blocks = []
  let permission = null
  let report = null
  try {
    report = preflight(project, { authorized, taskId, studyId })
    permission = report.checks.find((check) => check.name === 'permission')
  } catch {
    // preflight 对缺失任务/方案等抛错时，退化为纯权限判断。
    permission = { name: 'permission', status: authorized === true ? 'pass' : 'block', evidence: authorized === true ? '' : '未授权本次派发' }
  }
  if (permission && permission.status === 'block') blocks.push({ gate: 'permission', reason: permission.evidence || '未授权本次派发' })
  if (budget && typeof budget === 'object' && budget.ok === false) {
    blocks.push({ gate: 'budget', reason: budget.reason || '预算拒绝本次派发' })
  }
  return { blocks, permission, report }
}

async function dispatchGroupMessage(store, {
  project, jobs = [], groupId, threadId, text, mentions = [], sendId,
  authorized = false, budget = null, apply = false, http = null,
  now = new Date().toISOString(),
}) {
  const g = assertId(groupId, 'groupId')
  const t = assertId(threadId, 'threadId')
  if (!project || typeof project !== 'object') throw new Error('项目无效')
  const projectId = assertId(project.id, 'projectId')
  const body = typeof text === 'string' ? text : ''
  if (!body.trim() || body.length > MAX_TEXT) throw new Error('消息为空或过长')
  const id = sendId ? assertId(sendId, 'sendId') : stableSendId({ groupId: g, threadId: t, text: body })
  const mentionIds = (Array.isArray(mentions) ? mentions : []).filter((m) => typeof m === 'string' && m.length > 0)

  // 1) 持久化去重：同一稳定 ID 只执行一次。
  const existing = getGroupMessage(store, id)
  if (existing) return { dispatched: false, duplicate: true, sendId: id, existing, projectId, groupId: g, threadId: t }

  // 2) 权限 + 预算门槛：拒绝则不派发。
  const { blocks } = gatesFor(project, { authorized, budget })

  if (!apply) {
    return {
      dispatched: false, preview: true, sendId: id, groupId: g, threadId: t, projectId,
      text: body, mentions: mentionIds, authorized, budget, blocks,
      wouldSend: blocks.length === 0,
    }
  }
  if (blocks.length) {
    // 权限/预算拒绝：不派发，也不占去重槽位，便于授权/预算恢复后重试。
    return { dispatched: false, sendId: id, groupId: g, threadId: t, projectId, text: body, mentions: mentionIds, blocks, status: STATUS.blocked }
  }

  // 3) 实际派发（可注入 http；默认 mock 落群日志）。
  const client = http || mockHttp(store)
  const receipt = await client.send({ groupId: g, threadId: t, projectId, text: body, sendId: id, mentions: mentionIds })
  store.prepare('INSERT INTO messages(send_id,group_id,thread_id,project_id,text,status,evidence,result,mentions,at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(id, g, t, projectId, body, STATUS.queued, '', '', JSON.stringify(mentionIds), now)
  return { dispatched: true, sendId: id, groupId: g, threadId: t, projectId, text: body, mentions: mentionIds, status: STATUS.queued, receipt }
}

// ---------------------------------------------------------------------------
// 任务生命周期：领取(claim)/进度(progress)/交接(handoff)/恢复(resume)/完成(complete)/
// 失败(fail)/截断(truncate)/验收(accept)。完成需证据；截断或失败不可验收；验收须显式人工确认。
// ---------------------------------------------------------------------------
function transitionGroupMessage(store, {
  sendId, action, evidence = '', result = '', project = null, jobs = [],
  executor = '', handoffTo = '',
  now = new Date().toISOString(),
}) {
  const id = assertId(sendId, 'sendId')
  const row = store.prepare('SELECT * FROM messages WHERE send_id=?').get(id)
  if (!row) throw new Error('找不到群消息任务：' + id)
  const cur = row.status

  if (action === 'claim') {
    if (cur === STATUS.running) return publicMessage(row)
    if (cur !== STATUS.queued) throw new Error('只有排队中的任务可领取，当前：' + cur)
    store.prepare('UPDATE messages SET status=?, at=? WHERE send_id=?').run(STATUS.running, now, id)
  } else if (action === 'progress') {
    if (cur !== STATUS.running) throw new Error('只有运行中的任务可更新进度，当前：' + cur)
    store.prepare('UPDATE messages SET result=?, at=? WHERE send_id=?').run(String(result || ''), now, id)
  } else if (action === 'handoff' || action === 'resume') {
    // 复用 continuity.mjs：阻断规则禁止交接/续跑。
    if (project && activeRules(project, '', action).some((rule) => rule.kind === 'block')) {
      throw new Error('记忆规则禁止' + (action === 'handoff' ? '交接' : '续跑'))
    }
    if (action === 'handoff' && cur !== STATUS.running) throw new Error('只有运行中的任务可交接，当前：' + cur)
    if (action === 'resume' && !['failed', 'truncated'].includes(cur) && cur !== STATUS.running) {
      throw new Error('只有失败/截断或运行中的任务可恢复，当前：' + cur)
    }
    store.prepare('UPDATE messages SET status=?, result=?, at=? WHERE send_id=?').run(STATUS.running, String(result || ''), now, id)
  } else if (action === 'complete') {
    if (cur !== STATUS.running) throw new Error('只有运行中的任务可标记完成，当前：' + cur)
    if (typeof evidence !== 'string' || !evidence.trim()) throw new Error('执行完成需证据，不能无证据验收')
    store.prepare('UPDATE messages SET status=?, evidence=?, result=?, at=? WHERE send_id=?')
      .run(STATUS.completed, evidence.trim(), String(result || ''), now, id)
  } else if (action === 'fail' || action === 'truncate') {
    if (cur === STATUS.accepted) throw new Error('已验收任务不可回退')
    store.prepare('UPDATE messages SET status=?, result=?, at=? WHERE send_id=?')
      .run(action === 'fail' ? STATUS.failed : STATUS.truncated, String(result || ''), now, id)
  } else if (action === 'accept') {
    // 完成 ≠ 验收；截断/失败不许验收；须显式人工确认（本函数只被显式 accept 调用）。
    if (cur !== STATUS.completed) throw new Error('只有完成且带证据的任务可验收，当前：' + cur)
    if (typeof evidence !== 'string' || !evidence.trim()) {
      const hasEvidence = (row.evidence || '').trim()
      if (!hasEvidence) throw new Error('完成需证据，无证据不可验收')
    } else {
      store.prepare('UPDATE messages SET evidence=? WHERE send_id=?').run(evidence.trim(), id)
    }
    store.prepare('UPDATE messages SET status=?, at=? WHERE send_id=?').run(STATUS.accepted, now, id)
  } else {
    throw new Error('未知任务动作：' + action)
  }
  if (executor || handoffTo) {
    const cur2 = store.prepare('SELECT executor, handoff_to FROM messages WHERE send_id=?').get(id)
    store.prepare('UPDATE messages SET executor=?, handoff_to=? WHERE send_id=?')
      .run(executor ? String(executor).slice(0, 200) : cur2.executor, handoffTo ? String(handoffTo).slice(0, 200) : cur2.handoff_to, id)
  }
  return publicMessage(store.prepare('SELECT * FROM messages WHERE send_id=?').get(id))
}

function saveReply(store, sendId, { replySendId, replyText }) {
  store.prepare('UPDATE messages SET reply_send_id=?, reply_text=? WHERE send_id=?')
    .run(String(replySendId || ''), String(replyText || ''), assertId(sendId, 'sendId'))
  return publicMessage(store.prepare('SELECT * FROM messages WHERE send_id=?').get(assertId(sendId, 'sendId')))
}

// ---------------------------------------------------------------------------
// 按消息 id 增量回读：仅返回游标消息之后的新消息，并持久化新游标（需 apply）。
// ---------------------------------------------------------------------------
async function readGroupMessages(store, http, { groupId, threadId, after, apply = false, now = new Date().toISOString() }) {
  const g = assertId(groupId, 'groupId')
  const t = assertId(threadId, 'threadId')
  const saved = store.prepare('SELECT cursor FROM cursors WHERE group_id=? AND thread_id=?').get(g, t)
  const base = after !== undefined && after !== '' ? after : (saved ? saved.cursor : '')
  const messages = await http.read({ groupId: g, threadId: t, after: base })
  const next = messages.length ? messages[messages.length - 1].id : base
  const result = { groupId: g, threadId: t, after: base, nextAfter: next, messages, count: messages.length, preview: !apply }
  if (apply && next !== base) {
    store.prepare('INSERT INTO cursors(group_id,thread_id,cursor,at) VALUES(?,?,?,?) ON CONFLICT(group_id,thread_id) DO UPDATE SET cursor=excluded.cursor, at=excluded.at')
      .run(g, t, next, now)
    result.applied = true
  }
  return result
}

module.exports = {
  GROUP_DB, STATUS, groupDbPath, openGroupStore, mockHttp,
  bindGroup, resolveGroupProject, listBindings, groupSummary,
  stableSendId, dispatchGroupMessage, transitionGroupMessage,
  getGroupMessage, listGroupMessages, readGroupMessages, saveReply,
}
