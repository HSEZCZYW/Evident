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
const RESULT_LIMIT = 16000
const REFERENCE_LIMIT = 4000
const TASK_LIMIT = 2000
const RESULT_TRUNCATION = '\n…【回复已截断，证据不完整；仅保留首尾】…\n'

// Keep both ends of long text so quotes and replies do not silently lose the conclusion or tail evidence.
function clipMiddle(value, limit, marker = '\n…【内容已截断，仅保留首尾】…\n', forceMarker = false) {
  const text = String(value ?? '')
  if (text.length <= limit && !forceMarker) return { text, truncated: false }
  const note = String(marker)
  if (limit <= 0) return { text: '', truncated: true }
  if (note.length + 2 > limit) return { text: note.slice(0, limit), truncated: true }
  const available = limit - note.length
  const head = Math.ceil(available / 2)
  const tail = available - head
  const suffix = tail > 0 ? text.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '') : ''
  return { text: text.slice(0, head).replace(/[\uD800-\uDBFF]$/, '') + note + suffix, truncated: true }
}

function parseDshDispatch(text) {
  const matches = [...String(text ?? '').matchAll(/```evident-dsh\s*([\s\S]*?)```/g)]
  if (!matches.length) return null
  let parsed
  try {
    parsed = JSON.parse(matches.at(-1)[1])
  } catch {
    throw Error('Grok 给出的 DeepSeek 派工块不是有效 JSON')
  }
  const task = String(parsed?.text ?? '').trim()
  if (!task || task.length > 10000) throw Error('Grok 给出的 DeepSeek 任务无效')
  return { text: task, write: parsed?.write === true }
}

function quoteText(text, limit, detail, appendMarker = false) {
  const body = String(text ?? '')
  const marker = `\n…【${detail}】…\n`
  if (body.length <= limit) {
    if (!appendMarker) return { text: body, truncated: false }
    const suffix = (body ? '\n' : '') + marker.trim()
    if (body.length + suffix.length <= limit) return { text: body + suffix, truncated: true }
  }
  return clipMiddle(body, limit, marker, appendMarker)
}

function acceptanceFor(job) {
  const accepted = job.acceptance?.accepted === true
  const reasons = []
  if (job.referenceInfo?.sourceIncomplete) reasons.push('引用来源不完整，需核对')
  if (job.status === 'failed' || job.status === 'interrupted') reasons.push('任务未正常结束，需核对')
  if (job.medium?.truncated || job.high?.truncated) reasons.push('复核回复被截断，需核对')
  if (job.result?.toolErrors > 0) reasons.push(`DSH 报告 ${job.result.toolErrors} 次工具失败，需核对`)
  if (job.result?.truncated) reasons.push('回复已截断，证据不完整，需核对')
  for (const [effort, label] of [['medium', 'Medium'], ['high', 'High']]) {
    const verdict = job[effort]?.verdict
    if (verdict === 'inconclusive') reasons.push(`${label} 复核证据不足，需核对`)
    else if (verdict === 'issues') reasons.push(`${label} 复核发现问题，需核对`)
    else if (verdict === 'escalate' && (effort === 'high' || !job.high))
      reasons.push(`${label} 复核要求进一步检查，需核对`)
  }
  return {
    status: accepted ? 'accepted' : reasons.length ? 'needs_review' : 'unaccepted',
    accepted,
    reasons,
  }
}

function withAcceptance(job) {
  return { ...job, acceptance: acceptanceFor(job) }
}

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
  const clipped = clipMiddle(text, RESULT_LIMIT, RESULT_TRUNCATION)
  return {
    ...fields,
    meta: { ...profile, reportedModel, reportedEffort, finished: new Date().toISOString() },
    text: clipped.text,
    truncated: Boolean(result.truncated || clipped.truncated),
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
    const jobs = read('model_room_jobs').map((job) => withAcceptance(
      job.status === 'running' && !live.has(job.id)
        ? { ...job, status: 'interrupted', error: '应用已退出，运行中断' } : job,
    ))
    return { jobs, connections: read('model_room_connections') }
  })
}

function createRoom({ db, userData, providers, notify = () => {}, pickDirectory, pickGrok, allowPaths = false, prepareHandoff }) {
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
    job.acceptance = acceptanceFor(job)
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
      jobs: listJobs.all(project).map((row) => withAcceptance(JSON.parse(row.data))),
      connections: listConnections.all(project).map((row) => JSON.parse(row.data)),
      availability: providers.status(readGrok.get()?.value),
      directory: directories.get(project) || '',
      busyTargets: running.map((job) => job.target),
    }
  }

  function requireSlot({ id, directory }, writes, ignoreId) {
    const normalize = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
    for (const job of runningJobs()) {
      if (ignoreId && job.id === ignoreId) continue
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
    // Refresh the attached evidence inside the same transaction that claims this job.
    if (input.handoff) {
      if (!prepareHandoff) throw Error('当前入口不能附加实验交接卡')
      input = prepareHandoff(input)
    }
    const text = secrets.redact(input.text).trim()
    if (!text || text.length > 10000) throw Error('请输入 1 至 10000 字的任务')
    const target = String(input.target || '')
    const connection = localModels.has(target) ? null : connectionFor(project, target)
    const grokPath = readGrok.get()?.value
    if (!connection && !providers.status(grokPath)[target]) throw Error('此本机模型尚未配置')
    if (connection && !secrets.hasKey(userData, connection.id)) throw Error('请保存此连接的 API Key')
    const selected =
      input.lockedDirectory ||
      (!connection && (allowPaths && input.directory || (input.useDirectory && directories.get(project))))
    const directory = selected ? fs.realpathSync(selected) : ''
    if (directory && !fs.statSync(directory).isDirectory()) throw Error('请选择本机工作目录')
    if (input.commandDsh && target !== 'grok') throw Error('只有 Grok 可以指挥 DeepSeek')
    const commandDsh = target === 'grok' && input.commandDsh === true
    const dshWrite = commandDsh && input.dshWrite === true
    if (commandDsh && !directory) throw Error('指挥 DeepSeek 前请选择工作目录')
    if (commandDsh && !providers.status(grokPath).dsh) throw Error('未找到本机 DSH，不能指挥 DeepSeek')
    const write = (target === 'dsh' || target === 'grok') && input.write === true
    if (write && !directory) throw Error(target === 'grok' ? '授权 Grok 写入前请选择工作目录' : '授权 DSH 写入前请选择工作目录')
    if (dshWrite && !directory) throw Error('授权 DSH 写入前请选择工作目录')
    requireSlot({ directory }, write || dshWrite, input.ignoreJobId)

    let reference = ''
    let referenceMeta
    let referenceInfo
    if (input.referenceId) {
      const row = readJob.get(input.referenceId, project)
      if (!row) throw Error('找不到引用的任务')
      const referenced = JSON.parse(row.data)
      const part = input.referencePart
      if (!['result', 'medium', 'high'].includes(part) || !referenced[part]?.text)
        throw Error('找不到引用的回复')
      const quoted = quoteText(
        referenced[part].text,
        REFERENCE_LIMIT,
        `引用已截断，来源不完整；原始任务 ${referenced.id} · ${part}`,
        Boolean(referenced[part].truncated),
      )
      reference = quoted.text
      referenceMeta = referenced[part].meta || { label: part === 'result' ? referenced.label : 'Codex · ' + part }
      const includeTask = input.includeReferenceTask === true
      let taskTruncated = false
      if (input.includeReferenceTask === true) {
        const task = quoteText(
          referenced.text,
          TASK_LIMIT,
          `原任务已截断，来源不完整；原始任务 ${referenced.id} · 原任务`,
        )
        taskTruncated = task.truncated
        reference = '原任务\n' + task.text + '\n\n已回传的回复\n' + reference
      }
      const sourceTruncated = Boolean(referenced[part].truncated)
      referenceInfo = {
        jobId: referenced.id,
        part,
        truncated: quoted.truncated || taskTruncated,
        sourceTruncated,
        taskTruncated,
        includeTask,
        sourceIncomplete: quoted.truncated || taskTruncated || sourceTruncated,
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
      referenceInfo,
      ...(input.referenceId ? { referenceId: input.referenceId, referencePart: input.referencePart,
        includeReferenceTask: input.includeReferenceTask === true } : {}),
      directory,
      origin: allowPaths ? 'cli' : 'desktop',
      write,
      activeWrite: write || dshWrite,
      commandDsh,
      dshWrite,
      reviewMode:
        target === 'dsh' && ['medium', 'auto'].includes(input.reviewMode) ? input.reviewMode : 'off',
      created: new Date().toISOString(),
      status: 'running',
      stage: 'dispatch',
      acceptance: { status: 'unaccepted', accepted: false, reasons: [] },
    }
    activity.claim(db, { id: job.id, kind: 'room', project, resource: job.id })
    addJob.run(job.id, project, job.status, JSON.stringify(job))
    track(job, async (signal) => {
      const result = safeResult(await providers.dispatch(job, { signal, connection, grokPath }), job.meta)
      signal.throwIfAborted()
      update(job, { result })
      if (job.commandDsh) await dispatchFromGrok(job, result, signal)
      if (job.reviewMode !== 'off') await review(job, 'medium', signal)
    })
    return { ...state(project), jobId: job.id }
  }

  async function dispatchFromGrok(job, result, signal) {
    signal.throwIfAborted()
    let dispatch
    try {
      dispatch = parseDshDispatch(result.text)
    } catch (error) {
      update(job, { dispatchError: secrets.redact(error.message).slice(0, 500) })
      return
    }
    if (!dispatch) return
    try {
      const next = activity.atomic(db, () =>
        send(job.project, {
          target: 'dsh',
          text: dispatch.text,
          lockedDirectory: job.directory,
          write: Boolean(job.dshWrite && dispatch.write),
          reviewMode: 'off',
          referenceId: job.id,
          referencePart: 'result',
          ignoreJobId: job.id,
        }),
      )
      update(job, { dispatchJobId: next.jobId, dispatchError: '' })
      await active.get(next.jobId)?.promise
      signal.throwIfAborted()
    } catch (error) {
      update(job, { dispatchError: secrets.redact(error.message).slice(0, 500) })
    }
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
    update(job, {
      directory,
      status: 'running',
      stage: effort,
      error: '',
      activeWrite: false,
      acceptance: { accepted: false },
    })
    track(job, (signal) => review(job, effort, signal))
    return { ...state(project), jobId: job.id }
  }

  function decideAcceptance(project, { jobId, accepted, confirm }) {
    const row = readJob.get(jobId, project)
    const job = row && JSON.parse(row.data)
    if (!job) throw Error('找不到此任务')
    if (typeof accepted !== 'boolean') throw Error('验收状态无效')
    if (job.status === 'running') throw Error('任务运行中，暂不能验收')
    if (accepted) {
      if (!job.result) throw Error('此任务尚无可验收的回复')
      const { reasons } = acceptanceFor({ ...job, acceptance: { accepted: false } })
      if (reasons.length && confirm !== true) throw Error('存在需核对项，请核对后再确认验收')
      update(job, { acceptance: { accepted: true } })
    } else update(job, { acceptance: { accepted: false } })
    return state(project)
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
      return withAcceptance(JSON.parse(row.data))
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
        case 'accept':
          return activity.atomic(db, () => decideAcceptance(project, input))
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

module.exports = { createRoom, readRoom, apiEndpoint, localModels, clipMiddle, parseDshDispatch }
