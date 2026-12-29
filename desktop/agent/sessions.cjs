'use strict'

const { randomUUID } = require('node:crypto')

const ROLES = new Set(['user', 'assistant', 'system', 'tool'])
const STATUSES = new Set(['pending', 'streaming', 'done', 'error', 'cancelled'])
const SECRET_KEYS = /^(api[_-]?key|authorization|secret|token)$/i

function assertId(value, label) {
  if (typeof value !== 'string' || !value.trim() || /[\\/]/.test(value) || value.includes('\0'))
    throw Error(label + '无效')
  return value
}

function cleanUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const next = {}
  for (const key of ['promptTokens', 'completionTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
    if (Number.isFinite(usage[key])) next[key] = usage[key]
  }
  if (typeof usage.estimated === 'boolean') next.estimated = usage.estimated
  return Object.keys(next).length ? next : null
}

function stripSecrets(value) {
  if (Array.isArray(value)) return value.map(stripSecrets)
  if (!value || typeof value !== 'object') return value
  const next = {}
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEYS.test(key)) continue
    next[key] = stripSecrets(item)
  }
  return next
}

function parseJson(text, fallback) {
  if (!text) return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

function attachSessions(db) {
  if (!db || typeof db.exec !== 'function') throw Error('数据库无效')
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_sessions(
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      title TEXT NOT NULL,
      mode TEXT NOT NULL,
      created TEXT NOT NULL,
      updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_messages(
      id TEXT PRIMARY KEY,
      session TEXT NOT NULL,
      project TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL,
      created TEXT NOT NULL,
      request_id TEXT,
      usage TEXT
    );
    CREATE INDEX IF NOT EXISTS agent_sessions_project ON agent_sessions(project, updated);
    CREATE INDEX IF NOT EXISTS agent_messages_session ON agent_messages(project, session, created);
  `)
  const columns = db.prepare('PRAGMA table_info(agent_messages)').all()
  if (!columns.some((column) => column.name === 'tools')) db.exec('ALTER TABLE agent_messages ADD COLUMN tools TEXT')
  if (!columns.some((column) => column.name === 'meta')) db.exec('ALTER TABLE agent_messages ADD COLUMN meta TEXT')
}

function recoverInterrupted(db, live = new Set(), confirmed = new Set()) {
  const rows = db.prepare("SELECT id, content, tools, request_id FROM agent_messages WHERE role='assistant' AND status IN ('pending','streaming')").all()
  const update = db.prepare("UPDATE agent_messages SET status='error', content=?, tools=? WHERE id=?")
  for (const row of rows) {
    if (live.has(row.request_id)) continue
    const tools = parseJson(row.tools, [])
    const safe = Array.isArray(tools) ? tools.map((entry) => entry?.status === 'pending' ?
      { ...entry, status: 'denied' } : entry) : []
    update.run((row.content || '') + '\n\n应用退出，生成已中断。', JSON.stringify(safe), row.id)
  }
  const attempts = db.prepare("SELECT id,project,session,tools FROM agent_messages WHERE status='done' AND tools LIKE ?")
    .all('%"status":"applying"%')
  const mark = db.prepare('UPDATE agent_messages SET tools=? WHERE id=?')
  for (const row of attempts) {
    if (confirmed.has(JSON.stringify([row.project, row.session]))) continue
    const tools = parseJson(row.tools, [])
    if (Array.isArray(tools)) mark.run(JSON.stringify(tools.map((entry) => entry?.status === 'applying'
      ? { ...entry, status: 'error', result: '应用退出，操作结果需核对。' } : entry)), row.id)
  }
}

function rowSession(row) {
  return {
    id: row.id,
    projectId: row.project,
    title: row.title,
    mode: row.mode,
    created: row.created,
    updated: row.updated,
  }
}

function rowMessage(row) {
  return {
    id: row.id,
    sessionId: row.session,
    projectId: row.project,
    role: row.role,
    content: row.content,
    status: row.status,
    created: row.created,
    requestId: row.request_id || '',
    usage: parseJson(row.usage, null),
    tools: parseJson(row.tools, []),
    meta: parseJson(row.meta, null),
  }
}

function getSessionRow(db, projectId, sessionId) {
  assertId(projectId, '项目编号')
  assertId(sessionId, '会话编号')
  const row = db.prepare('SELECT * FROM agent_sessions WHERE id=? AND project=?').get(sessionId, projectId)
  if (!row) throw Error('找不到会话')
  return row
}

function listSessions(db, projectId, query = '') {
  assertId(projectId, '项目编号')
  const q = String(query || '').trim().toLowerCase()
  const rows = db
    .prepare('SELECT * FROM agent_sessions WHERE project=? ORDER BY updated DESC')
    .all(projectId)
  const sessions = rows.map(rowSession)
  if (!q) return sessions.map(stripSecrets)
  return sessions
    .filter((session) => {
      if (session.title.toLowerCase().includes(q)) return true
      const hit = db
        .prepare('SELECT content FROM agent_messages WHERE project=? AND session=?')
        .all(projectId, session.id)
        .some((item) => String(item.content || '').toLowerCase().includes(q))
      return hit
    })
    .map(stripSecrets)
}

function createSession(db, projectId, { title, mode } = {}) {
  assertId(projectId, '项目编号')
  const now = new Date().toISOString()
  const session = {
    id: randomUUID(),
    project: projectId,
    title: String(title || '新对话').trim() || '新对话',
    mode: ['ask', 'plan', 'agent'].includes(mode) ? mode : 'ask',
    created: now,
    updated: now,
  }
  db.prepare(
    'INSERT INTO agent_sessions(id, project, title, mode, created, updated) VALUES (?,?,?,?,?,?)',
  ).run(session.id, session.project, session.title, session.mode, session.created, session.updated)
  return stripSecrets(rowSession(session))
}

function renameSession(db, projectId, sessionId, title) {
  getSessionRow(db, projectId, sessionId)
  const next = String(title || '').trim()
  if (!next) throw Error('会话标题无效')
  const updated = new Date().toISOString()
  db.prepare('UPDATE agent_sessions SET title=?, updated=? WHERE id=? AND project=?').run(
    next,
    updated,
    sessionId,
    projectId,
  )
  return stripSecrets(rowSession(getSessionRow(db, projectId, sessionId)))
}

function getSession(db, projectId, sessionId) {
  const session = rowSession(getSessionRow(db, projectId, sessionId))
  const messages = db
    .prepare('SELECT * FROM agent_messages WHERE project=? AND session=? ORDER BY created ASC, rowid ASC')
    .all(projectId, sessionId)
    .map(rowMessage)
  return stripSecrets({ ...session, messages })
}

function appendMessage(db, projectId, sessionId, message) {
  getSessionRow(db, projectId, sessionId)
  if (!message || typeof message !== 'object') throw Error('消息无效')
  if (!ROLES.has(message.role)) throw Error('消息角色无效')
  const status = STATUSES.has(message.status) ? message.status : 'done'
  const row = {
    id: typeof message.id === 'string' && message.id ? message.id : randomUUID(),
    session: sessionId,
    project: projectId,
    role: message.role,
    content: String(message.content || ''),
    status,
    created: message.created || new Date().toISOString(),
    request_id: typeof message.requestId === 'string' ? message.requestId : '',
    usage: cleanUsage(message.usage),
    tools: Array.isArray(message.tools) ? message.tools : [],
    meta: message.meta ? JSON.stringify(stripSecrets(message.meta)) : null,
  }
  db.prepare(
    'INSERT INTO agent_messages(id, session, project, role, content, status, created, request_id, usage, tools, meta) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    row.id,
    row.session,
    row.project,
    row.role,
    row.content,
    row.status,
    row.created,
    row.request_id,
    row.usage ? JSON.stringify(row.usage) : null,
    row.tools.length ? JSON.stringify(row.tools) : null,
    row.meta,
  )
  db.prepare('UPDATE agent_sessions SET updated=? WHERE id=? AND project=?').run(
    new Date().toISOString(),
    sessionId,
    projectId,
  )
  return stripSecrets(
    rowMessage({
      ...row,
      usage: row.usage ? JSON.stringify(row.usage) : null,
      tools: row.tools.length ? JSON.stringify(row.tools) : null,
    }),
  )
}

function updateMessage(db, projectId, sessionId, messageId, patch) {
  getSessionRow(db, projectId, sessionId)
  assertId(messageId, '消息编号')
  const current = db
    .prepare('SELECT * FROM agent_messages WHERE id=? AND project=? AND session=?')
    .get(messageId, projectId, sessionId)
  if (!current) throw Error('找不到消息')
  const next = {
    content: patch && Object.hasOwn(patch, 'content') ? String(patch.content || '') : current.content,
    status: patch && STATUSES.has(patch.status) ? patch.status : current.status,
    usage: patch && Object.hasOwn(patch, 'usage') ? cleanUsage(patch.usage) : parseJson(current.usage, null),
    tools: patch && Object.hasOwn(patch, 'tools') ? (Array.isArray(patch.tools) ? patch.tools : []) : parseJson(current.tools, []),
  }
  db.prepare('UPDATE agent_messages SET content=?, status=?, usage=?, tools=?, meta=? WHERE id=? AND project=? AND session=?').run(
    next.content,
    next.status,
    next.usage ? JSON.stringify(next.usage) : null,
    next.tools.length ? JSON.stringify(next.tools) : null,
    patch?.meta ? JSON.stringify(stripSecrets({ ...parseJson(current.meta, {}), ...patch.meta })) : current.meta,
    messageId,
    projectId,
    sessionId,
  )
  db.prepare('UPDATE agent_sessions SET updated=? WHERE id=? AND project=?').run(
    new Date().toISOString(),
    sessionId,
    projectId,
  )
  return stripSecrets(
    rowMessage(
      db.prepare('SELECT * FROM agent_messages WHERE id=? AND project=? AND session=?').get(messageId, projectId, sessionId),
    ),
  )
}

function removeSession(db, projectId, sessionId) {
  getSessionRow(db, projectId, sessionId)
  db.prepare('DELETE FROM agent_messages WHERE project=? AND session=?').run(projectId, sessionId)
  db.prepare('DELETE FROM agent_sessions WHERE id=? AND project=?').run(sessionId, projectId)
  return { ok: true }
}

function exportSession(db, projectId, sessionId) {
  return stripSecrets(getSession(db, projectId, sessionId))
}

module.exports = {
  attachSessions,
  recoverInterrupted,
  listSessions,
  createSession,
  renameSession,
  getSession,
  appendMessage,
  updateMessage,
  removeSession,
  exportSession,
}
