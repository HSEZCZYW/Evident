'use strict'

// 统一执行服务：桌面 IPC、CLI 与真实队列执行链路共用 A+B+E 领域层。
const {
  planExecution, submitExecutionPlan, planCancellation, diffExecutionPlans,
  verifyPlanIntegrity: verifyPlanIntegrityBase,
  issuanceKeyForStore, planValidity, assertPlanCurrent,
} = require('./execution-plan.cjs')
const { preflight } = require('./preflight.cjs')
const {
  verifyExecutionResults, recoverySnapshot, deriveExecutionState,
} = require('./execution-proof.cjs')

const SNAPSHOT_PREFIX = 'execution:history:'
const MAX_HISTORY = 20
const REQUEST_KEYS = [
  'studyId', 'datasets', 'methods', 'seeds', 'retryFailed', 'pilot', 'limit', 'concurrency',
  'timeout', 'outputDir', 'devices', 'transport', 'requiredMetrics', 'requiredArtifacts',
  'dataAvailability', 'model', 'unknownRemoteProcesses', 'ttlMs', 'acceptance', 'budget',
]
const CRITICAL_PARTS = ['target', 'rules', 'script', 'budget', 'options', 'environment', 'acceptance']
const PLAN_OPTION_KEYS = new Set(['studyId', 'dataset', 'method', 'seed', 'retryFailed', 'limit'])
const issuedPlanKeys = new Map()

function rememberPlanKey(plan, key) {
  if (!plan || typeof plan.signature !== 'string' || !plan.signature) return
  issuedPlanKeys.set(plan.signature, key)
  if (issuedPlanKeys.size > 200) issuedPlanKeys.delete(issuedPlanKeys.keys().next().value)
}

function verifyPlanIntegrity(plan, options = {}) {
  if (options && options.store && options.key === undefined && options.keys === undefined) {
    return verifyPlanIntegrityBase(plan, { key: issuanceKeyForStore(options.store) })
  }
  if (!options || (options.key === undefined && options.keys === undefined)) {
    const known = plan && typeof plan.signature === 'string' ? issuedPlanKeys.get(plan.signature) : null
    if (known) return verifyPlanIntegrityBase(plan, { key: known })
  }
  return verifyPlanIntegrityBase(plan, options)
}

function timeMs(value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : fallback
}
const iso = (ms) => new Date(ms).toISOString()

function planStale(message, changes, details) {
  const error = new Error(message)
  error.code = 'PLAN_STALE'
  error.changes = changes || []
  error.details = details || null
  return error
}

function summaryOf(plan) {
  if (!plan) return null
  return {
    planId: plan.planId, signature: plan.signature, definitionSignature: plan.definitionSignature,
    status: plan.status, statusLabel: plan.statusLabel, reasons: plan.reasons || [],
    projectId: plan.projectId, taskId: plan.taskId, studyId: plan.studyId,
  }
}

function requestOptions(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw Error('执行计划缺少规划请求')
  const options = {}
  for (const key of REQUEST_KEYS) {
    if (Object.hasOwn(request, key) && request[key] !== undefined) options[key] = request[key]
  }
  return options
}

function planProject(store, projectId, options, { now } = {}) {
  if (!store || typeof store.get !== 'function' || typeof store.jobs !== 'function') throw Error('读取库无效')
  const id = typeof projectId === 'string' ? projectId.trim() : ''
  if (!id) throw Error('缺少项目编号')
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw Error('执行计划选项无效')
  for (const key of Object.keys(options)) {
    if (!PLAN_OPTION_KEYS.has(key)) throw Error('不支持的执行计划选项：' + key)
  }
  const studyId = typeof options.studyId === 'string' ? options.studyId.trim() : ''
  if (!studyId) throw Error('执行计划需要指定实验方案 studyId')
  const mapped = { studyId, limit: options.limit === undefined ? 1 : options.limit }
  if (options.dataset !== undefined) {
    if (typeof options.dataset !== 'string' || !options.dataset.trim()) throw Error('数据集名称无效')
    mapped.datasets = [options.dataset.trim()]
  }
  if (options.method !== undefined) {
    if (typeof options.method !== 'string' || !options.method.trim()) throw Error('方法名称无效')
    mapped.methods = [options.method.trim()]
  }
  if (options.seed !== undefined) {
    const seed = String(options.seed).trim()
    if (!/^\d{1,9}$/.test(seed)) throw Error('种子须为非负整数')
    mapped.seeds = [String(Number(seed))]
  }
  if (options.retryFailed !== undefined) {
    if (typeof options.retryFailed !== 'boolean') throw Error('retryFailed 必须是布尔值')
    mapped.retryFailed = options.retryFailed
  }
  const project = store.get(id)
  const jobs = store.jobs(id)
  const key = issuanceKeyForStore(store)
  const plan = planExecution(project, jobs, {
    ...mapped,
    issuanceKey: key,
    ...(now !== undefined ? { now } : {}),
  })
  rememberPlanKey(plan, key)
  return plan
}

function preflightProject(store, projectId, options = {}, { now } = {}) {
  if (!store || typeof store.get !== 'function' || typeof store.jobs !== 'function') throw Error('读取库无效')
  const id = typeof projectId === 'string' ? projectId.trim() : ''
  if (!id) throw Error('缺少项目编号')
  const input = options && typeof options === 'object' && !Array.isArray(options) ? options : {}
  const project = store.get(id)
  const context = { jobs: store.jobs(id) }
  if (typeof input.studyId === 'string' && input.studyId.trim()) context.studyId = input.studyId.trim()
  if (typeof input.taskId === 'string' && input.taskId.trim()) context.taskId = input.taskId.trim()
  if (now !== undefined) context.now = now
  return preflight(project, context)
}

function previewApply(store, projectId, plan, { now } = {}) {
  if (!store || typeof store.get !== 'function' || typeof store.jobs !== 'function') throw Error('读取库无效')
  const id = typeof projectId === 'string' ? projectId.trim() : ''
  if (!id) throw Error('缺少项目编号')
  const key = issuanceKeyForStore(store)
  verifyPlanIntegrityBase(plan, { key })
  if (plan.projectId && plan.projectId !== id) {
    throw planStale('项目已变化，旧确认已失效，请重新预览', [{ part: 'target', label: '项目', detail: '项目发生变化' }])
  }
  const project = store.get(id)
  const jobs = store.jobs(id)
  const nowMs = timeMs(now, Date.now())
  const validity = planValidity(plan, nowMs)
  if (!validity.valid && !validity.expired) {
    const error = new Error(validity.reason + '，请重新预览并确认')
    error.code = 'PLAN_INVALID'
    throw error
  }
  const fresh = planExecution(project, jobs, {
    ...requestOptions(plan.request), now: nowMs, issuanceKey: key,
  })
  const changes = diffExecutionPlans(plan, fresh)
  const criticalChanges = changes.filter((item) => CRITICAL_PARTS.includes(item.part))
  const expired = validity.expired
  const matches = !expired && fresh.definitionSignature === plan.definitionSignature &&
    fresh.remote !== true && fresh.request.transport === 'queue'
  let reason = ''
  if (expired) reason = '执行计划已过期，请重新预览并确认'
  else if (fresh.remote) reason = '远端任务无可靠执行回执，仅可导出清单与核查步骤，不能提交执行'
  else if (fresh.request.transport !== 'queue') reason = '该计划仅生成 runner 清单，不能由现有串行队列执行'
  else if (!matches) reason = '计划关键条件已变化，旧确认已失效，请重新预览并确认'
  return {
    planId: plan.planId, signature: plan.signature, studyId: fresh.studyId, taskId: fresh.taskId,
    expiresAt: plan.expiresAt, policy: plan.policy, expired, matches,
    canApply: matches && fresh.status === 'ready',
    reason, changes, criticalChanges,
    status: fresh.status, statusLabel: fresh.statusLabel, blockers: fresh.blockers, reasons: fresh.reasons,
    selected: fresh.selected, batch: fresh.batch, exportOnly: fresh.exportOnly,
    plan: summaryOf(plan), current: summaryOf(fresh),
    preflight: {
      status: fresh.environment.status, signature: fresh.environment.signature,
      checkedAt: fresh.environment.checkedAt, expiresAt: fresh.environment.expiresAt,
      checks: fresh.environment.checks,
    },
  }
}

function applyPlan(store, projectId, plan, { queue, now } = {}) {
  if (!store || typeof store.transaction !== 'function') throw Error('写入库无效')
  if (!queue || typeof queue.enqueue !== 'function') throw Error('队列不可用，无法提交受控执行')
  const id = typeof projectId === 'string' ? projectId.trim() : ''
  if (!id) throw Error('缺少项目编号')
  const key = issuanceKeyForStore(store)
  verifyPlanIntegrityBase(plan, { key })
  if (plan.projectId && plan.projectId !== id) {
    throw planStale('项目已变化，旧确认已失效，请重新预览', [{ part: 'target', label: '项目', detail: '项目发生变化' }])
  }
  const nowMs = timeMs(now, Date.now())
  assertPlanCurrent(plan, nowMs)
  const project = store.get(id)
  const jobs = store.jobs(id)
  // 执行前在服务端重新预检，忽略客户端自报的权限、指纹或脚本信息。
  const fresh = planExecution(project, jobs, {
    ...requestOptions(plan.request), now: nowMs, issuanceKey: key,
  })
  if (fresh.remote) {
    const error = new Error('远端任务无可靠执行回执，仅可导出清单与核查步骤，不能提交队列')
    error.code = 'REMOTE_EXPORT_ONLY'
    error.export = fresh.execution || plan.execution
    throw error
  }
  if (fresh.request.transport !== 'queue') {
    const error = new Error('该计划使用 runner 清单，仅支持由现有串行队列受控执行，不能自动启动')
    error.code = 'RUNNER_REQUIRED'
    error.runner = fresh.execution?.runner || fresh.runner
    throw error
  }
  if (fresh.definitionSignature !== plan.definitionSignature) {
    const changes = diffExecutionPlans(plan, fresh).filter((item) => CRITICAL_PARTS.includes(item.part))
    throw planStale(
      '计划关键条件已变化，旧确认已失效，请重新预览并确认' +
        (changes.length ? '：' + changes.map((item) => item.detail).join('；') : ''),
      changes,
      { plan: summaryOf(plan), current: summaryOf(fresh) },
    )
  }
  if (fresh.status === 'blocked') {
    throw planStale(
      '当前状态受阻，不能提交：' + ((fresh.reasons || []).join('；') || '计划受阻'),
      [{ part: 'status', label: '计划状态', detail: '计划受阻' }],
      { plan: summaryOf(plan), current: summaryOf(fresh) },
    )
  }
  // 原计划在事务内再次重算签名、重查队列并去重；队列启动延后到事务提交之后。
  const result = submitExecutionPlan(store, id, plan, queue, { now: nowMs, issuanceKey: key })
  let snapshot = null
  try {
    snapshot = recordCheckpoint(store, id, fresh.studyId || plan.studyId, {
      plan: result.plan || fresh, confirmed: true, now: nowMs,
      planId: result.planId || fresh.planId, signature: result.signature || fresh.signature,
    })
  } catch {}
  const ids = Array.isArray(result.jobIds) ? result.jobIds : []
  const byId = new Map(ids.map((jobId, index) => [jobId, index]))
  const submittedJobs = store.jobs(id).filter((job) => byId.has(job.id))
    .sort((a, b) => byId.get(a.id) - byId.get(b.id))
  return {
    ...result,
    jobIds: ids,
    jobs: submittedJobs,
    checkpoint: snapshot?.checkpoint || null,
    state: snapshot?.state || null,
  }
}

function snapshotKey(projectId, studyId) {
  return SNAPSHOT_PREFIX + projectId + ':' + (studyId || '')
}

function readHistory(store, projectId, studyId) {
  try {
    if (typeof store.pref !== 'function') return []
    const raw = store.pref(snapshotKey(projectId, studyId))
    if (!raw) return []
    const list = JSON.parse(raw)
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

function recordCheckpoint(store, projectId, studyId, options = {}) {
  if (!store || typeof store.transaction !== 'function' || typeof store.pref !== 'function') return null
  const sid = typeof studyId === 'string' ? studyId.trim() : ''
  if (!sid) throw Error('保存执行快照需要指定实验方案 studyId')
  const nowMs = timeMs(options.now, Date.now())
  return store.transaction(() => {
    const project = store.get(projectId)
    const study = (project.studies || []).find((item) => item && item.id === sid)
    if (!study) throw Error('找不到实验方案')
    const jobs = store.jobs(projectId).filter((job) => job && job.studyId === sid)
    const history = readHistory(store, projectId, sid)
    const previous = history.length ? history[history.length - 1] : null
    const plan = options.plan || (!options.planId ? previous?.plan || null : null)
    const planId = options.planId || plan?.planId || previous?.planId || ''
    const signature = options.signature || plan?.signature || previous?.signature || ''
    const confirmed = options.confirmed !== undefined ? options.confirmed === true : previous?.confirmed === true
    const req = plan?.request && typeof plan.request === 'object' ? plan.request : {}
    const verification = verifyExecutionResults(project, jobs, {
      studyId: sid, now: nowMs,
      ...(Array.isArray(req.requiredMetrics) ? { requiredMetrics: req.requiredMetrics } : {}),
      ...(Array.isArray(req.requiredArtifacts) ? { requiredArtifacts: req.requiredArtifacts } : {}),
    })
    const checkpoint = recoverySnapshot(project, jobs, { studyId: sid, verification, now: nowMs })
    const planSummary = plan ? {
      planId: plan.planId, signature: plan.signature, status: plan.status, statusLabel: plan.statusLabel,
      reasons: plan.reasons || [], projectId: plan.projectId, taskId: plan.taskId, studyId: plan.studyId,
      request: requestOptions(plan.request || {}), acceptance: plan.acceptance || null,
    } : null
    const state = deriveExecutionState({
      plan: planSummary, confirmed, verification, jobs,
      cancelled: options.cancelled === true, budgetBlocked: options.budgetBlocked === true,
      remoteUnknown: options.remoteUnknown === true,
    })
    const entry = {
      schema: 1, at: iso(nowMs), projectId, taskId: study.taskId, studyId: sid,
      planId, signature, confirmed, plan: planSummary, verification, checkpoint, state,
    }
    history.push(entry)
    store.pref(snapshotKey(projectId, sid), JSON.stringify(history.slice(-MAX_HISTORY)))
    return entry
  })
}

function showExecution(store, projectId, options = {}, { now } = {}) {
  if (!store || typeof store.get !== 'function' || typeof store.jobs !== 'function') throw Error('读取库无效')
  const id = typeof projectId === 'string' ? projectId.trim() : ''
  if (!id) throw Error('缺少项目编号')
  const input = options && typeof options === 'object' ? options : {}
  const studyId = typeof input.studyId === 'string' ? input.studyId.trim() : ''
  if (!studyId) throw Error('查询执行状态需要指定实验方案 studyId')
  const project = store.get(id)
  const study = (project.studies || []).find((item) => item && item.id === studyId)
  if (!study) throw Error('找不到实验方案')
  const planId = typeof input.planId === 'string' ? input.planId.trim() : ''
  const jobs = store.jobs(id).filter((job) => job && job.studyId === studyId)
  const history = readHistory(store, id, studyId)
  const matching = planId ? history.filter((item) => item && item.planId === planId) : history
  if (planId && !matching.length) throw Error('找不到该执行计划的持久化快照：' + planId)
  const selected = matching.length ? matching[matching.length - 1] : null
  const plan = selected?.plan || [...history].reverse().find((item) => item && item.plan)?.plan || null
  const confirmed = selected ? selected.confirmed === true : false
  const req = plan?.request && typeof plan.request === 'object' ? plan.request : {}
  const nowMs = timeMs(now, Date.now())
  const verification = verifyExecutionResults(project, jobs, {
    studyId, now: nowMs,
    ...(Array.isArray(req.requiredMetrics) ? { requiredMetrics: req.requiredMetrics } : {}),
    ...(Array.isArray(req.requiredArtifacts) ? { requiredArtifacts: req.requiredArtifacts } : {}),
  })
  const checkpoint = selected?.checkpoint || recoverySnapshot(project, jobs, { studyId, verification, now: nowMs })
  const allCancelled = jobs.length > 0 && jobs.every((job) => job.status === 'cancelled')
  const wasCancelled = selected?.state?.status === 'cancelled' && !jobs.some((job) => ['pending', 'running'].includes(job.status))
  const state = deriveExecutionState({
    plan, confirmed, verification, jobs, cancelled: allCancelled || wasCancelled,
  })
  return {
    schema: 1,
    projectId: id,
    taskId: study.taskId,
    studyId,
    planId: planId || selected?.planId || plan?.planId || '',
    jobs,
    verification,
    checkpoint,
    state,
    plan,
    persisted: Boolean(selected),
    savedAt: selected?.at || null,
    snapshots: history.length,
  }
}

function normalizeCancelAction(request) {
  const input = request && typeof request === 'object' ? request : {}
  const action = typeof input.action === 'string' ? input.action.trim() : ''
  if (!['cancel-pending', 'stop-owned'].includes(action)) {
    throw Error('执行取消 action 须为 cancel-pending 或 stop-owned')
  }
  return action
}

function cancelRequest(request) {
  const input = request && typeof request === 'object' ? request : {}
  const action = normalizeCancelAction(input)
  const target = { op: action }
  if (typeof input.jobId === 'string' && input.jobId.trim()) target.jobId = input.jobId.trim()
  else if (input.jobId !== undefined && input.jobId !== null && input.jobId !== '') target.jobId = String(input.jobId)
  if (typeof input.taskId === 'string' && input.taskId.trim()) target.taskId = input.taskId.trim()
  if (typeof input.studyId === 'string' && input.studyId.trim()) target.studyId = input.studyId.trim()
  if (input.owner !== undefined) target.owner = input.owner
  return target
}

function previewCancel(store, projectId, request = {}) {
  if (!store || typeof store.get !== 'function' || typeof store.jobs !== 'function') throw Error('读取库无效')
  const id = typeof projectId === 'string' ? projectId.trim() : ''
  if (!id) throw Error('缺少项目编号')
  const target = cancelRequest(request)
  const project = store.get(id)
  return planCancellation(project, store.jobs(id), target)
}

function ownerAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error && error.code === 'EPERM'
  }
}

function cancelExecution(store, projectId, request = {}, { queue, now } = {}) {
  if (!store || typeof store.transaction !== 'function') throw Error('写入库无效')
  const id = typeof projectId === 'string' ? projectId.trim() : ''
  if (!id) throw Error('缺少项目编号')
  const nowMs = timeMs(now, Date.now())
  const action = normalizeCancelAction(request)
  const plan = previewCancel(store, id, request)
  if (plan.allowed === false || plan.exportOnly) {
    const error = new Error('远端作业无可靠执行回执，不能假称已停止；仅可导出核查步骤')
    error.code = 'REMOTE_EXPORT_ONLY'
    error.export = plan
    error.checklist = plan.checklist || []
    throw error
  }
  const scoped = () => {
    const list = store.jobs(id)
    const studyId = typeof request.studyId === 'string' && request.studyId.trim() ? request.studyId.trim() : ''
    return { list, studyId }
  }
  let changed = []
  let cancelRequested = false
  if (plan.mutatesJobs && Array.isArray(plan.jobIds) && plan.jobIds.length) {
    if (action === 'cancel-pending') {
      for (const jobId of plan.jobIds) {
        const inWaiting = queue && Array.isArray(queue.waiting) && queue.waiting.some((job) => job.id === jobId)
        if (inWaiting) {
          queue.stop(jobId)
          changed.push(jobId)
          continue
        }
        store.transaction(() => {
          const latest = store.jobs(id).find((job) => job.id === jobId)
          if (!latest || latest.status !== 'pending') return
          latest.status = 'cancelled'
          latest.finished = iso(nowMs)
          latest.cancelledAt = iso(nowMs)
          store.job(latest)
          store.clearJobCancel(jobId)
          changed.push(jobId)
        })
      }
    } else {
      const jobId = plan.jobIds[0]
      const liveCurrent = queue && queue.current && queue.current.job && queue.current.job.id === jobId
      const inWaiting = queue && Array.isArray(queue.waiting) && queue.waiting.some((job) => job.id === jobId)
      if (liveCurrent || inWaiting) {
        const queuedJob = liveCurrent ? queue.current.job : queue.waiting.find((job) => job.id === jobId)
        queue.stop(jobId)
        if (queuedJob && queuedJob.status === 'cancelled') {
          store.transaction(() => {
            const latest = store.jobs(id).find((job) => job.id === jobId)
            if (!latest || !['pending', 'running'].includes(latest.status)) return
            latest.status = 'cancelled'
            latest.finished = latest.finished || iso(nowMs)
            latest.cancelledAt = iso(nowMs)
            store.job(latest)
          })
        }
        changed.push(jobId)
      } else {
        store.transaction(() => {
          const latest = store.jobs(id).find((job) => job.id === jobId)
          if (!latest || !['pending', 'running'].includes(latest.status)) return
          if (latest.status === 'pending' && !ownerAlive(latest.cliPid)) {
            latest.status = 'cancelled'
            latest.finished = iso(nowMs)
            latest.cancelledAt = iso(nowMs)
            store.job(latest)
            store.clearJobCancel(jobId)
            changed.push(jobId)
          } else {
            store.requestJobCancel(jobId)
            cancelRequested = true
          }
        })
      }
    }
  }
  const { list, studyId } = scoped()
  const scopeStudy = studyId || plan.job?.studyId || ''
  let entry = null
  if (scopeStudy) {
    try {
      const after = list.filter((job) => job && job.studyId === scopeStudy)
      const cancelled = after.some((job) => job.status === 'cancelled') &&
        !after.some((job) => ['pending', 'running'].includes(job.status))
      entry = recordCheckpoint(store, id, scopeStudy, { cancelled, now: nowMs })
    } catch {}
  }
  return {
    ...plan,
    jobIds: changed,
    cancelled: action === 'cancel-pending' ? changed : [],
    stopped: action === 'stop-owned' ? changed : [],
    cancelRequested,
    jobs: list,
    checkpoint: entry?.checkpoint || null,
    state: entry?.state || null,
  }
}

function handle(request, deps = {}) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw Error('执行请求格式无效')
  const store = deps.store
  const id = typeof request.id === 'string' ? request.id.trim() : ''
  const op = typeof request.op === 'string' ? request.op.trim() : ''
  const now = deps.now
  if (!op) throw Error('缺少执行操作 op')
  if (!id) throw Error('缺少项目编号')
  if (!store || typeof store.get !== 'function') throw Error('读取库无效')
  switch (op) {
    case 'plan':
      return planProject(store, id, request.options, { now })
    case 'preflight':
      return preflightProject(store, id, request.options || request, { now })
    case 'apply':
      return applyPlan(store, id, request.plan, { queue: deps.queue, now })
    case 'show':
      return showExecution(store, id, request, { now })
    case 'cancel':
      return cancelExecution(store, id, request, { queue: deps.queue, now })
    default:
      throw Error('未知执行操作：' + op)
  }
}

module.exports = {
  handle,
  planProject,
  preflightProject,
  previewApply,
  applyPlan,
  showExecution,
  cancelExecution,
  previewCancel,
  recordCheckpoint,
  readHistory,
  verifyPlanIntegrity,
}
