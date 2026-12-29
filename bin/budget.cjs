'use strict'

const { DatabaseSync } = require('node:sqlite')
const budget = require('../desktop/usage-budget.cjs')
const budgetIpc = require('../desktop/budget-ipc.cjs')

const READ_TABLES = ['usage_records', 'usage_limits', 'usage_prices', 'usage_resources']

function hasUsageTables(db) {
  try {
    return READ_TABLES.every((name) => Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
    ))
  } catch {
    return false
  }
}

// 查询命令使用只读连接。若用量表尚未创建，用内存空库返回空结果，绝不在真实库上建表。
// 若表已存在，包装只读连接并忽略 usage-budget.attach 的 CREATE IF NOT EXISTS。
function readDomain(store) {
  const real = store.db
  if (!hasUsageTables(real)) {
    const memory = new DatabaseSync(':memory:')
    budget.attach(memory)
    return { db: memory, close: () => memory.close() }
  }
  const adapter = {
    isTransaction: false,
    exec(sql) {
      if (!/^\s*CREATE\s+(?:TABLE|INDEX)\b/i.test(String(sql))) throw Error('查询模式不允许修改用量数据')
    },
    prepare(sql) {
      return real.prepare(sql)
    },
  }
  return { db: adapter, close() {} }
}

function memoryDomain() {
  const memory = new DatabaseSync(':memory:')
  budget.attach(memory)
  return {
    db: memory,
    close() {
      try {
        memory.close()
      } catch {}
    },
  }
}

function fmtMicros(micros, currency) {
  if (micros === null || micros === undefined) return '未知'
  return (Number(micros) / budget.MICROS).toFixed(6) + (currency ? ' ' + currency : '')
}

function fmtRate(value) {
  return value === null || value === undefined ? '未配置' : String(value)
}

function limitLine(row) {
  const scope = row.scope + (row.scopeId ? '/' + row.scopeId : '/全局')
  const money = row.amountMicros === null
    ? '金额不限'
    : '已用 ' + fmtMicros(row.usedMicros, row.currency) + ' / ' + fmtMicros(row.amountMicros, row.currency) +
      ' · 剩余 ' + fmtMicros(row.remainingMicros, row.currency)
  const limits = []
  if (row.maxRequests !== null) limits.push('请求 ' + row.requestCount + '/' + row.maxRequests)
  if (row.maxSteps !== null) limits.push('步骤 ' + row.stepCount + '/' + row.maxSteps)
  if (row.maxRetries !== null) limits.push('重试 ' + row.retryCount + '/' + row.maxRetries)
  return '- [' + scope + ' · ' + row.period + '] ' + money + (limits.length ? ' · ' + limits.join(' · ') : '') +
    (row.strict ? ' · 严格' : ' · 非严格') + (row.exhausted ? ' · 已用尽' : '') +
    (row.inFlight ? ' · 在途 ' + row.inFlight : '')
}

function summaryText(data) {
  const summary = data.summary
  const header = '用量汇总 · ' + (data.projectName || data.projectId || '全部项目') +
    (data.taskId ? ' / 任务 ' + data.taskId : '')
  const lines = [header]
  const api = summary.api
  lines.push('API：请求 ' + api.requests + ' 笔 · 已知费用 ' + fmtMicros(api.knownCostMicros, api.currency) +
    (api.estimatedCostMicros ? '（其中估算 ' + fmtMicros(api.estimatedCostMicros, api.currency) + '）' : '') +
    ' · 未知费用 ' + api.unknownCostRequests + ' 笔 · 预留占用 ' + fmtMicros(summary.heldMicros, api.currency) +
    (api.reservedRequests ? ' · 在途 ' + api.reservedRequests : ''))
  lines.push('  token：输入 ' + api.promptTokens + ' · 输出 ' + api.completionTokens + ' · 合计 ' + api.totalTokens +
    ' · 缓存读 ' + api.cacheReadTokens + ' · 缓存写 ' + api.cacheWriteTokens +
    ' · 实测 ' + api.actualUsageRequests + ' / 估算 ' + api.estimatedUsageRequests + ' / 未知 ' + api.unknownUsageRequests)
  lines.push('订阅：请求 ' + summary.subscription.requests + ' 笔 · token ' + summary.subscription.totalTokens + '（不折算付费额度）')
  lines.push('本地：请求 ' + summary.local.requests + ' 笔 · token ' + summary.local.totalTokens)
  if (summary.unknown.requests) lines.push('未知计费：请求 ' + summary.unknown.requests + ' 笔 · token ' + summary.unknown.totalTokens)
  const gpu = summary.gpu
  lines.push('GPU：' + gpu.count + ' 次 · ' + gpu.seconds + ' 秒 · 费用 ' +
    (gpu.count ? fmtMicros(gpu.costMicros, gpu.currency) : '—'))
  const stages = Object.entries(summary.byStage || {})
  if (stages.length) {
    lines.push('按阶段：')
    for (const [name, stage] of stages) {
      lines.push('- ' + (name || '未标记') + '：请求 ' + stage.requests + ' · API 费用 ' +
        fmtMicros(stage.api.costMicros, stage.api.currency) + ' · API 未知费用 ' + stage.api.unknownCostRequests + ' 笔')
    }
  }
  return lines.join('\n')
}

function priceLine(price) {
  return price.provider + '/' + price.model + ' · ' + price.currency +
    ' · 输入 ' + fmtRate(price.inputPerMillion) + ' / 百万' +
    ' · 输出 ' + fmtRate(price.outputPerMillion) + ' / 百万' +
    ' · 缓存读 ' + fmtRate(price.cacheReadPerMillion) +
    ' · 缓存写 ' + fmtRate(price.cacheWritePerMillion) +
    ' · 版本 ' + price.version + ' · 更新 ' + price.updated
}

function limitText(limit) {
  return '- [' + limit.scope + (limit.scopeId ? '/' + limit.scopeId : '/全局') + ' · ' + limit.period + '] ' +
    (limit.amountMicros === null ? '金额不限' : fmtMicros(limit.amountMicros, limit.currency)) +
    (limit.amount === null ? '' : '（' + limit.amount + ' ' + limit.currency + '）') +
    ' · 请求上限 ' + (limit.maxRequests ?? '不限') +
    ' · 步数上限 ' + (limit.maxSteps ?? '不限') +
    ' · 重试上限 ' + (limit.maxRetries ?? '不限') +
    ' · ' + (limit.strict ? '严格' : '非严格') + ' · 更新 ' + limit.updated
}

module.exports = ({ CliError, parseArgs, requireOption, resolveProject }) => {
  const commands = []
  const usageError = (message) => new CliError('USAGE', message, null, 2)
  const preview = (data) => ({
    data: { applied: false, ...data },
    text: '预览（添加 --apply 后执行）\n' + JSON.stringify(data, null, 2),
  })
  const applied = (data) => {
    const lines = [JSON.stringify(data, null, 2)]
    return { data: { applied: true, ...data }, text: lines.join('\n') }
  }
  const optionalProject = (store, query) => {
    if (query !== undefined) return resolveProject(store, query)
    return store.list().length ? resolveProject(store) : null
  }
  const clean = (value) => String(value == null ? '' : value).trim()

  function add(name, flags, summary, handle, { mutates = false, maxPositionals = 1 } = {}) {
    const options = { ...flags, ...(mutates ? { apply: 'boolean' } : {}) }
    const flagUsage = Object.entries(flags).map(([key, kind]) => {
      if (kind === 'boolean') return '[--' + key + ']'
      const label = kind.startsWith('!') ? '--' + key + ' ' + kind.slice(1) : '[--' + key + ' ' + kind + ']'
      return label
    })
    const usage = ['evident ' + name, ...(maxPositionals > 0 ? ['[项目名或ID]'] : []), ...flagUsage,
      ...(mutates ? ['[--apply]'] : []), '[--json]'].join(' ')
    commands.push({
      name,
      usage,
      summary,
      options,
      mutates,
      maxPositionals,
      run(ctx) {
        const values = ctx.parsed.values
        return handle({ ...ctx, values })
      },
    })
  }

  add('usage summary', { task: 'ID', from: '时间', to: '时间', all: 'boolean' }, '汇总 API 费用、订阅与本地 token、缓存、GPU 时间及各阶段用量（只读）。', ({ store, parsed, values }) => {
    const project = values.all ? null : optionalProject(store, parsed.positionals[0])
    if (values.all && parsed.positionals.length) throw usageError('--all 不能与项目名或 ID 同用')
    const taskId = clean(values.task)
    const filter = {}
    if (project) filter.projectId = project.id
    if (taskId) filter.taskId = taskId
    if (values.from !== undefined) filter.from = values.from
    if (values.to !== undefined) filter.to = values.to
    const domain = readDomain(store)
    try {
      const summary = budget.summarize(domain.db, filter)
      const data = {
        projectId: project ? project.id : null,
        projectName: project ? project.name : '',
        taskId,
        from: values.from || '',
        to: values.to || '',
        ...summary,
        summary,
      }
      return { data, text: summaryText(data) }
    } finally {
      domain.close()
    }
  }, { maxPositionals: 1 })

  add('budget show', { task: 'ID', request: 'ID', scope: 'project|task|request' }, '查看当前项目、任务或请求适用的预算限额与已用金额（只读）。', ({ store, parsed, values }) => {
    if (values.scope !== undefined && !['project', 'task', 'request'].includes(values.scope)) {
      throw usageError('--scope 必须是 project、task 或 request')
    }
    const project = optionalProject(store, parsed.positionals[0])
    const taskId = clean(values.task)
    const context = { projectId: project ? project.id : '', taskId, requestId: clean(values.request) }
    if (values.scope) context.scope = values.scope
    const domain = readDomain(store)
    try {
      const statuses = budget.budgetStatus(domain.db, context)
      const limits = budget.listLimits(domain.db)
      const data = {
        projectId: project ? project.id : null,
        projectName: project ? project.name : '',
        taskId,
        requestId: context.requestId,
        scope: values.scope || '',
        budgets: statuses,
        status: statuses,
        limits,
      }
      const lines = ['预算限额 · ' + (project ? project.name : '全部项目') + (taskId ? ' / 任务 ' + taskId : '')]
      if (!statuses.length) lines.push('未设置适用预算限额。')
      else for (const row of statuses) lines.push(limitLine(row))
      return { data, text: lines.join('\n') }
    } finally {
      domain.close()
    }
  }, { maxPositionals: 1 })

  add('budget set', {
    scope: '!project|task|request',
    'scope-id': 'ID',
    period: 'cycle|day|month',
    currency: 'USD',
    amount: '金额',
    'amount-micros': '微单位',
    strict: 'true|false',
    'non-strict': 'boolean',
    'max-requests': 'N',
    'max-steps': 'N',
    'max-retries': 'N',
  }, '设置单次、任务或项目周期的预算限额，另设请求数、最大步数和重试上限；默认只预览。', (ctx) => {
    const { store, values, parsed } = ctx
    const scope = requireOption(values, 'scope')
    if (!['project', 'task', 'request'].includes(scope)) throw usageError('--scope 必须是 project、task 或 request')
    if (values.amount !== undefined && values['amount-micros'] !== undefined) {
      throw usageError('--amount 与 --amount-micros 不能同时使用')
    }
    let strict = true
    if (values.strict !== undefined) {
      if (!['true', 'false'].includes(String(values.strict).toLowerCase())) throw usageError('--strict 只能是 true 或 false')
      strict = String(values.strict).toLowerCase() === 'true'
    } else if (values['non-strict']) strict = false
    const project = parsed.positionals.length ? resolveProject(store, parsed.positionals[0]) : optionalProject(store, undefined)
    let scopeId = clean(values['scope-id'])
    if (!scopeId && scope === 'project' && project) scopeId = project.id
    if (!values['scope-id'] && scope !== 'project') throw usageError('--scope ' + scope + ' 需要提供 --scope-id')
    const input = budgetIpc.limitInput({
      scope,
      scopeId,
      period: values.period || 'cycle',
      currency: values.currency || 'USD',
      strict,
      amount: values['amount-micros'] === undefined ? values.amount : undefined,
      amountMicros: values['amount-micros'],
      maxRequests: values['max-requests'],
      maxSteps: values['max-steps'],
      maxRetries: values['max-retries'],
    })
    const domain = memoryDomain()
    let normalized
    try {
      normalized = budget.setLimits(domain.db, input)
    } finally {
      domain.close()
    }
    const data = {
      db: ctx.db,
      limit: normalized,
      ...normalized,
      scopeId,
      strict,
    }
    if (!values.apply) return preview(data)
    const write = ctx.openWrite()
    const saved = budget.setLimits(write.db, input)
    return applied({ limit: saved, ...saved })
  }, { mutates: true, maxPositionals: 1 })

  add('budget remove', {
    scope: '!project|task|request',
    'scope-id': 'ID',
    period: 'cycle|day|month',
  }, '删除一条预算限额；默认只预览。', (ctx) => {
    const { store, values, parsed } = ctx
    const scope = requireOption(values, 'scope')
    if (!['project', 'task', 'request'].includes(scope)) throw usageError('--scope 必须是 project、task 或 request')
    const period = values.period || 'cycle'
    if (!['cycle', 'day', 'month'].includes(period)) throw usageError('--period 必须是 cycle、day 或 month')
    const project = parsed.positionals.length ? resolveProject(store, parsed.positionals[0]) : optionalProject(store, undefined)
    let scopeId = clean(values['scope-id'])
    if (!scopeId && scope === 'project' && project) scopeId = project.id
    const target = { scope, scopeId, period }
    const domain = readDomain(store)
    try {
      const existing = budget.listLimits(domain.db).find((row) =>
        row.scope === scope && row.scopeId === scopeId && row.period === period) || null
      if (!existing) throw new CliError('NOT_FOUND', '找不到预算限额：' + scope + '/' + (scopeId || '全局') + '/' + period)
      if (!values.apply) return preview({ db: ctx.db, limit: existing, ...target })
    } finally {
      domain.close()
    }
    const write = ctx.openWrite()
    const removed = budget.removeLimits(write.db, { scope, scopeId, period })
    if (!removed.removed) throw new CliError('NOT_FOUND', '找不到预算限额：' + scope + '/' + (scopeId || '全局') + '/' + period)
    return applied({ ...target, removed: true })
  }, { mutates: true, maxPositionals: 1 })

  add('price list', { provider: '提供方' }, '列出已配置的模型价格（只读）。', ({ store, values }) => {
    const domain = readDomain(store)
    try {
      const prices = budget.listPrices(domain.db, { provider: values.provider })
      const data = { provider: values.provider || '', prices }
      const lines = prices.length ? prices.map(priceLine) : ['尚未配置模型价格。']
      return { data, text: lines.join('\n') }
    } finally {
      domain.close()
    }
  }, { maxPositionals: 0 })

  add('price set', {
    provider: '!提供方',
    model: '!模型',
    currency: 'USD',
    'input-per-million': '!每百万输入价',
    'output-per-million': '!每百万输出价',
    'cache-read-per-million': '每百万缓存读价',
    'cache-write-per-million': '每百万缓存写价',
    version: '版本',
  }, '新增或更新模型价格（每百万 token，带版本）；默认只预览。', (ctx) => {
    const { store, values } = ctx
    const input = budgetIpc.priceInput({
      provider: clean(requireOption(values, 'provider')),
      model: clean(requireOption(values, 'model')),
      currency: values.currency || 'USD',
      inputPerMillion: requireOption(values, 'input-per-million'),
      outputPerMillion: requireOption(values, 'output-per-million'),
      cacheReadPerMillion: values['cache-read-per-million'],
      cacheWritePerMillion: values['cache-write-per-million'],
      version: values.version,
    })
    const domain = memoryDomain()
    let normalized
    try {
      normalized = budget.setPrice(domain.db, input)
    } finally {
      domain.close()
    }
    const read = readDomain(store)
    let existing
    try {
      existing = budget.getPrice(read.db, { provider: input.provider, model: input.model })
    } finally {
      read.close()
    }
    const data = { db: ctx.db, price: normalized, ...normalized, created: !existing, previous: existing }
    if (!values.apply) return preview(data)
    const write = ctx.openWrite()
    const before = budget.getPrice(write.db, { provider: input.provider, model: input.model })
    const saved = budget.setPrice(write.db, input)
    return applied({ price: saved, ...saved, created: !before })
  }, { mutates: true, maxPositionals: 0 })

  add('price remove', {
    provider: '!提供方',
    model: '!模型',
  }, '删除一个模型价格；默认只预览。', (ctx) => {
    const { store, values } = ctx
    const provider = clean(requireOption(values, 'provider'))
    const model = clean(requireOption(values, 'model'))
    const domain = readDomain(store)
    let existing
    try {
      existing = budget.getPrice(domain.db, { provider, model })
    } finally {
      domain.close()
    }
    if (!existing) throw new CliError('NOT_FOUND', '找不到价格：' + provider + '/' + model)
    if (!values.apply) return preview({ db: ctx.db, provider, model, price: existing })
    const write = ctx.openWrite()
    const removed = budget.removePrice(write.db, { provider, model })
    if (!removed.removed) throw new CliError('NOT_FOUND', '找不到价格：' + provider + '/' + model)
    return applied({ provider, model, removed: true })
  }, { mutates: true, maxPositionals: 0 })

  return commands
}
