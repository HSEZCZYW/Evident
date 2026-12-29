'use strict'

// B. 可确认的执行计划与安全续跑（预览与确认共用同一逻辑）。
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { preflight, DEFAULT_TTL_MS } = require('./preflight.cjs')
const { key } = require('./domain.mjs')
const { expandStudy, studyProgress, STUDY_STATES, studyParamsEqual } = require('./study.mjs')
const { resumeBatch, continuityState, activeRules, canonicalJson, stableHash } = require('./continuity.mjs')

const SHA256 = /^[a-f0-9]{64}$/i
const PLAN_TTL_MS = 5 * 60 * 1000
const PLAN_POLICY = Object.freeze({ id: 'evident.execution.plan.v1', maxTtlMs: PLAN_TTL_MS })
const ISSUANCE_KEY_PREF = 'execution:issuance-key'
const DEFAULT_ISSUANCE_KEY = crypto.randomBytes(32)
const CLOCK_SKEW_MS = 60 * 1000
const MAX_LIMIT = 100
const MAX_CONCURRENT = 32
const MAX_TIMEOUT_SECONDS = 7 * 24 * 3600
const CLOSED_OPTIONS = [
  'shell', 'command', 'commands', 'freeText', 'env', 'environment', 'install', 'installDependencies',
  'network', 'autoConnect', 'cleanupLocks', 'autoExpand', 'force', 'autoAppend',
]
const CAPABILITIES = {
  queue: { concurrency: 1, maxBatch: MAX_LIMIT, timeout: false, outputDir: false, devices: false, retryFailed: true, pilot: true, isolatedAttempts: true },
  runner: { concurrency: [1, MAX_CONCURRENT], maxBatch: MAX_LIMIT, timeout: true, outputDir: true, devices: true, retryFailed: true, pilot: true, isolatedAttempts: true },
  disabled: {
    shell: false, freeTextCommand: false, installDependencies: false, autoRemoteConnect: false,
    autoCleanupLocks: false, autoExpandPilot: false, network: false,
  },
}

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')
const hash = (value) => stableHash(canonicalJson(value))
const hmacHex = (key, text) => crypto.createHmac('sha256', key).update(text).digest('hex')

function normalizePolicy(policy) {
  if (policy === undefined || policy === null) return { ...PLAN_POLICY }
  if (typeof policy !== 'object' || Array.isArray(policy)) throw Error('执行计划有效期策略无效')
  if (typeof policy.id !== 'string' || !policy.id || !Number.isFinite(policy.maxTtlMs) || policy.maxTtlMs <= 0) {
    throw Error('执行计划有效期策略无效')
  }
  return { id: policy.id, maxTtlMs: Math.floor(policy.maxTtlMs) }
}

function normalizeKey(key) {
  if (Buffer.isBuffer(key) && key.length >= 16) return key
  if (typeof key === 'string' && key.length >= 16) return Buffer.from(key, 'utf8')
  throw Error('执行计划签名密钥无效')
}

// 服务端签发密钥：不放入计划的公开摘要；跨进程的 CLI 通过同一数据库路径派生。
function issuanceKeyForStore(store, explicit) {
  if (explicit !== undefined && explicit !== null) return normalizeKey(explicit)
  if (store && typeof store.pref === 'function') {
    try {
      const saved = store.pref(ISSUANCE_KEY_PREF)
      if (typeof saved === 'string' && /^[a-f0-9]{64}$/i.test(saved)) return Buffer.from(saved, 'hex')
    } catch {}
  }
  const raw = store && typeof store.path === 'string' && store.path ? store.path : 'memory'
  const dbPath = raw === ':memory:' ? raw : path.resolve(raw)
  return crypto.createHash('sha256').update('evident.execution.issuance.v1\n' + dbPath).digest()
}

function issuanceMessage(plan) {
  return canonicalJson({
    schema: 1,
    policy: plan.policy,
    projectId: plan.projectId || '',
    taskId: plan.taskId || '',
    studyId: plan.studyId || '',
    signature: plan.signature,
    definitionSignature: plan.definitionSignature,
    createdAt: plan.createdAt,
    expiresAt: plan.expiresAt,
    ttlMs: plan.ttlMs,
    request: hash(plan.request || {}),
  })
}

function sameMac(expectedHex, actualHex) {
  if (typeof expectedHex !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedHex)) return false
  if (typeof actualHex !== 'string' || !/^[a-f0-9]{64}$/i.test(actualHex)) return false
  return crypto.timingSafeEqual(Buffer.from(expectedHex, 'hex'), Buffer.from(actualHex, 'hex'))
}

function timeMs(value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : fallback
}
const iso = (ms) => new Date(ms).toISOString()

function normalizeList(value, label) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw Error(label + '过滤条件必须是数组')
  const out = []
  for (const item of value) {
    if (typeof item !== 'string' && typeof item !== 'number') throw Error(label + '过滤条件无效')
    const text = String(item).trim()
    if (!text || text.length > 500) throw Error(label + '过滤条件无效')
    if (!out.includes(text)) out.push(text)
  }
  return out
}

function normalizeSeeds(value) {
  const list = normalizeList(value, '种子')
  const out = []
  for (const item of list) {
    if (!/^\d{1,9}$/.test(item)) throw Error('种子须为非负整数')
    const seed = String(Number(item))
    if (!out.includes(seed)) out.push(seed)
  }
  return out
}

function normalizeDevices(options) {
  let raw = options.devices
  if (raw === undefined || raw === null) raw = options.device !== undefined ? [options.device] : []
  if (typeof raw === 'string') raw = raw.split(',')
  if (!Array.isArray(raw)) throw Error('GPU 设备参数无效')
  const devices = []
  for (const item of raw) {
    const value = String(item).trim()
    if (!/^\d+$/.test(value)) throw Error('GPU 设备须为非负整数编号')
    if (devices.includes(value)) throw Error('GPU 设备编号不可重复')
    devices.push(value)
  }
  return devices
}

function normalizeBudget(raw) {
  if (raw === undefined || raw === null) {
    return { provided: false, limit: null, estimatedCost: null, currency: null, hard: false, priceVersion: null, period: null, fingerprint: hash({ provided: false }) }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) throw Error('预算格式无效')
  const pickNumber = (...names) => {
    for (const name of names) {
      const value = raw[name]
      if (value === undefined || value === null) continue
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw Error('预算数值无效：' + name)
      return value
    }
    return null
  }
  const limit = pickNumber('limit', 'amount', 'max')
  const estimatedCost = pickNumber('estimatedCost', 'estimate', 'cost')
  const currency = typeof raw.currency === 'string' && raw.currency.trim() ? raw.currency.trim().slice(0, 16) : null
  const priceVersion = raw.priceVersion === undefined || raw.priceVersion === null ? null : String(raw.priceVersion).slice(0, 100)
  const period = raw.period === undefined || raw.period === null ? null : String(raw.period).slice(0, 100)
  const hard = raw.hard === true || raw.hardLimit === true
  const normalized = { provided: true, limit, estimatedCost, currency, hard, priceVersion, period }
  normalized.fingerprint = hash(normalized)
  return normalized
}

function normalizeAcceptance(options) {
  const raw = options.acceptance && typeof options.acceptance === 'object' ? options.acceptance : {}
  const metricsRaw = options.requiredMetrics ?? raw.requiredMetrics ?? []
  if (!Array.isArray(metricsRaw)) throw Error('验收指标必须是数组')
  const requiredMetrics = []
  for (const name of metricsRaw) {
    if (typeof name !== 'string' || !name.trim() || name.length > 80) throw Error('验收指标名称无效')
    const text = name.trim()
    if (!requiredMetrics.includes(text)) requiredMetrics.push(text)
  }
  return {
    requiredMetrics,
    exitCodeZero: true,
    finiteMetrics: true,
    seedMatch: true,
    effectiveParamsMatch: true,
    scriptVersionMatch: true,
    artifactProvenance: raw.artifactProvenance !== false,
    separateModelReport: true,
  }
}

function normalizeDataAvailability(raw) {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw Error('数据可用性格式无效')
  const out = {}
  for (const [name, value] of Object.entries(raw)) {
    if (typeof name !== 'string' || !name) throw Error('数据集名称无效')
    if (value && typeof value === 'object') out[name] = value.present !== false && value.available !== false
    else out[name] = value !== false
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

function normalizeRequest(project, options, policy = PLAN_POLICY) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw Error('执行计划参数无效')
  for (const name of CLOSED_OPTIONS) {
    if (options[name] !== undefined && options[name] !== false) throw Error('不支持的选项（已关闭）：' + name)
  }
  const studies = Array.isArray(project.studies) ? project.studies : []
  const tasks = Array.isArray(project.tasks) ? project.tasks : []
  let studyId = typeof options.studyId === 'string' ? options.studyId.trim() : ''
  let taskId = typeof options.taskId === 'string' ? options.taskId.trim() : ''
  let study
  if (studyId) {
    study = studies.find((item) => item && item.id === studyId)
    if (!study) throw Error('找不到实验方案')
    if (taskId && study.taskId !== taskId) throw Error('实验方案与任务不匹配')
    taskId = study.taskId
  } else {
    const candidates = taskId
      ? studies.filter((item) => item && item.taskId === taskId)
      : studies.filter((item) => item && item.id)
    if (candidates.length === 1) { study = candidates[0]; studyId = study.id; taskId = study.taskId }
    else if (candidates.length > 1) throw Error('存在多个实验方案，请指定方案后再规划')
    else throw Error('找不到实验方案')
  }
  const task = tasks.find((item) => item && item.id === taskId)
  if (!task) throw Error('找不到关联实验任务')

  const datasets = normalizeList(options.datasets, '数据集')
  const knownDatasets = study.datasets.map((item) => item.name)
  for (const name of datasets) if (!knownDatasets.includes(name)) throw Error('数据集不在方案范围内：' + name)
  const methods = normalizeList(options.methods, '方法')
  const knownMethods = study.variants.map((item) => item.method)
  for (const name of methods) if (!knownMethods.includes(name)) throw Error('方法不在方案范围内：' + name)
  const seeds = normalizeSeeds(options.seeds)
  const knownSeeds = [...new Set(study.datasets.flatMap((item) => item.seeds.map((seed) => String(Number(seed)))))]
  for (const seed of seeds) if (!knownSeeds.includes(seed)) throw Error('种子不在方案范围内：' + seed)

  const retryFailed = options.retryFailed === true
  if (options.retryFailed !== undefined && typeof options.retryFailed !== 'boolean') throw Error('retryFailed 必须是布尔值')
  const pilot = options.pilot === true
  if (options.pilot !== undefined && typeof options.pilot !== 'boolean') throw Error('pilot 必须是布尔值')
  const rawLimit = options.limit ?? options.maxItems ?? options.batchLimit ?? MAX_LIMIT
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_LIMIT) throw Error('批次上限须为 1 到 ' + MAX_LIMIT + ' 的整数')
  const limit = pilot ? 1 : rawLimit
  const concurrency = options.concurrency === undefined ? 1 : options.concurrency
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENT) throw Error('并发上限须为 1 到 ' + MAX_CONCURRENT + ' 的整数')
  const timeout = options.timeout === undefined || options.timeout === null ? null : options.timeout
  if (timeout !== null && (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0 || timeout > MAX_TIMEOUT_SECONDS))
    throw Error('单项超时须为 0 到 ' + MAX_TIMEOUT_SECONDS + ' 秒之间的正数')
  const outputDir = options.outputDir === undefined || options.outputDir === null || options.outputDir === ''
    ? null : String(options.outputDir)
  if (outputDir !== null && outputDir.length > 2000) throw Error('输出目录过长')
  const devices = normalizeDevices(options)
  if (devices.length && devices.length < concurrency) throw Error('设备数量少于并发上限')
  const transport = options.transport === undefined ? 'queue' : options.transport
  if (!['queue', 'runner'].includes(transport)) throw Error('执行方式无效')
  if (transport === 'queue' && (concurrency !== 1 || timeout !== null || outputDir !== null || devices.length)) {
    throw Error('现有队列仅串行执行，不支持并发、超时、输出目录或 GPU 设备选项；请改用 runner 清单')
  }
  const requiredMetrics = normalizeAcceptance(options).requiredMetrics
  const acceptanceRaw = options.acceptance && typeof options.acceptance === 'object' ? options.acceptance : {}
  const requiredArtifacts = options.requireArtifacts ?? acceptanceRaw.requiredArtifacts ?? acceptanceRaw.artifacts ?? []
  if (!Array.isArray(requiredArtifacts)) throw Error('验收产物配置无效')
  const dataAvailability = normalizeDataAvailability(options.dataAvailability)
  const model = options.model === undefined || options.model === null ? null : String(options.model).slice(0, 100)
  const unknownRemoteProcesses = options.unknownRemoteProcesses === true
  const rawTtl = options.ttlMs
  const ttlMs = Number.isFinite(rawTtl) && rawTtl > 0
    ? Math.min(Math.max(1, Math.floor(rawTtl)), policy.maxTtlMs)
    : policy.maxTtlMs
  const budget = normalizeBudget(options.budget !== undefined ? options.budget : project.budget)
  return {
    studyId, taskId, study, task, datasets, methods, seeds, retryFailed, pilot, limit,
    concurrency, timeout, outputDir, devices, transport, requiredMetrics, requiredArtifacts,
    dataAvailability, model, unknownRemoteProcesses, ttlMs, budget,
    budgetExplicit: options.budget !== undefined,
    rawBudget: options.budget !== undefined ? options.budget : undefined,
  }
}

function queueItemFromRow(row, script, expectedVersion, studyId) {
  return {
    taskId: row.taskId || '',
    ...(studyId ? { studyId } : {}),
    dataset: row.dataset,
    method: row.method,
    seed: String(row.seed),
    params: { ...(row.params || {}) },
    script,
    expectedVersion,
  }
}

function paramsKey(params) {
  return JSON.stringify(Object.entries(params || {}).map(([name, value]) => [name, String(value)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

function runIdentity(row, version) {
  return JSON.stringify([row.taskId || '', row.dataset, row.method, String(row.seed), version || '', paramsKey(row.params)])
}

function queueItemIdentity(item) {
  return runIdentity(item, item.expectedVersion || item.version || '')
}

function planExecution(project, jobs = [], options = {}) {
  if (!project || typeof project !== 'object') throw Error('项目无效')
  if (!Array.isArray(jobs)) throw Error('队列记录格式无效')
  if (!options || typeof options !== 'object') throw Error('执行计划参数无效')
  const now = timeMs(options.now, Date.now())
  const policy = normalizePolicy(options.policy)
  if (!project.id) throw Error('项目无效')
  const req = normalizeRequest(project, options, policy)
  const { study, task, studyId, taskId } = req
  const remoteTask = Boolean(task.remote)
  const scriptPath = study.binding?.script || ''
  const bindingVersion = study.binding?.version || ''
  const preflightContext = {
    ...(options.preflight && typeof options.preflight === 'object' ? options.preflight : {}),
    studyId, taskId, jobs, now,
  }
  if (req.outputDir && preflightContext.outputDir === undefined) preflightContext.outputDir = req.outputDir
  if (req.devices.length && preflightContext.devices === undefined) preflightContext.devices = req.devices
  if (req.devices.length === 1 && preflightContext.device === undefined) preflightContext.device = req.devices[0]
  const inspection = preflight(project, preflightContext)
  const scriptActual = inspection.envSummary.script?.version || ''
  const gpuRequired = inspection.envSummary.gpuRequired

  const blockers = []
  for (const check of inspection.checks) {
    if (check.status === 'block' || check.status === 'unknown') {
      blockers.push({ code: 'preflight-' + check.name, message: check.evidence || check.name, source: 'preflight' })
    }
  }
  if (req.budget.provided) {
    const { limit, estimatedCost, hard } = req.budget
    if (limit !== null && estimatedCost !== null && estimatedCost > limit) {
      blockers.push({ code: 'budget-exceeded', message: '预计费用超过预算上限', source: 'budget' })
    } else if (hard && (limit === null || estimatedCost === null)) {
      blockers.push({ code: 'budget-unknown', message: '严格预算下费用上界或上限未知，已暂停', source: 'budget' })
    }
  }
  if (req.unknownRemoteProcesses) {
    blockers.push({ code: 'unknown-remote-process', message: '远端进程未知，不得当作缺失', source: 'remote' })
  }

  // 复用 studyProgress 与 resumeBatch 决定可提交范围。
  const progress = studyProgress(study, project, jobs)
  const progressByKey = new Map(progress.rows.map((row) => [key(row), row]))
  let resumeKeys = null
  let resumeError = ''
  if (!remoteTask) {
    try {
      const allowed = resumeBatch(study, project, jobs, req.retryFailed)
      resumeKeys = new Set(allowed.map((row) => key(row)))
    } catch (error) {
      resumeError = error.message || '无法生成续跑批次'
      blockers.push({ code: 'resume-blocked', message: resumeError, source: 'rules' })
    }
  } else if (activeRules(project, taskId, 'resume').some((rule) => rule.kind === 'block')) {
    // 预检 rules 已记录；这里保持与 resumeBatch 一致的阻断。
    if (!blockers.some((item) => item.code === 'preflight-rules')) {
      blockers.push({ code: 'rules-blocked', message: '记忆规则禁止续跑', source: 'rules' })
    }
  }
  if (remoteTask) {
    // 远端只能导出清单，不能由本地队列执行；观测未知时预检已经阻断。
    resumeKeys = null
  }

  const datasetFilter = req.datasets.length ? new Set(req.datasets) : null
  const methodFilter = req.methods.length ? new Set(req.methods) : null
  const seedFilter = req.seeds.length ? new Set(req.seeds) : null
  const missingDataRows = []
  let selectedCount = 0
  const entries = []
  for (const row of progress.rows) {
    const rowKey = key(row)
    const dataAvailable = req.dataAvailability[row.dataset]
    const dataMissing = dataAvailable === false
    let selected = false
    let reasonCode = ''
    let reason = ''
    let status = row.status
    let eligible = false
    if (status === 'missing') {
      reasonCode = 'missing'
      reason = '缺失，待执行'
      eligible = true
    } else if (status === 'failed') {
      if (req.retryFailed) {
        reasonCode = 'retry-failed'
        reason = '失败重试（已显式允许）'
        eligible = true
      } else {
        reasonCode = 'failed-not-retried'
        reason = '失败，需显式勾选重试'
      }
    } else if (status === 'pending' || status === 'running') {
      reasonCode = 'inflight'
      reason = '已有在途作业，跳过'
    } else if (status === 'done') {
      reasonCode = 'done'
      reason = '已验证完成，跳过'
    } else if (status === 'recorded') {
      reasonCode = 'review-recorded'
      reason = '已导入但版本待核对'
    } else if (status === 'review') {
      reasonCode = 'review'
      reason = '历史记录或完成作业待人工复核'
    } else if (status === 'conflict') {
      reasonCode = 'review-conflict'
      reason = '配置冲突，待人工复核'
    } else {
      reasonCode = 'review-unknown'
      reason = '状态待核'
    }
    if (eligible && status === 'missing' && req.unknownRemoteProcesses) {
      eligible = false
      reasonCode = 'unknown-remote-process'
      reason = '远端进程未知，不得当作缺失'
    }
    if (eligible && remoteTask) {
      // 远端没有本地可靠执行回执，不进入队列；仅导出清单。
      eligible = true
    } else if (eligible && resumeKeys && !resumeKeys.has(rowKey)) {
      eligible = false
      reasonCode = 'not-allowed'
      reason = resumeError || '不在允许的续跑范围内'
    }
    if (eligible && datasetFilter && !datasetFilter.has(row.dataset)) { eligible = false; reasonCode = 'filtered'; reason = '未选择该数据集' }
    if (eligible && methodFilter && !methodFilter.has(row.method)) { eligible = false; reasonCode = 'filtered'; reason = '未选择该方法' }
    if (eligible && seedFilter && !seedFilter.has(String(row.seed))) { eligible = false; reasonCode = 'filtered'; reason = '未选择该种子' }
    if (eligible && dataMissing) {
      eligible = false
      reasonCode = 'data-missing'
      reason = '数据缺失，不补零也不提交'
      status = 'blocked'
      missingDataRows.push({ taskId: row.taskId, dataset: row.dataset, method: row.method, seed: String(row.seed) })
    }
    if (eligible && selectedCount >= req.limit) {
      eligible = false
      reasonCode = 'limit'
      reason = '超出本次批次上限'
    }
    if (eligible) { selected = true; selectedCount++ }
    entries.push({
      taskId: row.taskId || taskId,
      studyId,
      dataset: row.dataset,
      method: row.method,
      seed: String(row.seed),
      params: { ...(row.params || {}) },
      status,
      statusLabel: STUDY_STATES[status] || status,
      selected,
      reasonCode,
      reason,
      resultId: row.resultId || '',
      jobId: row.jobId || '',
      expectedVersion: bindingVersion,
      script: scriptPath,
      outputLocation: req.outputDir ? path.join(req.outputDir, 'attempts') : '队列默认隔离尝试目录',
    })
  }
  if (missingDataRows.length) {
    blockers.push({ code: 'data-missing', message: '部分数据集缺失，已排除且不补零：' + [...new Set(missingDataRows.map((item) => item.dataset))].join('、'), source: 'data', rows: missingDataRows })
  }

  const review = entries.filter((entry) => ['recorded', 'review', 'conflict'].includes(entry.status))
  const skipped = entries.filter((entry) => !entry.selected && !['recorded', 'review', 'conflict'].includes(entry.status))
  let selectedEntries = entries.filter((entry) => entry.selected)
  let queueBatch = req.transport === 'queue' && !remoteTask
    ? selectedEntries.map((entry) => queueItemFromRow(entry, scriptPath, bindingVersion, studyId))
    : []
  const exportOnly = remoteTask || req.transport === 'runner'
  let status
  if (blockers.length) {
    status = 'blocked'
    queueBatch = []
    for (const entry of entries) {
      if (entry.selected) {
        entry.selected = false
        entry.reasonCode = 'plan-blocked'
        entry.reason = '计划被阻断'
      }
    }
    selectedEntries = []
  } else if (!selectedEntries.length) {
    status = 'empty'
  } else {
    status = 'ready'
  }

  const effectiveOutputDir = req.outputDir || (req.transport === 'runner' ? path.join(task.path || '', 'study-runs', studyId) : null)
  const manifestRuns = selectedEntries.map(({ taskId: rowTask, studyId: rowStudy, dataset, method, seed, params }) => ({
    taskId: rowTask, studyId: rowStudy, dataset, method, seed, params,
  }))
  const manifest = {
    schema: 1,
    planId: '',
    study: {
      id: study.id, title: study.title, taskId: study.taskId, kind: study.kind,
      datasetArgument: study.datasetArgument, version: bindingVersion || null,
    },
    runs: manifestRuns,
  }
  const runnerArgs = ['-u', 'study_runner.py', '--manifest', '<manifest.json>', '--script', scriptPath,
    '--output', effectiveOutputDir || '<output>', '--workers', String(req.concurrency),
    ...(req.limit !== MAX_LIMIT || req.pilot ? ['--limit', String(req.limit)] : []),
    ...(req.retryFailed ? ['--retry-failed'] : []),
    ...(req.timeout !== null ? ['--timeout', String(req.timeout)] : []),
    ...(req.devices.length ? ['--devices', req.devices.join(',')] : []),
  ]
  const checklist = exportOnly ? [
    remoteTask ? '仅使用用户已授权的可信远端连接；不自动新建连接或安装软件。' : '先核对运行器与输出目录，再由用户手动执行。',
    '核对主机、目录、脚本指纹（' + (bindingVersion || '未绑定') + '）与运行环境。',
    '把 manifest 与 study_runner.py 放到受控目录，先不加 --execute 预览计划。',
    '用户确认资源与范围后再执行；远端无可靠回执时不得声称已启动或已完成。',
    '回收 results-*.jsonl 后导入原项目，并按验收条件核验退出码、有限指标、seed、参数、版本与产物来源。',
  ] : []
  const execution = remoteTask ? {
    mode: 'export-only', canSubmitToQueue: false, reason: '远端无可靠执行回执，仅导出清单、运行器与核查步骤',
    manifest, runner: { command: 'python', args: runnerArgs, previewOnly: true }, checklist,
  } : req.transport === 'runner' ? {
    mode: 'runner', canSubmitToQueue: false, reason: '并发/超时/输出目录/设备选项需由 runner 清单执行，现有队列不适用',
    manifest, runner: { command: 'python', args: runnerArgs, previewOnly: false }, checklist: [],
  } : {
    mode: 'queue', canSubmitToQueue: true, manifest: null, runner: null, checklist: [],
  }
  manifest.planId = ''

  const rules = continuityState(project).rules
  const ruleVersion = hash({ rules, block: activeRules(project, taskId, 'resume').some((rule) => rule.kind === 'block') })
  const targetPayload = {
    projectId: project.id,
    task: { id: task.id, title: task.title, path: task.path || '', remote: task.remote ? String(task.remote) : false },
    study: {
      id: study.id, title: study.title, taskId: study.taskId, kind: study.kind,
      datasetArgument: study.datasetArgument, datasets: study.datasets, variants: study.variants,
      binding: study.binding || null,
    },
  }
  const optionsPayload = {
    datasets: req.datasets, methods: req.methods, seeds: req.seeds, retryFailed: req.retryFailed,
    pilot: req.pilot, limit: req.limit, concurrency: req.concurrency, timeout: req.timeout,
    outputDir: req.outputDir, devices: req.devices, transport: req.transport,
    requiredMetrics: req.requiredMetrics, requiredArtifacts: req.requiredArtifacts,
    dataAvailability: req.dataAvailability, model: req.model, unknownRemoteProcesses: req.unknownRemoteProcesses,
    ttlMs: req.ttlMs,
  }
  const acceptancePayload = normalizeAcceptance({
    requiredMetrics: req.requiredMetrics,
    acceptance: { ...(options.acceptance || {}), requiredArtifacts: req.requiredArtifacts },
  })
  const scriptPayload = {
    path: scriptPath,
    bindingVersion,
    actualVersion: scriptActual || null,
    remoteTask,
    remoteObservation: remoteTask ? (options.preflight?.remote?.[task.id]?.scriptVersion || options.preflight?.remote?.scriptVersion || null) : null,
  }
  const parts = {
    target: hash(targetPayload),
    rules: ruleVersion,
    script: hash(scriptPayload),
    budget: req.budget.fingerprint,
    options: hash(optionsPayload),
    environment: hash({ preflight: inspection.signature, status: inspection.status, env: inspection.envSummary }),
    acceptance: hash(acceptancePayload),
    data: hash({
      runs: (project.runs || []).filter((run) => !run.excluded && (run.studyId === studyId || run.taskId === taskId)).map((run) => [run.id, key(run), run.version || '', hash(run.params || {}), hash(run.metrics || {}), run.excluded ? 1 : 0]).sort(),
      dataAvailability: req.dataAvailability,
    }),
    allocation: hash({ entries: entries.map((entry) => [key(entry), entry.status, entry.selected, entry.reasonCode, entry.resultId, entry.jobId]), batch: queueBatch.map(queueItemIdentity) }),
  }
  const definitionSignature = hash({
    target: parts.target, rules: parts.rules, script: parts.script, budget: parts.budget,
    options: parts.options, environment: parts.environment, acceptance: parts.acceptance,
  })
  const signature = hash(parts)
  const planId = 'plan_' + signature.slice(0, 24)
  manifest.planId = planId
  const createdAt = iso(now)
  const expiresAt = iso(now + req.ttlMs)
  const request = {
    studyId, taskId, datasets: req.datasets, methods: req.methods, seeds: req.seeds,
    retryFailed: req.retryFailed, pilot: req.pilot,
    limit: req.pilot ? MAX_LIMIT : rawRequestedLimit(options, req.limit),
    concurrency: req.concurrency, timeout: req.timeout, outputDir: req.outputDir,
    devices: req.devices, transport: req.transport, requiredMetrics: req.requiredMetrics,
    requiredArtifacts: req.requiredArtifacts, dataAvailability: req.dataAvailability,
    model: req.model, unknownRemoteProcesses: req.unknownRemoteProcesses,
    ttlMs: req.ttlMs, acceptance: options.acceptance && typeof options.acceptance === 'object' ? options.acceptance : {},
    ...(req.budgetExplicit ? { budget: req.rawBudget } : {}),
  }
  const plan = {
    schema: 1,
    planId,
    signature,
    definitionSignature,
    parts,
    status,
    statusLabel: status === 'ready' ? '待确认' : status === 'blocked' ? '受阻' : '无可执行项',
    projectId: project.id,
    taskId: taskId,
    studyId: studyId,
    studyTitle: study.title,
    taskTitle: task.title || '',
    remote: remoteTask,
    createdAt,
    expiresAt,
    ttlMs: req.ttlMs,
    policy,
    request,
    script: { path: scriptPath, bindingVersion, actualVersion: scriptActual || null, match: Boolean(scriptActual && bindingVersion && scriptActual === bindingVersion) },
    rules: { version: ruleVersion, blocked: activeRules(project, taskId, 'resume').some((rule) => rule.kind === 'block'), count: rules.length },
    budget: req.budget,
    environment: {
      status: inspection.status,
      signature: inspection.signature,
      checkedAt: inspection.checkedAt,
      expiresAt: inspection.expiresAt,
      gpuRequired,
      devices: req.devices,
      summary: inspection.envSummary,
      checks: inspection.checks.map((item) => ({ name: item.name, status: item.status, evidence: item.evidence })),
    },
    preflight: inspection,
    acceptance: acceptancePayload,
    capabilities: CAPABILITIES,
    options: {
      datasets: req.datasets, methods: req.methods, seeds: req.seeds, retryFailed: req.retryFailed,
      pilot: req.pilot, limit: req.limit, concurrency: req.concurrency, timeout: req.timeout,
      outputDir: req.outputDir, effectiveOutputDir, devices: req.devices, transport: req.transport,
      firstPilotOnly: req.pilot, model: req.model,
    },
    progress: { counts: progress.counts, total: progress.total },
    counts: progress.counts,
    entries,
    selected: selectedEntries,
    review,
    skipped,
    blockers,
    reasons: blockers.map((item) => item.message),
    batch: queueBatch,
    exportOnly,
    execution,
    runner: execution.runner,
    manifest: execution.manifest,
    checklist: execution.checklist,
  }
  plan.issuance = {
    schema: 1,
    policy: policy.id,
    mac: hmacHex(
      options.issuanceKey !== undefined && options.issuanceKey !== null
        ? normalizeKey(options.issuanceKey)
        : DEFAULT_ISSUANCE_KEY,
      issuanceMessage(plan),
    ),
  }
  return plan
}

function rawRequestedLimit(options, effectiveLimit) {
  const raw = options.limit ?? options.maxItems ?? options.batchLimit ?? MAX_LIMIT
  return raw
}

function diffExecutionPlans(previous, current) {
  const changes = []
  if (!previous || !current || !previous.parts || !current.parts) return [{ part: 'plan', label: '计划', detail: '缺少可比较的计划' }]
  const labels = {
    target: '项目/任务/方案', rules: '规则', script: '脚本版本', budget: '预算/费用',
    options: '规划选项', environment: '环境/权限', acceptance: '验收条件',
    data: '数据/结果', allocation: '队列与选中项',
  }
  for (const part of ['target', 'rules', 'script', 'budget', 'options', 'environment', 'acceptance', 'data', 'allocation']) {
    if (previous.parts[part] !== current.parts[part]) {
      const change = { part, label: labels[part] || part, detail: (labels[part] || part) + '发生变化' }
      if (part === 'target' || part === 'options') {
        if (previous.projectId !== current.projectId) change.detail = '项目发生变化'
        else if (previous.taskId !== current.taskId) change.detail = '任务发生变化'
        else if (previous.studyId !== current.studyId) change.detail = '实验方案发生变化'
      }
      if (part === 'budget') change.detail = '预算、费用估算或价格版本发生变化'
      if (part === 'rules') change.detail = '记忆规则发生变化'
      if (part === 'script') change.detail = '脚本路径或版本指纹发生变化'
      if (part === 'environment') change.detail = '环境、预检状态或授权发生变化'
      if (part === 'allocation') change.detail = '队列状态或选中项发生变化'
      changes.push(change)
    }
  }
  if (!changes.length && previous.status !== current.status) {
    changes.push({ part: 'status', label: '计划状态', detail: previous.status + ' → ' + current.status })
  }
  return changes
}

function staleError(message, changes, details) {
  const error = new Error(message + (changes.length ? '：' + changes.map((item) => item.detail).join('；') : ''))
  error.code = 'PLAN_STALE'
  error.changes = changes
  error.details = details || null
  return error
}

function quote(item) {
  return runIdentity(item, item.expectedVersion || item.version || '')
}

function findDuplicate(item, project, jobs) {
  const identity = quote(item)
  for (const run of project.runs || []) {
    if (run.excluded) continue
    if (quote({ ...run, expectedVersion: run.version }) === identity) return { type: 'result', runId: run.id || '' }
  }
  for (const job of jobs) {
    if (!['pending', 'running', 'done'].includes(job.status)) continue
    if (quote({ ...job, expectedVersion: job.version }) === identity) return { type: 'job', jobId: job.id || '', status: job.status }
  }
  return null
}

function verifyPlanIntegrity(plan, options = {}) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw Error('执行计划格式无效')
  if (!plan.parts || typeof plan.parts !== 'object' || Array.isArray(plan.parts)) throw Error('执行计划缺少签名部分')
  for (const part of ['target', 'rules', 'script', 'budget', 'options', 'environment', 'acceptance', 'data', 'allocation']) {
    if (typeof plan.parts[part] !== 'string') throw Error('执行计划签名部分不完整')
  }
  const signature = hash(plan.parts)
  const definitionSignature = hash({
    target: plan.parts.target, rules: plan.parts.rules, script: plan.parts.script,
    budget: plan.parts.budget, options: plan.parts.options, environment: plan.parts.environment,
    acceptance: plan.parts.acceptance,
  })
  const invalid = (message) => {
    const error = new Error(message || '执行计划签名无效或已被修改，请重新预览并确认')
    error.code = 'PLAN_INVALID'
    return error
  }
  if (plan.signature !== signature) throw invalid()
  if (plan.definitionSignature !== definitionSignature) throw invalid()
  if (plan.planId !== 'plan_' + signature.slice(0, 24)) throw invalid()
  if (plan.projectId && typeof plan.projectId !== 'string') throw invalid()
  const expectedPolicy = normalizePolicy(options && options.policy)
  if (!plan.policy || typeof plan.policy !== 'object' || Array.isArray(plan.policy) ||
      plan.policy.id !== expectedPolicy.id || plan.policy.maxTtlMs !== expectedPolicy.maxTtlMs) {
    throw invalid('执行计划有效期与当前策略绑定无效，签名校验失败，请重新预览并确认')
  }
  if (typeof plan.createdAt !== 'string' || typeof plan.expiresAt !== 'string') throw invalid()
  const created = Date.parse(plan.createdAt)
  const expiry = Date.parse(plan.expiresAt)
  if (!Number.isFinite(created) || !Number.isFinite(expiry) || iso(created) !== plan.createdAt ||
      iso(expiry) !== plan.expiresAt || expiry <= created) {
    throw invalid('执行计划有效期无效，签名校验失败，请重新预览并确认')
  }
  if (!Number.isInteger(plan.ttlMs) || plan.ttlMs < 1 || plan.ttlMs > expectedPolicy.maxTtlMs ||
      expiry - created !== plan.ttlMs) {
    throw invalid('执行计划有效期与当前策略不一致，签名校验失败，请重新预览并确认')
  }
  if (!plan.request || typeof plan.request !== 'object' || Array.isArray(plan.request)) throw invalid()
  if (plan.request.ttlMs !== plan.ttlMs) {
    throw invalid('执行计划请求的有效期与签发策略不一致，签名校验失败，请重新预览并确认')
  }
  if ((plan.request.studyId !== undefined && plan.request.studyId !== plan.studyId) ||
      (plan.request.taskId !== undefined && plan.request.taskId !== plan.taskId)) {
    throw invalid('执行计划目标与请求不一致，签名校验失败，请重新预览并确认')
  }
  if (!plan.issuance || typeof plan.issuance !== 'object' || Array.isArray(plan.issuance) ||
      plan.issuance.schema !== 1 || plan.issuance.policy !== expectedPolicy.id ||
      typeof plan.issuance.mac !== 'string' || !/^[a-f0-9]{64}$/i.test(plan.issuance.mac)) {
    throw invalid('执行计划缺少有效的服务端签发签名，请重新预览并确认')
  }
  let keys
  if (options && options.key !== undefined) keys = [normalizeKey(options.key)]
  else if (options && options.keys !== undefined) {
    if (!Array.isArray(options.keys) || !options.keys.length) throw invalid()
    keys = options.keys.map((item) => normalizeKey(item))
  } else keys = [DEFAULT_ISSUANCE_KEY]
  const message = issuanceMessage(plan)
  if (!keys.some((key) => sameMac(plan.issuance.mac, hmacHex(key, message)))) {
    throw invalid('执行计划签名或有效期已被修改，服务端签发校验失败，请重新预览并确认')
  }
  return true
}

function planValidity(plan, now, options = {}) {
  const expectedPolicy = normalizePolicy(options.policy)
  const nowMs = timeMs(now, Date.now())
  const created = Date.parse(plan && plan.createdAt)
  const expiry = Date.parse(plan && plan.expiresAt)
  if (!Number.isFinite(created) || !Number.isFinite(expiry) || expiry <= created ||
      !Number.isInteger(plan.ttlMs) || plan.ttlMs < 1 || plan.ttlMs > expectedPolicy.maxTtlMs ||
      expiry - created !== plan.ttlMs ||
      !plan.policy || plan.policy.id !== expectedPolicy.id || plan.policy.maxTtlMs !== expectedPolicy.maxTtlMs) {
    return { valid: false, expired: false, reason: '执行计划有效期与当前策略绑定无效' }
  }
  if (nowMs > expiry) {
    return { valid: false, expired: true, reason: '执行计划已过期，请重新预览并确认', createdAt: created, expiresAt: expiry }
  }
  if (nowMs < created - CLOCK_SKEW_MS) {
    return { valid: false, expired: false, reason: '执行计划创建时间晚于当前时间' }
  }
  return { valid: true, expired: false, createdAt: created, expiresAt: expiry, ttlMs: plan.ttlMs }
}

function assertPlanCurrent(plan, now, options = {}) {
  const validity = planValidity(plan, now, options)
  if (validity.valid) return validity
  if (validity.expired) {
    const error = new Error('执行计划已过期，请重新预览并确认')
    error.code = 'PLAN_EXPIRED'
    throw error
  }
  const error = new Error(validity.reason + '，请重新预览并确认')
  error.code = 'PLAN_INVALID'
  throw error
}

function confirmInTransaction(store, projectId, plan, options) {
  if (!store || typeof store.get !== 'function') throw Error('写入库无效')
  if (!plan || typeof plan !== 'object' || !plan.signature || !plan.parts || !plan.request) {
    throw Error('确认需要完整的执行计划及签名')
  }
  const explicitKey = options.issuanceKey !== undefined ? options.issuanceKey : options.key
  const keys = explicitKey !== undefined
    ? [normalizeKey(explicitKey)]
    : [issuanceKeyForStore(store), DEFAULT_ISSUANCE_KEY]
  verifyPlanIntegrity(plan, { keys })
  const now = timeMs(options.now, Date.now())
  const project = store.get(projectId)
  if (plan.projectId && plan.projectId !== project.id) {
    throw staleError('项目已变化，旧确认已失效', [{ part: 'target', label: '项目', detail: '项目发生变化' }])
  }
  assertPlanCurrent(plan, now)
  const currentJobs = typeof store.jobs === 'function' ? store.jobs(projectId) : []
  let context = options.preflight && typeof options.preflight === 'object' ? options.preflight : {}
  if (options.context && typeof options.context === 'object') context = { ...context, ...options.context }
  const current = planExecution(project, currentJobs, {
    ...plan.request, now, preflight: context,
    ...(explicitKey !== undefined ? { issuanceKey: explicitKey } : {}),
  })
  if (plan.remote === true || current.remote === true) {
    const error = new Error('远端任务无可靠执行回执，仅可导出清单与核查步骤，不能提交队列')
    error.code = 'REMOTE_EXPORT_ONLY'
    error.export = current.execution || plan.execution
    throw error
  }
  if (plan.definitionSignature !== current.definitionSignature) {
    const changes = diffExecutionPlans(plan, current).filter((item) =>
      ['target', 'rules', 'script', 'budget', 'options', 'environment', 'acceptance'].includes(item.part))
    throw staleError('计划关键条件已变化，旧确认已失效，请重新确认', changes.length ? changes : diffExecutionPlans(plan, current), { plan, current })
  }
  if (current.status === 'blocked') {
    throw staleError('当前状态受阻，不能提交', [{ part: 'status', label: '计划状态', detail: '计划受阻：' + (current.reasons || []).join('；') }], { plan, current })
  }
  if (plan.request.transport !== 'queue' || current.request.transport !== 'queue') {
    const error = new Error('该计划使用 runner 清单，不能交给现有串行队列执行')
    error.code = 'RUNNER_REQUIRED'
    error.runner = current.execution?.runner || current.runner
    throw error
  }
  if (!Array.isArray(plan.batch) || !plan.batch.length) {
    throw staleError('计划没有可提交的运行项', diffExecutionPlans(plan, current), { plan, current })
  }
  const duplicates = []
  const remaining = []
  for (const item of plan.batch) {
    const duplicate = findDuplicate(item, project, currentJobs)
    if (duplicate) duplicates.push({ key: key(item), ...duplicate })
    else remaining.push(item)
  }
  // 旧确认必须覆盖当前所有待提交项；避免在用户不知情时扩大范围。
  const oldKeys = new Set(plan.batch.map(queueItemIdentity))
  const currentByKey = new Map(current.batch.map((item) => [queueItemIdentity(item), item]))
  if (!remaining.length && duplicates.length) {
    return {
      status: 'duplicate', submitted: 0, batch: [], duplicates,
      planId: current.planId, signature: current.signature, plan: current, jobs: [],
    }
  }
  if (plan.parts.data !== current.parts.data) {
    const changes = diffExecutionPlans(plan, current).filter((item) => ['data', 'budget', 'rules', 'script', 'target', 'options'].includes(item.part))
    throw staleError('数据或结果已变化，旧确认已失效，请重新预览', changes, { plan, current })
  }
  const missingNow = remaining.filter((item) => !currentByKey.has(queueItemIdentity(item)) || !oldKeys.has(queueItemIdentity(item)))
  if (missingNow.length) {
    throw staleError('选中项状态已变化，请重新预览', diffExecutionPlans(plan, current), { plan, current })
  }
  const batch = remaining.map((item) => {
    const fresh = currentByKey.get(queueItemIdentity(item))
    return {
      taskId: fresh.taskId || '',
      ...(fresh.studyId ? { studyId: fresh.studyId } : {}),
      dataset: fresh.dataset,
      method: fresh.method,
      seed: String(fresh.seed),
      params: { ...(fresh.params || {}) },
      script: fresh.script,
      expectedVersion: fresh.expectedVersion,
    }
  })
  if (batch.length > MAX_LIMIT) throw Error('单批最多 ' + MAX_LIMIT + ' 项')
  return {
    status: duplicates.length ? 'partial' : 'confirmed',
    submitted: batch.length,
    batch,
    duplicates,
    planId: current.planId,
    signature: current.signature,
    expiresAt: current.expiresAt,
    plan: current,
  }
}

/**
 * 在事务内重算签名并去重，返回可交给现有 Queue.enqueue(projectId, result.batch) 的精确批次。
 * 调用方应把本函数与 queue.enqueue 放在同一个 store.transaction 回调中。
 */
function confirmExecutionPlan(store, projectId, plan, options = {}) {
  if (!store || typeof store.transaction !== 'function') throw Error('写入库无效')
  return store.transaction(() => confirmInTransaction(store, projectId, plan, options || {}))
}

/**
 * 便捷入口：在同一个事务里确认并调用队列的 enqueue；队列写入 pending 后，
 * 其他桌面/CLI 进程在同一事务锁下重查时会将其识别为重复项。
 */
function submitExecutionPlan(store, projectId, plan, queue, options = {}) {
  if (!queue || typeof queue.enqueue !== 'function') throw Error('队列无效')
  return store.transaction(() => {
    const result = confirmInTransaction(store, projectId, plan, options || {})
    if (!result.batch.length) return { ...result, jobIds: [] }
    const jobIds = queue.enqueue(projectId, result.batch)
    return { ...result, jobIds: Array.isArray(jobIds) ? jobIds : [] }
  })
}

function planCancellation(project, jobs = [], request = {}) {
  if (!project || typeof project !== 'object' || !project.id) throw Error('项目无效')
  if (!Array.isArray(jobs)) throw Error('队列记录格式无效')
  const input = request && typeof request === 'object' ? request : {}
  const op = String(input.op || input.mode || '').trim()
  const modeMap = {
    'stop-waiting': 'stop-waiting', wait: 'stop-waiting', detach: 'stop-waiting',
    'cancel-pending': 'cancel-pending', 'cancel-unstarted': 'cancel-pending', cancel: 'cancel-pending',
    'stop-owned': 'stop-owned', stop: 'stop-owned',
  }
  const mode = modeMap[op]
  if (!mode) throw Error('取消操作须明确为 stop-waiting、cancel-pending 或 stop-owned')
  const projectJobs = jobs.filter((job) => job && job.project === project.id)
  if (mode === 'stop-waiting') {
    return {
      op: 'stop-waiting', mode, label: '停止等待', mutatesJobs: false, mutatesQueue: false,
      jobIds: [], note: '仅停止等待/关闭进度监听，不取消已排队或已启动的作业；需要取消作业请另行明确操作。',
    }
  }
  const taskId = typeof input.taskId === 'string' ? input.taskId : ''
  const studyId = typeof input.studyId === 'string' ? input.studyId : ''
  const matchesScope = (job) =>
    (!taskId || job.taskId === taskId) && (!studyId || job.studyId === studyId)
  if (mode === 'cancel-pending') {
    if (input.jobId) {
      const jobId = typeof input.jobId === 'string' ? input.jobId.trim() : ''
      const job = projectJobs.find((item) => item && item.id === jobId)
      if (!job) throw Error('找不到指定作业')
      if (job.status !== 'pending') {
        return {
          op: 'cancel-pending', mode, label: '取消尚未启动项', mutatesJobs: false, mutatesQueue: false,
          jobIds: [], jobs: [], note: '指定作业不在等待中（可能已启动或已结束），未取消。',
        }
      }
      const target = { id: job.id, status: job.status, dataset: job.dataset, method: job.method, seed: job.seed }
      return {
        op: 'cancel-pending', mode, label: '取消尚未启动项', mutatesJobs: true, mutatesQueue: true,
        jobIds: [job.id], jobs: [target],
        note: '仅取消指定且仍在等待的 pending 项；不停止运行中作业。',
      }
    }
    const targets = projectJobs.filter((job) => job.status === 'pending' && matchesScope(job))
    return {
      op: 'cancel-pending', mode, label: '取消尚未启动项', mutatesJobs: true, mutatesQueue: true,
      jobIds: targets.map((job) => job.id), jobs: targets.map((job) => ({ id: job.id, status: job.status, dataset: job.dataset, method: job.method, seed: job.seed })),
      note: '仅取消仍在等待且属于本项目范围的 pending 项；不停止运行中作业。',
    }
  }
  const jobId = typeof input.jobId === 'string' ? input.jobId.trim() : ''
  if (!jobId) throw Error('stop-owned 需要明确的作业编号')
  const job = jobs.find((item) => item && item.id === jobId)
  if (!job) throw Error('找不到指定作业')
  if (job.project !== project.id) {
    const error = new Error('作业不属于当前项目，拒绝停止')
    error.code = 'JOB_NOT_OWNED'
    throw error
  }
  if (input.owner && job.cliPid !== undefined && String(job.cliPid) !== String(input.owner)) {
    const error = new Error('作业归属者不匹配，拒绝停止')
    error.code = 'JOB_NOT_OWNED'
    throw error
  }
  if (!['pending', 'running'].includes(job.status)) {
    return {
      op: 'stop-owned', mode, label: '停止明确归属的作业', mutatesJobs: false, mutatesQueue: false,
      jobIds: [], job: { id: job.id, status: job.status }, note: '作业已不在等待或运行中，无需停止。',
    }
  }
  if (job.remote) {
    return {
      op: 'stop-owned', mode, label: '停止明确归属的作业', mutatesJobs: false, mutatesQueue: false,
      allowed: false, exportOnly: true, jobIds: [], job: { id: job.id, status: job.status },
      note: '远端无可靠执行回执，不能假称已停止；仅导出清单与人工核查步骤。',
      checklist: ['核对远端进程归属与 PID', '由用户在可信连接上停止明确归属的进程', '回收日志与产物并核对状态'],
    }
  }
  return {
    op: 'stop-owned', mode, label: '停止明确归属的作业', mutatesJobs: true, mutatesQueue: true,
    allowed: true, jobIds: [job.id], job: { id: job.id, status: job.status, taskId: job.taskId || '', studyId: job.studyId || '' },
    note: '仅停止经核对属于当前项目（及指定归属者）的作业，交由现有 Queue.stop(jobId) 执行。',
  }
}

module.exports = {
  planExecution,
  confirmExecutionPlan,
  submitExecutionPlan,
  planCancellation,
  diffExecutionPlans,
  verifyPlanIntegrity,
  planValidity,
  assertPlanCurrent,
  issuanceKeyForStore,
  CAPABILITIES,
  PLAN_TTL_MS,
  PLAN_POLICY,
}
