'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const secrets = require('./agent/secrets.cjs')
const activity = require('./activity.cjs')
const general = require('./chat-scope.json')
const { createRoomBudget } = require('./room-budget.cjs')
const localModels = new Map([
  ['dsh', 'DeepSeek · DSH'],
  ['codex', 'GPT · Codex Medium'],
  ['codex-design', 'GPT-6.3 Astra · 设计'],
  ['grok', 'Grok Build'],
])
// 保存上限按字符计，足够容纳常见长回复；只有真正触顶时才裁剪并显式说明保留/省略字数。
const RESULT_LIMIT = 200000
const REFERENCE_LIMIT = 4000
const TASK_LIMIT = 2000
const RESULT_TRUNCATION_LABEL = '回复已截断，证据不完整；仅保留首尾'
const UPSTREAM_TRUNCATION_LABEL = '回复已截断（DSH 上游自报）；仅保留上游已回传内容'
const MIN_TIMEOUT_MS = 1
const MAX_TIMEOUT_MS = 30 * 60_000
const DEFAULT_TIMEOUT_MS = {
  dsh: 20 * 60_000,
  grok: 5 * 60_000,
  codex: 5 * 60_000,
  'codex-design': 5 * 60_000,
  custom: 90_000,
}

const TASK_STATES = {
  pending_plan: '待计划',
  pending_confirm: '待确认',
  executing: '执行中',
  blocked: '受阻',
  verifying: '核验中',
  approved: '已通过',
  failed: '失败',
  cancelled: '已取消',
}

const ERROR_KINDS = {
  executor_timeout: '执行器超时',
  query_timeout: '查询等待超时',
  user_stopped: '用户停止',
  app_interrupted: '应用退出中断',
  rate_limit: '限流',
  quota_exhausted: '额度耗尽',
  permission_denied: '权限拒绝',
  not_authenticated: '模型未登录或未配置',
  network_failure: '网络故障',
  tool_error: '模型工具错误',
  dispatch_failed: '子任务失败或未回执',
  budget_blocked: '预算阻塞',
  model_error: '模型错误',
}

const BLOCKED_ERROR_KINDS = new Set([
  'rate_limit',
  'quota_exhausted',
  'permission_denied',
  'not_authenticated',
  'network_failure',
  'budget_blocked',
  'dispatch_failed',
])

const MODEL_PROFILES = {
  dsh: {
    id: 'dsh',
    label: 'DeepSeek · DSH',
    role: '常规实现、测试与确定性修改',
    capabilities: ['implement', 'test', 'routine-analysis', 'read-files'],
    estimatedCost: '使用本机 DSH 会话与模型额度',
    fallback: 'codex',
    costKind: 'quota',
    dataScope: 'project',
    restricted: false,
    requiresEscalation: false,
  },
  codex: {
    id: 'codex',
    label: 'GPT · Codex Medium',
    role: '独立复核与验证',
    capabilities: ['review', 'verify'],
    estimatedCost: '显式复核会消耗 Codex / ChatGPT 额度',
    fallback: 'grok',
    costKind: 'quota',
    dataScope: 'project',
    restricted: false,
    requiresEscalation: false,
  },
  'codex-design': {
    id: 'codex-design',
    label: 'GPT-6.3 Astra · 设计',
    role: '方案设计、疑难分析与最终裁决',
    capabilities: ['design', 'architecture', 'hard-review', 'final-arbitration'],
    estimatedCost: '消耗 GPT-6.3 高额度',
    fallback: 'grok',
    costKind: 'quota',
    dataScope: 'project',
    restricted: true,
    requiresEscalation: true,
  },
  grok: {
    id: 'grok',
    label: 'Grok Build',
    role: '方案、难点与独立复核',
    capabilities: ['plan', 'hard-problem', 'independent-review', 'read-only-tools'],
    estimatedCost: '消耗 Grok 订阅额度',
    fallback: 'dsh',
    costKind: 'quota',
    dataScope: 'project',
    restricted: false,
    requiresEscalation: false,
  },
}

const MODEL_RULES = [
  '本地程序优先完成确定性任务；常规实现与测试默认交给 DeepSeek · DSH。',
  'Grok 负责方案、难点和独立复核，默认只读工具，除非本次明确授权写入。',
  'Codex 复核默认关闭，只在显式发起复核时消耗额度。',
  'GPT-6.3 Astra 仅在用户手动指定或明确授权升级时使用。',
  '先按能力、项目授权、数据可见范围与预算筛选；可手动锁定模型并查看理由、预计消耗与退路。',
  '相同任务运行中复用原任务；不同模型不并发修改同一目录；复核默认不改稿。',
]

function nowIso() {
  return new Date().toISOString()
}

function hashText(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 24)
}

function codedError(message, code, kind) {
  const error = Error(message)
  error.code = code
  if (kind) error.kind = kind
  return error
}

function modelCatalog(availability = {}, connections = []) {
  const local = Object.values(MODEL_PROFILES).map((profile) => ({
    ...profile,
    provider: profile.id === 'codex-design' ? 'codex' : profile.id,
    available: Boolean(availability?.[profile.id]),
  }))
  const custom = (connections || []).map((connection) => ({
    id: connection.id,
    label: connection.name,
    provider: 'custom',
    model: connection.model,
    role: 'OpenAI 兼容 API 模型',
    capabilities: ['custom-api'],
    estimatedCost: '按 API Token 用量计费',
    fallback: 'dsh',
    costKind: 'api',
    dataScope: 'remote-api',
    restricted: false,
    requiresEscalation: false,
    available: connection.available !== false,
  }))
  return [...local, ...custom]
}

// Pure selection entry point. The same rules back auto-selection, UI display and tests.
function recommendModel(input = {}) {
  const {
    taskType = 'routine',
    capabilities = [],
    dataScope = '',
    budget = null,
    lockedTarget = '',
    allowEscalation = false,
    authorized = true,
    availability = {},
    connections = [],
  } = input
  const catalog = modelCatalog(availability, connections)
    .filter((profile) => !(dataScope === 'local-only' && profile.costKind === 'api'))
  const byId = new Map(catalog.map((profile) => [profile.id, profile]))
  const alternatives = catalog.filter((profile) => profile.available).map((profile) => profile.id)
  const blockedResult = (reason, code, extra = {}) => ({
    target: '', label: '', reason, code, estimatedCost: '无（未派发）', fallback: '',
    manualLock: false, restricted: false, requiresEscalation: false, blocked: true,
    alternatives, ...extra,
  })
  if (authorized === false) return blockedResult('当前项目未授权调用模型', 'MODEL_UNAUTHORIZED')
  if (budget && Number.isFinite(budget.remaining) && budget.remaining <= 0) {
    return blockedResult('预算不足，已暂停派发', 'BUDGET_BLOCKED')
  }
  const allowed = (profile) => !profile.requiresEscalation || allowEscalation || profile.id === lockedTarget
  const selectable = (profile) => profile.available && allowed(profile) && !profile.blocked

  let desired = ''
  let manualLock = false
  let reason = ''
  if (lockedTarget) {
    manualLock = true
    desired = lockedTarget
    reason = '用户手动锁定模型'
  } else if (capabilities?.length) {
    const needed = new Set(capabilities)
    const matches = catalog.filter((profile) => profile.capabilities.some((item) => needed.has(item)))
    const pick = ['grok', 'codex', 'dsh'].map((id) => matches.find((profile) => profile.id === id)).find(Boolean)
      || matches.find(selectable)
    if (pick) {
      desired = pick.id
      reason = '按任务所需能力匹配：' + [...needed].join('、')
    }
  } else if (taskType === 'review' || taskType === 'verify') {
    desired = 'codex'
    reason = '显式复核/验证使用 Codex；默认不会自动消耗 Codex 额度'
  } else if (['design', 'plan', 'hard', 'architecture'].includes(taskType)) {
    const wantsArbitration = taskType === 'architecture' && allowEscalation
    desired = wantsArbitration ? 'codex-design' : 'grok'
    reason = wantsArbitration ? '已明确授权升级，由 GPT-6.3 Astra 处理设计裁决' : '方案与难点优先交给 Grok'
  } else if (taskType === 'arbitration') {
    desired = 'codex-design'
    reason = allowEscalation
      ? '已明确授权升级，由 GPT-6.3 Astra 处理最终裁决'
      : '最终裁决需要明确授权升级，未自动调用 GPT-6.3 Astra'
  } else if (taskType === 'custom') {
    desired = (connections || [])[0]?.id || ''
    reason = '使用项目已配置的兼容 API 模型'
  } else {
    desired = 'dsh'
    reason = '常规实现与测试默认交给 DeepSeek · DSH'
  }

  if (!desired) return blockedResult('没有符合能力与数据范围要求的可用模型', 'MODEL_UNAVAILABLE')
  if (!byId.has(desired)) return blockedResult('找不到所选模型', 'MODEL_UNAVAILABLE')
  const chosen = byId.get(desired)
  if (chosen.requiresEscalation && !allowEscalation && !manualLock) {
    return blockedResult('GPT-6.3 Astra 需要明确授权升级', 'ESCALATION_REQUIRED')
  }
  if (selectable(chosen)) {
    return {
      target: chosen.id, label: chosen.label, reason, estimatedCost: chosen.estimatedCost,
      fallback: chosen.fallback, manualLock, restricted: chosen.restricted,
      requiresEscalation: chosen.requiresEscalation, blocked: false, code: '',
      alternatives,
    }
  }

  // Fall back along the finite, declared chain; never silently use a restricted model.
  const attempted = [chosen.id]
  let next = chosen.fallback
  while (next && !attempted.includes(next)) {
    attempted.push(next)
    const candidate = byId.get(next)
    if (!candidate) break
    if (selectable(candidate) && (!candidate.requiresEscalation || allowEscalation)) {
      return {
        target: candidate.id, label: candidate.label,
        reason: (manualLock ? '锁定的模型不可用，' : chosen.label + ' 不可用，') + '改用退路：' + candidate.role,
        estimatedCost: candidate.estimatedCost, fallback: candidate.fallback,
        manualLock, restricted: candidate.restricted, requiresEscalation: candidate.requiresEscalation,
        blocked: false, code: '', alternatives,
      }
    }
    next = candidate.fallback
  }
  return blockedResult(
    (manualLock ? '锁定的模型不可用：' : '所选模型不可用：') + chosen.label + '（未找到可用退路）',
    chosen.requiresEscalation ? 'ESCALATION_REQUIRED' : 'MODEL_UNAVAILABLE',
  )
}

function classifyError(error) {
  const explicit = String(error?.kind || error?.failureKind || '').toLowerCase()
  if (ERROR_KINDS[explicit]) return explicit
  const code = String(error?.code || '').toUpperCase()
  if (code === 'EXECUTOR_TIMEOUT' || code === 'ETIMEDOUT') return 'executor_timeout'
  if (code === 'QUERY_TIMEOUT' || code === 'WAIT_TIMEOUT') return 'query_timeout'
  if (code === 'BUDGET_BLOCKED') return 'budget_blocked'
  if (code.startsWith('DISPATCH_')) return 'dispatch_failed'
  if (code === 'MODEL_UNAUTHORIZED' || code === 'ESCALATION_REQUIRED') return 'permission_denied'
  const text = [error?.message, error?.code, error?.status, error?.statusCode].filter((v) => v !== undefined).join(' ')
  if (/insufficient[_\s-]?quota|quota[_\s-]?(?:exhaust|exceed)|额度耗尽|余额不足|credit/i.test(text)) return 'quota_exhausted'
  if (/\b429\b|rate[_\s-]?limit|too many requests|限流|请求过于频繁|额度受限|稍后重试/i.test(text)) return 'rate_limit'
  if (/超时|timeout|timed out/i.test(text)) return 'executor_timeout'
  if (/未登录|not logged in|login required|请先.*登录|unauthorized|\b401\b|invalid api key|missing api key|尚未配置|未配置/i.test(text)) return 'not_authenticated'
  if (/permission|eacces|eperm|\b403\b|forbidden|无权限|权限不足|权限拒绝|未授权|拒绝访问|not allowed/i.test(text)) return 'permission_denied'
  if (/econnrefused|econnreset|enotfound|eai_again|network|fetch failed|socket|dns|网络|无法连接|连接失败|请求失败/i.test(text)) return 'network_failure'
  if (/tool[_\s-]?error|工具失败|工具错误/i.test(text)) return 'tool_error'
  if (/dispatch|派工|子任务|未回执/i.test(text)) return 'dispatch_failed'
  return 'model_error'
}

function resolveTimeoutMs(target, connection, input = {}) {
  const raw = input.timeoutMs
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_TIMEOUT_MS[connection ? 'custom' : target] || 5 * 60_000
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) {
    throw Error('执行超时需为 ' + Math.round(MAX_TIMEOUT_MS / 1000) + ' 秒以内的有限值')
  }
  return value
}

// Keep both ends of long text so quotes and replies do not silently lose the conclusion or tail evidence.
function clipMiddle(value, limit, marker = '\n…【内容已截断，仅保留首尾】…\n', forceMarker = false) {
  const text = String(value ?? '')
  if (text.length <= limit && !forceMarker) {
    return { text, truncated: false, originalLength: text.length, retainedLength: text.length, omittedLength: 0 }
  }
  const note = String(marker)
  if (limit <= 0) return { text: '', truncated: true, originalLength: text.length, retainedLength: 0, omittedLength: text.length }
  if (note.length + 2 > limit) {
    const clipped = note.slice(0, limit)
    return { text: clipped, truncated: true, originalLength: text.length, retainedLength: Math.min(clipped.length, text.length), omittedLength: Math.max(0, text.length - clipped.length) }
  }
  const available = limit - note.length
  const head = Math.ceil(available / 2)
  const tail = available - head
  const suffix = tail > 0 ? text.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '') : ''
  const prefix = text.slice(0, head).replace(/[\uD800-\uDBFF]$/, '')
  const retained = Math.min(text.length, prefix.length + suffix.length)
  return {
    text: prefix + note + suffix,
    truncated: true,
    originalLength: text.length,
    retainedLength: retained,
    omittedLength: Math.max(0, text.length - retained),
  }
}

// Clip text with an explicit notice stating how many characters were kept and omitted.
function clipWithNotice(value, limit, label = RESULT_TRUNCATION_LABEL) {
  const text = String(value ?? '')
  const total = text.length
  if (total <= limit) {
    return { text, truncated: false, originalLength: total, retainedLength: total, omittedLength: 0, notice: '' }
  }
  if (limit <= 0) {
    return { text: '', truncated: true, originalLength: total, retainedLength: 0, omittedLength: total, notice: '' }
  }
  const build = (kept) => `\n…【${label}；原文 ${total} 字，已保留 ${kept} 字，省略 ${total - kept} 字】…\n`
  let kept = Math.max(0, Math.min(total, limit - 40))
  for (let index = 0; index < 20; index += 1) {
    const next = Math.max(0, Math.min(total, limit - build(kept).length))
    if (next === kept) break
    kept = next
  }
  let note = build(kept)
  if (note.length >= limit) {
    const plain = `…已截断：保留${kept}字，省略${total - kept}字…`
    const clipped = (plain.length <= limit ? plain : plain.slice(0, limit))
    return {
      text: clipped,
      truncated: true,
      originalLength: total,
      retainedLength: Math.min(kept, clipped.length),
      omittedLength: Math.max(0, total - Math.min(kept, clipped.length)),
      notice: plain,
    }
  }
  const available = limit - note.length
  const head = Math.ceil(available / 2)
  const tail = available - head
  const prefix = text.slice(0, head).replace(/[\uD800-\uDBFF]$/, '')
  const suffix = tail > 0 ? text.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '') : ''
  let retained = Math.min(total, prefix.length + suffix.length)
  note = build(retained)
  // The final note can be a few characters longer if the kept count gained digits.
  if (prefix.length + note.length + suffix.length > limit) {
    const overflow = prefix.length + note.length + suffix.length - limit
    const trimmedSuffix = suffix.length >= overflow ? suffix.slice(overflow) : ''
    retained = Math.min(total, prefix.length + trimmedSuffix.length)
    note = build(retained)
    return {
      text: prefix + note + trimmedSuffix,
      truncated: true,
      originalLength: total,
      retainedLength: retained,
      omittedLength: Math.max(0, total - retained),
      notice: note.trim(),
    }
  }
  return {
    text: prefix + note + suffix,
    truncated: true,
    originalLength: total,
    retainedLength: retained,
    omittedLength: Math.max(0, total - retained),
    notice: note.trim(),
  }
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
  const total = body.length
  if (limit <= 0) return { text: '', truncated: true, originalLength: total, retainedLength: 0, omittedLength: total }
  const build = (kept) => `\n…【${detail}；原文 ${total} 字，已保留 ${kept} 字，省略 ${total - kept} 字】…\n`
  let kept = Math.max(0, Math.min(total, limit - 60))
  for (let index = 0; index < 20; index += 1) {
    const next = Math.max(0, Math.min(total, limit - build(kept).length))
    if (next === kept) break
    kept = next
  }
  let note = build(kept)
  if (note.length >= limit) {
    return clipMiddle(body, limit, marker, true)
  }
  const available = limit - note.length
  const head = Math.ceil(available / 2)
  const tail = available - head
  const prefix = body.slice(0, head).replace(/[\uD800-\uDBFF]$/, '')
  const suffix = tail > 0 ? body.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '') : ''
  let retained = Math.min(total, prefix.length + suffix.length)
  note = build(retained)
  if (prefix.length + note.length + suffix.length > limit) {
    const overflow = prefix.length + note.length + suffix.length - limit
    const trimmedSuffix = suffix.length >= overflow ? suffix.slice(overflow) : ''
    retained = Math.min(total, prefix.length + trimmedSuffix.length)
    note = build(retained)
    return { text: prefix + note + trimmedSuffix, truncated: true, originalLength: total, retainedLength: retained, omittedLength: Math.max(0, total - retained) }
  }
  return { text: prefix + note + suffix, truncated: true, originalLength: total, retainedLength: retained, omittedLength: Math.max(0, total - retained) }
}

function requirementGaps(job) {
  const requirements = job.requirements && typeof job.requirements === 'object' ? job.requirements : {}
  const result = job.result
  if (!result) return []
  const gaps = []
  for (const file of Array.isArray(requirements.files) ? requirements.files : []) {
    const delivered = result.artifacts?.[file]
      || (Array.isArray(result.files) && result.files.includes(file))
      || (Array.isArray(result.artifacts) && result.artifacts.some((item) => item?.path === file))
    if (!delivered) {
      gaps.push({ code: 'missing_file', message: `缺少产物：${file}`, reason: `缺少产物：${file}，需核对` })
    }
  }
  const metrics = result.metrics && typeof result.metrics === 'object' ? result.metrics : {}
  for (const metric of Array.isArray(requirements.requiredMetrics) ? requirements.requiredMetrics : []) {
    if (!Object.hasOwn(metrics, metric)) {
      gaps.push({ code: 'missing_metric', message: `缺少必需指标：${metric}`, reason: `缺少必需指标：${metric}，需核对` })
    } else if (typeof metrics[metric] !== 'number' || !Number.isFinite(metrics[metric])) {
      gaps.push({
        code: 'invalid_metric', message: `指标不是有限数值：${metric}`,
        reason: `指标 ${metric} 不是有限数值，需核对`,
      })
    }
  }
  if (requirements.exitCode !== undefined) {
    if (result.exitCode === undefined || result.exitCode === null) {
      gaps.push({ code: 'missing_exit_code', message: '缺少退出码', reason: '缺少退出码，需核对' })
    } else if (Number(result.exitCode) !== Number(requirements.exitCode)) {
      gaps.push({
        code: 'exit_code_mismatch', message: `退出码为 ${result.exitCode}，预期 ${requirements.exitCode}`,
        reason: `退出码不符（${result.exitCode}），需核对`,
      })
    }
  }
  if (requirements.seed !== undefined) {
    if (result.seed === undefined || result.seed === null) {
      gaps.push({ code: 'missing_seed', message: '缺少 seed', reason: '缺少 seed，需核对' })
    } else if (String(result.seed) !== String(requirements.seed)) {
      gaps.push({
        code: 'seed_mismatch', message: `seed 为 ${result.seed}，预期 ${requirements.seed}`,
        reason: `seed 不一致（${result.seed}），需核对`,
      })
    }
  }
  if (requirements.scriptVersion !== undefined && requirements.scriptVersion !== '') {
    if (!result.scriptVersion) {
      gaps.push({ code: 'missing_script_version', message: '缺少脚本版本', reason: '缺少脚本版本，需核对' })
    } else if (String(result.scriptVersion) !== String(requirements.scriptVersion)) {
      gaps.push({
        code: 'script_version_mismatch',
        message: `脚本版本为 ${result.scriptVersion}，预期 ${requirements.scriptVersion}`,
        reason: '脚本版本不一致，需核对',
      })
    }
  }
  if (requirements.params && typeof requirements.params === 'object') {
    if (!result.params || typeof result.params !== 'object') {
      gaps.push({ code: 'missing_params', message: '缺少有效参数', reason: '缺少有效参数，需核对' })
    } else {
      const mismatch = Object.keys(requirements.params).some((key) =>
        JSON.stringify(result.params[key]) !== JSON.stringify(requirements.params[key]))
      if (mismatch) {
        gaps.push({ code: 'params_mismatch', message: '有效参数与要求不一致', reason: '有效参数不一致，需核对' })
      }
    }
  }
  return gaps
}

function acceptanceFor(job) {
  const accepted = job.acceptance?.accepted === true
  const reasons = []
  if (job.referenceInfo?.sourceIncomplete) reasons.push('引用来源不完整，需核对')
  if (job.referenceStale) reasons.push('引用的来源结果已变化，需核对')
  if (job.status === 'failed' || job.status === 'interrupted' || job.status === 'timeout')
    reasons.push('任务未正常结束，需核对')
  if (job.status === 'timeout') reasons.push('执行超时，已保留已回传内容，请核对后决定是否重试')
  if (job.commandDsh && ['failed', 'timeout', 'interrupted', 'invalid', 'no_receipt'].includes(job.dispatchStatus))
    reasons.push('DSH 子任务未成功完成或未回执，需核对')
  else if (job.dispatchError) reasons.push('DeepSeek 派工未完成，需核对')
  if (job.status === 'completed' && !job.result?.text) reasons.push('缺少模型回复或结果，需核对')
  if (job.medium?.truncated || job.high?.truncated) reasons.push('复核回复被截断，需核对')
  if (job.result?.toolErrors > 0) reasons.push(`DSH 报告 ${job.result.toolErrors} 次工具失败，需核对`)
  if (job.result?.truncated) reasons.push('回复已截断，证据不完整，需核对' + truncationDetail(job.result))
  for (const gap of requirementGaps(job)) reasons.push(gap.reason)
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

function truncationDetail(result) {
  const info = result?.truncation
  if (!info || typeof info !== 'object') return ''
  if (info.reason === 'result_limit' && Number.isFinite(info.retainedLength) && Number.isFinite(info.omittedLength)) {
    return `（原文 ${info.originalLength} 字，已保留 ${info.retainedLength} 字，省略 ${info.omittedLength} 字，上限 ${info.limit} 字）`
  }
  if (info.reason === 'dsh_answer_truncated') {
    const omitted = Number.isFinite(info.omittedLength) ? `，省略 ${info.omittedLength} 字` : '，后续内容被上游省略'
    return `（DSH 上游自报，已保留 ${info.retainedLength} 字${omitted}）`
  }
  if (Number.isFinite(info.retainedLength)) {
    return `（已保留 ${info.retainedLength} 字${Number.isFinite(info.omittedLength) ? `，省略 ${info.omittedLength} 字` : ''}）`
  }
  return ''
}

function taskStateFor(job, acceptance = acceptanceFor(job)) {
  if (job.status === 'running')
    return ['dispatch', 'subtask'].includes(job.stage) ? 'executing' : 'verifying'
  if (job.status === 'completed') return acceptance.accepted ? 'approved' : 'verifying'
  if (job.status === 'interrupted') return 'cancelled'
  if (job.status === 'timeout' || job.status === 'blocked') return 'blocked'
  if (job.status === 'failed') return BLOCKED_ERROR_KINDS.has(job.errorKind) ? 'blocked' : 'failed'
  return 'pending_confirm'
}

function verificationFor(job, acceptance) {
  const gaps = []
  const result = job.result
  if (job.status !== 'running' && !result?.text) {
    gaps.push({ code: 'missing_result', message: result ? '模型回复为空' : '缺少模型回复或结果' })
  }
  if (job.status === 'timeout') gaps.push({ code: 'executor_timeout', message: '执行器超时' })
  else if (job.status === 'failed') gaps.push({ code: job.errorKind || 'failed', message: job.error || '任务失败' })
  else if (job.status === 'interrupted') gaps.push({ code: 'user_stopped', message: job.error || '任务已停止' })
  if (job.dispatchError) gaps.push({ code: 'dispatch_failed', message: job.dispatchError })
  else if (job.commandDsh && ['failed', 'timeout', 'invalid', 'no_receipt'].includes(job.dispatchStatus))
    gaps.push({ code: 'dispatch_failed', message: 'DSH 子任务未成功完成或未回执' })
  if (result?.truncated) gaps.push({ code: 'truncated', message: '回复已截断，证据不完整' + truncationDetail(result) })
  if (result?.toolErrors > 0) gaps.push({ code: 'tool_errors', message: `DSH 报告 ${result.toolErrors} 次工具失败` })
  if (job.referenceStale) gaps.push({ code: 'stale_reference', message: '引用的来源结果已变化，引用已过期' })
  for (const [effort, label] of [['medium', 'Medium'], ['high', 'High']]) {
    const verdict = job[effort]?.verdict
    if (verdict === 'inconclusive') gaps.push({ code: 'review_inconclusive', message: `${label} 复核证据不足` })
    else if (verdict === 'issues') gaps.push({ code: 'review_issues', message: `${label} 复核发现问题` })
    else if (verdict === 'escalate' && (effort === 'high' || !job.high))
      gaps.push({ code: 'review_escalate', message: `${label} 复核要求进一步检查` })
  }
  for (const gap of requirementGaps(job)) gaps.push({ code: gap.code, message: gap.message })
  const medium = job.medium?.verdict || null
  const high = job.high?.verdict || null
  const deliveredFiles = Array.isArray(result?.files)
    ? [...result.files]
    : Array.isArray(result?.artifacts)
      ? result.artifacts.map((item) => item?.path || item?.name || String(item)).filter(Boolean)
      : []
  return {
    rawStatus: job.status,
    taskState: taskStateFor(job, acceptance),
    taskStateLabel: TASK_STATES[taskStateFor(job, acceptance)],
    lastConfirmedStep: job.lastConfirmedStep || '',
    modelReturned: {
      received: Boolean(result?.text),
      at: result?.meta?.finished || null,
      reportedModel: result?.meta?.reportedModel || result?.meta?.model || '',
      truncated: Boolean(result?.truncated),
    },
    toolResult: {
      errors: Number(result?.toolErrors) || 0,
      ok: Boolean(result?.text) && !(Number(result?.toolErrors) > 0) && !result?.truncated,
      truncated: Boolean(result?.truncated),
    },
    review: { medium, high },
    acceptance: {
      status: acceptance.status,
      accepted: acceptance.accepted,
      reasons: [...acceptance.reasons],
    },
    dispatch: {
      jobId: job.dispatchJobId || '',
      status: job.dispatchStatus || (job.commandDsh ? 'pending' : ''),
      error: job.dispatchError || '',
    },
    deliveredFiles,
    evidence: {
      resultHash: result?.text ? hashText(result.text) : '',
      truncated: Boolean(result?.truncated),
      toolErrors: Number(result?.toolErrors) || 0,
      usageRecorded: Boolean(result?.usage),
    },
    gaps,
  }
}

function recoveryFor(job, acceptance) {
  const state = taskStateFor(job, acceptance)
  const done = []
  const changed = Array.isArray(job.changed) ? [...job.changed] : []
  const unknown = []
  let nextStep = ''
  if (job.result?.text) done.push('模型回复已回传')
  if (job.medium) done.push('Medium 复核：' + (job.medium.verdict || '已回传'))
  if (job.high) done.push('High 复核：' + (job.high.verdict || '已回传'))
  if (job.dispatchStatus === 'completed') done.push('DeepSeek 子任务已回传')
  if (acceptance.accepted) done.push('人工验收已通过')
  if (job.referenceStale) changed.push('引用的来源结果已变化，引用过期（不会自动改稿）')
  if (job.status === 'running') {
    if (job.stage === 'subtask') {
      unknown.push('DeepSeek 子任务是否完成未知')
      nextStep = '等待 DeepSeek 子任务按自身独立截止时间结束；如不需要继续，可停止任务'
    } else if (job.stage === 'dispatch') {
      unknown.push('模型是否回传未知')
      nextStep = '等待当前步骤结束；如超过截止时间或不需要继续，可停止任务'
    } else {
      unknown.push('复核是否完成未知')
      nextStep = '等待当前步骤结束；如超过截止时间或不需要继续，可停止任务'
    }
  } else if (state === 'approved') {
    nextStep = '已通过验收，无需重复执行'
  } else if (state === 'verifying') {
    unknown.push('人工验收尚未完成')
    if (acceptance.reasons.length) unknown.push('需核对：' + acceptance.reasons.join('；'))
    nextStep = acceptance.reasons.length ? '核对需核对项与证据后，再决定确认验收或补充复核' : '核对交付证据后确认验收'
  } else if (state === 'blocked') {
    unknown.push('原任务或远端进程是否仍在运行未知')
    if (job.status === 'timeout') unknown.push('超时前已交付内容仅部分可信')
    nextStep = '先检查原任务与已有产物，再决定是否重试；禁止自动重发'
  } else if (state === 'failed') {
    unknown.push('失败前是否已产生部分产物未知')
    nextStep = '按错误分类修正后，先检查原任务与产物，再决定是否重新派发'
  } else if (state === 'cancelled') {
    unknown.push('停止前是否已产生外部副作用未知')
    nextStep = job.result?.text
      ? '已回传内容仍可核对或验收；如确需继续，先核对产物再重新派发'
      : '先核对是否已产生部分产物，再决定是否重新派发'
  } else {
    nextStep = '等待确认后继续'
  }
  if (job.checkpoint?.resultHash && job.result?.text && job.checkpoint.resultHash !== hashText(job.result.text))
    changed.push('模型结果与上次检查点不同')
  return { done, changed, unknown, nextStep, basedOn: job.updated || job.created || '' }
}

function withAcceptance(job) {
  const acceptance = acceptanceFor(job)
  const state = taskStateFor(job, acceptance)
  return {
    ...job,
    rawStatus: job.status,
    taskState: state,
    taskStateLabel: TASK_STATES[state],
    acceptance,
    verification: verificationFor(job, acceptance),
    recovery: recoveryFor(job, acceptance),
  }
}

function annotateJobs(jobs) {
  const byId = new Map(jobs.map((job) => [job.id, job]))
  return jobs.map((job) => {
    let referenceStale = Boolean(job.referenceStale)
    if (job.referenceId && job.referenceInfo?.sourceHash) {
      const source = byId.get(job.referenceId)
      const part = job.referenceInfo.part
      const current = source?.[part]?.text
      referenceStale = typeof current === 'string' && hashText(current) !== job.referenceInfo.sourceHash
    }
    return withAcceptance({ ...job, referenceStale })
  })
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
  const upstreamTruncated = Boolean(result.truncated)
  const upstream = result.truncation && typeof result.truncation === 'object' ? result.truncation : null
  let clipped
  let truncation = null
  if (text.length > RESULT_LIMIT) {
    clipped = clipWithNotice(text, RESULT_LIMIT, RESULT_TRUNCATION_LABEL)
    truncation = {
      reason: 'result_limit',
      limit: RESULT_LIMIT,
      unit: 'chars',
      originalLength: clipped.originalLength,
      retainedLength: clipped.retainedLength,
      omittedLength: clipped.omittedLength,
      upstreamTruncated,
      notice: clipped.notice,
    }
  } else if (upstreamTruncated) {
    const retained = text.length
    const omitted = upstream && Number.isFinite(upstream.omittedLength) ? upstream.omittedLength : null
    const detail = omitted === null ? '后续内容被上游省略' : `省略 ${omitted} 字`
    const notice = `\n…【${UPSTREAM_TRUNCATION_LABEL}；已保留 ${retained} 字，${detail}；证据不完整】…\n`
    if (text.length + notice.length <= RESULT_LIMIT) {
      clipped = { text: text + notice, truncated: true, originalLength: retained, retainedLength: retained, omittedLength: omitted }
    } else {
      clipped = clipWithNotice(text, RESULT_LIMIT, UPSTREAM_TRUNCATION_LABEL)
      clipped.truncated = true
    }
    truncation = {
      reason: upstream?.reason || 'upstream_truncated',
      reportedBy: upstream?.reportedBy || 'DSH',
      limit: upstream?.limit ?? null,
      unit: 'chars',
      originalLength: upstream?.originalLength ?? null,
      retainedLength: clipped.retainedLength,
      omittedLength: clipped.omittedLength ?? omitted,
      upstreamTruncated: true,
      notice: notice.trim(),
    }
  } else {
    clipped = { text, truncated: false, originalLength: text.length, retainedLength: text.length, omittedLength: 0 }
  }
  return {
    ...fields,
    meta: { ...profile, reportedModel, reportedEffort, finished: new Date().toISOString() },
    text: clipped.text,
    truncated: Boolean(upstreamTruncated || clipped.truncated),
    ...(truncation ? { truncation } : {}),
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
    const jobs = annotateJobs(read('model_room_jobs').map((job) =>
      job.status === 'running' && !live.has(job.id)
        ? { ...job, status: 'interrupted', error: '应用已退出，运行中断', errorKind: 'app_interrupted' }
        : job))
    return { jobs, connections: read('model_room_connections') }
  })
}

function createRoom({
  db, userData, providers, notify = () => {}, pickDirectory, pickGrok, allowPaths = false,
  prepareHandoff, budget, modelAccess = null,
}) {
  // 桌面端与 CLI 都通过 createRoom 共享同一套 usage-budget 适配器；
  // 显式传入 null 可关闭（仅用于隔离测试或调用方自带实现）。
  const activeBudget = budget === undefined ? createRoomBudget({ db }) : budget
  const stagedBudget = Boolean(activeBudget && activeBudget.staged === true)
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
  const pendingReservations = new Map()
  const allRunningJobs = db.prepare('SELECT data FROM model_room_jobs WHERE id=?')

  function checkpointOf(job) {
    return {
      at: nowIso(),
      status: job.status,
      stage: job.stage || '',
      resultHash: job.result?.text ? hashText(job.result.text) : '',
      review: { medium: job.medium?.verdict || '', high: job.high?.verdict || '' },
      acceptance: job.acceptance?.accepted === true,
      dispatchStatus: job.dispatchStatus || '',
      lastConfirmedStep: job.lastConfirmedStep || '',
    }
  }

  function update(job, fields) {
    const previousStatus = job.status
    const previousResult = job.result?.text
    Object.assign(job, fields, { updated: new Date().toISOString() })
    job.acceptance = acceptanceFor(job)
    const changes = []
    if (fields.status && previousStatus !== job.status) {
      changes.push('状态：' + (previousStatus || '无') + ' → ' + job.status)
    }
    if (fields.result && typeof previousResult === 'string' && previousResult !== fields.result.text) {
      changes.push('模型结果已更新')
    }
    if (changes.length) job.changed = changes
    job.taskState = taskStateFor(job, job.acceptance)
    job.rawStatus = job.status
    job.verification = verificationFor(job, job.acceptance)
    job.checkpoint = checkpointOf(job)
    saveJob.run(job.status, JSON.stringify(job), job.id)
    notify(job.project)
  }

  function recover() {
    activity.discardStale(db, 'room')
    const live = new Set(activity.list(db, 'room').map(({ id }) => id))
    for (const { data } of db.prepare("SELECT data FROM model_room_jobs WHERE status='running'").all()) {
      const job = JSON.parse(data)
      if (!live.has(job.id)) update(job, { status: 'interrupted', error: '应用已退出，运行中断', errorKind: 'app_interrupted' })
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

  function readJobRow(project, id) {
    const row = readJob.get(id, project)
    return row ? JSON.parse(row.data) : null
  }

  function budgetState(project) {
    if (!activeBudget) return { configured: false, label: '未接入统一预算模块（已保留派发前预留与结束对账入口）' }
    try {
      const status = typeof activeBudget.status === 'function' ? activeBudget.status(project) : null
      if (status && typeof status === 'object') return { configured: true, ...status }
      return { configured: true, label: typeof status === 'string' && status ? status : '已接入统一预算模块' }
    } catch (error) {
      return { configured: true, label: '预算状态读取失败', error: secrets.redact(error.message).slice(0, 200) }
    }
  }

  function state(project) {
    const running = runningJobs().filter((job) => job.project === project)
    const connections = listConnections.all(project).map((row) => JSON.parse(row.data))
    const availability = providers.status(readGrok.get()?.value)
    return {
      jobs: annotateJobs(listJobs.all(project).map((row) => JSON.parse(row.data))),
      connections,
      availability,
      directory: directories.get(project) || '',
      busyTargets: running.map((job) => job.target),
      models: modelCatalog(availability, connections),
      rules: MODEL_RULES,
      defaultReviewMode: 'off',
      timeoutDefaultsMs: DEFAULT_TIMEOUT_MS,
      budget: budgetState(project),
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
    if (stagedBudget && typeof activeBudget?.authorize === 'function') {
      const verdict = activeBudget.authorize({
        project: job.project,
        jobId: job.id,
        taskId: job.id,
        target: 'codex',
        text: job.text,
        stage: 'review',
        effort,
        mode: 'review',
        selection: job.selection || null,
        connection: null,
      })
      if (verdict && verdict.allowed === false) throw budgetAuthError(verdict)
      const reservation =
        verdict && typeof verdict === 'object'
          ? verdict.reservation !== undefined
            ? verdict.reservation
            : verdict.id
              ? verdict
              : null
          : null
      if (reservation) pendingReservations.set(job.id, { stage: 'review', effort, reservation })
    }
    const startedAt = Date.now()
    update(job, {
      stage: effort, stageMeta: profile, error: '',
      progress: {
        percent: effort === 'medium' ? 65 : 80,
        label: (effort === 'medium' ? 'Medium' : 'High') + ' 复核中',
        stage: effort, at: nowIso(),
      },
    })
    let raw
    try {
      raw = await providers.review(job, effort, signal)
    } catch (error) {
      const timedOut = signal.aborted && signal.reason?.code === 'EXECUTOR_TIMEOUT'
      settlePendingBudget(job, {
        status: signal.aborted && !timedOut ? 'cancelled' : 'failed',
        error,
        errorCode: timedOut ? 'timeout' : undefined,
        durationMs: Date.now() - startedAt,
      })
      throw error
    }
    const result = safeResult(raw, profile)
    settlePendingBudget(job, {
      status: 'completed',
      result: raw,
      usage: raw?.usage,
      reportedModel: raw?.reportedModel,
      reportedEffort: raw?.reportedEffort || effort,
      durationMs: Date.now() - startedAt,
    })
    signal.throwIfAborted()
    update(job, {
      [effort]: result,
      progress: {
        percent: effort === 'medium' ? 75 : 92,
        label: (effort === 'medium' ? 'Medium' : 'High') + ' 复核已回传',
        stage: effort, at: nowIso(),
      },
      lastConfirmedStep: effort + '_reviewed',
    })
    if (effort === 'medium' && result.verdict === 'escalate' && job.reviewMode === 'auto') {
      return review(job, 'high', signal)
    }
  }

  function settleBudget(job) {
    if (!activeBudget || typeof activeBudget.settle !== 'function' || stagedBudget) return
    try {
      activeBudget.settle({
        project: job.project, jobId: job.id, job, result: job.result || null, status: job.status,
        reservation: job.budgetReservation ?? null,
      })
    } catch (error) {
      job.budgetSettleError = secrets.redact(error.message).slice(0, 200)
    }
  }

  function budgetRecordView(record) {
    if (!record || typeof record !== 'object') return null
    const keys = [
      'id', 'requestId', 'taskId', 'stage', 'provider', 'model', 'reportedModel', 'billing',
      'promptTokens', 'completionTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens',
      'usageStatus', 'costMicros', 'cost', 'costStatus', 'currency', 'priceVersion',
      'reservedMicros', 'heldMicros', 'status', 'errorCode', 'durationMs',
    ]
    return Object.fromEntries(keys.filter((key) => record[key] !== undefined).map((key) => [key, record[key]]))
  }

  function budgetAuthError(verdict) {
    const error = codedError(
      secrets.redact(verdict?.reason || '预算不足，已暂停派发').slice(0, 500),
      verdict?.code || 'BUDGET_BLOCKED',
      verdict?.kind || 'budget_blocked',
    )
    if (verdict?.details && typeof verdict.details === 'object') error.details = verdict.details
    if (verdict?.options) error.options = verdict.options
    return error
  }

  function settlePendingBudget(job, event = {}) {
    if (!stagedBudget) return null
    const pending = pendingReservations.get(job.id)
    if (!pending) return null
    pendingReservations.delete(job.id)
    const reservation = pending.reservation
    const id = typeof reservation === 'string' ? reservation : reservation?.id
    if (!id) return null
    try {
      const record = activeBudget.settle({
        ...event,
        project: job.project,
        jobId: job.id,
        taskId: job.id,
        job,
        reservation,
        stage: pending.stage,
        effort: pending.effort,
        result: event.result || job.result || null,
      })
      const view = budgetRecordView(record)
      if (view) {
        const key = pending.stage === 'review' ? 'review:' + (pending.effort || '') : pending.stage
        const usageRecords = Array.isArray(job.usageRecords) ? [...job.usageRecords, view] : [view]
        update(job, {
          budgetStages: { ...(job.budgetStages || {}), [key]: view },
          usageRecords: usageRecords.slice(-12),
          ...(pending.stage !== 'review' ? { budgetReservation: view } : {}),
        })
      }
      return record
    } catch (error) {
      job.budgetSettleError = secrets.redact(error.message).slice(0, 200)
      try {
        saveJob.run(job.status, JSON.stringify(job), job.id)
      } catch {}
      return null
    }
  }

  function track(job, work, timeoutMs = job.timeoutMs) {
    const controller = new AbortController()
    const cancellation = activity.watch(db, job.id, () => interrupt(job.project, job.id))
    const entry = { job, controller, timedOut: false, finished: false, underlyingSettled: false }
    active.set(job.id, entry)
    let timer = null
    let watcherClosed = false
    let released = false
    const stopTimer = () => {
      if (timer) clearTimeout(timer)
      timer = null
    }
    const closeWatcher = () => {
      stopTimer()
      if (!watcherClosed) {
        watcherClosed = true
        cancellation.close()
      }
    }
    // 带目录的任务：只有底层请求/进程真正结束才释放运行锁。
    // 超时或停止先标记状态并中止信号；底层尚未退出时保留目录锁，避免并发写入。
    const release = () => {
      closeWatcher()
      if (released || (!entry.underlyingSettled && job.directory)) return
      released = true
      activity.release(db, job.id)
      if (active.get(job.id) === entry) active.delete(job.id)
    }
    const aborted = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => {
        reject(controller.signal.reason instanceof Error ? controller.signal.reason : Error('已停止'))
      }, { once: true })
    })
    aborted.catch(() => {})
    entry.promise = Promise.resolve().then(async () => {
      let workPromise = null
      try {
        controller.signal.throwIfAborted()
        const limit = Number(timeoutMs)
        if (Number.isFinite(limit) && limit >= MIN_TIMEOUT_MS) {
          timer = setTimeout(() => {
            if (entry.finished || controller.signal.aborted) return
            entry.timedOut = true
            const seconds = Math.max(1, Math.round(limit / 1000) || 1)
            controller.abort(codedError(
              (job.label || '模型') + ' 执行超时（' + seconds + ' 秒）',
              'EXECUTOR_TIMEOUT', 'executor_timeout',
            ))
          }, limit)
        }
        try {
          const controls = {
            // 只解除执行器超时计时器；用户停止与活动监看仍保持生效。
            disarmTimeout() {
              stopTimer()
            },
          }
          workPromise = Promise.resolve(work(controller.signal, controls))
        } catch (error) {
          workPromise = Promise.reject(error)
        }
        workPromise.then(
          () => {
            entry.underlyingSettled = true
            release()
          },
          () => {
            entry.underlyingSettled = true
            release()
          },
        )
        await Promise.race([workPromise, aborted])
        controller.signal.throwIfAborted()
        if (entry.finished) return
        entry.finished = true
        closeWatcher()
        release()
        if (cancellation.check()) {
          settleBudget(job)
          notify(job.project)
          return
        }
        update(job, {
          status: 'completed',
          progress: { percent: 100, label: '已完成，等待人工验收', stage: 'done', at: nowIso() },
          lastConfirmedStep: 'completed',
        })
        settleBudget(job)
      } catch (error) {
        if (entry.finished) return
        entry.finished = true
        closeWatcher()
        release()
        if (workPromise === null) {
          entry.underlyingSettled = true
          release()
        }
        const wasAborted = controller.signal.aborted
        const timedOut = entry.timedOut || controller.signal.reason?.code === 'EXECUTOR_TIMEOUT'
        if (stagedBudget) {
          settlePendingBudget(job, {
            status: wasAborted && !timedOut ? 'cancelled' : 'failed',
            error,
            errorCode: timedOut ? 'timeout' : wasAborted ? 'cancelled' : undefined,
          })
        }
        if (wasAborted) {
          const reason = controller.signal.reason
          if (timedOut) {
            const kind = 'executor_timeout'
            const message = secrets.redact(error?.message || reason?.message || '执行超时').slice(0, 500)
            update(job, {
              status: 'timeout', error: message, errorKind: kind, failureKind: kind, errorLabel: ERROR_KINDS[kind],
              progress: {
                percent: job.progress?.percent || 20,
                label: '执行超时（保留已回传内容）', stage: job.stage, at: nowIso(),
              },
              lastConfirmedStep: job.lastConfirmedStep || 'dispatch',
            })
          } else if (job.status === 'running') {
            update(job, {
              status: 'interrupted', error: '运行已停止，已回传的结果仍可查看',
              errorKind: 'user_stopped', failureKind: 'user_stopped', errorLabel: ERROR_KINDS.user_stopped,
            })
          }
        } else {
          const kind = classifyError(error)
          const status = kind === 'executor_timeout' ? 'timeout' : 'failed'
          const message = secrets.redact(error?.message || String(error)).slice(0, 500)
          update(job, {
            status, error: message, errorKind: kind, failureKind: kind, errorLabel: ERROR_KINDS[kind] || kind,
            progress: {
              percent: job.progress?.percent || 20,
              label: ERROR_KINDS[kind] || '任务失败', stage: job.stage, at: nowIso(),
            },
          })
        }
        settleBudget(job)
      } finally {
        if (!entry.finished) {
          entry.finished = true
          closeWatcher()
          if (workPromise === null) {
            entry.underlyingSettled = true
            release()
          }
          settleBudget(job)
        }
        notify(job.project)
      }
    })
  }

  function send(project, input, internal = null) {
    const isInternal = Boolean(internal && typeof internal === 'object')
    const subtask = isInternal && internal.subtask === true
    // Refresh the attached evidence inside the same transaction that claims this job.
    const hasHandoff = Boolean(input.handoff)
    if (hasHandoff) {
      if (!prepareHandoff) throw Error('当前入口不能附加实验交接卡')
      if (project === general.id) throw Error('非项目聊天不能附加项目交接卡')
      const unsafe = (value) =>
        ['write', 'useDirectory', 'commandDsh', 'dshWrite', 'lockedDirectory'].some((key) => value[key]) ||
        Boolean(value.directory && String(value.directory).trim())
      if (unsafe(input)) throw Error('交接卡不能附带工作目录或写入授权')
      input = prepareHandoff(input)
      if (!input || !input.handoff) throw Error('交接卡校验失败，请重新附加')
      if (unsafe(input)) throw Error('交接卡不能附带工作目录或写入授权')
    }
    if (input.lockedDirectory && !isInternal)
      throw codedError('工作目录需由用户明确选择', 'DIRECTORY_NOT_AUTHORIZED', 'permission_denied')
    const text = secrets.redact(input.text).trim()
    if (!text || text.length > 10000) throw Error('请输入 1 至 10000 字的任务')
    const grokPath = readGrok.get()?.value
    const availability = providers.status(grokPath)
    const projectConnections = listConnections.all(project).map((row) => JSON.parse(row.data))
    let target = String(input.target || '')
    let autoSelection = null
    if (target === 'auto') {
      const recommendation = recommendModel({
        taskType: input.taskType,
        capabilities: input.capabilities,
        dataScope: input.dataScope,
        budget: input.budget,
        lockedTarget: input.lockModel && input.lockedTarget ? String(input.lockedTarget) : '',
        allowEscalation: input.authorizeEscalation === true,
        availability,
        connections: projectConnections,
      })
      if (recommendation.blocked) throw codedError(recommendation.reason, recommendation.code || 'MODEL_UNAVAILABLE')
      target = recommendation.target
      autoSelection = recommendation
    }
    const connection = localModels.has(target) ? null : connectionFor(project, target)
    if (!connection && !availability[target]) throw Error('此本机模型尚未配置')
    if (connection && !secrets.hasKey(userData, connection.id)) throw Error('请保存此连接的 API Key')
    if (connection && input.dataScope === 'local-only')
      throw codedError('数据范围仅允许本机模型，不能发送给兼容 API', 'DATA_SCOPE_DENIED', 'permission_denied')
    if (typeof modelAccess === 'function') {
      const verdict = modelAccess({
        project, target, label: connection?.name || localModels.get(target), connection,
        profile: connection ? null : MODEL_PROFILES[target], selection: autoSelection,
      })
      if (verdict === false) throw codedError('无权使用此模型', 'MODEL_UNAUTHORIZED', 'permission_denied')
      if (verdict && verdict.allowed === false)
        throw codedError(verdict.reason || '无权使用此模型', verdict.code || 'MODEL_UNAUTHORIZED', 'permission_denied')
    }
    const timeoutMs = resolveTimeoutMs(target, connection, input)
    const selected =
      hasHandoff ? '' : (
        (isInternal && input.lockedDirectory) ||
        (!connection && (allowPaths && input.directory || (input.useDirectory && directories.get(project))))
      )
    const directory = selected ? fs.realpathSync(selected) : ''
    if (directory && !fs.statSync(directory).isDirectory()) throw Error('请选择本机工作目录')
    if (input.commandDsh && target !== 'grok') throw Error('只有 Grok 可以指挥 DeepSeek')
    const commandDsh = !hasHandoff && target === 'grok' && input.commandDsh === true
    const dshWrite = commandDsh && input.dshWrite === true
    if (commandDsh && !directory) throw Error('指挥 DeepSeek 前请选择工作目录')
    if (commandDsh && !availability.dsh) throw Error('未找到本机 DSH，不能指挥 DeepSeek')
    const write = !hasHandoff && (target === 'dsh' || target === 'grok') && input.write === true
    if (write && !directory) throw Error(target === 'grok' ? '授权 Grok 写入前请选择工作目录' : '授权 DSH 写入前请选择工作目录')
    if (dshWrite && !directory) throw Error('授权 DSH 写入前请选择工作目录')
    const reviewMode = !hasHandoff && target === 'dsh' && ['medium', 'auto'].includes(input.reviewMode)
      ? input.reviewMode : 'off'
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
        sourceHash: hashText(referenced[part].text),
        truncated: quoted.truncated || taskTruncated,
        sourceTruncated,
        taskTruncated,
        includeTask,
        sourceIncomplete: quoted.truncated || taskTruncated || sourceTruncated,
      }
    }
    const duplicate = runningJobs().find((job) =>
      job.project === project && job.target === target && job.text === text &&
      (job.directory || '') === (directory || '') && Boolean(job.write) === write &&
      Boolean(job.commandDsh) === commandDsh && Boolean(job.dshWrite) === dshWrite &&
      (job.referenceId || '') === (input.referenceId || '') &&
      (job.referencePart || '') === (input.referencePart || ''))
    if (duplicate) return { ...state(project), jobId: duplicate.id, reused: true }

    const jobId = randomUUID()
    const profile = connection ? {
      id: 'custom', label: connection.name, role: 'OpenAI 兼容 API 模型',
      capabilities: ['custom-api'], estimatedCost: '按 API Token 用量计费',
      fallback: 'dsh', restricted: false, requiresEscalation: false,
    } : MODEL_PROFILES[target]
    const selection = autoSelection || {
      target,
      label: connection?.name || profile.label,
      reason: input.lockModel === true
        ? '用户手动锁定模型：' + profile.role
        : profile.role + '（能力：' + profile.capabilities.join('、') + '）',
      estimatedCost: profile.estimatedCost,
      fallback: profile.fallback,
      manualLock: input.lockModel === true,
      restricted: Boolean(profile.restricted),
      requiresEscalation: Boolean(profile.requiresEscalation),
      blocked: false, code: '', alternatives: [],
    }
    if (input.lockModel === true && !selection.manualLock) selection.manualLock = true
    let budgetReservation
    let budgetStage = subtask ? 'subtask' : 'dispatch'
    if (typeof activeBudget?.authorize === 'function') {
      let verdict
      try {
        verdict = activeBudget.authorize({
          project, jobId, taskId: jobId, target, label: selection.label, text, reference, referenceInfo,
          directory, write, commandDsh, reviewMode, selection,
          connection: connection ? { ...connection } : null,
          timeoutMs, stage: budgetStage, subtask,
        })
      } catch (error) {
        const message = secrets.redact(error?.message || String(error)).slice(0, 500)
        const wrapped = codedError(message, error?.code || 'BUDGET_BLOCKED', error?.kind || 'budget_blocked')
        if (error?.details) wrapped.details = error.details
        if (error?.options) wrapped.options = error.options
        throw wrapped
      }
      if (verdict && verdict.allowed === false) throw budgetAuthError(verdict)
      if (verdict && typeof verdict === 'object' && verdict.reservation !== undefined) budgetReservation = verdict.reservation
      else if (verdict && typeof verdict === 'object') budgetReservation = verdict
      else if (verdict !== undefined && verdict !== null && verdict !== true) budgetReservation = verdict
      if (stagedBudget && verdict && typeof verdict === 'object' && typeof verdict.stage === 'string') {
        budgetStage = verdict.stage
      }
    }
    const created = nowIso()
    const deadlineAt = new Date(Date.parse(created) + timeoutMs).toISOString()
    const job = {
      id: jobId,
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
      ...(subtask ? { subtask: true } : {}),
      commandDsh,
      dshWrite,
      reviewMode,
      selection,
      ...(input.lockModel === true ? { lockModel: true } : {}),
      ...(hasHandoff ? {
        handoff: { studyId: input.handoff.studyId, taskId: input.handoff.taskId, signature: input.handoff.signature },
      } : {}),
      ...(input.requirements && typeof input.requirements === 'object' ? { requirements: input.requirements } : {}),
      ...(budgetReservation !== undefined ? { budgetReservation } : {}),
      ...(budgetReservation !== undefined ? { budgetStage } : {}),
      ...(typeof activeBudget?.authorize === 'function' ? { budgetChecked: true } : {}),
      created,
      deadlineAt,
      timeoutMs,
      lastConfirmedStep: 'created',
      errorKind: '',
      errorLabel: '',
      dispatchStatus: commandDsh ? 'pending' : '',
      progress: { percent: 10, label: '等待模型回传', stage: 'dispatch', at: created },
      status: 'running',
      stage: 'dispatch',
      acceptance: { status: 'unaccepted', accepted: false, reasons: [] },
    }
    job.checkpoint = checkpointOf(job)
    try {
      activity.claim(db, { id: job.id, kind: 'room', project, resource: job.id })
      addJob.run(job.id, project, job.status, JSON.stringify(job))
    } catch (error) {
      if (stagedBudget && budgetReservation && typeof activeBudget?.settle === 'function') {
        try {
          activeBudget.settle({
            project, jobId: job.id, taskId: job.id, job, status: 'cancelled',
            reservation: budgetReservation, stage: budgetStage, errorCode: 'not_started',
          })
        } catch {}
      }
      throw error
    }
    if (stagedBudget && budgetReservation) {
      pendingReservations.set(job.id, { stage: budgetStage, reservation: budgetReservation })
    }
    track(job, async (signal, controls) => {
      const startedAt = Date.now()
      let raw
      try {
        raw = await providers.dispatch(job, { signal, connection, grokPath, timeoutMs: job.timeoutMs })
      } catch (error) {
        if (stagedBudget) {
          const timedOut = signal.aborted && signal.reason?.code === 'EXECUTOR_TIMEOUT'
          settlePendingBudget(job, {
            status: signal.aborted && !timedOut ? 'cancelled' : 'failed',
            error,
            errorCode: timedOut ? 'timeout' : signal.aborted ? 'cancelled' : undefined,
            durationMs: Date.now() - startedAt,
          })
        }
        throw error
      }
      // Grok 自身的超时只覆盖模型调用；模型已完成并可能派发子任务后，
      // 退出父执行器超时范围，子任务只受自身独立有限超时约束。
      if (job.target === 'grok' && job.commandDsh) controls?.disarmTimeout?.()
      const result = safeResult(raw, job.meta)
      if (stagedBudget) {
        settlePendingBudget(job, {
          status: 'completed',
          result: raw,
          usage: raw?.usage,
          reportedModel: raw?.reportedModel,
          reportedEffort: raw?.reportedEffort,
          durationMs: Date.now() - startedAt,
        })
      }
      signal.throwIfAborted()
      update(job, {
        result,
        progress: { percent: 50, label: '模型已回传，等待复核或验收', stage: 'result', at: nowIso() },
        lastConfirmedStep: 'model_returned',
      })
      if (job.commandDsh) await dispatchFromGrok(job, result, signal)
      if (job.reviewMode !== 'off') await review(job, 'medium', signal)
    }, timeoutMs)
    return { ...state(project), jobId: job.id }
  }

  async function dispatchFromGrok(job, result, signal) {
    signal.throwIfAborted()
    let dispatch
    try {
      dispatch = parseDshDispatch(result.text)
    } catch (error) {
      const detail = secrets.redact(error.message).slice(0, 500)
      update(job, { dispatchStatus: 'invalid', dispatchError: detail })
      throw codedError('DeepSeek 派工块无效：' + detail, 'DISPATCH_INVALID', 'dispatch_failed')
    }
    if (!dispatch) {
      update(job, { dispatchStatus: 'none', dispatchError: '' })
      return
    }
    let next
      try {
        update(job, {
          stage: 'subtask',
          dispatchStatus: 'pending',
          progress: { percent: 55, label: '派发 DeepSeek 子任务', stage: 'subtask', at: nowIso() },
          lastConfirmedStep: 'subtask_dispatching',
        })
      next = activity.atomic(db, () =>
        send(job.project, {
          target: 'dsh',
          text: dispatch.text,
          lockedDirectory: job.directory,
          write: Boolean(job.dshWrite && dispatch.write),
          reviewMode: 'off',
          referenceId: job.id,
          referencePart: 'result',
          ignoreJobId: job.id,
        }, { subtask: true }),
      )
    } catch (error) {
      if (signal.aborted) throw error
      const detail = secrets.redact(error.message).slice(0, 500)
      update(job, { dispatchStatus: 'failed', dispatchError: detail })
      throw codedError('DeepSeek 子任务派发失败：' + detail, 'DISPATCH_FAILED', 'dispatch_failed')
    }
    const childRow = readJobRow(job.project, next.jobId) || next.jobs?.find((item) => item.id === next.jobId)
    const subtaskDeadlineAt = childRow?.deadlineAt || ''
    const subtaskTimeoutMs = childRow?.timeoutMs ?? null
    update(job, {
      stage: 'subtask',
      dispatchJobId: next.jobId, dispatchStatus: 'running', dispatchError: '',
      ...(subtaskDeadlineAt ? { deadlineAt: subtaskDeadlineAt, subtaskDeadlineAt } : {}),
      ...(subtaskTimeoutMs !== null ? { subtaskTimeoutMs } : {}),
      progress: {
        percent: 60, label: '等待 DeepSeek 子任务', stage: 'subtask',
        deadlineAt: subtaskDeadlineAt, at: nowIso(),
      },
      lastConfirmedStep: 'subtask_dispatched',
    })
    const onAbort = () => {
      interrupt(job.project, next.jobId)
      const child = readJobRow(job.project, next.jobId)
      update(job, {
        dispatchStatus: child?.status || 'interrupted',
        dispatchError: secrets.redact(child?.error || '等待 DeepSeek 子任务时任务已停止').slice(0, 500),
      })
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      await active.get(next.jobId)?.promise
      if (signal.aborted) {
        const child = readJobRow(job.project, next.jobId)
        update(job, {
          dispatchStatus: child?.status || 'interrupted',
          dispatchError: secrets.redact(child?.error || '等待 DeepSeek 子任务时任务已停止').slice(0, 500),
        })
        signal.throwIfAborted()
      }
      const child = readJobRow(job.project, next.jobId)
      if (!child || child.status !== 'completed' || !child.result?.text) {
        const detail = child?.error || (child ? 'DSH 子任务未正常完成' : '未找到 DSH 子任务回执')
        update(job, {
          dispatchStatus: child?.status || 'no_receipt',
          dispatchError: secrets.redact(detail).slice(0, 500),
        })
        throw codedError(
          'DeepSeek 子任务未成功回执：' + detail,
          child?.status === 'timeout' ? 'DISPATCH_TIMEOUT' : 'DISPATCH_FAILED',
          'dispatch_failed',
        )
      }
      update(job, { dispatchStatus: 'completed', dispatchError: '', lastConfirmedStep: 'subtask_completed' })
    } catch (error) {
      if (signal.aborted) throw error
      throw error
    } finally {
      signal.removeEventListener('abort', onAbort)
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
    const reviewTimeout = Math.min(job.timeoutMs || DEFAULT_TIMEOUT_MS.codex, DEFAULT_TIMEOUT_MS.codex)
    update(job, {
      directory,
      status: 'running',
      stage: effort,
      error: '',
      errorKind: '',
      errorLabel: '',
      deadlineAt: new Date(Date.now() + reviewTimeout).toISOString(),
      progress: {
        percent: effort === 'medium' ? 60 : 78,
        label: (effort === 'medium' ? 'Medium' : 'High') + ' 复核中',
        stage: effort, at: nowIso(),
      },
      activeWrite: false,
      acceptance: { accepted: false },
    })
    track(job, (signal) => review(job, effort, signal), reviewTimeout)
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
    update(entry.job, {
      status: 'interrupted', error: '运行已停止，已回传的结果仍可查看',
      errorKind: 'user_stopped', failureKind: 'user_stopped', errorLabel: ERROR_KINDS.user_stopped,
      progress: {
        percent: entry.job.progress?.percent || 20, label: '已停止（保留已回传内容）',
        stage: entry.job.stage, at: nowIso(),
      },
    })
    return true
  }

  function importResult(project, input) {
    const job = readJobRow(project, input.jobId)
    if (!job) throw Error('找不到此任务')
    if (job.status === 'running') throw Error('任务运行中，暂不能导入结果')
    const version = String(input.version ?? input.sourceVersion ?? '').trim()
    if (!version) throw Error('请提供结果版本')
    const incoming = input.result
    if (!incoming || typeof incoming !== 'object' || typeof incoming.text !== 'string' || !incoming.text.trim())
      throw Error('导入的结果缺少文本')
    const incomingText = secrets.redact(incoming.text).trim()
    const clipped = incomingText.length > RESULT_LIMIT
      ? clipWithNotice(incomingText, RESULT_LIMIT, RESULT_TRUNCATION_LABEL)
      : { text: incomingText, truncated: false, originalLength: incomingText.length, retainedLength: incomingText.length, omittedLength: 0 }
    const evidenceHash = hashText(clipped.text)
    const existing = job.result
    if (existing) {
      const previousVersion = String(existing.importVersion ?? '').trim()
      const previousHash = existing.evidenceHash || hashText(existing.text)
      if (!previousVersion) throw Error('已存在其他来源的结果，未覆盖旧结果')
      if (previousVersion !== version) throw Error('结果版本冲突，未覆盖旧结果')
      if (previousHash !== evidenceHash) throw Error('同一版本的结果内容不一致，未覆盖旧结果')
      return state(project)
    }
    const profile = job.meta || profileFor(job.target || 'custom', null, job.origin || 'desktop')
    update(job, {
      result: {
        ...incoming,
        text: clipped.text,
        truncated: Boolean(incoming.truncated || clipped.truncated),
        ...(clipped.truncated || incoming.truncated ? {
          truncation: clipped.truncated ? {
            reason: 'result_limit',
            limit: RESULT_LIMIT,
            unit: 'chars',
            originalLength: clipped.originalLength,
            retainedLength: clipped.retainedLength,
            omittedLength: clipped.omittedLength,
            notice: clipped.notice,
          } : {
            reason: incoming.truncation?.reason || 'upstream_truncated',
            reportedBy: incoming.truncation?.reportedBy || 'DSH',
            limit: incoming.truncation?.limit ?? null,
            unit: 'chars',
            originalLength: incoming.truncation?.originalLength ?? null,
            retainedLength: clipped.text.length,
            omittedLength: incoming.truncation?.omittedLength ?? null,
            notice: incoming.truncation?.notice || '',
          },
        } : {}),
        meta: {
          ...profile,
          ...(incoming.meta && typeof incoming.meta === 'object' ? incoming.meta : {}),
          finished: incoming.meta?.finished || nowIso(),
        },
        importVersion: version,
        evidenceHash,
      },
      changed: ['已导入结果版本 ' + version],
      lastConfirmedStep: 'result_imported',
      progress: { percent: 100, label: '已导入结果，等待人工验收', stage: 'imported', at: nowIso() },
    })
    return state(project)
  }

  return {
    async wait(project, id) {
      await active.get(id)?.promise
      const row = readJob.get(id, project)
      if (!row) throw Error('找不到此任务')
      const job = annotateJobs(listJobs.all(project).map((item) => JSON.parse(item.data)))
        .find((item) => item.id === id)
      return job || withAcceptance(JSON.parse(row.data))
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
        case 'importResult':
          return activity.atomic(db, () => { recover(); return importResult(project, input) })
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

function roomStatus({
  project = null, jobs = [], availability = {}, connections = [], budget = null, selectedId = '',
} = {}) {
  const views = annotateJobs(jobs)
  const counts = Object.fromEntries(Object.keys(TASK_STATES).map((key) => [key, 0]))
  const rawCounts = {}
  for (const job of views) {
    counts[job.taskState] = (counts[job.taskState] || 0) + 1
    rawCounts[job.rawStatus] = (rawCounts[job.rawStatus] || 0) + 1
  }
  const summarize = (job) => ({
    id: job.id,
    target: job.target,
    label: job.label,
    rawStatus: job.rawStatus,
    taskState: job.taskState,
    taskStateLabel: job.taskStateLabel,
    stage: job.stage || '',
    progress: job.progress || null,
    deadlineAt: job.deadlineAt || '',
    timeoutMs: job.timeoutMs ?? null,
    subtaskDeadlineAt: job.subtaskDeadlineAt || '',
    subtaskTimeoutMs: job.subtaskTimeoutMs ?? null,
    dispatchJobId: job.dispatchJobId || '',
    dispatchStatus: job.dispatchStatus || '',
    dispatchError: job.dispatchError || '',
    error: job.error || '',
    errorKind: job.errorKind || '',
    errorLabel: job.errorLabel || '',
    acceptanceStatus: job.acceptance?.status || 'unaccepted',
    acceptanceAccepted: job.acceptance?.accepted === true,
    needsReview: Boolean(job.acceptance?.reasons?.length),
    referenceStale: Boolean(job.referenceStale),
    selection: job.selection || null,
    usage: job.result?.usage || null,
    budgetReservation: job.budgetReservation || null,
    budgetStages: job.budgetStages || null,
    usageRecords: job.usageRecords || [],
    ...(job.subtask ? { subtask: true } : {}),
    updated: job.updated || job.created || '',
  })
  const running = views.filter((job) => job.status === 'running').map((job) => ({
    ...summarize(job),
    remainingMs: job.deadlineAt ? Math.max(0, Date.parse(job.deadlineAt) - Date.now()) : null,
  }))
  const awaitingAcceptance = views.filter((job) => job.taskState === 'verifying').map(summarize)
  const blocked = views.filter((job) => job.taskState === 'blocked').map(summarize)
  const failed = views.filter((job) => job.taskState === 'failed').map(summarize)
  const timeouts = views.filter((job) => job.status === 'timeout' || job.errorKind === 'executor_timeout').map(summarize)
  const selected = selectedId ? views.find((job) => job.id === selectedId) : null
  if (selectedId && !selected) throw Error('找不到此聊天室任务')
  return {
    project: project ? { id: project.id, name: project.name } : null,
    total: views.length,
    counts,
    rawCounts,
    running,
    blocked,
    failed,
    timeouts,
    awaitingAcceptance,
    staleReferences: views.filter((job) => job.referenceStale).map(summarize),
    jobs: views.map(summarize),
    models: modelCatalog(availability, connections),
    rules: MODEL_RULES,
    budget: budget || { configured: false, label: '未接入统一预算模块（已保留派发前预留与结束对账入口）' },
    ...(selectedId ? {
      job: { ...selected, verification: selected.verification, recovery: selected.recovery },
    } : {}),
  }
}

module.exports = {
  createRoom,
  readRoom,
  apiEndpoint,
  localModels,
  clipMiddle,
  clipWithNotice,
  RESULT_LIMIT,
  REFERENCE_LIMIT,
  TASK_LIMIT,
  parseDshDispatch,
  MODEL_PROFILES,
  MODEL_RULES,
  TASK_STATES,
  ERROR_KINDS,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  modelCatalog,
  recommendModel,
  classifyError,
  resolveTimeoutMs,
  roomStatus,
}
