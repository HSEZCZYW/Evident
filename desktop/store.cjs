const { DatabaseSync } = require('node:sqlite')
const { randomUUID, createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const stamp = () => new Date().toISOString()
const record = (item) => ({ ...item, id: randomUUID(), at: stamp() })
const MAX_SYNC_MINUTES = 35791
const TASK_RUNTIME_FIELDS = ['mirror', 'mirrorFiles', 'lastSync', 'lastSyncFiles', 'syncError']

let benchCache = null
let domainCache = null
let versionCache = ''
function bench() {
  if (!benchCache) benchCache = require('../bench/clustering.cjs')
  return benchCache
}
function domain() {
  if (!domainCache) domainCache = require('./domain.mjs')
  return domainCache
}
function version() {
  if (!versionCache) versionCache = sha(readFileSync(require.resolve('../bench/clustering.cjs')))
  return versionCache
}
function normalizeSyncMinutes(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_SYNC_MINUTES
    ? value
    : 0
}
function stripRuntime(task) {
  const next = { ...task }
  for (const field of TASK_RUNTIME_FIELDS) delete next[field]
  return next
}
function sanitizeTask(task, previous, { restore = false } = {}) {
  if (!task || typeof task !== 'object') return task
  const next = stripRuntime(task)
  if (restore) next.syncMinutes = 0
  else if (task.syncMinutes === undefined && previous)
    next.syncMinutes = normalizeSyncMinutes(previous.syncMinutes)
  else next.syncMinutes = normalizeSyncMinutes(task.syncMinutes)
  if (previous && !restore) {
    const rebound = previous.remote !== next.remote || previous.path !== next.path
    if (!rebound) {
      for (const field of TASK_RUNTIME_FIELDS) {
        if (previous[field] !== undefined) next[field] = previous[field]
      }
    }
  }
  if (typeof next.syncError !== 'string') next.syncError = ''
  return next
}
function synthetic(method, dataset, seed) {
  const b = bench()
  return record({
    method,
    dataset,
    seed: String(seed),
    metrics: b.run(method, dataset, Number(seed)),
    source: '内置合成数据 · 逐种子生成样本与初始化',
    version: version(),
    params: { points: 400, groups: 4 },
    command: 'node bench/clustering.cjs "' + method + '" ' + dataset + ' ' + seed,
    environment: process.platform + ' · Node ' + process.versions.node,
    builtin: true,
  })
}
function project(name, example = false) {
  const data = record({
    name,
    runs: [],
    plans: [],
    papers: [],
    snapshots: [],
    claims: [],
    directions: {},
    manuscript: '',
    example,
  })
  if (example) {
    const b = bench()
    for (const dataset of [...b.datasets].reverse())
      for (const method of b.methods)
        for (let i = 1; i <= 10; i++) data.runs.push(synthetic(method, dataset, i))
    data.manuscript =
      '\\section{实验设计}\n在三个合成数据集上比较四种聚类方法。每种方法均使用相同的十个种子，每个种子同时决定数据生成和算法初始化。结果报告均值与样本标准差。'
  }
  return data
}

function validateProject(p) {
  if (
    !p ||
    typeof p.name !== 'string' ||
    !p.name.trim() ||
    typeof p.manuscript !== 'string' ||
    !p.directions ||
    typeof p.directions !== 'object' ||
    !['runs', 'plans', 'papers', 'snapshots'].every(
      (k) =>
        Array.isArray(p[k]) && p[k].every((x) => typeof x.id === 'string' && typeof x.at === 'string'),
    )
  )
    throw Error('项目文件格式无效')
  for (const field of ['tasks', 'journals']) {
    const entries = p[field] ?? []
    if (
      !Array.isArray(entries) ||
      entries.some(
        (x) =>
          typeof x.id !== 'string' ||
          typeof x.title !== 'string' ||
          typeof x[field === 'tasks' ? 'path' : 'text'] !== 'string',
      )
    )
      throw Error('目录或日志格式无效')
  }
  if (p.tableText !== undefined && typeof p.tableText !== 'string') throw Error('速绘表格格式无效')
  if (
    p.claims !== undefined &&
    (!Array.isArray(p.claims) ||
      p.claims.some(
        (x) =>
          typeof x.quote !== 'string' ||
          typeof x.dataset !== 'string' ||
          typeof x.metric !== 'string' ||
          !Array.isArray(x.runIds),
      ))
  )
    throw Error('结论记录无效')
  const { checkMetrics } = domain()
  for (const r of p.runs) {
    checkMetrics(r.metrics)
    if (![r.method, r.dataset, r.seed].every((x) => typeof x === 'string' && x.trim()))
      throw Error('实验记录格式无效')
  }
  for (const items of [p.papers, p.plans])
    if (items.some((x) => typeof x.title !== 'string')) throw Error('标题格式无效')
  if (
    p.snapshots.some(
      (x) =>
        typeof x.tex !== 'string' ||
        typeof x.dataset !== 'string' ||
        !Array.isArray(x.runIds) ||
        !Number.isInteger(x.precision) ||
        x.precision < 0 ||
        x.precision > 10,
    )
  )
    throw Error('表格格式无效')
  require('./mentor.mjs').validateMentor(p.mentor)
  require('./study.mjs').validateStudies(p.studies)
  require('./continuity.mjs').validateContinuity(p.continuity)
}

function jobOwnerIsLive(job) {
  if (!Number.isSafeInteger(job.cliPid) || job.cliPid < 1) return false
  try {
    process.kill(job.cliPid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

class Store {
  constructor(path, { initialize = true, recoverJobs = true } = {}) {
    this.path = path
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA busy_timeout=5000')
    try {
      if (initialize) {
        this.db.exec(
          'PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, project TEXT, data TEXT); CREATE TABLE IF NOT EXISTS prefs(key TEXT PRIMARY KEY,value TEXT)',
        )
        if (recoverJobs) this.transaction(() => {
          if (!this.list().length) this.create('我的研究')
        })
      }
      if (recoverJobs) this.recoverJobs()
    } catch (error) {
      this.close()
      throw error
    }
  }
  close() {
    this.db.close()
  }
  recoverJobs(cliOnly = false) {
    this.transaction(() => {
      for (const j of this.jobs())
        if (['running', 'pending'].includes(j.status) && (!cliOnly || j.cliPid) && !jobOwnerIsLive(j)) {
          this.job({ ...j, status: 'interrupted', error: '应用退出，任务已中断，可手动重试' })
          this.clearJobCancel(j.id)
        }
    })
  }
  pref(k, v) {
    if (v !== undefined) this.db.prepare('INSERT OR REPLACE INTO prefs VALUES (?,?)').run(k, v)
    return this.db.prepare('SELECT value FROM prefs WHERE key=?').get(k)?.value
  }
  list() {
    return this.db
      .prepare(
        "SELECT id,json_extract(data,'$.name') AS name,json_extract(data,'$.updated') AS updated,json_array_length(data,'$.runs') AS runs,json_array_length(data,'$.papers') AS papers,json_extract(data,'$.example') AS example FROM projects ORDER BY updated DESC",
      )
      .all()
  }
  create(name, example = false) {
    if (!name.trim()) throw Error('请输入项目名')
    return this.save(project(name.trim(), example))
  }
  get(id) {
    const row = this.db.prepare('SELECT data FROM projects WHERE id=?').get(id)
    if (!row) throw Error('找不到项目')
    return JSON.parse(row.data)
  }
  save(p) {
    p.updated = stamp()
    this.db.prepare('INSERT OR REPLACE INTO projects VALUES (?,?)').run(p.id, JSON.stringify(p))
    return p
  }
  change(id, action) {
    return this.transaction(() => this.applyChange(id, action))
  }
  applyChange(id, { field, value }) {
    const p = this.get(id)
    switch (field) {
      case 'document':
        p.snapshots = value.snapshots
        p.manuscript = value.manuscript
        break
      case 'append': {
        const { checkMetrics } = domain()
        const rows = require('./study.mjs').studyImportRows(value, p)
        if (!rows.length && value.length) return p
        for (const item of rows) {
          checkMetrics(item.metrics)
          p.runs.push(record(item))
        }
        break
      }
      case 'exclude': {
        const run = p.runs.find((r) => r.id === value)
        if (!run) throw Error('找不到记录')
        run.excluded = !run.excluded
        break
      }
      case 'mentor':
        p.mentor = require('./mentor.mjs').applyMentorAction(p, value, record)
        break
      case 'study':
        p.studies = require('./study.mjs').studyAction(p, value, record)
        break
      case 'continuity':
        p.continuity = require('./continuity.mjs').applyContinuityAction(p, value, record, this.jobs(id))
        break
      case 'name':
      case 'directions':
      case 'manuscript':
      case 'plans':
      case 'journals':
      case 'autoRoots':
      case 'tableText':
      case 'styles':
      case 'claims':
      case 'papers':
      case 'snapshots':
      case 'watchRoots':
      case 'flow':
        p[field] = value
        break
      case 'tasks': {
        if (!Array.isArray(value)) throw Error('目录或日志格式无效')
        const previous = p.tasks || []
        const prevById = new Map(previous.map((task) => [task && task.id, task]))
        // Remember manual removals so a watcher event cannot immediately re-add them.
        const removed = new Set(p.ignoredTaskPaths || [])
        const kept = new Set(value.map((t) => t && t.id))
        for (const task of previous) {
          if (!task.remote && !kept.has(task.id)) removed.add(task.path)
        }
        for (const task of value) if (task && !task.remote) removed.delete(task.path)
        p.ignoredTaskPaths = [...removed]
        p.tasks = value.map((task) => sanitizeTask(task, task && prevById.get(task.id)))
        break
      }
      default:
        throw Error('未知操作')
    }
    validateProject(p)
    return this.save(p)
  }
  updateTaskRuntime(id, taskId, patch, guard) {
    return this.transaction(() => this.applyTaskRuntime(id, taskId, patch, guard))
  }
  applyTaskRuntime(id, taskId, patch, guard) {
    if (!patch || typeof patch !== 'object') return null
    const p = this.get(id)
    const task = (p.tasks || []).find((item) => item && item.id === taskId)
    if (!task) return null
    if (typeof guard === 'function' && !guard(task)) return null
    let changed = false
    for (const field of TASK_RUNTIME_FIELDS) {
      if (!Object.hasOwn(patch, field)) continue
      const value = patch[field]
      if (field === 'mirror') {
        if (typeof value !== 'string' || !value.trim()) continue
      } else if (field === 'mirrorFiles') {
        if (!Array.isArray(value)) continue
      } else if (field === 'syncError') {
        if (typeof value !== 'string') continue
      } else if (field === 'lastSync') {
        if (typeof value !== 'string') continue
      } else if (field === 'lastSyncFiles') {
        if (!Number.isFinite(value)) continue
      }
      task[field] = value
      changed = true
    }
    if (!changed) return null
    validateProject(p)
    return this.save(p)
  }
  restore(text) {
    const { schema, data } = JSON.parse(text)
    if (schema !== 1) throw Error('不支持此备份版本')
    validateProject(data)
    const clean = {
      ...data,
      tasks: (data.tasks || []).map((task) => sanitizeTask(task, null, { restore: true })),
      ...(data.studies ? { studies: data.studies.map((study) => ({
        ...study, ...require('./study.mjs').normalizeStudy(study),
      })) } : {}),
    }
    return this.save({ ...clean, id: randomUUID(), name: data.name + ' · 恢复' })
  }
  jobs(id) {
    const rows = id
      ? this.db.prepare('SELECT data FROM jobs WHERE project=? ORDER BY rowid DESC').all(id)
      : this.db.prepare('SELECT data FROM jobs ORDER BY rowid').all()
    return rows.map((row) => JSON.parse(row.data))
  }
  job(j) {
    this.db
      .prepare('INSERT INTO jobs VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(j.id, j.project, JSON.stringify(j))
  }
  requestJobCancel(id) {
    this.pref('jobCancel:' + id, '1')
  }
  jobCancelRequested(id) {
    return this.pref('jobCancel:' + id) === '1'
  }
  clearJobCancel(id) {
    this.db.prepare('DELETE FROM prefs WHERE key=?').run('jobCancel:' + id)
  }
  transaction(fn) {
    if (this.db.isTransaction) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
}
module.exports = { Store, record, stamp, synthetic, sha, validateProject }
