'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createInterface } = require('node:readline')
const { DatabaseSync } = require('node:sqlite')
const { hasTable, snapshot, list: liveActivity } = require('./activity.cjs')
const sessions = require('./agent/sessions.cjs')
const { readRoom } = require('./model-room.cjs')
const { redact } = require('./agent/secrets.cjs')
const general = require('./chat-scope.json')

const normalizePath = (value) => {
  if (!value) return ''
  return path.normalize(process.platform === 'win32' ? value.replace(/^\\\\\?\\(?:(UNC)\\)?/i, (_, unc) => unc ? '\\\\' : '') : value)
}

function codexThreads(home, id) {
  let files
  try {
    files = fs.readdirSync(home)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const state = files.filter((name) => /^state_\d+\.sqlite$/.test(name))
    .sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]))[0]
  if (!state) return []
  const db = new DatabaseSync(path.join(home, state), { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=2000')
    const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(({ name }) => name))
    if (!['id', 'cwd', 'title', 'updated_at', 'rollout_path'].every((name) => columns.has(name))) return []
    const fields = 'id,cwd,title,updated_at,rollout_path'
    const own = columns.has('agent_role') ? " AND COALESCE(agent_role,'')=''" : ''
    if (id) return db.prepare('SELECT ' + fields + " FROM threads WHERE id=?" + own).all(id)
    const visible = columns.has('archived') ? ' AND COALESCE(archived,0)=0' : ''
    return db.prepare('SELECT ' + fields + " FROM threads WHERE cwd<>''" + own + visible + ' ORDER BY updated_at DESC LIMIT 1000').all()
  } finally {
    db.close()
  }
}

function entryFor(row) {
  const updated = Number(row.updated_at)
  return { id: row.id, source: 'codex', title: redact(row.title || 'Codex 对话'),
    updated: Number.isFinite(updated) ? new Date(updated < 1e12 ? updated * 1000 : updated).toISOString() : '',
    directory: normalizePath(row.cwd) }
}

function nativeSummary(store) {
  const { db } = store
  const hasMeta = db.prepare('PRAGMA table_info(agent_messages)').all().some(({ name }) => name === 'meta')
  const rows = hasTable(db, 'agent_sessions') ? db.prepare(`
    SELECT s.id,s.project,s.title,s.updated,s.mode,m.status,${hasMeta ? 'm.meta' : 'NULL'} AS meta
    FROM agent_sessions s JOIN agent_messages m ON m.rowid=(
      SELECT rowid FROM agent_messages WHERE session=s.id AND project=s.project AND role='assistant'
      ORDER BY created DESC,rowid DESC LIMIT 1
    ) ORDER BY s.updated DESC
  `).all() : []
  const jobs = hasTable(db, 'model_room_jobs') ? db.prepare(
    "SELECT id,project,status,json_extract(data,'$.text') AS text,json_extract(data,'$.created') AS created," +
    "json_extract(data,'$.updated') AS updated,json_extract(data,'$.label') AS label," +
    "COALESCE(json_extract(data,'$.result.meta'), json_extract(data,'$.meta')) AS meta FROM model_room_jobs"
  ).all() : []
  const groups = new Map()
  const live = new Set(liveActivity(db, 'room').map(({ id }) => id))
  function push(id, entry) {
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(entry)
  }
  for (const row of rows) push(row.project, { id: row.id, source: 'chat', title: row.title, updated: row.updated,
    status: row.status, mode: row.mode, meta: JSON.parse(row.meta || 'null') })
  for (const job of jobs) push(job.project, { id: job.id, source: 'room', title: String(job.text || '聊天室任务').split(/\r?\n/)[0].slice(0, 96),
    label: job.label, meta: JSON.parse(job.meta || 'null'), status: job.status === 'running' && !live.has(job.id) ? 'interrupted' : job.status,
    updated: job.updated || job.created })
  return [general, ...store.list()].map((project) => ({
    id: project.id, name: project.name, source: 'evident',
    conversations: (groups.get(project.id) || []).sort((a, b) => String(b.updated).localeCompare(String(a.updated))),
  }))
}

function historyList(store, { source = 'evident', home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex') } = {}) {
  if (!['evident', 'codex', 'all'].includes(source)) throw Error('会话来源无效')
  const projects = source === 'codex' ? [] : snapshot(store.db, () => nativeSummary(store))
  if (source !== 'evident') {
    const groups = new Map()
    for (const row of codexThreads(home)) {
      const entry = entryFor(row)
      const key = process.platform === 'win32' ? entry.directory.toLowerCase() : entry.directory
      if (!groups.has(key)) groups.set(key, {
        id: key, source: 'codex', directory: entry.directory,
        name: path.basename(entry.directory) || entry.directory, conversations: [],
      })
      groups.get(key).conversations.push(entry)
    }
    projects.push(...groups.values())
  }
  return projects
}

function fromLog(line) {
  let record
  try { record = JSON.parse(line) } catch { return null }
  const item = record.payload
  if (record.type !== 'response_item' || item?.type !== 'message' || !['user', 'assistant'].includes(item.role) ||
      (item.phase && !['commentary', 'final_answer'].includes(item.phase)) || !Array.isArray(item.content)) return null
  const type = item.role === 'user' ? 'input_text' : 'output_text'
  const text = item.content.filter((entry) => entry.type === type && typeof entry.text === 'string' &&
    !/^\s*(?:<environment_context>|<permissions instructions>|<skills_instructions>|# AGENTS\.md instructions)/.test(entry.text))
    .map((entry) => redact(entry.text)).join('\n').trim()
  if (!text) return null
  // 不在单条消息上静默截断；总量与条数上限由 transcript() 统一执行并标记 truncated。
  return { role: item.role, content: text, created: record.timestamp, phase: item.phase }
}

async function transcript(home, file) {
  const target = await fs.promises.realpath(normalizePath(file))
  const profiles = await Promise.all(['sessions', 'archived_sessions'].map((name) =>
    fs.promises.realpath(path.join(home, name)).catch(() => '')))
  const valid = profiles.filter(Boolean).some((root) => {
    const rel = path.relative(root, target)
    return rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
  })
  if (!valid || !/^rollout-.+\.jsonl$/i.test(path.basename(target))) throw Error('会话文件位于 Codex 历史目录之外')
  const stat = await fs.promises.stat(target)
  if (!stat.isFile()) throw Error('会话文件无效')
  const size = stat.size
  const start = Math.max(0, size - 32 * 1024 ** 2)
  const input = fs.createReadStream(target, { encoding: 'utf8', start })
  const lines = createInterface({ input, crlfDelay: Infinity })
  const messages = []
  let chars = 0
  let truncated = start > 0
  let partial = start > 0
  try {
    for await (const line of lines) {
      if (partial) { partial = false; continue }
      const message = fromLog(line)
      if (!message) continue
      messages.push(message)
      chars += message.content.length
      while (messages.length > 300 || chars > 500000) {
        chars -= messages.shift().content.length
        truncated = true
      }
    }
  } finally {
    lines.close()
    input.destroy()
  }
  return { messages, truncated }
}

async function historyShow(store, { source, project, id, home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex') }) {
  if (typeof id !== 'string' || !id.trim()) throw Error('请选择会话')
  if (source === 'codex') {
    const [row] = codexThreads(home, id)
    if (!row) throw Error('找不到 Codex 会话')
    return { ...entryFor(row), ...await transcript(home, row.rollout_path) }
  }
  if (typeof project !== 'string' || !project) throw Error('请选择 Evident 项目')
  const { name } = project === general.id ? general : store.get(project)
  if (source === 'chat') {
    if (!hasTable(store.db, 'agent_sessions')) throw Error('找不到会话')
    return { source, project, projectName: name, ...sessions.getSession(store.db, project, id) }
  }
  if (source === 'room') {
    const job = readRoom(store.db, project).jobs.find((item) => item.id === id)
    if (!job) throw Error('找不到聊天室任务')
    return { source, project, projectName: name, job }
  }
  throw Error('会话来源无效')
}

module.exports = { historyList, historyShow }
