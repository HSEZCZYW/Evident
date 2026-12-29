'use strict'

// E. 结果回收、恢复快照与验收（纯只读领域层）。
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { key } = require('./domain.mjs')
const { expandStudy, studyParamsEqual, STUDY_STATES } = require('./study.mjs')
const { canonicalJson, stableHash } = require('./continuity.mjs')

const EXECUTION_STATES = {
  pending_plan: '待计划', awaiting_confirm: '待确认', running: '执行中', blocked: '受阻',
  verifying: '核验中', passed: '已通过', failed: '失败', cancelled: '已取消',
}

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')
const hash = (value) => stableHash(canonicalJson(value))
const paramsKey = (params) => JSON.stringify(Object.entries(params || {}).map(([name, value]) => [name, String(value)])
  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
const timeMs = (value, fallback) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : fallback
}
const iso = (ms) => new Date(ms).toISOString()

function metricReport(metrics, requiredMetrics) {
  const gaps = []
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) {
    return { valid: false, gaps: [{ code: 'missing-metrics', message: '缺少结构化指标' }] }
  }
  const names = Object.keys(metrics)
  if (!names.length) gaps.push({ code: 'missing-metrics', message: '指标为空' })
  for (const [name, value] of Object.entries(metrics)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      gaps.push({ code: 'invalid-metrics', message: '指标不是有限数值：' + name })
    }
  }
  for (const name of requiredMetrics || []) {
    if (!Object.hasOwn(metrics, name)) gaps.push({ code: 'missing-required-metric', message: '缺少必需指标：' + name })
    else if (typeof metrics[name] !== 'number' || !Number.isFinite(metrics[name]))
      gaps.push({ code: 'invalid-metrics', message: '必需指标不是有限数值：' + name })
  }
  return { valid: gaps.length === 0, gaps }
}

function normalizeArtifacts(list) {
  if (list === undefined || list === null) return []
  if (!Array.isArray(list)) return [{ name: String(list), exists: false, invalid: true }]
  return list.map((item) => (typeof item === 'string' ? { name: item } : (item && typeof item === 'object' ? item : { name: String(item) })))
}

function checkArtifacts(record, required, options) {
  const gaps = []
  const declared = normalizeArtifacts(record.artifacts)
  const injected = options.artifacts && typeof options.artifacts === 'object' ? options.artifacts : {}
  const observer = typeof options.artifactObserver === 'function' ? options.artifactObserver : null
  for (const requirement of normalizeArtifacts(required)) {
    const wanted = requirement.name || requirement.path || requirement
    if (!wanted) continue
    const declaredItem = declared.find((item) => item && (item.name === wanted || item.path === wanted)) || null
    let artifact = declaredItem ? { ...declaredItem } : null
    const injectedItem = injected[wanted]
    if (injectedItem) {
      const patch = typeof injectedItem === 'object' ? injectedItem : { exists: injectedItem === true }
      artifact = { ...(artifact || {}), ...patch }
    }
    if (!artifact) {
      gaps.push({ code: 'missing-artifact', message: '缺少产物：' + wanted })
      continue
    }
    if (artifact.invalid) {
      gaps.push({ code: 'missing-artifact', message: '产物声明无效：' + wanted })
      continue
    }
    let exists = artifact.exists
    let actualSha = injectedItem && typeof injectedItem === 'object' ? (injectedItem.sha256 || '') : (declaredItem?.sha256 || '')
    if (observer) actualSha = actualSha || ''
    let source = artifact.source
    let runId = artifact.runId
    if (observer) {
      let observed = null
      try { observed = observer(artifact, record) } catch { observed = { exists: false } }
      if (observed && typeof observed === 'object') {
        if (observed.exists !== undefined) exists = observed.exists
        if (observed.sha256) actualSha = observed.sha256
        if (observed.source !== undefined) source = observed.source
        if (observed.runId !== undefined) runId = observed.runId
      } else if (observed === false) exists = false
    }
    const artifactPath = artifact.path || (typeof wanted === 'string' && path.isAbsolute(wanted) ? wanted : '')
    if (exists === undefined && artifactPath) {
      if (options.checkFiles === false) exists = undefined
      else {
        try { exists = fs.statSync(artifactPath).isFile() } catch { exists = false }
      }
    }
    if (exists === false) {
      gaps.push({ code: 'missing-artifact', message: '产物文件缺失：' + wanted })
      continue
    }
    if (exists !== true) {
      gaps.push({ code: 'unverified-artifact', message: '产物存在性未观测：' + wanted })
      continue
    }
    if (runId && record.id && runId !== record.id) gaps.push({ code: 'artifact-provenance', message: '产物归属运行不一致：' + wanted })
    if (source && record.source && source !== record.source) gaps.push({ code: 'artifact-provenance', message: '产物来源与结果不一致：' + wanted })
    if (artifact.version && record.version && artifact.version !== record.version) gaps.push({ code: 'artifact-provenance', message: '产物版本与结果不一致：' + wanted })
    const expectedSha = declaredItem?.sha256 || requirement.sha256 || ''
    if (expectedSha) {
      if (!actualSha) gaps.push({ code: 'unverified-artifact', message: '产物指纹未核对：' + wanted })
      else if (actualSha !== expectedSha) gaps.push({ code: 'artifact-checksum', message: '产物指纹不一致：' + wanted })
    }
  }
  return gaps
}

function resolveExpected(project, options) {
  const studies = Array.isArray(project.studies) ? project.studies : []
  let study = null
  if (typeof options.studyId === 'string' && options.studyId) {
    study = studies.find((item) => item && item.id === options.studyId) || null
    if (!study) throw Error('找不到实验方案')
  } else if (typeof options.taskId === 'string' && options.taskId) {
    const candidates = studies.filter((item) => item && item.taskId === options.taskId)
    if (candidates.length === 1) study = candidates[0]
  }
  let rows
  if (Array.isArray(options.expected)) rows = options.expected
  else if (study) rows = expandStudy(study)
  else rows = []
  const taskId = typeof options.taskId === 'string' && options.taskId
    ? options.taskId
    : (study?.taskId || rows[0]?.taskId || '')
  if (study && taskId && study.taskId !== taskId) throw Error('实验方案与任务不匹配')
  if (study && taskId && !(project.tasks || []).some((task) => task && task.id === taskId)) throw Error('找不到关联实验任务')
  const expectedVersion = options.expectedVersion || study?.binding?.version || null
  return {
    study,
    taskId,
    expectedVersion,
    rows: rows.map((row) => ({
      taskId: row.taskId || taskId || '',
      studyId: row.studyId || study?.id || '',
      dataset: row.dataset,
      method: row.method,
      seed: String(row.seed),
      params: { ...(row.params || {}) },
      expectedVersion: row.expectedVersion || expectedVersion || '',
    })),
  }
}

function jobTime(job) {
  const value = job?.at
  if (typeof value === 'number') return value
  return Date.parse(value) || 0
}

function latestJobFor(rowsKey, jobs) {
  const matches = jobs.filter((job) => job && job.dataset && job.method && job.seed !== undefined &&
    key(job) === rowsKey)
  if (!matches.length) return null
  return [...matches].sort((a, b) => jobTime(b) - jobTime(a))[0]
}

function verifyExecutionResults(project, jobs = [], options = {}) {
  if (!project || typeof project !== 'object') throw Error('项目无效')
  if (!Array.isArray(jobs)) throw Error('队列记录格式无效')
  if (!options || typeof options !== 'object') throw Error('验收参数无效')
  const now = timeMs(options.now, Date.now())
  const { study, taskId, rows } = resolveExpected(project, options)
  const requiredMetrics = Array.isArray(options.requiredMetrics)
    ? options.requiredMetrics
    : (Array.isArray(options.acceptance?.requiredMetrics) ? options.acceptance.requiredMetrics : [])
  const requiredArtifacts = options.requiredArtifacts ?? options.acceptance?.requiredArtifacts ?? options.acceptance?.artifacts ?? []
  const runs = Array.isArray(project.runs) ? project.runs : []
  const reports = {
    model: options.modelReport ?? null,
    tool: options.toolResult ?? null,
    review: options.review ?? null,
    human: options.human ?? null,
  }
  const results = []
  const allGaps = []
  const required = Array.isArray(requiredMetrics) ? requiredMetrics : []
  for (const row of rows) {
    const rowKey = key(row)
    const gaps = []
    const matches = runs.filter((run) => run && key(run) === rowKey)
    const activeMatches = matches.filter((run) => !run.excluded)
    const excludedMatches = matches.filter((run) => run.excluded)
    const record = activeMatches.length ? activeMatches[activeMatches.length - 1] : null
    const job = latestJobFor(rowKey, jobs)
    const expectedVersion = row.expectedVersion || ''
    let status = 'missing'
    let complete = false
    let modelReport = null
    if (record) {
      for (const item of activeMatches.slice(0, -1)) {
        if (item.version !== record.version || !studyParamsEqual(item.params || {}, record.params || {}) || hash(item.metrics || {}) !== hash(record.metrics || {}))
          gaps.push({ code: 'duplicate-conflict', message: '同一运行项存在多条不一致的有效记录' })
      }
      if (record.exitCode !== undefined && Number(record.exitCode) !== 0) {
        status = 'failed'
        gaps.push({ code: 'exit-code', message: '进程退出码非零：' + record.exitCode })
      } else if (job && ['failed', 'interrupted'].includes(job.status)) {
        status = 'failed'
        gaps.push({ code: 'job-failed', message: job.error || '作业失败或中断' })
      } else if (job && job.status === 'cancelled') {
        status = 'cancelled'
        gaps.push({ code: 'cancelled', message: '作业已取消' })
      } else if (job && ['pending', 'running'].includes(job.status)) {
        status = job.status
        gaps.push({ code: job.status, message: job.status === 'running' ? '作业仍在运行' : '作业仍在等待' })
      } else if (job && job.status === 'done' && job.exitCode !== undefined && Number(job.exitCode) !== 0) {
        status = 'failed'
        gaps.push({ code: 'exit-code', message: '作业退出码非零：' + job.exitCode })
      } else if (expectedVersion && record.version !== expectedVersion) {
        status = 'old-version'
        gaps.push({ code: 'version-mismatch', message: '结果版本与方案绑定版本不一致（旧版或漂移）' })
      } else if (!studyParamsEqual(record.params || {}, row.params || {})) {
        status = 'conflict'
        gaps.push({ code: 'params-mismatch', message: '有效参数与方案不一致' })
      } else if (String(record.seed) !== String(row.seed)) {
        status = 'conflict'
        gaps.push({ code: 'seed-mismatch', message: '种子与方案不一致' })
      } else {
        const metrics = metricReport(record.metrics, required)
        gaps.push(...metrics.gaps)
        const artifactGaps = checkArtifacts(record, requiredArtifacts, options)
        gaps.push(...artifactGaps)
        if (options.requireProvenance !== false && !record.source && !record.command && !record.builtin && !record.attemptPath && !record.provenance) {
          gaps.push({ code: 'missing-provenance', message: '缺少产物或运行来源证据' })
        }
        if (options.modelReport !== undefined && options.modelReport !== null && job?.reportedStatus === 'completed')
          modelReport = 'completed'
        if (metrics.valid && !artifactGaps.length && !gaps.length) {
          status = 'passed'
          complete = true
        } else if (metrics.gaps.some((item) => item.code === 'invalid-metrics')) status = 'failed'
        else if (gaps.some((item) => item.code === 'params-mismatch' || item.code === 'seed-mismatch')) status = 'conflict'
        else status = 'unverified'
      }
    } else if (excludedMatches.length) {
      status = 'missing'
      gaps.push({ code: 'excluded-result', message: '历史结果已被排除，不能直接作为通过依据' })
      if (job && ['pending', 'running'].includes(job.status)) { status = job.status }
      else if (job && ['failed', 'interrupted'].includes(job.status)) { status = 'failed'; gaps.push({ code: 'job-failed', message: job.error || '作业失败或中断' }) }
    } else if (job) {
      if (['pending', 'running'].includes(job.status)) {
        status = job.status
        gaps.push({ code: job.status, message: job.status === 'running' ? '作业仍在运行，尚无结果' : '作业排队中' })
      } else if (['failed', 'interrupted'].includes(job.status)) {
        status = 'failed'
        gaps.push({ code: 'job-failed', message: job.error || '作业失败或中断' })
        if (job.exitCode !== undefined && Number(job.exitCode) !== 0) gaps.push({ code: 'exit-code', message: '进程退出码非零：' + job.exitCode })
      } else if (job.status === 'cancelled') {
        status = 'cancelled'
        gaps.push({ code: 'cancelled', message: '作业已取消，未生成结果' })
      } else {
        status = 'missing'
        gaps.push({ code: 'missing-result', message: '作业已完成但缺少结果记录' })
      }
    } else {
      status = 'missing'
      gaps.push({ code: 'missing-result', message: '缺失结果' })
    }
    const entry = {
      key: rowKey,
      taskId: row.taskId,
      studyId: row.studyId,
      dataset: row.dataset,
      method: row.method,
      seed: String(row.seed),
      status: status || 'missing',
      statusLabel: STATUS_LABELS[status] || status,
      passed: complete,
      gaps,
      runId: record?.id || '',
      jobId: record?.jobId || job?.id || '',
      version: record?.version || null,
      expectedVersion: expectedVersion || null,
      metrics: record?.metrics ? { ...record.metrics } : null,
      params: record?.params ? { ...record.params } : null,
      evidence: record ? {
        runId: record.id || '', version: record.version || null, paramsHash: hash(record.params || {}),
        metricsHash: hash(record.metrics || {}), source: record.source || '', command: record.command || '',
        attemptPath: record.attemptPath || '', builtin: Boolean(record.builtin),
        artifacts: normalizeArtifacts(record.artifacts),
      } : null,
      modelReport,
    }
    for (const gap of gaps) allGaps.push({ key: rowKey, dataset: row.dataset, method: row.method, seed: String(row.seed), ...gap })
    results.push(entry)
  }
  const counts = {}
  for (const entry of results) counts[entry.status] = (counts[entry.status] || 0) + 1
  const total = results.length
  const passedCount = counts.passed || 0
  const complete = total > 0 && passedCount === total
  const status = total === 0 ? 'empty' : (complete ? 'passed' : 'incomplete')
  return {
    schema: 1,
    checkedAt: iso(now),
    projectId: project.id || '',
    taskId,
    studyId: study?.id || options.studyId || '',
    status,
    statusLabel: status === 'passed' ? '核验通过' : status === 'empty' ? '无可核验项' : '存在缺口',
    passed: complete,
    complete,
    total,
    passedCount,
    counts,
    rows: results,
    gaps: allGaps,
    reports,
    note: '模型返回 completed 不等于科研通过；仅以退出码、指标、参数、版本与产物证据核验。',
  }
}

const STATUS_LABELS = {
  passed: '通过', missing: '缺失', 'old-version': '旧版', conflict: '冲突', running: '运行中',
  pending: '排队中', failed: '失败', cancelled: '已取消', unverified: '待核验',
}

// 幂等导入：重复同内容跳过；版本/配置/结果冲突绝不覆盖旧结果。
function reconcileResultImport(project, rows, options = {}) {
  if (!project || typeof project !== 'object') throw Error('项目无效')
  if (!Array.isArray(rows)) throw Error('导入结果格式无效')
  const existing = Array.isArray(project.runs) ? project.runs : []
  const byAttempt = new Map(existing.filter((run) => run && run.attemptPath).map((run) => [run.attemptPath, run]))
  const byKey = new Map()
  for (const run of existing) {
    if (!run) continue
    const id = key(run)
    if (!byKey.has(id)) byKey.set(id, [])
    byKey.get(id).push(run)
  }
  const fingerprint = (run) => hash({
    taskId: run.taskId || '', studyId: run.studyId || '', dataset: run.dataset, method: run.method,
    seed: String(run.seed), version: run.version || '', paramsKey: paramsKey(run.params), metrics: run.metrics || {},
    command: run.command || '', source: run.source || '', attemptPath: run.attemptPath || '',
  })
  const details = (run) => ({
    taskId: run.taskId || '', studyId: run.studyId || '', dataset: run.dataset, method: run.method,
    seed: String(run.seed), version: run.version || '', params: paramsKey(run.params), metrics: hash(run.metrics || {}),
  })
  const accepted = []
  const skipped = []
  const conflicts = []
  const seenAttempts = new Map()
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('导入结果记录无效')
    if (![raw.dataset, raw.method].every((value) => typeof value === 'string' && value.trim()) ||
        raw.seed === undefined || !/^\d{1,9}$/.test(String(raw.seed)) || !raw.metrics || typeof raw.metrics !== 'object' || Array.isArray(raw.metrics)) {
      throw Error('导入结果缺少有效的任务/数据集/方法/种子/指标')
    }
    const row = { ...raw, seed: String(Number(raw.seed)) }
    const rowKey = key(row)
    if (row.attemptPath) {
      const inBatch = seenAttempts.get(row.attemptPath)
      if (inBatch) {
        if (fingerprint(inBatch) === fingerprint(row)) { skipped.push({ reason: 'duplicate-in-batch', attemptPath: row.attemptPath, dataset: row.dataset, method: row.method, seed: row.seed }); continue }
        conflicts.push({ reason: 'attempt-mismatch', attemptPath: row.attemptPath, existing: details(inBatch), incoming: details(row) })
        continue
      }
      const previous = byAttempt.get(row.attemptPath)
      if (previous) {
        if (fingerprint(previous) === fingerprint(row)) { skipped.push({ reason: 'duplicate-attempt', attemptPath: row.attemptPath, runId: previous.id || '', dataset: row.dataset, method: row.method, seed: row.seed }); continue }
        conflicts.push({ reason: 'attempt-mismatch', attemptPath: row.attemptPath, existing: details(previous), incoming: details(row) })
        continue
      }
    }
    const existingForKey = byKey.get(rowKey) || []
    if (existingForKey.length) {
      const identical = existingForKey.find((run) => fingerprint(run) === fingerprint(row))
      if (identical) {
        skipped.push({ reason: 'duplicate-result', runId: identical.id || '', dataset: row.dataset, method: row.method, seed: row.seed })
        continue
      }
      const sameVersion = existingForKey.find((run) => (run.version || '') === (row.version || ''))
      conflicts.push({
        reason: sameVersion ? 'result-conflict' : 'version-conflict',
        dataset: row.dataset, method: row.method, seed: row.seed,
        existing: details(sameVersion || existingForKey[existingForKey.length - 1]), incoming: details(row),
      })
      continue
    }
    seenAttempts.set(row.attemptPath || ('row-' + accepted.length), row)
    accepted.push(row)
  }
  return {
    schema: 1,
    accepted,
    skipped,
    conflicts,
    ok: conflicts.length === 0,
    runs: accepted.length ? [...existing, ...accepted.map((row) => ({ ...row, onConflict: options.onConflict }))].map(({ onConflict, ...rest }) => rest) : [...existing],
    note: '重复导入保持幂等；版本或结果冲突只报告，不覆盖已有结果。',
  }
}

function deriveExecutionState(input = {}) {
  const state = input && typeof input === 'object' ? input : {}
  const plan = state.plan || null
  const verification = state.verification || null
  const jobs = Array.isArray(state.jobs) ? state.jobs : []
  const modelReport = state.modelReport ?? verification?.reports?.model ?? null
  const toolResult = state.toolResult ?? verification?.reports?.tool ?? null
  const review = state.review ?? verification?.reports?.review ?? null
  const human = state.human ?? verification?.reports?.human ?? null
  const underlying = {
    plan: plan?.status || null,
    jobs: jobs.map((job) => ({ id: job.id || '', status: job.status || '' })),
    modelReport, toolResult, review, human,
  }
  let status = 'pending_plan'
  let reason = ''
  const humanRejected = human && (human.accepted === false || human.decision === 'rejected' || human.status === 'rejected')
  const passed = Boolean(verification && verification.status === 'passed' && verification.passed === true)
  if (state.cancelled === true) { status = 'cancelled'; reason = '用户取消' }
  else if (humanRejected) { status = 'failed'; reason = '人工验收拒绝' }
  else if (passed) { status = 'passed'; reason = '验收证据核验通过' }
  else if (state.budgetBlocked === true) { status = 'blocked'; reason = '预算阻塞' }
  else if (plan && plan.status === 'blocked') { status = 'blocked'; reason = (plan.reasons || []).join('；') || '计划受阻' }
  else if (state.remoteUnknown === true) { status = 'blocked'; reason = '远端状态未知，仅可导出核查步骤' }
  else if (!plan && !verification) { status = 'pending_plan'; reason = '尚未生成执行计划' }
  else if (plan && !state.confirmed && !passed) {
    status = plan.status === 'ready' ? 'awaiting_confirm' : 'pending_plan'
    reason = plan.status === 'ready' ? '等待用户确认具体计划' : '计划没有可执行项'
  } else if (jobs.some((job) => ['pending', 'running'].includes(job.status))) {
    status = 'running'; reason = '存在在途作业'
  } else if (jobs.some((job) => job.status === 'failed') && !verification) {
    status = 'failed'; reason = '作业失败'
  } else if (verification) {
    if (verification.counts?.failed > 0 && (verification.passedCount || 0) === 0) { status = 'failed'; reason = '结果核验失败' }
    else if (verification.status === 'passed') { status = 'passed'; reason = '验收证据核验通过' }
    else { status = 'verifying'; reason = '存在缺口或待核验项' }
  } else if (jobs.length) { status = 'verifying'; reason = '等待结果核验' }
  else if (state.confirmed) { status = 'verifying'; reason = '等待结果核验；模型报告不替代证据' }
  else { status = 'awaiting_confirm'; reason = '等待确认' }
  return {
    status,
    statusLabel: EXECUTION_STATES[status] || status,
    reason,
    underlying,
    modelCompletedIsNotPassed: true,
  }
}

function recoverySnapshot(project, jobs = [], options = {}) {
  const now = timeMs(options.now, Date.now())
  const verification = options.verification || verifyExecutionResults(project, jobs, options)
  const evidence = {}
  const unknown = []
  const next = []
  for (const row of verification.rows) {
    const item = {
      status: row.status,
      runId: row.runId || '',
      jobId: row.jobId || '',
      version: row.version || null,
      expectedVersion: row.expectedVersion || null,
      paramsHash: hash(row.params || null),
      metricsHash: hash(row.metrics || null),
      gaps: row.gaps.map((gap) => gap.code),
    }
    evidence[row.key] = item
    if (!row.passed) unknown.push(row.key)
  }
  const counts = verification.counts
  if (counts.missing) next.push('缺失项需重新规划；数据缺失不补零，未知远端进程不得当作缺失。')
  if (counts['old-version']) next.push('旧版结果需人工复核，不覆盖旧结果。')
  if (counts.conflict) next.push('配置冲突需人工复核，不自动覆盖。')
  if (counts.pending || counts.running) next.push('存在在途项，等待完成，不重复启动。')
  if (counts.failed) next.push('失败项仅在显式允许重试后重跑，保留失败日志。')
  if (counts.unverified) next.push('按缺口补齐必需指标、产物来源或文件后再核验。')
  if (options.remoteUnknown === true) next.push('远端观测未知或过期：仅导出清单与核查步骤，不得声称已启动或完成。')
  if (verification.passed) next.push('证据核验通过，可进入人工验收；模型 completed 不自动等于通过。')
  return {
    schema: 1,
    at: iso(now),
    projectId: project.id || '',
    taskId: options.taskId || verification.taskId || '',
    studyId: options.studyId || verification.studyId || '',
    status: verification.status,
    counts,
    evidence,
    unknown,
    next,
    verification,
  }
}

function compareRecoverySnapshots(previous, current) {
  if (!previous || !current || typeof previous !== 'object' || typeof current !== 'object') throw Error('恢复快照无效')
  if (previous.schema !== 1 && previous.schema !== undefined) throw Error('不支持此恢复快照版本')
  const before = previous.evidence && typeof previous.evidence === 'object' ? previous.evidence : {}
  const after = current.evidence && typeof current.evidence === 'object' ? current.evidence : {}
  const completed = []
  const changed = []
  const stillUnknown = []
  const added = []
  const removed = []
  for (const [id, now] of Object.entries(after)) {
    const old = before[id]
    if (!old) {
      added.push({ key: id, status: now.status, evidence: now })
      if (now.status !== 'passed') stillUnknown.push({ key: id, status: now.status, evidence: now })
      else completed.push({ key: id, status: now.status, evidence: now })
      continue
    }
    if (old.status !== 'passed' && now.status === 'passed') {
      completed.push({ key: id, previous: old.status, status: now.status, evidence: now, previousEvidence: old })
      continue
    }
    const differences = []
    for (const field of ['status', 'runId', 'version', 'expectedVersion', 'paramsHash', 'metricsHash']) {
      if (old[field] !== now[field]) differences.push(field)
    }
    if (differences.length) changed.push({ key: id, fields: differences, previous: old, current: now })
    if (now.status !== 'passed') stillUnknown.push({ key: id, status: now.status, gapCodes: now.gaps || [] })
  }
  for (const [id, old] of Object.entries(before)) {
    if (!after[id]) removed.push({ key: id, previous: old.status, evidence: old })
  }
  if (!completed.length && !changed.length && !added.length && !removed.length) {
    for (const [id, now] of Object.entries(after)) {
      if (now.status !== 'passed' && !stillUnknown.some((item) => item.key === id))
        stillUnknown.push({ key: id, status: now.status, gapCodes: now.gaps || [] })
    }
  }
  const safeNext = Array.isArray(current.next) ? [...current.next] : []
  if (current.remoteUnknown || previous.remoteUnknown) safeNext.push('远端观测未知：重新取得授权观测，或仅导出清单与核查步骤。')
  return {
    schema: 1,
    at: current.at || '',
    completed,
    changed,
    stillUnknown,
    added,
    removed,
    safeNext: [...new Set(safeNext)],
    summaryOnly: false,
    note: '差异基于精确证据（运行 ID、版本、参数与指标指纹），摘要不替代证据；不会自动扩大执行或改稿。',
  }
}

// 结论引用：保留运行 ID、任务、数据集、方法、基线和共同种子；跨任务拒绝。
function buildConclusionReference(project, spec = {}) {
  if (!project || typeof project !== 'object') throw Error('项目无效')
  if (!spec || typeof spec !== 'object') throw Error('结论引用参数无效')
  const taskId = typeof spec.taskId === 'string' ? spec.taskId.trim() : ''
  const dataset = typeof spec.dataset === 'string' ? spec.dataset.trim() : ''
  const method = typeof spec.method === 'string' ? spec.method.trim() : ''
  if (!taskId) throw Error('结论引用必须指定任务')
  if (!dataset || !method) throw Error('结论引用必须指定数据集和方法')
  if (!Array.isArray(spec.runIds) || !spec.runIds.length) throw Error('结论引用必须包含运行 ID')
  const runs = Array.isArray(project.runs) ? project.runs : []
  const byId = new Map(runs.map((run) => [run.id, run]))
  const collect = (ids, label, expectedMethod) => {
    return ids.map((id) => {
      const run = byId.get(id)
      if (!run) throw Error('找不到结论引用的运行：' + id)
      if (run.excluded) throw Error('结论不能引用已排除的运行：' + id)
      if ((run.taskId || '') !== taskId) throw Error('结论不可跨任务混算：' + id)
      if (run.dataset !== dataset) throw Error('结论运行数据集不一致：' + id)
      if (expectedMethod && run.method !== expectedMethod) throw Error('结论运行方法不一致：' + id)
      return run
    })
  }
  const targetRuns = collect(spec.runIds, '运行', method)
  const baseline = typeof spec.baseline === 'string' && spec.baseline.trim() ? spec.baseline.trim() : null
  let baselineRuns = []
  let baselineMethod = baseline
  if (Array.isArray(spec.baselineRunIds) && spec.baselineRunIds.length) {
    if (!baseline) throw Error('基线引用需要指定基线方法名')
    baselineRuns = collect(spec.baselineRunIds, '基线运行')
    const methods = [...new Set(baselineRuns.map((run) => run.method))]
    if (methods.length !== 1) throw Error('基线运行必须来自同一方法')
    baselineMethod = methods[0]
    if (baselineMethod === method) throw Error('基线方法与目标方法不能相同')
  }
  const seedSet = (list) => [...new Set(list.map((run) => String(run.seed)))].sort((a, b) => Number(a) - Number(b))
  const targetSeeds = seedSet(targetRuns)
  let commonSeeds = targetSeeds
  if (baselineRuns.length) {
    const baseSeeds = new Set(seedSet(baselineRuns))
    commonSeeds = targetSeeds.filter((seed) => baseSeeds.has(seed))
  }
  const allRuns = [...targetRuns, ...baselineRuns]
  const evidence = allRuns.map((run) => ({
    runId: run.id, taskId: run.taskId || '', dataset: run.dataset, method: run.method, seed: String(run.seed),
    version: run.version || null, metricsHash: hash(run.metrics || {}), paramsHash: hash(run.params || {}),
    fingerprint: hash({
      taskId: run.taskId || '', dataset: run.dataset, method: run.method, seed: String(run.seed),
      version: run.version || null, metrics: run.metrics || {}, paramsKey: paramsKey(run.params),
      excluded: Boolean(run.excluded), source: run.source || '', command: run.command || '',
    }),
  }))
  const reference = {
    schema: 1,
    taskId,
    dataset,
    method,
    baseline: baselineMethod,
    runIds: [...spec.runIds],
    baselineRunIds: baselineRuns.map((run) => run.id),
    commonSeeds,
    seeds: targetSeeds,
    evidence,
    signature: '',
  }
  reference.signature = hash({
    taskId: reference.taskId, dataset: reference.dataset, method: reference.method,
    baseline: reference.baseline, runIds: reference.runIds, baselineRunIds: reference.baselineRunIds,
    commonSeeds: reference.commonSeeds, evidence: reference.evidence,
  })
  return reference
}

function checkConclusionReferences(project, references) {
  if (!project || typeof project !== 'object') throw Error('项目无效')
  const list = Array.isArray(references) ? references : [references]
  if (!list.length || list.some((item) => !item || typeof item !== 'object' || !Array.isArray(item.runIds) || !Array.isArray(item.evidence))) {
    throw Error('结论引用格式无效')
  }
  const runs = Array.isArray(project.runs) ? project.runs : []
  const byId = new Map(runs.map((run) => [run.id, run]))
  const results = list.map((reference) => {
    const missingRunIds = []
    const changed = []
    const crossTask = []
    for (const item of reference.evidence) {
      const run = byId.get(item.runId)
      if (!run) { missingRunIds.push(item.runId); continue }
      if ((run.taskId || '') !== reference.taskId) crossTask.push(item.runId)
      const currentFingerprint = hash({
        taskId: run.taskId || '', dataset: run.dataset, method: run.method, seed: String(run.seed),
        version: run.version || null, metrics: run.metrics || {}, paramsKey: paramsKey(run.params),
        excluded: Boolean(run.excluded), source: run.source || '', command: run.command || '',
      })
      if (currentFingerprint !== item.fingerprint) {
        const fields = []
        for (const field of ['dataset', 'method', 'seed', 'version', 'taskId']) {
          if ((run[field] ?? null) !== (item[field] ?? null) && field !== 'seed') fields.push(field)
          if (field === 'seed' && String(run.seed) !== String(item.seed)) fields.push(field)
        }
        if (hash(run.metrics || {}) !== item.metricsHash) fields.push('metrics')
        if (hash(run.params || {}) !== item.paramsHash) fields.push('params')
        if (run.excluded && !fields.includes('excluded')) fields.push('excluded')
        if (!fields.length) fields.push('evidence')
        changed.push({ runId: item.runId, fields: [...new Set(fields)] })
      }
    }
    const stale = missingRunIds.length > 0 || changed.length > 0 || crossTask.length > 0
    return {
      referenceId: reference.signature || hash({ taskId: reference.taskId, runIds: reference.runIds }),
      taskId: reference.taskId || '',
      dataset: reference.dataset || '',
      method: reference.method || '',
      baseline: reference.baseline ?? null,
      commonSeeds: reference.commonSeeds || [],
      fresh: !stale,
      stale,
      missingRunIds,
      changed,
      crossTask,
    }
  })
  return {
    schema: 1,
    checkedAt: iso(Date.now()),
    results,
    allFresh: results.every((item) => item.fresh),
    stale: results.some((item) => item.stale),
    autoEdit: false,
    note: '结果变化时仅标记引用过期，禁止自动改稿。',
  }
}

module.exports = {
  EXECUTION_STATES,
  STATUS_LABELS,
  verifyExecutionResults,
  reconcileResultImport,
  deriveExecutionState,
  recoverySnapshot,
  compareRecoverySnapshots,
  buildConclusionReference,
  checkConclusionReferences,
}
