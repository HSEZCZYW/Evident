'use strict'

// 聊天室统一预算适配器：把模型派发、订阅 CLI、复核与子任务接入 usage-budget.cjs。
// 只负责计量与预算判定，不调用模型、不切换服务、不推断订阅余额。

const { randomUUID } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const defaultUsageBudget = require('./usage-budget.cjs')

const LOCAL_TARGETS = new Set(['dsh', 'codex', 'codex-design', 'grok'])
const ROOM_STAGES = Object.freeze(['dispatch', 'subtask', 'review'])
const DEFAULT_MAX_OUTPUT_TOKENS = 1600

function roomBilling(target, connection) {
  if (connection) return 'api'
  if (LOCAL_TARGETS.has(target)) return 'subscription'
  return 'api'
}

function roomProvider(target, connection) {
  if (connection) return 'custom'
  if (target === 'codex-design') return 'codex'
  if (target === 'grok') return 'grok-build'
  return String(target || '')
}

function roomModel(target, connection) {
  if (connection) return String(connection.model || '')
  return ''
}

// Grok 的 modelUsage 字段名与 usage-budget 不同；保留原始字段的同时映射到缓存写入。
function normalizeRoomUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null
  const next = { ...usage }
  if (next.cacheWriteTokens === undefined && typeof next.cacheCreationTokens === 'number') {
    next.cacheWriteTokens = next.cacheCreationTokens
  }
  return next
}

function estimatePromptTokens(ctx = {}) {
  if (Number.isFinite(ctx.promptTokensUpperBound) && ctx.promptTokensUpperBound >= 0) {
    return Math.floor(ctx.promptTokensUpperBound)
  }
  const text = String(ctx.text || '')
  const reference = String(ctx.reference || '')
  // UTF-8 字节数是不低于常见分词 token 数的保守上界，避免中文等文本低估预留。
  return Math.max(
    1,
    Buffer.byteLength(text, 'utf8') + Buffer.byteLength(reference, 'utf8') + (reference ? 160 : 0),
  )
}

function maxOutputTokensFor(connection) {
  const value = Number(connection && connection.maxTokens)
  return Number.isInteger(value) && value > 0 ? Math.min(32000, value) : DEFAULT_MAX_OUTPUT_TOKENS
}

function formatAmount(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '未知'
  return number.toFixed(6).replace(/0+$/, '').replace(/\.$/, '') || '0'
}

const SCOPE_LABELS = { request: '单次', task: '任务', project: '项目' }

function describeLimit(limit) {
  const parts = [
    (SCOPE_LABELS[limit.scope] || limit.scope) +
      (limit.scopeId ? '(' + limit.scopeId + ')' : '') + ' ' + limit.period,
  ]
  if (limit.amountMicros !== null) {
    parts.push(
      '上限 ' + formatAmount(limit.amountMicros / 1000000) + ' ' + limit.currency +
      ' · 剩余 ' + formatAmount(limit.remaining) + ' ' + limit.currency +
      (limit.strict ? '（严格）' : '') + (limit.exhausted ? '（已用尽）' : ''),
    )
  } else {
    parts.push('未设金额上限')
  }
  if (limit.maxRequests !== null) parts.push('请求 ' + limit.requestCount + '/' + limit.maxRequests)
  if (limit.maxSteps !== null) parts.push('步数 ' + limit.stepCount + '/' + limit.maxSteps)
  if (limit.maxRetries !== null) parts.push('重试 ' + limit.retryCount + '/' + limit.maxRetries)
  if (limit.inFlight) parts.push('在途 ' + limit.inFlight)
  return parts.join(' ')
}

function reservedFor(db, project) {
  const row = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN billing='api' AND status='reserved' THEN held_micros ELSE 0 END),0) AS reserved,
      COALESCE(SUM(CASE WHEN billing='api' AND status='reserved' THEN 1 ELSE 0 END),0) AS requests
    FROM usage_records WHERE project=?
  `).get(String(project || ''))
  return {
    reservedMicros: Number(row.reserved) || 0,
    reservedRequests: Number(row.requests) || 0,
  }
}

function buildStatus(currentLimits, current, micros = 1000000, reserved = {}) {
  const exhausted = currentLimits.some((limit) => limit.exhausted)
  const amountLimits = currentLimits.filter((limit) => limit.amountMicros !== null)
  const primary = amountLimits.length
    ? amountLimits.reduce((best, limit) => (limit.remainingMicros < best.remainingMicros ? limit : best))
    : null
  const reservedMicros = reserved.reservedMicros ?? 0
  const reservedRequests = reserved.reservedRequests ?? 0
  const parts = []
  if (currentLimits.length) parts.push(currentLimits.map(describeLimit).join('；'))
  else parts.push('未配置预算限额（仅记录用量）')
  const warnings = []
  for (const limit of currentLimits) {
    for (const warning of limit.warnings || []) {
      if (!warnings.includes(warning)) warnings.push(warning)
    }
  }
  if (current.api.overageMicros > 0 && !warnings.some((item) => /超过预留/.test(item))) {
    warnings.push('存在结算费用超过预留的请求，超额 ' + formatAmount(current.api.overage) +
      (current.api.currency ? ' ' + current.api.currency : '') + ' 已全额记账')
  }
  if (current.api.warning && !warnings.some((item) => /超过预留|费用未知/.test(item))) {
    warnings.push(current.api.warning)
  }
  const apiCurrency = current.api.currency ? ' ' + current.api.currency : ''
  parts.push(
    'API 已用 ' + formatAmount(current.api.knownCost) + apiCurrency +
    (current.api.unknownCostRequests ? '（另有 ' + current.api.unknownCostRequests + ' 条费用未知）' : ''),
  )
  parts.push(
    '预算占用 ' + formatAmount((Number(current.heldMicros) || 0) / micros) + apiCurrency,
  )
  parts.push(
    '在途预留 ' + formatAmount(reservedMicros / micros) + apiCurrency +
    '（' + reservedRequests + ' 笔）',
  )
  parts.push(
    '订阅用量 ' + current.subscription.requests + ' 次 / ' +
    current.subscription.totalTokens + ' tokens（订阅额度仅记录用量，不折算余额）',
  )
  if (warnings.length) parts.push('告警：' + warnings.join('；'))
  const overspentMicros = currentLimits.reduce((max, limit) => Math.max(max, limit.overspentMicros || 0), 0)
  return {
    configured: currentLimits.length > 0,
    hasLimits: currentLimits.length > 0,
    hasUsage: (current.records || 0) > 0,
    zeroLimit: currentLimits.some((limit) => limit.amountMicros === 0),
    label: parts.join(' · '),
    exhausted,
    remaining: primary ? primary.remaining : null,
    remainingMicros: primary ? primary.remainingMicros : null,
    usedMicros: primary ? primary.usedMicros : null,
    pendingMicros: primary ? primary.pendingMicros : null,
    pending: primary ? primary.pending : null,
    heldMicros: current.heldMicros || 0,
    reservedMicros,
    reservedRequests,
    currency: primary ? primary.currency : '',
    strict: primary ? primary.strict : false,
    limits: currentLimits,
    summary: current,
    subscription: current.subscription,
    overageMicros: current.api.overageMicros || 0,
    overage: current.api.overage || 0,
    overspentMicros,
    overspent: overspentMicros / (micros || 1000000),
    warnings,
    warning: warnings.join('；'),
  }
}

const USAGE_TABLES = ['usage_records', 'usage_limits', 'usage_prices', 'usage_resources']

function hasUsageTables(db) {
  try {
    return USAGE_TABLES.every((name) => Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
    ))
  } catch {
    return false
  }
}

// 只读快照：绝不建表、写库或对账。查询走只读连接，空库用内存空库返回零值。
function createRoomBudgetReader({ db, usageBudget = defaultUsageBudget } = {}) {
  if (!db) throw Error('缺少数据库')
  if (!usageBudget || typeof usageBudget.summarize !== 'function' || typeof usageBudget.budgetStatus !== 'function') {
    throw Error('预算模块无效')
  }
  function withDomain(work) {
    if (!hasUsageTables(db)) {
      const memory = new DatabaseSync(':memory:')
      try {
        usageBudget.attach(memory)
        return work(memory)
      } finally {
        try { memory.close() } catch {}
      }
    }
    const readOnly = {
      isTransaction: false,
      exec(sql) {
        if (!/^\s*CREATE\s+(?:TABLE|INDEX)\b/i.test(String(sql))) {
          throw Error('查询模式不允许修改预算数据')
        }
      },
      prepare(sql) {
        if (!/^\s*(?:SELECT|WITH)\b/i.test(String(sql))) {
          throw Error('查询模式不允许修改预算数据')
        }
        return db.prepare(sql)
      },
    }
    return work(readOnly)
  }
  return {
    readOnly: true,
    summary: (project) => withDomain((domain) => usageBudget.summarize(domain, { projectId: project })),
    limits: (project) => withDomain((domain) => usageBudget.budgetStatus(domain, { projectId: project })),
    status: (project) => withDomain((domain) => buildStatus(
      usageBudget.budgetStatus(domain, { projectId: project }),
      usageBudget.summarize(domain, { projectId: project }),
      usageBudget.MICROS || 1000000,
      reservedFor(domain, project),
    )),
  }
}

function createRoomBudget({ db, usageBudget = defaultUsageBudget } = {}) {
  if (!db) throw Error('缺少数据库')
  if (!usageBudget || typeof usageBudget.reserve !== 'function') throw Error('预算模块无效')
  usageBudget.attach(db)
  // 恢复上次进程遗留的预留：仍存活的同进程记录保持不动，失联记录转为 interrupted 并保留占用。
  usageBudget.reconcile(db)

  function summary(project) {
    return usageBudget.summarize(db, { projectId: project })
  }

  function limits(project) {
    return usageBudget.budgetStatus(db, { projectId: project })
  }

  function status(project) {
    return buildStatus(limits(project), summary(project), usageBudget.MICROS || 1000000, reservedFor(db, project))
  }

  function authorize(ctx = {}) {
    const project = String(ctx.project || ctx.projectId || '')
    if (!project) throw Error('缺少项目编号')
    const stage = ROOM_STAGES.includes(ctx.stage) ? ctx.stage : ctx.subtask ? 'subtask' : 'dispatch'
    const billing = roomBilling(ctx.target, ctx.connection)
    const provider = roomProvider(ctx.target, ctx.connection)
    const model = roomModel(ctx.target, ctx.connection)
    const taskId = String(ctx.taskId || ctx.jobId || '')
    const requestId = String(
      ctx.requestId || 'room:' + (taskId || 'job') + ':' + stage + ':' + randomUUID().slice(0, 8),
    )
    const input = {
      requestId,
      step: 0,
      projectId: project,
      taskId,
      stage,
      provider,
      model,
      billing,
      retry: ctx.retry === true,
      ...(Number.isInteger(ctx.attempt) && ctx.attempt >= 1 ? { attempt: ctx.attempt } : {}),
    }
    if (billing === 'api') {
      input.promptTokensUpperBound = estimatePromptTokens(ctx)
      input.maxOutputTokens = maxOutputTokensFor(ctx.connection)
      if (Number.isFinite(ctx.upperBoundMicros) && ctx.upperBoundMicros >= 0) {
        input.upperBoundMicros = Math.round(ctx.upperBoundMicros)
      }
    }
    try {
      const record = usageBudget.reserve(db, input)
      return {
        allowed: true,
        reservation: record,
        stage,
        billing,
        warnings: Array.isArray(record?.warnings) ? record.warnings : [],
      }
    } catch (error) {
      const isBudgetError = typeof usageBudget.isBudgetError === 'function'
        ? usageBudget.isBudgetError(error)
        : error?.name === 'BudgetError'
      if (isBudgetError) {
        return {
          allowed: false,
          reason: error.message,
          code: error.code || 'BUDGET_BLOCKED',
          kind: 'budget_blocked',
          details: error.details || {},
          options: error.options || usageBudget.BUDGET_OPTIONS,
        }
      }
      throw error
    }
  }

  function settle(event = {}) {
    const reservation = event.reservation
    const id = typeof reservation === 'string' ? reservation : reservation && reservation.id
    if (!id) return null
    const job = event.job || {}
    const result = event.result || job.result || null
    const error = event.error || null
    const status = ['completed', 'failed', 'cancelled'].includes(event.status)
      ? event.status
      : error
        ? 'failed'
        : 'completed'
    const usage = normalizeRoomUsage(event.usage ?? result?.usage ?? error?.usage)
    const reportedModel =
      event.reportedModel ?? result?.reportedModel ?? result?.meta?.reportedModel ?? error?.reportedModel
    const reportedEffort =
      event.reportedEffort ?? result?.reportedEffort ?? result?.meta?.reportedEffort ?? error?.reportedEffort
    let errorCode = event.errorCode || ''
    if (!errorCode && status !== 'completed') {
      if (status === 'cancelled') errorCode = 'cancelled'
      else if (error) {
        errorCode = error.code === 'EXECUTOR_TIMEOUT' ? 'timeout' : usageBudget.classifyError(error)
      } else errorCode = 'failed'
    }
    return usageBudget.settle(db, id, {
      status,
      usage,
      reportedModel,
      reportedEffort,
      durationMs: event.durationMs,
      errorCode,
      ...(event.now !== undefined ? { now: event.now } : {}),
    })
  }

  return {
    staged: true,
    configured: true,
    attach: () => usageBudget.attach(db),
    authorize,
    settle,
    status,
    summary,
    limits,
    records: (filter = {}) => usageBudget.listRecords(db, { projectId: filter.projectId, ...filter }),
    reconcile: (options) => usageBudget.reconcile(db, options),
  }
}

module.exports = {
  createRoomBudget,
  createRoomBudgetReader,
  roomBilling,
  roomProvider,
  roomModel,
  normalizeRoomUsage,
  estimatePromptTokens,
  ROOM_STAGES,
  DEFAULT_MAX_OUTPUT_TOKENS,
}
