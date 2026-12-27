'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const secrets = require('./agent/secrets.cjs')
const activity = require('./activity.cjs')
const localModels = new Map([
  ['dsh', 'DeepSeek · DSH'],
  ['codex', 'GPT · Codex Medium'],
  ['codex-design', 'GPT-6.3 Astra · 设计'],
  ['grok', 'Grok Build'],
])

function apiEndpoint(input) {
  let url
  try {
    url = new URL(String(input || '').trim())
  } catch {
    throw Error('请输入有效的 API 地址')
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw Error('请输入 HTTPS 地址，或本机 HTTP 地址。地址中不能包含凭据、查询参数或片段')
  }
  return url.href.replace(/\/+$/, '')
}

function profileFor(target, connection, origin) {
  const profile = { origin, provider: target, model: '', effort: 'default' }
  if (connection) return { ...profile, provider: 'custom', label: connection.name, model: secrets.redact(connection.model) }
  if (target === 'codex-design') return { ...profile, provider: 'codex', model: 'gpt-6.3-astra', effort: 'high' }
  if (target === 'codex') return { ...profile, effort: 'medium' }
  return profile
}

function safeResult(result, profile) {
  const text = secrets.redact(result.text).trim()
  if (!text) throw Error('模型没有返回文本')
  const { reportedModel, reportedEffort, ...fields } = result
  return {
    ...fields,
    meta: { ...profile, reportedModel, reportedEffort, finished: new Date().toISOString() },
    text: text.slice(0, 16000),
    truncated: Boolean(result.truncated || text.length > 16000),
  }
}

function readRoom(db, project) {
  function read(table) {
    if (!activity.hasTable(db, table)) return []
    return db.prepare('SELECT data FROM ' + table + ' WHERE project=? ORDER BY rowid').all(project)
      .map((row) => JSON.parse(row.data))
  }
  return activity.snapshot(db, () => {
    const live = new Set(activity.list(db, 'room').map(({ id }) => id))
    const jobs = read('model_room_jobs').map((job) => job.status === 'running' && !live.has(job.id)
      ? { ...job, status: 'interrupted', error: '应用已退出，运行中断' } : job)
    return { jobs, connections: read('model_room_connections') }
  })
}

function createRoom({ db, userData, providers, notify = () => {}, pickDirectory, pickGrok, allowPaths = false }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_room_jobs(
      id TEXT PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS model_room_project ON model_room_jobs(project);
    CREATE TABLE IF NOT EXISTS model_room_connections(
      id TEXT PRIMARY KEY, project TEXT NOT NULL, data TEXT NOT NULL
    );
  `)
  const saveJob = db.prepare('UPDATE model_room_jobs SET status=?,data=? WHERE id=?')
  const addJob = db.prepare('INSERT INTO model_room_jobs VALUES (?,?,?,?)')
  const readJob = db.prepare('SELECT data FROM model_room_jobs WHERE id=? AND project=?')
  const listJobs = db.prepare('SELECT data FROM model_room_jobs WHERE project=? ORDER BY rowid')
  const listConnections = db.prepare('SELECT data FROM model_room_connections WHERE project=? ORDER BY rowid')
  const readConnection = db.prepare('SELECT data FROM model_room_connections WHERE id=? AND project=?')
  const saveConnection = db.prepare(`INSERT INTO model_room_connections VALUES (?,?,?)
    ON CONFLICT(id) DO UPDATE SET data=excluded.data`)
  const readGrok = db.prepare("SELECT value FROM prefs WHERE key='model-room-grok'")
  const saveGrok = db.prepare("INSERT OR REPLACE INTO prefs VALUES ('model-room-grok',?)")
  const active = new Map()
  const directories = new Map()
  const allRunningJobs = db.prepare('SELECT data FROM model_room_jobs WHERE id=?')

  function update(job, fields) {
    Object.assign(job, fields, { updated: new Date().toISOString() })
    saveJob.run(job.status, JSON.stringify(job), job.id)
    notify(job.project)
  }

  function recover() {
    activity.discardStale(db, 'room')
    const live = new Set(activity.list(db, 'room').map(({ id }) => id))
    for (const { data } of db.prepare("SELECT data FROM model_room_jobs WHERE status='running'").all()) {
      const job = JSON.parse(data)
      if (!live.has(job.id)) update(job, { status: 'interrupted', error: '应用已退出，运行中断' })
    }
  }

  activity.atomic(db, () => { activity.attach(db); recover() })

  function runningJobs() {
    return activity.list(db, 'room').flatMap(({ id }) => {
      const row = allRunningJobs.get(id)
      return row ? [JSON.parse(row.data)] : []
    })
  }

  function connectionFor(project, id) {
    const connection = readConnection.get(id, project)
    if (!connection) throw Error('找不到此模型连接')
    return JSON.parse(connection.data)
  }

  function state(project) {
    const running = runningJobs().filter((job) => job.project === project)
    return {
      jobs: listJobs.all(project).map((row) => JSON.parse(row.data)),
      connections: listConnections.all(project).map((row) => JSON.parse(row.data)),
      availability: providers.status(readGrok.get()?.value),
      directory: directories.get(project) || '',
      busyTargets: running.map((job) => job.target),
    }
  }

  function requireSlot({ id, directory }, writes) {
    const normalize = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
    for (const job of runningJobs()) {
      if (id && job.id === id) throw Error('此任务已在运行中')
      if (!directory || !job.directory || (!writes && !job.activeWrite)) continue
      const relative = path.relative(normalize(job.directory), normalize(directory))
      const reverse = path.relative(normalize(directory), normalize(job.directory))
      const inside = (value) =>
        !path.isAbsolute(value) && value !== '..' && !value.startsWith('..' + path.sep)
      if (inside(relative) || inside(reverse)) throw Error('同一目录有读写冲突，请等当前任务返回')
    }
  }

  async function review(job, effort, signal) {
    const profile = { ...profileFor('codex', null, allowPaths ? 'cli' : 'desktop'), effort, mode: 'review' }
    update(job, { stage: effort, stageMeta: profile, error: '' })
    const result = safeResult(await providers.review(job, effort, signal), profile)
    signal.throwIfAborted()
    update(job, { [effort]: result })
    if (effort === 'medium' && result.verdict === 'escalate' && job.reviewMode === 'auto') {
      return review(job, 'high', signal)
    }
  }

  function track(job, work) {
    const controller = new AbortController()
    const cancellation = activity.watch(db, job.id, () => interrupt(job.project, job.id))
    const entry = { job, controller }
    active.set(job.id, entry)
    entry.promise = Promise.resolve().then(async () => {
      try {
        controller.signal.throwIfAborted()
        await work(controller.signal)
        if (!cancellation.check() && !controller.signal.aborted) update(job, { status: 'completed' })
      } catch (error) {
        if (!controller.signal.aborted) {
          update(job, { status: 'failed', error: secrets.redact(error.message).slice(0, 500) })
        }
      } finally {
        cancellation.close()
        activity.release(db, job.id)
        active.delete(job.id)
        notify(job.project)
      }
    })
  }

  function send(project, input) {
    const text = secrets.redact(input.text).trim()
    if (!text || text.length > 10000) throw Error('请输入 1 至 10000 字的任务')
    const target = String(input.target || '')
    const connection = localModels.has(target) ? null : connectionFor(project, target)
    const grokPath = readGrok.get()?.value
    if (!connection && !providers.status(grokPath)[target]) throw Error('此本机模型尚未配置')
    if (connection && !secrets.hasKey(userData, connection.id)) throw Error('请保存此连接的 API Key')
    const selected = !connection && (allowPaths && input.directory || (input.useDirectory && directories.get(project)))
    const directory = selected ? fs.realpathSync(selected) : ''
    if (directory && !fs.statSync(directory).isDirectory()) throw Error('请选择本机工作目录')
    const write = target === 'dsh' && input.write === true
    if (write && !directory) throw Error('授权 DSH 写入前请选择工作目录')
    requireSlot({ directory }, write)

    let reference = ''
    let referenceMeta
    if (input.referenceId) {
      const row = readJob.get(input.referenceId, project)
      if (!row) throw Error('找不到引用的任务')
      const referenced = JSON.parse(row.data)
      const part = input.referencePart
      if (!['result', 'medium', 'high'].includes(part) || !referenced[part]?.text)
        throw Error('找不到引用的回复')
      reference = referenced[part].text.slice(0, 4000)
      referenceMeta = referenced[part].meta || { label: part === 'result' ? referenced.label : 'Codex · ' + part }
      if (input.includeReferenceTask === true) {
        reference = '原任务\n' + referenced.text.slice(0, 2000) + '\n\n已回传的回复\n' + reference
      }
    }
    const job = {
      id: randomUUID(),
      project,
      target,
      label: connection?.name || localModels.get(target),
      meta: profileFor(target, connection, allowPaths ? 'cli' : 'desktop'),
      text,
      reference,
      referenceMeta,
      ...(input.referenceId ? { referenceId: input.referenceId, referencePart: input.referencePart,
        includeReferenceTask: input.includeReferenceTask === true } : {}),
      directory,
      origin: allowPaths ? 'cli' : 'desktop',
      write,
      activeWrite: write,
      reviewMode:
        target === 'dsh' && ['medium', 'auto'].includes(input.reviewMode) ? input.reviewMode : 'off',
      created: new Date().toISOString(),
      status: 'running',
      stage: 'dispatch',
    }
    activity.claim(db, { id: job.id, kind: 'room', project, resource: job.id })
    addJob.run(job.id, project, job.status, JSON.stringify(job))
    track(job, async (signal) => {
      const result = safeResult(await providers.dispatch(job, { signal, connection, grokPath }), job.meta)
      signal.throwIfAborted()
      update(job, { result })
      if (job.reviewMode !== 'off') await review(job, 'medium', signal)
    })
    return { ...state(project), jobId: job.id }
  }

  function requestReview(project, { jobId, effort }) {
    const row = readJob.get(jobId, project)
    const job = row && JSON.parse(row.data)
    if (job?.target !== 'dsh' || !job.result || !['medium', 'high'].includes(effort))
      throw Error('此任务无法复核')
    if (job[effort] || (effort === 'high' && !['issues', 'escalate'].includes(job.medium?.verdict))) {
      throw Error('该复核已完成，或当前无需 High')
    }
    if (!providers.status(readGrok.get()?.value).codex) throw Error('未找到本机 Codex CLI')
    const directory = job.directory ? fs.realpathSync(job.directory) : ''
    requireSlot({ ...job, directory }, false)
    activity.claim(db, { id: job.id, kind: 'room', project, resource: job.id })
    update(job, { directory, status: 'running', stage: effort, error: '', activeWrite: false })
    track(job, (signal) => review(job, effort, signal))
    return { ...state(project), jobId: job.id }
  }

  function interrupt(project, jobId) {
    const entry = active.get(jobId)
    if (
      !entry ||
      entry.job.project !== project ||
      entry.controller.signal.aborted ||
      entry.job.status !== 'running'
    )
      return false
    entry.controller.abort()
    update(entry.job, { status: 'interrupted', error: '运行已停止，已回传的结果仍可查看' })
    return true
  }

  return {
    async wait(project, id) {
      await active.get(id)?.promise
      const row = readJob.get(id, project)
      if (!row) throw Error('找不到此任务')
      return JSON.parse(row.data)
    },
    dispose() {
      for (const { job } of active.values()) interrupt(job.project, job.id)
    },
    async handle(input) {
      const project = input.id
      switch (input.op) {
        case 'state':
          return state(project)
        case 'send':
          return activity.atomic(db, () => { recover(); return send(project, input) })
        case 'review':
          return activity.atomic(db, () => { recover(); return requestReview(project, input) })
        case 'stop':
          return { stopped: interrupt(project, input.jobId) || activity.cancel(db, 'room', project, input.jobId) }
        case 'directory': {
          const directory = await pickDirectory()
          if (directory) directories.set(project, fs.realpathSync(directory))
          return state(project)
        }
        case 'clearDirectory':
          directories.delete(project)
          return state(project)
        case 'grok': {
          const file = allowPaths && input.file ? input.file : await pickGrok()
          if (file) {
            const expected = process.platform === 'win32' ? 'grok.exe' : 'grok'
            if (path.basename(file).toLowerCase() !== expected)
              throw Error('请选择官方 Grok Build CLI 的 ' + expected)
            if (!fs.statSync(file).isFile()) throw Error('请选择 Grok CLI 可执行文件')
            saveGrok.run(file)
          }
          return state(project)
        }
        case 'saveConnection': {
          const previous = input.connectionId ? connectionFor(project, input.connectionId) : null
          const name = String(input.name || '').trim()
          const model = String(input.model || '').trim()
          if (!name || name.length > 60 || !model || model.length > 150)
            throw Error('请填写模型名称及模型 ID')
          const baseUrl = apiEndpoint(input.baseUrl)
          const id = previous?.id || 'room-' + randomUUID()
          if (input.key?.trim()) await secrets.saveKey(userData, id, input.key)
          else if (!previous || baseUrl !== previous.baseUrl || !secrets.hasKey(userData, id)) {
            throw Error('添加模型或更改 API 地址时，请输入 API Key')
          }
          saveConnection.run(id, project, JSON.stringify({ id, name, baseUrl, model }))
          return state(project)
        }
        default:
          throw Error('未知的聊天室操作')
      }
    },
  }
}

module.exports = { createRoom, readRoom, apiEndpoint, localModels }
