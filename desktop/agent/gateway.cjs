'use strict'

const { redact } = require('./secrets.cjs')

const DEFAULTS = {
  provider: 'deepseek',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  temperature: 0.2,
  maxTokens: 1600,
  stream: true,
  timeoutMs: 60000,
}

const inflight = new Map()

function normalizeSettings(input = {}) {
  const provider = ['deepseek', 'openai', 'custom', 'ollama', 'mock'].includes(input.provider)
    ? input.provider
    : DEFAULTS.provider
  const timeoutMs = Number(input.timeoutMs)
  const maxTokens = Number(input.maxTokens)
  const temperature = Number(input.temperature)
  return {
    provider,
    baseUrl: String(input.baseUrl || defaultBaseUrl(provider)).replace(/\/+$/, ''),
    model: String(input.model || defaultModel(provider)).trim() || defaultModel(provider),
    effort: ['low', 'medium', 'high', 'xhigh'].includes(input.effort) ? input.effort : 'default',
    temperature: Number.isFinite(temperature) ? Math.min(2, Math.max(0, temperature)) : DEFAULTS.temperature,
    maxTokens: Number.isInteger(maxTokens) && maxTokens > 0 ? Math.min(32000, maxTokens) : DEFAULTS.maxTokens,
    stream: input.stream !== false,
    timeoutMs: Number.isInteger(timeoutMs) && timeoutMs >= 1000 ? Math.min(180000, timeoutMs) : DEFAULTS.timeoutMs,
  }
}

function defaultBaseUrl(provider) {
  if (provider === 'openai') return 'https://api.openai.com/v1'
  if (provider === 'ollama') return 'http://127.0.0.1:11434/v1'
  if (provider === 'mock') return 'mock://local'
  return DEFAULTS.baseUrl
}

function defaultModel(provider) {
  if (provider === 'openai') return 'gpt-4o-mini'
  if (provider === 'ollama') return 'llama3.1'
  if (provider === 'mock') return 'mock-research'
  return DEFAULTS.model
}

function endpoint(settings) {
  if (settings.provider === 'deepseek') return settings.baseUrl + '/chat/completions'
  if (settings.baseUrl.endsWith('/chat/completions')) return settings.baseUrl
  return settings.baseUrl + '/chat/completions'
}

function parseSseChunk(buffer) {
  const events = []
  const parts = String(buffer || '').split(/\r?\n/)
  const rest = parts.pop()
  for (const line of parts) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const data = trimmed.slice(5).trim()
    if (!data) continue
    if (data === '[DONE]') {
      events.push({ done: true })
      continue
    }
    try {
      events.push({ json: JSON.parse(data) })
    } catch {
      events.push({ error: '无法解析模型流' })
    }
  }
  return { events, rest }
}

function deltaFrom(json) {
  const choice = json && json.choices && json.choices[0]
  if (!choice) return ''
  if (choice.delta && typeof choice.delta.content === 'string') return choice.delta.content
  if (choice.message && typeof choice.message.content === 'string') return choice.message.content
  return ''
}

function toolCallsFrom(json) {
  const choice = json && json.choices && json.choices[0]
  const calls = (choice && choice.message && choice.message.tool_calls) || []
  return calls
    .map((call, index) => ({
      id: String((call && call.id) || 'call_' + index),
      name: String((call && call.function && call.function.name) || ''),
      arguments: String((call && call.function && call.function.arguments) || ''),
    }))
    .filter((call) => call.name)
}

function mergeToolDelta(acc, deltas) {
  for (const item of deltas || []) {
    const index = Number.isInteger(item && item.index) ? item.index : 0
    if (!acc[index]) acc[index] = { id: '', name: '', arguments: '' }
    if (item.id) acc[index].id = item.id
    if (item.function && item.function.name) acc[index].name += item.function.name
    if (item.function && item.function.arguments) acc[index].arguments += item.function.arguments
  }
}

function finishedToolCalls(acc) {
  return acc
    .filter(Boolean)
    .map((call, index) => ({
      id: call.id || 'call_' + index,
      name: call.name,
      arguments: call.arguments,
    }))
    .filter((call) => call.name)
}

// Only retain explicit response fields, never internal reasoning or arbitrary provider data.
function reportedProfile(json) {
  const clean = (value) => typeof value === 'string' ? redact(value).trim().slice(0, 150) : ''
  const model = clean(json?.model || json?.model_id)
  const effort = clean(json?.reasoning_effort || json?.reasoning?.effort || json?.reasoningEffort)
  return { ...(model && { reportedModel: model }), ...(effort && { reportedEffort: effort }) }
}

function tokenCount(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null
  if (typeof value === 'string' && value.trim()) {
    const number = Number(value)
    return Number.isFinite(number) && number >= 0 ? number : null
  }
  return null
}

// Preserve only token fields actually reported by the endpoint; unknown fields stay unknown, not zero.
function usageFrom(json) {
  const raw = json?.usage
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
  return { ...usage, estimated: false }
}

function estimateUsage(messages, answer) {
  const prompt = messages.map((item) => item.content || '').join('\n')
  const promptTokens = Math.max(1, Math.ceil(prompt.length / 4))
  const completionTokens = Math.max(1, Math.ceil(String(answer || '').length / 4))
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    estimated: true,
  }
}

// 流式取消或异常时保留已经发生的估算用量（不包含输出原文）。
function partialUsage(messages, answer) {
  const prompt = messages.map((item) => item.content || '').join('\n')
  const promptTokens = Math.max(1, Math.ceil(prompt.length / 4))
  const completionTokens = answer ? Math.ceil(String(answer).length / 4) : 0
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    estimated: true,
  }
}

function cancelledError(messages, partial) {
  return Object.assign(Error('已取消生成'), { cancelled: true, usage: partialUsage(messages, partial) })
}

async function readError(response) {
  let detail = ''
  try {
    detail = redact(await response.text())
  } catch {}
  if (response.status === 429) return '模型服务繁忙或额度受限（429）'
  if (response.status === 401 || response.status === 403) return '模型服务拒绝访问，请检查密钥和权限'
  return '模型请求失败 ' + response.status + (detail ? '：' + detail.slice(0, 240) : '')
}

async function mockComplete({ messages, signal, onDelta, stream }) {
  const lastUser = [...messages].reverse().find((item) => item.role === 'user')
  const lastTool = [...messages].reverse().find((item) => item.role === 'tool')
  const asked = String((lastUser && lastUser.content) || '').slice(0, 400)
  const usage = { promptTokens: 12, completionTokens: 8, totalTokens: 20, estimated: false }
  if (lastTool && messages.lastIndexOf(lastTool) > messages.lastIndexOf(lastUser)) {
    const text = '已根据软件数据完成查询。'
    if (signal.aborted) throw cancelledError(messages, '')
    return { text, usage, toolCalls: [] }
  }
  const toolCalls = mockToolCalls(asked)
  if (toolCalls.length) {
    if (signal.aborted) throw cancelledError(messages, '')
    return { text: '', usage, toolCalls }
  }
  const text =
    '模拟模型已收到：' +
    asked +
    (asked.includes('代码块')
      ? '\n\n当前检查摘要：\n\n```checks.md\n还没有可分析的实验记录。\n```'
      : '')
  if (!stream) {
    if (signal.aborted) throw cancelledError(messages, '')
    return { text, usage, toolCalls: [] }
  }
  let out = ''
  for (const piece of text.match(/[\s\S]{1,8}/g) || [text]) {
    if (signal.aborted) throw cancelledError(messages, out)
    out += piece
    if (onDelta) onDelta(piece, out)
    await new Promise((resolve) => setTimeout(resolve, 8))
  }
  return { text: out, usage, toolCalls: [] }
}

function mockToolCalls(asked) {
  if (/证据复核|mentor_review/.test(asked)) return [{ id: 'call_mentor_review', name: 'mentor_review', arguments: '{}' }]
  if (/查看实验方案|list_studies/.test(asked)) return [{ id: 'call_list_studies', name: 'list_studies', arguments: '{}' }]
  if (/列出任务|list_tasks/.test(asked)) return [{ id: 'call_list_tasks', name: 'list_tasks', arguments: '{}' }]
  if (/今日研究|research_brief/.test(asked)) return [{ id: 'call_brief', name: 'research_brief', arguments: '{}' }]
  if (/打开结果|open_page/.test(asked)) return [{ id: 'call_open_page', name: 'open_page', arguments: '{"page":"results"}' }]
  if (/新建任务|create_task/.test(asked)) {
    return [{ id: 'call_create_task', name: 'create_task', arguments: '{"title":"SideChat 任务","path":"C:/evident-missing-task"}' }]
  }
  return []
}

async function complete({ requestId, settings, messages, apiKey, fetchImpl, signal, onDelta, tools, providerDefaults }) {
  const config = normalizeSettings(settings)
  if (config.provider === 'mock') {
    try {
      return await mockComplete({ messages, signal, onDelta, stream: config.stream })
    } catch (error) {
      if (error && typeof error === 'object' && !Object.hasOwn(error, 'usage')) error.usage = partialUsage(messages, '')
      throw error
    }
  }
  if (!apiKey && config.provider !== 'ollama') throw Error('请先保存该模型的 API Key')
  const fetchFn = fetchImpl || globalThis.fetch
  if (typeof fetchFn !== 'function') throw Error('当前环境无法发起模型请求')
  const headers = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey
  const body = {
    model: config.model,
    stream: config.stream,
    messages,
  }
  if (!providerDefaults) {
    body.temperature = config.temperature
    body.max_tokens = config.maxTokens
  }
  if (Array.isArray(tools) && tools.length) body.tools = tools
  if (config.effort !== 'default') body.reasoning_effort = config.effort
  let text = ''
  let usage = null
  let streamingStarted = false
  try {
    const response = await fetchFn(endpoint(config), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    })
    if (!response.ok) throw Error(await readError(response))
    if (!config.stream) {
      const json = await response.json()
      const fullText = deltaFrom(json) || (json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content) || ''
      return {
        text: String(fullText || ''),
        ...reportedProfile(json),
        usage: usageFrom(json) || estimateUsage(messages, fullText),
        toolCalls: toolCallsFrom(json),
      }
    }
    if (!response.body || typeof response.body.getReader !== 'function') {
      const bodyText = await response.text()
      return { text: bodyText, usage: estimateUsage(messages, bodyText), toolCalls: [] }
    }
    streamingStarted = true
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let rest = ''
    const toolAcc = []
    const profile = {}
    while (true) {
      if (signal.aborted) {
        try {
          await reader.cancel()
        } catch {}
        throw Object.assign(Error('已取消生成'), { cancelled: true })
      }
      const { done, value } = await reader.read()
      const parsed = parseSseChunk(rest + decoder.decode(value, { stream: !done }) + (done ? '\n' : ''))
      rest = parsed.rest
      for (const event of parsed.events) {
        if (event.done) continue
        if (event.error) throw Error(event.error)
        Object.assign(profile, reportedProfile(event.json))
        const piece = deltaFrom(event.json)
        const nextUsage = usageFrom(event.json)
        const choice = event.json && event.json.choices && event.json.choices[0]
        if (choice && choice.delta && choice.delta.tool_calls) mergeToolDelta(toolAcc, choice.delta.tool_calls)
        if (nextUsage) usage = nextUsage
        if (piece) {
          text += piece
          if (onDelta) onDelta(piece, text, profile)
        }
      }
      if (done) break
    }
    return { text, ...profile, usage: usage || estimateUsage(messages, text), toolCalls: finishedToolCalls(toolAcc) }
  } catch (error) {
    if (error && typeof error === 'object' && !Object.hasOwn(error, 'usage') && streamingStarted) {
      error.usage = usage || partialUsage(messages, text)
    }
    throw error
  }
}

function startRequest(requestId) {
  if (!requestId) throw Error('请求编号无效')
  if (inflight.has(requestId)) throw Error('请求编号冲突')
  const controller = new AbortController()
  inflight.set(requestId, controller)
  return controller
}

function stopRequest(requestId) {
  const controller = inflight.get(requestId)
  if (!controller) return false
  controller.abort()
  inflight.delete(requestId)
  return true
}

function finishRequest(requestId) {
  inflight.delete(requestId)
}

function isActive(requestId) {
  return inflight.has(requestId)
}

module.exports = {
  DEFAULTS,
  normalizeSettings,
  reportedProfile,
  parseSseChunk,
  toolCallsFrom,
  complete,
  startRequest,
  stopRequest,
  finishRequest,
  isActive,
  estimateUsage,
}
