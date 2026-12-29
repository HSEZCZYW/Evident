'use strict'

// Evident 1.0 用量计量与预算控制（通用 SQLite 领域层）。
// 只保存定位与计费所需的最小字段：不保存提示词、回复正文、工具参数或错误原文。
// 记账单位：金额以微单位（micros，1 货币单位 = 1_000_000 micros）整数存储。
// 价格单位：每百万 token 的价格；tokens * 每百万价格 = micros，整数相加避免浮点误差。

const { randomUUID } = require('node:crypto')
const { redact } = require('./agent/secrets.cjs')

const MICROS = 1_000_000
const SCOPES = new Set(['request', 'task', 'project'])
const PERIODS = new Set(['cycle', 'day', 'month'])
const BILLINGS = new Set(['api', 'subscription', 'local', 'unknown'])
const LOCAL_PROVIDERS = new Set(['mock', 'ollama'])
const SUBSCRIPTION_PROVIDERS = new Set(['subscription', 'dsh', 'codex', 'claude-max', 'grok-build'])
const USAGE_STATUSES = new Set(['actual', 'estimated', 'unknown'])
const SETTLE_STATUSES = new Set(['completed', 'failed', 'cancelled'])
const attached = new WeakSet()

const BUDGET_OPTIONS = Object.freeze([
  { id: 'local', label: '本地继续（改用本地模型或离线步骤）' },
  { id: 'narrow', label: '缩小范围（减少步骤或范围后重试）' },
  { id: 'wait', label: '等待预算恢复' },
])

class BudgetError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'BudgetError'
    this.code = code
    this.details = details
    this.options = details.options || BUDGET_OPTIONS
  }
}

function isBudgetError(error) {
  return error instanceof BudgetError || Boolean(error && error.name === 'BudgetError' && typeof error.code === 'string')
}

function assertDb(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') throw Error('数据库无效')
}

function cleanText(value, max = 200) {
  return String(value == null ? '' : value).replace(/\0/g, '').trim().slice(0, max)
}

function cleanModel(value) {
  return redact(cleanText(value, 120))
}

function cleanDate(value) {
  if (value === undefined || value === null || value === '') return new Date().toISOString()
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) throw Error('时间无效')
  return date.toISOString()
}

function nowMsOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : Date.now()
}

function atomic(db, work) {
  if (db.isTransaction) return work()
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    throw error
  }
}

function pidIsLive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function attach(db) {
  assertDb(db)
  if (attached.has(db)) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_records(
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      step INTEGER NOT NULL DEFAULT 0,
      project TEXT NOT NULL DEFAULT '',
      task TEXT NOT NULL DEFAULT '',
      stage TEXT NOT NULL DEFAULT '',
      provider TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      reported_model TEXT NOT NULL DEFAULT '',
      billing TEXT NOT NULL DEFAULT 'unknown',
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      total_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_write_tokens INTEGER,
      usage_status TEXT NOT NULL DEFAULT 'unknown',
      cost_micros INTEGER,
      cost_status TEXT NOT NULL DEFAULT 'unknown',
      currency TEXT NOT NULL DEFAULT '',
      price_version TEXT NOT NULL DEFAULT '',
      pricing TEXT,
      reserved_micros INTEGER NOT NULL DEFAULT 0,
      held_micros INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      retry INTEGER NOT NULL DEFAULT 0,
      attempt INTEGER NOT NULL DEFAULT 1,
      pid INTEGER,
      started TEXT NOT NULL,
      settled TEXT,
      duration_ms INTEGER,
      error_code TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS usage_records_project ON usage_records(project, started);
    CREATE INDEX IF NOT EXISTS usage_records_task ON usage_records(task, started);
    CREATE INDEX IF NOT EXISTS usage_records_request ON usage_records(request_id, step);
    CREATE INDEX IF NOT EXISTS usage_records_status ON usage_records(status);
    CREATE TABLE IF NOT EXISTS usage_limits(
      scope TEXT NOT NULL,
      scope_id TEXT NOT NULL DEFAULT '',
      period TEXT NOT NULL DEFAULT 'cycle',
      currency TEXT NOT NULL DEFAULT 'USD',
      amount_micros INTEGER,
      strict INTEGER NOT NULL DEFAULT 1,
      max_requests INTEGER,
      max_steps INTEGER,
      max_retries INTEGER,
      updated TEXT NOT NULL,
      PRIMARY KEY(scope, scope_id, period)
    );
    CREATE TABLE IF NOT EXISTS usage_prices(
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      input_per_million REAL NOT NULL,
      output_per_million REAL NOT NULL,
      cache_read_per_million REAL,
      cache_write_per_million REAL,
      version TEXT NOT NULL DEFAULT 'v1',
      updated TEXT NOT NULL,
      PRIMARY KEY(provider, model)
    );
    CREATE TABLE IF NOT EXISTS usage_resources(
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL DEFAULT '',
      task TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,
      device TEXT NOT NULL DEFAULT '',
      seconds REAL NOT NULL,
      cost_micros INTEGER,
      currency TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      started TEXT NOT NULL,
      ended TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS usage_resources_project ON usage_resources(project, started);
  `)
  attached.add(db)
}

// ---------------------------------------------------------------------------
// 价格（可编辑，带版本；未知价格不按 0 处理）
// ---------------------------------------------------------------------------

function rate(value, label, { required = false } = {}) {
  if (value === null || value === undefined || value === '') {
    if (required) throw Error(label + '无效')
    return null
  }
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) throw Error(label + '无效')
  return number
}

function pricingSnapshot(price) {
  return {
    provider: price.provider,
    model: price.model,
    currency: price.currency,
    inputPerMillion: price.inputPerMillion,
    outputPerMillion: price.outputPerMillion,
    cacheReadPerMillion: price.cacheReadPerMillion,
    cacheWritePerMillion: price.cacheWritePerMillion,
    version: price.version,
  }
}

function rowPrice(row) {
  return {
    provider: row.provider,
    model: row.model,
    currency: row.currency,
    inputPerMillion: row.input_per_million,
    outputPerMillion: row.output_per_million,
    cacheReadPerMillion: row.cache_read_per_million,
    cacheWritePerMillion: row.cache_write_per_million,
    version: row.version,
    updated: row.updated,
  }
}

function setPrice(db, input = {}) {
  attach(db)
  const provider = cleanText(input.provider, 60)
  const model = cleanText(input.model, 120)
  if (!provider) throw Error('提供方无效')
  if (!model) throw Error('模型名称无效')
  const currency = (cleanText(input.currency || 'USD', 12) || 'USD').toUpperCase()
  const inputPerMillion = rate(input.inputPerMillion, '输入价格', { required: true })
  const outputPerMillion = rate(input.outputPerMillion, '输出价格', { required: true })
  const cacheReadPerMillion = rate(input.cacheReadPerMillion, '缓存读取价格')
  const cacheWritePerMillion = rate(input.cacheWritePerMillion, '缓存写入价格')
  const version = cleanText(input.version || 'v1', 60) || 'v1'
  const updated = cleanDate(input.now)
  db.prepare(`
    INSERT INTO usage_prices(provider, model, currency, input_per_million, output_per_million,
      cache_read_per_million, cache_write_per_million, version, updated)
    VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(provider, model) DO UPDATE SET
      currency=excluded.currency, input_per_million=excluded.input_per_million,
      output_per_million=excluded.output_per_million, cache_read_per_million=excluded.cache_read_per_million,
      cache_write_per_million=excluded.cache_write_per_million, version=excluded.version, updated=excluded.updated
  `).run(provider, model, currency, inputPerMillion, outputPerMillion,
    cacheReadPerMillion, cacheWritePerMillion, version, updated)
  return getPrice(db, { provider, model })
}

function getPrice(db, { provider, model } = {}) {
  attach(db)
  const row = db.prepare('SELECT * FROM usage_prices WHERE provider=? AND model=?')
    .get(cleanText(provider, 60), cleanText(model, 120))
  return row ? rowPrice(row) : null
}

function listPrices(db, { provider } = {}) {
  attach(db)
  const rows = provider
    ? db.prepare('SELECT * FROM usage_prices WHERE provider=? ORDER BY provider, model').all(cleanText(provider, 60))
    : db.prepare('SELECT * FROM usage_prices ORDER BY provider, model').all()
  return rows.map(rowPrice)
}

function removePrice(db, { provider, model } = {}) {
  attach(db)
  const result = db.prepare('DELETE FROM usage_prices WHERE provider=? AND model=?')
    .run(cleanText(provider, 60), cleanText(model, 120))
  return { removed: Number(result.changes) > 0 }
}

// ---------------------------------------------------------------------------
// 限额（单次、任务、项目周期；另设请求数、最大步数、重试上限）
// ---------------------------------------------------------------------------

function countLimit(value, label) {
  if (value === undefined || value === null || value === '') return null
  const number = Number(value)
  if (!Number.isInteger(number) || number < 0) throw Error(label + '无效')
  return number
}

function rowLimit(row) {
  return {
    scope: row.scope,
    scopeId: row.scope_id,
    period: row.period,
    currency: row.currency,
    amountMicros: row.amount_micros,
    amount: row.amount_micros === null ? null : row.amount_micros / MICROS,
    strict: Boolean(row.strict),
    maxRequests: row.max_requests,
    maxSteps: row.max_steps,
    maxRetries: row.max_retries,
    updated: row.updated,
  }
}

function setLimits(db, input = {}) {
  attach(db)
  if (!SCOPES.has(input.scope)) throw Error('预算范围无效')
  const scope = input.scope
  const scopeId = cleanText(input.scopeId, 200)
  let period = input.period === undefined || input.period === null || input.period === '' ? 'cycle' : input.period
  if (period === 'total') period = 'cycle'
  if (!PERIODS.has(period)) throw Error('预算周期无效')
  const currency = (cleanText(input.currency || 'USD', 12) || 'USD').toUpperCase()
  let amountMicros = null
  if (input.amountMicros !== undefined && input.amountMicros !== null) {
    const number = Number(input.amountMicros)
    if (!Number.isFinite(number) || number < 0) throw Error('预算金额无效')
    amountMicros = Math.round(number)
  } else if (input.amount !== undefined && input.amount !== null) {
    const number = Number(input.amount)
    if (!Number.isFinite(number) || number < 0) throw Error('预算金额无效')
    amountMicros = Math.round(number * MICROS)
  }
  const strict = input.strict === undefined ? true : Boolean(input.strict)
  const maxRequests = countLimit(input.maxRequests, '请求数上限')
  const maxSteps = countLimit(input.maxSteps, '最大步数上限')
  const maxRetries = countLimit(input.maxRetries, '重试上限')
  const updated = cleanDate(input.now)
  db.prepare(`
    INSERT INTO usage_limits(scope, scope_id, period, currency, amount_micros, strict,
      max_requests, max_steps, max_retries, updated)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(scope, scope_id, period) DO UPDATE SET
      currency=excluded.currency, amount_micros=excluded.amount_micros, strict=excluded.strict,
      max_requests=excluded.max_requests, max_steps=excluded.max_steps, max_retries=excluded.max_retries,
      updated=excluded.updated
  `).run(scope, scopeId, period, currency, amountMicros, strict ? 1 : 0,
    maxRequests, maxSteps, maxRetries, updated)
  return getLimit(db, { scope, scopeId, period })
}

function getLimit(db, { scope, scopeId = '', period = 'cycle' } = {}) {
  attach(db)
  if (period === 'total') period = 'cycle'
  const row = db.prepare('SELECT * FROM usage_limits WHERE scope=? AND scope_id=? AND period=?')
    .get(scope, cleanText(scopeId, 200), period)
  return row ? rowLimit(row) : null
}

function listLimits(db) {
  attach(db)
  return db.prepare('SELECT * FROM usage_limits ORDER BY scope, scope_id, period').all().map(rowLimit)
}

function removeLimits(db, { scope, scopeId = '', period = 'cycle' } = {}) {
  attach(db)
  if (!SCOPES.has(scope)) throw Error('预算范围无效')
  if (period === 'total') period = 'cycle'
  if (!PERIODS.has(period)) throw Error('预算周期无效')
  const result = db.prepare('DELETE FROM usage_limits WHERE scope=? AND scope_id=? AND period=?')
    .run(scope, cleanText(scopeId, 200), period)
  return { removed: Number(result.changes) > 0 }
}

// ---------------------------------------------------------------------------
// 计价与用量归一化
// ---------------------------------------------------------------------------

function token(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.floor(value)
}

function normalizeUsage(input) {
  if (!input || typeof input !== 'object') return null
  const usage = {}
  for (const key of ['promptTokens', 'completionTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
    const raw = key === 'cacheWriteTokens' && input[key] === undefined
      ? input.cacheCreationTokens
      : input[key]
    const value = token(raw)
    if (value !== null) usage[key] = value
  }
  if (usage.totalTokens === undefined && usage.promptTokens !== undefined && usage.completionTokens !== undefined) {
    usage.totalTokens = usage.promptTokens + usage.completionTokens
  }
  if (!Object.keys(usage).length) return null
  // 只有显式声明 estimated=false 才视作实测；缺省按估算处理，避免把未知当实测。
  usage.estimated = input.estimated === false ? false : true
  return usage
}

function costNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

// 返回 micros 整数；无法确定时返回 null（绝不按 0 处理）。
function quoteCost(usageInput, pricing) {
  const usage = normalizeUsage(usageInput)
  if (!usage || !pricing) return null
  const inputRate = costNumber(pricing.inputPerMillion)
  const outputRate = costNumber(pricing.outputPerMillion)
  if (inputRate === null || outputRate === null) return null
  const readRate = costNumber(pricing.cacheReadPerMillion)
  const writeRate = costNumber(pricing.cacheWritePerMillion)
  const prompt = usage.promptTokens ?? null
  const completion = usage.completionTokens ?? null
  const cacheRead = usage.cacheReadTokens ?? null
  const cacheWrite = usage.cacheWriteTokens ?? null

  if (prompt !== null && completion !== null) {
    const read = cacheRead ?? 0
    const write = cacheWrite ?? 0
    // 缓存 token 是 prompt 的子集，避免重复累计；超出 prompt 视为数据不一致。
    if (read + write > prompt) return null
    if (read > 0 && readRate === null) return null
    const micros =
      (prompt - read - write) * inputRate +
      read * (readRate ?? 0) +
      write * (writeRate ?? inputRate) +
      completion * outputRate
    return Math.round(micros)
  }

  const total = usage.totalTokens ?? null
  if (total === null) return null
  // 只有 total 时，若输入/输出单价相同且缓存 token 明确为 0（或缓存价也相同），可按 total 计价。
  if (inputRate !== outputRate) return null
  if (cacheRead === null || cacheWrite === null) {
    const cacheSame = readRate === inputRate && (writeRate ?? inputRate) === inputRate
    if (!cacheSame) return null
    return Math.round(total * inputRate)
  }
  if (cacheRead + cacheWrite > total) return null
  if (cacheRead > 0 && readRate === null) return null
  const micros =
    (total - cacheRead - cacheWrite) * inputRate +
    cacheRead * (readRate ?? 0) +
    cacheWrite * (writeRate ?? inputRate)
  return Math.round(micros)
}

function resolveBilling(provider, billing) {
  const name = cleanText(provider, 60).toLowerCase()
  if (LOCAL_PROVIDERS.has(name)) return 'local'
  if (SUBSCRIPTION_PROVIDERS.has(name)) return 'subscription'
  // 远程/未知提供方不能自称本地免费，也不能把付费 API 记成订阅额度来绕过金额上限。
  if (billing === 'local') return 'api'
  if (billing === 'subscription') return name === 'custom' ? 'subscription' : 'api'
  if (billing === 'api') return 'api'
  if (name) return 'api'
  return 'unknown'
}

function classifyError(error) {
  if (!error) return 'error'
  if (error.name === 'BudgetError' || isBudgetError(error)) return cleanText(error.code, 40) || 'budget'
  if (error.timedOut) return 'timeout'
  if (error.cancelled || error.name === 'AbortError') return 'cancelled'
  const code = cleanText(error.code, 40)
  if (code && /^[A-Za-z0-9_.-]+$/.test(code)) return code
  const message = String(error.message || '')
  if (/\b429\b/.test(message)) return 'http_429'
  if (/超时/.test(message)) return 'timeout'
  if (/取消/.test(message)) return 'cancelled'
  if (/\b401\b|\b403\b/.test(message)) return 'auth'
  return 'error'
}

// ---------------------------------------------------------------------------
// 预留、对账、查询
// ---------------------------------------------------------------------------

function applicableLimits(db, ctx) {
  return db.prepare('SELECT * FROM usage_limits').all().filter((row) => {
    if (row.scope === 'request') return row.scope_id === '' || row.scope_id === ctx.requestId
    if (row.scope === 'task') return row.scope_id === '' || row.scope_id === ctx.taskId
    return row.scope_id === '' || row.scope_id === ctx.projectId
  })
}

function scopeWhere(limit, ctx, nowIso) {
  const where = []
  const params = []
  if (limit.scope === 'request') {
    where.push('request_id=?')
    params.push(limit.scope_id || ctx.requestId)
  } else if (limit.scope === 'task') {
    where.push('task=?')
    params.push(limit.scope_id || ctx.taskId)
  } else {
    where.push('project=?')
    params.push(limit.scope_id || ctx.projectId)
  }
  if (limit.period === 'day') {
    where.push('substr(started,1,10)=?')
    params.push(nowIso.slice(0, 10))
  } else if (limit.period === 'month') {
    where.push('substr(started,1,7)=?')
    params.push(nowIso.slice(0, 7))
  }
  return { where: where.join(' AND '), params }
}

function requestStepCount(db, requestId) {
  return Number(db.prepare('SELECT COUNT(*) AS count FROM usage_records WHERE request_id=?').get(requestId).count)
}

function scopeStats(db, limit, ctx, nowIso) {
  const { where, params } = scopeWhere(limit, ctx, nowIso)
  const row = db.prepare(`
    SELECT COUNT(*) AS requests,
      COALESCE(SUM(CASE WHEN billing='api' THEN COALESCE(held_micros,0) ELSE 0 END),0) AS used,
      COALESCE(SUM(CASE WHEN billing='api' AND cost_micros IS NOT NULL THEN cost_micros ELSE 0 END),0) AS spent,
      COALESCE(SUM(CASE WHEN billing='api' AND cost_micros IS NOT NULL AND cost_micros > COALESCE(reserved_micros,0)
        THEN cost_micros - COALESCE(reserved_micros,0) ELSE 0 END),0) AS overage,
      COALESCE(SUM(CASE WHEN billing='api' AND cost_micros IS NULL AND status<>'reserved' THEN 1 ELSE 0 END),0) AS unknown_cost,
      COALESCE(SUM(CASE WHEN status='reserved' THEN 1 ELSE 0 END),0) AS inflight,
      COALESCE(SUM(CASE WHEN retry=1 THEN 1 ELSE 0 END),0) AS retries
    FROM usage_records WHERE ${where}
  `).get(...params)
  const requestId = limit.scope === 'request' ? (limit.scope_id || ctx.requestId) : ctx.requestId
  const steps = requestId ? requestStepCount(db, requestId) : 0
  return {
    requests: Number(row.requests),
    used: Number(row.used),
    spent: Number(row.spent),
    overage: Number(row.overage),
    unknownCost: Number(row.unknown_cost),
    inflight: Number(row.inflight),
    retries: Number(row.retries),
    steps,
  }
}

function recordWarnings(row) {
  const warnings = []
  if (!row || row.billing !== 'api') return warnings
  const cost = row.cost_micros
  const reserved = Number(row.reserved_micros) || 0
  if (cost !== null && cost !== undefined) {
    const over = Number(cost) - reserved
    if (over > 0) {
      warnings.push('结算费用超过预留 ' + (over / MICROS).toFixed(6) +
        (row.currency ? ' ' + row.currency : '') + '，已全额记账并计入占用')
    }
  }
  if (!row.pricing) {
    if (row.status === 'reserved') warnings.push('模型价格未知，非严格预算下已放行，可能超额')
    else if (row.status !== 'reserved' && row.cost_status === 'unknown') {
      warnings.push('价格未知，费用未计入金额上限，可能超额')
    }
  } else if (row.status === 'reserved' && reserved === 0) {
    warnings.push('请求费用上界未知，非严格预算下已放行，可能超额')
  } else if (row.status !== 'reserved' && row.cost_status === 'unknown') {
    warnings.push('用量或计价信息不完整，费用未知，已保留预留占用')
  }
  return warnings
}

function publicRecord(row) {
  if (!row) return null
  const pricing = row.pricing ? safeJson(row.pricing, null) : null
  const warnings = recordWarnings(row)
  const overageMicros = row.billing === 'api' && row.cost_micros !== null && row.cost_micros !== undefined
    ? Math.max(0, Number(row.cost_micros) - (Number(row.reserved_micros) || 0))
    : 0
  return {
    id: row.id,
    requestId: row.request_id,
    step: row.step,
    projectId: row.project,
    taskId: row.task,
    stage: row.stage,
    provider: row.provider,
    model: row.model,
    reportedModel: row.reported_model || '',
    billing: row.billing,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    totalTokens: row.total_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    usageStatus: row.usage_status,
    costMicros: row.cost_micros,
    cost: row.cost_micros === null ? null : row.cost_micros / MICROS,
    costStatus: row.cost_status,
    currency: row.currency || '',
    priceVersion: row.price_version || '',
    pricing: pricing && typeof pricing === 'object' ? pricing : null,
    reservedMicros: row.reserved_micros,
    reserved: row.reserved_micros / MICROS,
    heldMicros: row.held_micros,
    held: row.held_micros / MICROS,
    overageMicros,
    overage: overageMicros / MICROS,
    warnings,
    warning: warnings.join('；'),
    status: row.status,
    retry: Boolean(row.retry),
    attempt: row.attempt,
    started: row.started,
    settled: row.settled || '',
    durationMs: row.duration_ms,
    errorCode: row.error_code || '',
  }
}

function safeJson(text, fallback) {
  if (!text) return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

function getRecord(db, id) {
  attach(db)
  const row = db.prepare('SELECT * FROM usage_records WHERE id=?').get(String(id || ''))
  return row ? publicRecord(row) : null
}

function listRecords(db, filter = {}) {
  attach(db)
  const where = []
  const params = []
  const add = (sql, value) => {
    where.push(sql)
    params.push(value)
  }
  if (filter.projectId !== undefined && filter.projectId !== null) add('project=?', cleanText(filter.projectId, 200))
  if (filter.taskId !== undefined && filter.taskId !== null) add('task=?', cleanText(filter.taskId, 200))
  if (filter.requestId !== undefined && filter.requestId !== null) add('request_id=?', cleanText(filter.requestId, 200))
  if (filter.stage !== undefined && filter.stage !== null) add('stage=?', cleanText(filter.stage, 80))
  if (filter.status !== undefined && filter.status !== null) add('status=?', cleanText(filter.status, 40))
  if (filter.from !== undefined && filter.from !== null) add('started>=?', cleanDate(filter.from))
  if (filter.to !== undefined && filter.to !== null) add('started<=?', cleanDate(filter.to))
  const limit = Number.isInteger(filter.limit) && filter.limit > 0 ? Math.min(5000, filter.limit) : 1000
  const sql = 'SELECT * FROM usage_records' + (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ' ORDER BY started ASC, rowid ASC LIMIT ' + limit
  return db.prepare(sql).all(...params).map(publicRecord)
}

function budgetError(code, message, details) {
  return new BudgetError(code, message, { ...details, options: BUDGET_OPTIONS })
}

function reserve(db, input = {}) {
  attach(db)
  const requestId = cleanText(input.requestId, 200)
  if (!requestId) throw Error('缺少请求编号')
  const step = Number.isInteger(input.step) && input.step >= 0 ? input.step : 0
  const projectId = cleanText(input.projectId, 200)
  const taskId = cleanText(input.taskId, 200)
  const stage = cleanText(input.stage, 80)
  const provider = cleanText(input.provider, 60)
  const model = cleanModel(input.model)
  const billing = resolveBilling(provider, input.billing)
  const retry = input.retry === true || input.retry === 1
  const attempt = Number.isInteger(input.attempt) && input.attempt >= 1 ? input.attempt : 1
  const started = cleanDate(input.now)
  const id = cleanText(input.id, 240) || `${requestId}#${step}`
  const ctx = { requestId, taskId, projectId }

  return atomic(db, () => {
    if (db.prepare('SELECT 1 FROM usage_records WHERE id=?').get(id)) throw Error('用量记录编号冲突')
    const limits = applicableLimits(db, ctx)
    const price = billing === 'api' ? getPrice(db, { provider, model }) : null
    const strictMoney = limits.some((row) => row.amount_micros !== null && Number(row.strict) === 1)
    let upperMicros = 0
    let pricing = null
    let currency = ''

    if (billing === 'api') {
      if (!price) {
        if (strictMoney) {
          throw budgetError('PRICE_UNKNOWN',
            '模型价格未知，严格预算下已暂停请求。请先在设置中补充该模型价格，或改用本地模型。',
            { provider, model, stage })
        }
      } else {
        pricing = pricingSnapshot(price)
        currency = pricing.currency
        let explicitBound = null
        if (input.upperBoundMicros !== undefined && input.upperBoundMicros !== null) {
          const number = Number(input.upperBoundMicros)
          if (!Number.isFinite(number) || number < 0) throw Error('费用上界无效')
          explicitBound = Math.round(number)
        }
        let computedBound = null
        let promptBound = input.promptTokensUpperBound !== undefined && input.promptTokensUpperBound !== null
          ? Number(input.promptTokensUpperBound)
          : null
        if (promptBound === null && Array.isArray(input.messages)) {
          // 调用方只传消息时，用 UTF-8 字节数作为保守 token 上界（不落库）。
          promptBound = Math.max(1, Buffer.byteLength(JSON.stringify(input.messages), 'utf8'))
        }
        const maxOut = input.maxOutputTokens !== undefined && input.maxOutputTokens !== null
          ? Number(input.maxOutputTokens)
          : null
        const validPrompt = promptBound !== null && Number.isFinite(promptBound) && promptBound >= 0
        const validOut = maxOut !== null && Number.isFinite(maxOut) && maxOut >= 0
        const inputRate = Number(price.inputPerMillion)
        const outputRate = Number(price.outputPerMillion)
        const cacheReadRate = costNumber(price.cacheReadPerMillion)
        const cacheWriteRate = costNumber(price.cacheWritePerMillion)
        // 缓存写入/读取单价可能高于普通输入价，严格预留取所有可能单价的最大值。
        const worstInputRate = Math.max(
          Number.isFinite(inputRate) ? inputRate : 0,
          cacheReadRate === null ? 0 : cacheReadRate,
          cacheWriteRate === null ? (Number.isFinite(inputRate) ? inputRate : 0) : cacheWriteRate,
        )
        if (validPrompt && validOut && Number.isFinite(outputRate) && outputRate >= 0) {
          computedBound = Math.round(promptBound * worstInputRate + maxOut * outputRate)
        }
        const bound = explicitBound !== null && computedBound !== null
          ? Math.max(explicitBound, computedBound)
          : (explicitBound !== null ? explicitBound : computedBound)
        if (bound === null) {
          if (strictMoney) {
            throw budgetError('UPPER_BOUND_UNKNOWN',
              '请求费用上界未知，严格预算下已暂停请求。请提供最大输出 token 或上限金额，或改用本地模型。',
              { provider, model, stage })
          }
        } else {
          upperMicros = bound
        }
      }
    }

    for (const limit of limits) {
      const stats = scopeStats(db, limit, ctx, started)
      const base = {
        scope: limit.scope, scopeId: limit.scope_id, period: limit.period,
        limitMicros: limit.amount_micros, usedMicros: stats.used, requiredMicros: upperMicros,
      }
      if (limit.max_requests !== null && stats.requests >= limit.max_requests) {
        throw budgetError('REQUEST_LIMIT',
          '模型请求数已达上限（' + limit.max_requests + '），已暂停。可等待周期更新或调整限额。',
          { ...base, limit: limit.max_requests, current: stats.requests })
      }
      if (limit.max_steps !== null && stats.steps >= limit.max_steps) {
        throw budgetError('STEP_LIMIT',
          '已达到最大步数上限（' + limit.max_steps + '），已暂停当前请求。',
          { ...base, limit: limit.max_steps, current: stats.steps })
      }
      if (limit.max_retries !== null && retry && stats.retries >= limit.max_retries) {
        throw budgetError('RETRY_LIMIT',
          '重试次数已达上限（' + limit.max_retries + '），已暂停重试。',
          { ...base, limit: limit.max_retries, current: stats.retries })
      }
      if (limit.amount_micros === null || billing !== 'api') continue
      if (pricing && limit.currency !== currency) {
        if (Number(limit.strict) === 1) {
          throw budgetError('CURRENCY_MISMATCH',
            '价格币种（' + currency + '）与预算币种（' + limit.currency + '）不一致，严格预算下已暂停。',
            { ...base, currency: limit.currency })
        }
        continue
      }
      if (!price) {
        // 非严格预算 + 价格未知：零预算或已用尽仍然禁止任何付费请求。
        if (Number(limit.strict) === 1 || limit.amount_micros <= 0 || stats.used >= limit.amount_micros) {
          throw budgetError('BUDGET_EXCEEDED',
            '预算不足，已暂停模型请求。可选择本地继续、缩小范围或等待。',
            { ...base, remainingMicros: limit.amount_micros - stats.used })
        }
        continue
      }
      const remaining = limit.amount_micros - stats.used
      if (limit.amount_micros <= 0 || stats.used >= limit.amount_micros ||
        stats.used + upperMicros > limit.amount_micros) {
        throw budgetError('BUDGET_EXCEEDED',
          '预算不足，已暂停模型请求（剩余 ' + (remaining / MICROS).toFixed(6) + '，本次预留 ' +
          (upperMicros / MICROS).toFixed(6) + '）。可选择本地继续、缩小范围或等待。',
          { ...base, remainingMicros: remaining })
      }
    }

    const costStatus = billing === 'local' ? 'local' : billing === 'subscription' ? 'subscription' : 'unknown'
    const costMicros = billing === 'local' ? 0 : null
    const held = billing === 'api' ? upperMicros : 0
    db.prepare(`
      INSERT INTO usage_records(id, request_id, step, project, task, stage, provider, model, reported_model,
        billing, usage_status, cost_micros, cost_status, currency, price_version, pricing,
        reserved_micros, held_micros, status, retry, attempt, pid, started, error_code)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(id, requestId, step, projectId, taskId, stage, provider, model, '', billing,
      'unknown', costMicros, costStatus, currency, pricing ? pricing.version : '',
      pricing ? JSON.stringify(pricing) : null, upperMicros, held, 'reserved',
      retry ? 1 : 0, attempt, process.pid, started, '')
    return publicRecord(db.prepare('SELECT * FROM usage_records WHERE id=?').get(id))
  })
}

function settle(db, id, input = {}) {
  attach(db)
  const recordId = cleanText(id, 240)
  if (!recordId) throw Error('缺少用量记录编号')
  return atomic(db, () => {
    const row = db.prepare('SELECT * FROM usage_records WHERE id=?').get(recordId)
    if (!row) throw Error('找不到用量记录')
    // 幂等：已完成/已中断的记录不会重复扣费。
    if (row.status !== 'reserved' && row.status !== 'interrupted') return publicRecord(row)
    const settled = cleanDate(input.now)
    const status = SETTLE_STATUSES.has(input.status) ? input.status : 'completed'
    const usage = normalizeUsage(input.usage)
    const usageStatus = usage ? (usage.estimated ? 'estimated' : 'actual') : 'unknown'
    const reportedModel = input.reportedModel ? cleanModel(input.reportedModel) : ''
    const billing = BILLINGS.has(row.billing) ? row.billing : 'unknown'
    const reserved = Number(row.reserved_micros) || 0
    const rowPricing = row.pricing ? safeJson(row.pricing, null) : null
    let pricing = rowPricing && typeof rowPricing === 'object' ? rowPricing : null
    let priceVersion = row.price_version || ''
    let currency = row.currency || ''
    let costMicros = null
    let costStatus = 'unknown'
    let held = 0

    if (billing === 'api') {
      const basePricing = pricing
      const modelChanged = Boolean(reportedModel && reportedModel !== row.model)
      let actualPricing = null
      let pricingUnknown = false
      if (modelChanged) {
        const actualPrice = getPrice(db, { provider: row.provider, model: reportedModel })
        if (actualPrice) {
          const snapshot = pricingSnapshot(actualPrice)
          if (!basePricing || snapshot.currency === basePricing.currency) {
            actualPricing = snapshot
            pricing = snapshot
            priceVersion = snapshot.version
            currency = snapshot.currency
          } else {
            // 实际返回型号币种与预算/预留币种不一致，不能换算或据此少记账。
            pricing = basePricing
            priceVersion = row.price_version || ''
            currency = basePricing.currency
            pricingUnknown = true
          }
        } else {
          // 切换后的实际型号没有价格：费用保持未知，不能按零或更便宜的旧口径放行。
          pricing = basePricing
          priceVersion = row.price_version || ''
          currency = basePricing ? basePricing.currency : ''
          pricingUnknown = true
        }
      }
      if (pricing) currency = pricing.currency || currency
      if (!usage) {
        costStatus = 'unknown'
        held = reserved
      } else if (pricingUnknown) {
        const configuredQuote = basePricing ? quoteCost(usage, basePricing) : null
        costStatus = 'unknown'
        costMicros = null
        held = configuredQuote !== null ? Math.max(reserved, configuredQuote) : reserved
      } else if (pricing) {
        const quoted = quoteCost(usage, pricing)
        if (quoted !== null) {
          let finalCost = quoted
          if (modelChanged && basePricing && actualPricing) {
            const configuredQuote = quoteCost(usage, basePricing)
            if (configuredQuote !== null) finalCost = Math.max(quoted, configuredQuote)
          }
          costMicros = finalCost
          costStatus = usage.estimated ? 'estimated' : 'actual'
          held = finalCost
        } else {
          costStatus = 'unknown'
          held = reserved
        }
      } else {
        costStatus = 'unknown'
        held = reserved
      }
    } else if (billing === 'subscription') {
      costStatus = 'subscription'
      costMicros = null
      held = 0
      currency = ''
    } else if (billing === 'local') {
      costStatus = 'local'
      costMicros = 0
      held = 0
      currency = ''
    } else {
      costStatus = 'unknown'
      costMicros = null
      held = 0
      currency = ''
    }

    const startedMs = Date.parse(row.started)
    let durationMs = null
    if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs >= 0) {
      durationMs = Math.round(input.durationMs)
    } else if (Number.isFinite(startedMs)) {
      const elapsed = Date.parse(settled) - startedMs
      if (Number.isFinite(elapsed) && elapsed >= 0) durationMs = Math.round(elapsed)
    }
    const errorCode = cleanText(input.errorCode, 40).replace(/[^A-Za-z0-9_.-]/g, '')

    db.prepare(`
      UPDATE usage_records SET reported_model=?, prompt_tokens=?, completion_tokens=?, total_tokens=?,
        cache_read_tokens=?, cache_write_tokens=?, usage_status=?, cost_micros=?, cost_status=?,
        currency=?, price_version=?, pricing=?, held_micros=?, status=?, settled=?, duration_ms=?, error_code=?
      WHERE id=?
    `).run(
      reportedModel,
      usage && usage.promptTokens !== undefined ? usage.promptTokens : null,
      usage && usage.completionTokens !== undefined ? usage.completionTokens : null,
      usage && usage.totalTokens !== undefined ? usage.totalTokens : null,
      usage && usage.cacheReadTokens !== undefined ? usage.cacheReadTokens : null,
      usage && usage.cacheWriteTokens !== undefined ? usage.cacheWriteTokens : null,
      usage && USAGE_STATUSES.has(usageStatus) ? usageStatus : 'unknown',
      costMicros, costStatus, currency, priceVersion,
      pricing ? JSON.stringify(pricing) : null,
      held, status, settled, durationMs, errorCode, recordId,
    )
    return publicRecord(db.prepare('SELECT * FROM usage_records WHERE id=?').get(recordId))
  })
}

// 重启或异常中断后的对账：仍处于 reserved 且进程已不存在或租约过期的记录
// 标为 interrupted；未知实际金额按预留额继续占用预算，并保留为未知费用（不写成 0）。
function reconcile(db, options = {}) {
  attach(db)
  const staleAfterMs = Number.isFinite(options.staleAfterMs) && options.staleAfterMs >= 0
    ? options.staleAfterMs
    : 30 * 60 * 1000
  const nowMs = options.now === undefined ? Date.now() : nowMsOf(options.now)
  const nowIso = new Date(nowMs).toISOString()
  const currentPid = Number.isSafeInteger(options.pid) ? options.pid : process.pid
  return atomic(db, () => {
    const rows = db.prepare("SELECT * FROM usage_records WHERE status='reserved'").all()
    const interrupted = []
    for (const row of rows) {
      const samePid = row.pid === currentPid
      const validPid = Number.isSafeInteger(row.pid) && row.pid > 0
      const live = samePid ? true : (validPid && pidIsLive(row.pid))
      const startedMs = Date.parse(row.started)
      const age = Number.isFinite(startedMs) ? nowMs - startedMs : Infinity
      if (samePid) {
        // 本进程的旧租约按阈值对账（兼容崩溃后 PID 复用）。
        if (age <= staleAfterMs) continue
      } else if (validPid) {
        // 另一个仍存活的进程（桌面应用或并发 CLI）的预留不得被启动/退出流程误撤或误标。
        if (live) continue
      } else if (age <= staleAfterMs) {
        continue
      }
      const isApi = row.billing === 'api'
      const held = isApi ? Number(row.reserved_micros) || 0 : 0
      const costStatus = isApi ? 'unknown' : row.cost_status
      const costMicros = row.cost_status === 'local' ? 0 : null
      db.prepare(`
        UPDATE usage_records SET status='interrupted', usage_status='unknown', cost_micros=?,
          cost_status=?, held_micros=?, settled=?, error_code='interrupted'
        WHERE id=? AND status='reserved'
      `).run(costMicros, costStatus, held, nowIso, row.id)
      interrupted.push(publicRecord(db.prepare('SELECT * FROM usage_records WHERE id=?').get(row.id)))
    }
    return { count: interrupted.length, interrupted }
  })
}

function maxStepsFor(db, ctx = {}) {
  attach(db)
  const context = {
    requestId: cleanText(ctx.requestId, 200),
    taskId: cleanText(ctx.taskId, 200),
    projectId: cleanText(ctx.projectId, 200),
  }
  let max = null
  for (const row of applicableLimits(db, context)) {
    if (row.max_steps !== null) max = max === null ? row.max_steps : Math.min(max, row.max_steps)
  }
  return max
}

// 预算状态：用于设置页、CLI budget show 与受阻提示。
function budgetStatus(db, input = {}) {
  attach(db)
  const nowIso = cleanDate(input.now)
  const context = {
    requestId: cleanText(input.requestId, 200),
    taskId: cleanText(input.taskId, 200),
    projectId: cleanText(input.projectId, 200),
  }
  const limits = input.scope
    ? db.prepare('SELECT * FROM usage_limits WHERE scope=? ORDER BY scope_id, period').all(cleanText(input.scope, 20))
      .filter((row) => row.scope_id === '' ||
        row.scope_id === (row.scope === 'request' ? context.requestId : row.scope === 'task' ? context.taskId : context.projectId))
    : applicableLimits(db, context)
  return limits.map((row) => {
    const stats = scopeStats(db, row, context, nowIso)
    const amountMicros = row.amount_micros
    const remainingMicros = amountMicros === null ? null : amountMicros - stats.used
    const overspentMicros = amountMicros === null ? 0 : Math.max(0, stats.used - amountMicros)
    const overageMicros = stats.overage
    const exhausted = (amountMicros !== null && stats.used >= amountMicros) ||
      (row.max_requests !== null && stats.requests >= row.max_requests) ||
      (row.max_steps !== null && stats.steps >= row.max_steps) ||
      (row.max_retries !== null && stats.retries >= row.max_retries)
    const warnings = []
    if (overspentMicros > 0) {
      warnings.push('已超出预算 ' + (overspentMicros / MICROS).toFixed(6) + ' ' + row.currency + '，已暂停继续超限请求')
    }
    if (overageMicros > 0) {
      warnings.push('存在结算费用超过预留的请求，超额 ' + (overageMicros / MICROS).toFixed(6) + ' ' + row.currency +
        ' 已全额记账')
    }
    if (stats.unknownCost > 0) {
      warnings.push('存在 ' + stats.unknownCost + ' 笔费用未知请求，已保留预留占用，可能超额')
    }
    return {
      scope: row.scope,
      scopeId: row.scope_id,
      period: row.period,
      currency: row.currency,
      strict: Boolean(row.strict),
      amountMicros,
      amount: amountMicros === null ? null : amountMicros / MICROS,
      usedMicros: stats.used,
      used: stats.used / MICROS,
      spentMicros: stats.spent,
      spent: stats.spent / MICROS,
      pendingMicros: stats.used - stats.spent,
      pending: (stats.used - stats.spent) / MICROS,
      overageMicros,
      overage: overageMicros / MICROS,
      overspentMicros,
      overspent: overspentMicros / MICROS,
      remainingMicros,
      remaining: remainingMicros === null ? null : remainingMicros / MICROS,
      maxRequests: row.max_requests,
      maxSteps: row.max_steps,
      maxRetries: row.max_retries,
      requestCount: stats.requests,
      stepCount: stats.steps,
      retryCount: stats.retries,
      inFlight: stats.inflight,
      exhausted,
      warnings,
      warning: warnings.join('；'),
    }
  })
}

function emptyBucket() {
  return {
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    actualUsageRequests: 0,
    estimatedUsageRequests: 0,
    unknownUsageRequests: 0,
    costMicros: 0,
    estimatedCostMicros: 0,
    unknownCostRequests: 0,
    overageMicros: 0,
    overageRequests: 0,
    reservedRequests: 0,
    currency: '',
  }
}

// 汇总：API 费用、订阅额度/token、本地 token、GPU 时间、复核阶段分别展示。
function summarize(db, filter = {}) {
  attach(db)
  const where = []
  const params = []
  if (filter.projectId !== undefined && filter.projectId !== null) {
    where.push('project=?')
    params.push(cleanText(filter.projectId, 200))
  }
  if (filter.taskId !== undefined && filter.taskId !== null) {
    where.push('task=?')
    params.push(cleanText(filter.taskId, 200))
  }
  if (filter.from !== undefined && filter.from !== null) {
    where.push('started>=?')
    params.push(cleanDate(filter.from))
  }
  if (filter.to !== undefined && filter.to !== null) {
    where.push('started<=?')
    params.push(cleanDate(filter.to))
  }
  const rows = db.prepare('SELECT * FROM usage_records' + (where.length ? ' WHERE ' + where.join(' AND ') : '')).all(...params)
  const buckets = { api: emptyBucket(), subscription: emptyBucket(), local: emptyBucket(), unknown: emptyBucket() }
  const currencies = new Set()
  const byStage = {}
  let heldMicros = 0

  for (const row of rows) {
    const billing = BILLINGS.has(row.billing) ? row.billing : 'unknown'
    const bucket = buckets[billing] || buckets.unknown
    const stageName = row.stage || ''
    if (!byStage[stageName]) {
      byStage[stageName] = {
        requests: 0, api: {
          requests: 0, costMicros: 0, estimatedCostMicros: 0, unknownCostRequests: 0,
          overageMicros: 0, overageRequests: 0, totalTokens: 0,
        },
        subscription: { requests: 0, totalTokens: 0 }, local: { requests: 0, totalTokens: 0 }, unknown: { requests: 0, totalTokens: 0 },
      }
    }
    const stage = byStage[stageName]
    bucket.requests += 1
    stage.requests += 1
    const stageBucket = stage[billing] || stage.unknown
    stageBucket.requests += 1
    for (const [key, field] of [
      ['promptTokens', 'prompt_tokens'], ['completionTokens', 'completion_tokens'],
      ['totalTokens', 'total_tokens'], ['cacheReadTokens', 'cache_read_tokens'],
      ['cacheWriteTokens', 'cache_write_tokens'],
    ]) {
      if (row[field] !== null && row[field] !== undefined) {
        bucket[key] += Number(row[field])
        stageBucket.totalTokens += key === 'totalTokens' ? Number(row[field]) : 0
      }
    }
    if (row.usage_status === 'actual') bucket.actualUsageRequests += 1
    else if (row.usage_status === 'estimated') bucket.estimatedUsageRequests += 1
    else bucket.unknownUsageRequests += 1
    if (row.status === 'reserved') bucket.reservedRequests += 1
    if (billing === 'api') {
      heldMicros += Number(row.held_micros) || 0
      if (row.currency) currencies.add(row.currency)
      if (row.cost_micros !== null && row.cost_micros !== undefined) {
        const cost = Number(row.cost_micros)
        bucket.costMicros += cost
        stage.api.costMicros += cost
        const overage = cost - (Number(row.reserved_micros) || 0)
        if (overage > 0) {
          bucket.overageMicros += overage
          bucket.overageRequests += 1
          stage.api.overageMicros += overage
          stage.api.overageRequests += 1
        }
        if (row.cost_status === 'estimated') {
          bucket.estimatedCostMicros += cost
          stage.api.estimatedCostMicros += cost
        }
      } else if (row.status !== 'reserved') {
        bucket.unknownCostRequests += 1
        stage.api.unknownCostRequests += 1
      }
    }
  }
  for (const [name, bucket] of Object.entries(buckets)) {
    bucket.currency = currencies.size === 1 ? [...currencies][0] : currencies.size > 1 ? 'MIXED' : ''
    if (name === 'api') {
      bucket.cost = bucket.costMicros / MICROS
      bucket.knownCostMicros = bucket.costMicros
      bucket.knownCost = bucket.cost
      bucket.overage = bucket.overageMicros / MICROS
      bucket.warning = bucket.overageMicros > 0
        ? '存在结算费用超过预留的请求，超额已全额记账'
        : bucket.unknownCostRequests > 0
          ? '存在费用未知请求，已保留预留占用，可能超额'
          : ''
      bucket.costStatus = bucket.unknownCostRequests
        ? (bucket.costMicros ? 'mixed' : 'unknown')
        : bucket.reservedRequests
          ? 'pending'
          : bucket.requests
            ? (bucket.costMicros > 0 && bucket.estimatedCostMicros === bucket.costMicros ? 'estimated' : 'actual')
            : ''
    } else if (name === 'local') {
      bucket.cost = 0
      bucket.costStatus = 'local'
      bucket.knownCostMicros = 0
      bucket.knownCost = 0
    } else if (name === 'subscription') {
      // 订阅只记录 token 用量，不把未知的订阅额度折算成金额或余额。
      bucket.costMicros = null
      bucket.cost = null
      bucket.costStatus = 'subscription'
      bucket.knownCostMicros = null
      bucket.knownCost = null
    } else {
      bucket.costMicros = null
      bucket.cost = null
      bucket.costStatus = 'unknown'
      bucket.knownCostMicros = null
      bucket.knownCost = null
    }
  }
  const stages = {}
  for (const [name, stage] of Object.entries(byStage)) {
    stages[name] = {
      requests: stage.requests,
      api: {
        requests: stage.api.requests,
        totalTokens: stage.api.totalTokens,
        costMicros: stage.api.costMicros,
        cost: stage.api.costMicros / MICROS,
        estimatedCostMicros: stage.api.estimatedCostMicros,
        unknownCostRequests: stage.api.unknownCostRequests,
        overageMicros: stage.api.overageMicros,
        overage: stage.api.overageMicros / MICROS,
        overageRequests: stage.api.overageRequests,
        currency: currencies.size === 1 ? [...currencies][0] : currencies.size > 1 ? 'MIXED' : '',
      },
      subscription: stage.subscription,
      local: stage.local,
      unknown: stage.unknown,
    }
  }

  const resourceWhere = []
  const resourceParams = []
  if (filter.projectId !== undefined && filter.projectId !== null) {
    resourceWhere.push('project=?')
    resourceParams.push(cleanText(filter.projectId, 200))
  }
  if (filter.taskId !== undefined && filter.taskId !== null) {
    resourceWhere.push('task=?')
    resourceParams.push(cleanText(filter.taskId, 200))
  }
  const resourceRows = db.prepare('SELECT * FROM usage_resources' +
    (resourceWhere.length ? ' WHERE ' + resourceWhere.join(' AND ') : '')).all(...resourceParams)
  const gpu = { count: 0, seconds: 0, costMicros: 0, cost: 0, currency: '' }
  for (const row of resourceRows) {
    if (row.kind !== 'gpu') continue
    gpu.count += 1
    gpu.seconds += Number(row.seconds) || 0
    if (row.cost_micros !== null && row.cost_micros !== undefined) gpu.costMicros += Number(row.cost_micros)
  }
  gpu.cost = gpu.costMicros / MICROS

  return {
    records: rows.length,
    heldMicros,
    held: heldMicros / MICROS,
    api: buckets.api,
    subscription: buckets.subscription,
    local: buckets.local,
    unknown: buckets.unknown,
    byStage: stages,
    gpu,
  }
}

// GPU 等非模型资源时间单独记账，避免与 API 费用混在一起。
function recordResource(db, input = {}) {
  attach(db)
  const kind = cleanText(input.kind || 'gpu', 40) || 'gpu'
  const seconds = Number(input.seconds)
  if (!Number.isFinite(seconds) || seconds < 0) throw Error('资源时长无效')
  let costMicros = null
  if (input.costMicros !== undefined && input.costMicros !== null) {
    const number = Number(input.costMicros)
    if (!Number.isFinite(number) || number < 0) throw Error('资源费用无效')
    costMicros = Math.round(number)
  } else if (input.cost !== undefined && input.cost !== null) {
    const number = Number(input.cost)
    if (!Number.isFinite(number) || number < 0) throw Error('资源费用无效')
    costMicros = Math.round(number * MICROS)
  }
  const id = cleanText(input.id, 200) || randomUUID()
  const started = cleanDate(input.started)
  const ended = input.ended ? cleanDate(input.ended) : started
  const currency = (cleanText(input.currency || 'USD', 12) || 'USD').toUpperCase()
  db.prepare(`
    INSERT INTO usage_resources(id, project, task, kind, device, seconds, cost_micros, currency, note, started, ended)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      project=excluded.project, task=excluded.task, kind=excluded.kind, device=excluded.device,
      seconds=excluded.seconds, cost_micros=excluded.cost_micros, currency=excluded.currency,
      note=excluded.note, started=excluded.started, ended=excluded.ended
  `).run(id, cleanText(input.projectId, 200), cleanText(input.taskId, 200), kind,
    cleanText(input.device, 120), seconds, costMicros, currency, cleanText(input.note, 200), started, ended)
  return {
    id, projectId: cleanText(input.projectId, 200), taskId: cleanText(input.taskId, 200), kind,
    device: cleanText(input.device, 120), seconds, costMicros,
    cost: costMicros === null ? null : costMicros / MICROS, currency,
    started, ended,
  }
}

// 通用包装：为其他模块（聊天室、复核、绘图/分析调用）提供一步到位的计量。
async function meter(db, meta, work) {
  if (typeof work !== 'function') throw Error('缺少被计量的操作')
  const reservation = reserve(db, meta || {})
  const startedAt = Date.now()
  try {
    const result = await work()
    settle(db, reservation.id, {
      status: 'completed',
      usage: result && result.usage ? result.usage : null,
      reportedModel: result && result.reportedModel,
      reportedEffort: result && result.reportedEffort,
      durationMs: Date.now() - startedAt,
    })
    return result
  } catch (error) {
    const cancelled = Boolean(error && (error.cancelled || error.name === 'AbortError')) && !(error && error.timedOut)
    try {
      settle(db, reservation.id, {
        status: cancelled ? 'cancelled' : 'failed',
        usage: error && error.usage ? error.usage : null,
        reportedModel: error && error.reportedModel,
        durationMs: Date.now() - startedAt,
        errorCode: classifyError(error),
      })
    } catch (settleError) {
      if (error && typeof error === 'object' && !error.settleError) error.settleError = settleError.message
    }
    throw error
  }
}

module.exports = {
  MICROS,
  BUDGET_OPTIONS,
  BudgetError,
  isBudgetError,
  classifyError,
  attach,
  resolveBilling,
  normalizeUsage,
  quoteCost,
  setPrice,
  getPrice,
  listPrices,
  removePrice,
  setLimits,
  getLimit,
  listLimits,
  removeLimits,
  reserve,
  settle,
  reconcile,
  maxStepsFor,
  budgetStatus,
  summarize,
  recordResource,
  listRecords,
  getRecord,
  meter,
}
