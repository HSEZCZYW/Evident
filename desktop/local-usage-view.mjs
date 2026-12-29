const TOKEN_KEYS = ['inputTokens', 'outputTokens', 'cacheCreationTokens', 'cacheReadTokens']

export const AGENT_LABELS = {
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  dsh: 'DeepSeek Harness',
  grok: 'Grok CLI',
}

export const EXPECTED_AGENTS = ['claude', 'codex', 'dsh', 'grok', 'gemini']

export function agentLabel(id) {
  return AGENT_LABELS[id] || id || '未知来源'
}

export function emptyTotals() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    totalCost: 0,
    costKnown: true,
    days: 0,
  }
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function tokenSum(row) {
  return TOKEN_KEYS.reduce((sum, key) => sum + (finiteNumber(row?.[key]) || 0), 0)
}

function addRow(target, row, costKey) {
  if (!row) return
  for (const key of TOKEN_KEYS) target[key] += finiteNumber(row[key]) || 0
  const total = finiteNumber(row.totalTokens)
  target.totalTokens += total == null ? tokenSum(row) : total
  const cost = finiteNumber(row[costKey])
  if (cost == null) target.costKnown = false
  else target.totalCost += cost
}

function parsePeriod(period) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(period || ''))
  if (!match) return null
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
}

function formatPeriod(date) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function shiftPeriod(period, days) {
  const date = parsePeriod(period)
  if (!date) return ''
  date.setDate(date.getDate() + days)
  return formatPeriod(date)
}

export function weekStart(period) {
  const date = parsePeriod(period)
  if (!date) return period
  const weekday = date.getDay()
  date.setDate(date.getDate() - (weekday === 0 ? 6 : weekday - 1))
  return formatPeriod(date)
}

export function monthStart(period) {
  return String(period || '').slice(0, 7)
}

export function listAgents(daily) {
  const found = new Set()
  for (const day of daily || []) {
    for (const agent of day.agents || []) {
      if (agent?.agent) found.add(agent.agent)
    }
    for (const id of day.metadata?.agents || []) found.add(id)
  }
  return [...found]
}

export function listModels(daily, agentId = 'all') {
  const found = new Set()
  for (const day of daily || []) {
    const agents = agentId === 'all' ? day.agents || [] : (day.agents || []).filter((row) => row.agent === agentId)
    for (const agent of agents) {
      for (const model of agent.modelBreakdowns || []) {
        if (model?.modelName) found.add(model.modelName)
      }
      for (const name of agent.modelsUsed || []) found.add(name)
    }
  }
  return [...found].sort((a, b) => a.localeCompare(b, 'en'))
}

export function sourceStatus(daily) {
  const present = new Set(listAgents(daily))
  const ids = [...new Set([...EXPECTED_AGENTS, ...present])]
  return ids.map((id) => ({
    id,
    label: agentLabel(id),
    present: present.has(id),
    status: present.has(id) ? 'recorded' : 'missing',
  }))
}

function daySlice(day, agentId, modelName) {
  if (!day) return null
  if (agentId === 'all' && modelName === 'all') {
    return {
      period: day.period,
      inputTokens: day.inputTokens,
      outputTokens: day.outputTokens,
      cacheCreationTokens: day.cacheCreationTokens,
      cacheReadTokens: day.cacheReadTokens,
      totalTokens: day.totalTokens,
      totalCost: day.totalCost,
    }
  }
  const agents = (day.agents || []).filter((row) => agentId === 'all' || row.agent === agentId)
  if (!agents.length) return null
  if (modelName === 'all') {
    const slice = emptyTotals()
    for (const agent of agents) addRow(slice, agent, 'totalCost')
    slice.period = day.period
    return slice
  }
  const slice = emptyTotals()
  let matched = false
  for (const agent of agents) {
    for (const model of agent.modelBreakdowns || []) {
      if (model.modelName !== modelName) continue
      matched = true
      addRow(slice, { ...model, totalTokens: tokenSum(model) }, 'cost')
    }
  }
  if (!matched) return null
  slice.period = day.period
  return slice
}

export function filterDaily(daily, { start = '', end = '', agent = 'all', model = 'all' } = {}) {
  const rows = []
  for (const day of daily || []) {
    if (start && day.period < start) continue
    if (end && day.period > end) continue
    const slice = daySlice(day, agent, model)
    if (slice) rows.push(slice)
  }
  return rows
}

export function sumRows(rows) {
  const totals = emptyTotals()
  for (const row of rows || []) {
    addRow(totals, row, 'totalCost')
    totals.days += 1
  }
  return totals
}

export function rangeBounds(daily, preset, customStart, customEnd) {
  const periods = (daily || []).map((day) => day.period).filter(Boolean).sort()
  const dataStart = periods[0] || ''
  const dataEnd = periods[periods.length - 1] || ''
  if (preset === 'custom') {
    return { start: customStart || dataStart, end: customEnd || dataEnd, dataStart, dataEnd }
  }
  if (preset === 'all' || !dataEnd) return { start: dataStart, end: dataEnd, dataStart, dataEnd }
  const days = Number(preset)
  if (!Number.isFinite(days) || days <= 0) return { start: dataStart, end: dataEnd, dataStart, dataEnd }
  const start = shiftPeriod(dataEnd, -(days - 1))
  return { start: start < dataStart ? dataStart : start, end: dataEnd, dataStart, dataEnd }
}

export function groupSeries(rows, grain = 'day') {
  if (grain === 'day') return (rows || []).map((row) => ({ ...row, key: row.period, label: row.period }))
  const groups = new Map()
  for (const row of rows || []) {
    const key = grain === 'week' ? weekStart(row.period) : monthStart(row.period)
    const current = groups.get(key) || { ...emptyTotals(), key, label: key, period: key }
    addRow(current, row, 'totalCost')
    current.days += 1
    groups.set(key, current)
  }
  return [...groups.values()]
}

function ensureBucket(map, key, seed) {
  if (!map.has(key)) map.set(key, { ...emptyTotals(), ...seed })
  return map.get(key)
}

export function agentBreakdown(daily, { start = '', end = '', model = 'all' } = {}) {
  const map = new Map()
  for (const day of daily || []) {
    if (start && day.period < start) continue
    if (end && day.period > end) continue
    for (const agent of day.agents || []) {
      const slice = daySlice({ ...day, agents: [agent] }, agent.agent, model)
      if (!slice) continue
      const bucket = ensureBucket(map, agent.agent, { id: agent.agent, label: agentLabel(agent.agent) })
      addRow(bucket, slice, 'totalCost')
      bucket.days += 1
    }
  }
  const rows = [...map.values()].sort((a, b) => b.totalTokens - a.totalTokens || a.id.localeCompare(b.id))
  const totalTokens = rows.reduce((sum, row) => sum + row.totalTokens, 0)
  return rows.map((row) => ({ ...row, share: totalTokens ? row.totalTokens / totalTokens : 0 }))
}

export function modelBreakdown(daily, { start = '', end = '', agent = 'all' } = {}) {
  const map = new Map()
  for (const day of daily || []) {
    if (start && day.period < start) continue
    if (end && day.period > end) continue
    const agents = (day.agents || []).filter((row) => agent === 'all' || row.agent === agent)
    for (const item of agents) {
      for (const model of item.modelBreakdowns || []) {
        if (!model?.modelName) continue
        const key = item.agent + '\0' + model.modelName
        const bucket = ensureBucket(map, key, {
          id: key,
          agent: item.agent,
          agentLabel: agentLabel(item.agent),
          model: model.modelName,
        })
        addRow(bucket, { ...model, totalTokens: tokenSum(model) }, 'cost')
        bucket.days += 1
      }
    }
  }
  const rows = [...map.values()].sort((a, b) => b.totalCost - a.totalCost || b.totalTokens - a.totalTokens)
  const totalTokens = rows.reduce((sum, row) => sum + row.totalTokens, 0)
  return rows.map((row) => ({ ...row, share: totalTokens ? row.totalTokens / totalTokens : 0 }))
}

export function cacheShare(totals) {
  const total = finiteNumber(totals?.totalTokens) || 0
  if (!total) return 0
  return (finiteNumber(totals?.cacheReadTokens) || 0) / total
}

export function unfilteredTotals(report) {
  const totals = report?.totals
  if (!totals) return emptyTotals()
  const next = emptyTotals()
  addRow(next, totals, 'totalCost')
  next.days = Array.isArray(report.daily) ? report.daily.length : 0
  return next
}

export function dailyIntegrity(report) {
  const warnings = []
  const daily = Array.isArray(report?.daily) ? report.daily : []
  for (const day of daily) {
    const expected = tokenSum(day)
    if (finiteNumber(day.totalTokens) != null && Math.abs(day.totalTokens - expected) > 0) {
      warnings.push(day.period + ' 的 totalTokens 与分项之和不一致')
    }
    const agentTokens = (day.agents || []).reduce((sum, agent) => sum + (finiteNumber(agent.totalTokens) || tokenSum(agent)), 0)
    if ((day.agents || []).length && finiteNumber(day.totalTokens) != null && Math.abs(day.totalTokens - agentTokens) > 0) {
      warnings.push(day.period + ' 的日合计与各 Agent 之和不一致')
    }
  }
  return warnings
}
