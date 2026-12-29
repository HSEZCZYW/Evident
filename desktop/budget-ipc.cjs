'use strict'

// Evident 1.0 桌面用量/预算 IPC 与模型调用计量适配。
// 复用 usage-budget.cjs 领域层；不保存提示词、回复正文或工具参数。

const { randomUUID } = require('node:crypto')
const budget = require('./usage-budget.cjs')

function clean(value) {
  return String(value == null ? '' : value).trim()
}

function optionalNumber(value) {
  if (value === undefined || value === null) return null
  if (typeof value === 'string' && value.trim() === '') return null
  return value
}

function limitInput(input = {}) {
  const amountMicros = optionalNumber(input.amountMicros)
  const amount = optionalNumber(input.amount)
  const value = {
    scope: input.scope,
    scopeId: clean(input.scopeId ?? input['scope-id']),
    period: input.period || 'cycle',
    currency: clean(input.currency || 'USD') || 'USD',
    strict: input.strict === undefined ? true : Boolean(input.strict),
    maxRequests: optionalNumber(input.maxRequests ?? input['max-requests']),
    maxSteps: optionalNumber(input.maxSteps ?? input['max-steps']),
    maxRetries: optionalNumber(input.maxRetries ?? input['max-retries']),
    now: input.now,
  }
  if (amountMicros !== null) value.amountMicros = amountMicros
  else value.amount = amount
  return value
}

function priceInput(input = {}) {
  return {
    provider: clean(input.provider),
    model: clean(input.model),
    currency: clean(input.currency || 'USD') || 'USD',
    inputPerMillion: optionalNumber(input.inputPerMillion ?? input['input-per-million']),
    outputPerMillion: optionalNumber(input.outputPerMillion ?? input['output-per-million']),
    cacheReadPerMillion: optionalNumber(input.cacheReadPerMillion ?? input['cache-read-per-million']),
    cacheWritePerMillion: optionalNumber(input.cacheWritePerMillion ?? input['cache-write-per-million']),
    version: input.version,
    now: input.now,
  }
}

function statusForLimit(db, limit, ctx = {}) {
  const scopeId = limit.scopeId || ''
  const context = limit.scope === 'request'
    ? { requestId: scopeId || clean(ctx.requestId), projectId: clean(ctx.projectId) }
    : limit.scope === 'task'
      ? { taskId: scopeId || clean(ctx.taskId), projectId: clean(ctx.projectId) }
      : { projectId: scopeId || clean(ctx.projectId), taskId: clean(ctx.taskId) }
  return budget.budgetStatus(db, context).find((row) =>
    row.scope === limit.scope && row.scopeId === limit.scopeId && row.period === limit.period) || null
}

function snapshot(db, data = {}) {
  budget.attach(db)
  const projectId = clean(data.projectId ?? data.id)
  const taskId = clean(data.taskId)
  const filter = {}
  if (projectId) filter.projectId = projectId
  if (taskId) filter.taskId = taskId
  const summary = budget.summarize(db, filter)
  const records = budget.listRecords(db, { ...filter, limit: 200 }).slice(-60).reverse()
  const limits = budget.listLimits(db).map((limit) => ({
    ...limit,
    status: statusForLimit(db, limit, { projectId, taskId }),
  }))
  const status = budget.budgetStatus(db, { projectId, taskId, requestId: clean(data.requestId) })
  const warnings = []
  for (const row of limits) {
    for (const warning of row.status?.warnings || []) {
      if (!warnings.includes(warning)) warnings.push(warning)
    }
  }
  if (summary.api.warning && !warnings.includes(summary.api.warning)) warnings.push(summary.api.warning)
  return {
    projectId,
    taskId,
    generatedAt: new Date().toISOString(),
    options: budget.BUDGET_OPTIONS,
    summary,
    limits,
    status,
    warnings,
    warning: warnings.join('；'),
    prices: budget.listPrices(db),
    records,
  }
}

function handle(data = {}, { store } = {}) {
  if (!store || !store.db) throw Error('数据库不可用')
  const db = store.db
  const op = clean(data.op) || 'state'
  if (op === 'state' || op === 'snapshot') return snapshot(db, data)
  if (op === 'saveLimit') {
    const limit = budget.setLimits(db, limitInput(data.limit || data))
    return { ok: true, limit, state: snapshot(db, data) }
  }
  if (op === 'removeLimit') {
    const removed = budget.removeLimits(db, {
      scope: data.scope,
      scopeId: clean(data.scopeId ?? data['scope-id']),
      period: data.period || 'cycle',
    })
    return { ok: true, ...removed, state: snapshot(db, data) }
  }
  if (op === 'savePrice') {
    const price = budget.setPrice(db, priceInput(data.price || data))
    return { ok: true, price, state: snapshot(db, data) }
  }
  if (op === 'removePrice') {
    const removed = budget.removePrice(db, { provider: clean(data.provider), model: clean(data.model) })
    return { ok: true, ...removed, state: snapshot(db, data) }
  }
  if (op === 'reconcile') {
    const result = budget.reconcile(db, data.options || {})
    return { ok: true, ...result, state: snapshot(db, data) }
  }
  throw Error('未知用量预算操作')
}

// 与 research agent gateway 一致的响应 usage 解析：只保留接口明确返回的字段。
function tokenCount(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null
  if (typeof value === 'string' && value.trim()) {
    const number = Number(value)
    return Number.isFinite(number) && number >= 0 ? number : null
  }
  return null
}

function normalizeResponseUsage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const promptTokens = tokenCount(raw.prompt_tokens ?? raw.promptTokens)
  const completionTokens = tokenCount(raw.completion_tokens ?? raw.completionTokens)
  const totalTokens = tokenCount(raw.total_tokens ?? raw.totalTokens)
  const details = raw.prompt_tokens_details && typeof raw.prompt_tokens_details === 'object'
    ? raw.prompt_tokens_details
    : {}
  const cacheReadTokens = tokenCount(
    details.cached_tokens ?? raw.prompt_cache_hit_tokens ?? raw.cache_read_input_tokens ?? raw.cacheReadTokens,
  )
  const cacheWriteTokens = tokenCount(
    details.cache_write_tokens ?? raw.cache_creation_input_tokens ?? raw.cache_write_tokens ?? raw.cacheWriteTokens,
  )
  const usage = {}
  if (promptTokens !== null) usage.promptTokens = promptTokens
  if (completionTokens !== null) usage.completionTokens = completionTokens
  if (totalTokens !== null) usage.totalTokens = totalTokens
  else if (promptTokens !== null && completionTokens !== null) usage.totalTokens = promptTokens + completionTokens
  if (cacheReadTokens !== null) usage.cacheReadTokens = cacheReadTokens
  if (cacheWriteTokens !== null) usage.cacheWriteTokens = cacheWriteTokens
  if (!Object.keys(usage).length) return null
  return { ...usage, estimated: raw.estimated === true }
}

function estimateUsage(messages, answer) {
  const prompt = (Array.isArray(messages) ? messages : []).map((item) => {
    if (!item || typeof item !== 'object') return ''
    if (typeof item.content === 'string') return item.content
    return JSON.stringify(item.content || '')
  }).join('\n')
  const promptTokens = Math.max(1, Math.ceil(prompt.length / 4))
  const completionTokens = Math.max(1, Math.ceil(String(answer || '').length / 4))
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    estimated: true,
  }
}

// 为辅助模型调用（结果分析、绘图样式调整）提供一步计量；预算/价格阻塞在请求前抛出。
async function metered(db, meta = {}, work, options = {}) {
  if (typeof work !== 'function') throw Error('缺少被计量的操作')
  const requestId = clean(meta.requestId) || clean(options.requestId) || randomUUID()
  const context = { ...meta, requestId }
  const messages = Array.isArray(context.messages) ? context.messages : []
  try {
    const wrapped = await budget.meter(db, context, async () => {
      const payload = await work()
      const answer = typeof options.answerOf === 'function' ? String(options.answerOf(payload) || '') : ''
      const usage = normalizeResponseUsage(payload && payload.usage) || estimateUsage(messages, answer)
      const reportedModel = payload && (payload.model || payload.reportedModel)
      return { payload, usage, ...(reportedModel ? { reportedModel } : {}) }
    })
    return wrapped.payload
  } catch (error) {
    if (error && typeof error === 'object' && budget.isBudgetError(error)) error.paused = true
    throw error
  }
}

function reconcile(db, options) {
  return budget.reconcile(db, options)
}

module.exports = {
  handle,
  snapshot,
  limitInput,
  priceInput,
  normalizeResponseUsage,
  estimateUsage,
  metered,
  reconcile,
  attach: budget.attach,
}
