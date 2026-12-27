'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const agent = require('../desktop/agent/index.cjs')
const sessions = require('../desktop/agent/sessions.cjs')
const secrets = require('../desktop/agent/secrets.cjs')
const gateway = require('../desktop/agent/gateway.cjs')
const skills = require('../desktop/agent/skills.cjs')
const activity = require('../desktop/activity.cjs')
const { readRoom, apiEndpoint, localModels } = require('../desktop/model-room.cjs')
const { createProviders, grokStatus } = require('../desktop/room-providers.cjs')
const { roomFor, detach } = require('./room-worker.cjs')
const { foreground } = require('./foreground.cjs')
const { historyList, historyShow } = require('../desktop/conversation-history.cjs')
const general = require('../desktop/chat-scope.json')

const PROVIDERS = ['deepseek', 'openai', 'custom', 'ollama', 'mock']

function studioFor(userData) {
  return {
    hasKey: () => fs.existsSync(path.join(userData, 'provider.bin')) || secrets.hasKey(userData, 'deepseek'),
    secret: () => secrets.desktopKey('legacy-read', userData),
    clearKey: () => secrets.desktopKey('legacy-clear', userData),
  }
}

function settings(ctx) {
  const userData = path.dirname(ctx.db)
  return agent.publicSettings(ctx.store, userData, studioFor(userData))
}

function agentRequest(ctx, op, data, signal, events = false) {
  const userData = path.dirname(ctx.db)
  return agent.handle({ op, id: ctx.project?.id, ...data }, {
    store: ctx.openWrite(), userData, studio: studioFor(userData), signal, origin: 'cli',
    apiKey: process.env.EVIDENT_MODEL_API_KEY?.trim(),
    fetchImpl: (url, params) => fetch(url, { ...params, redirect: 'error' }),
    win: events ? {
      isDestroyed: () => false,
      webContents: { send: (channel, notice) => {
        if (channel === 'agent') ctx.emit(notice.type, notice)
      } },
    } : null,
  })
}

module.exports = ({ add, write, CliError, required, usageError, find, taskOf, fileText, ref, output, preview, applied }) => {
  const sessionArg = { session: '!ID' }
  const messageArgs = { text: '消息', file: '文本文件' }
  const choose = (value, options, flag, fallback) => {
    if (value === undefined) return fallback
    if (!options.includes(value)) throw usageError('--' + flag + ' 可选 ' + options.join('、'))
    return value
  }
  const modeOf = (opts) => choose(opts.mode, ['ask', 'plan', 'agent'], 'mode')
  add('history list', { source: 'evident|codex|all' }, '按项目列出研究助手、聊天室及本机 Codex 会话。', ({ opts, store }) =>
    output({ projects: historyList(store, { source: choose(opts.source, ['evident', 'codex', 'all'], 'source') }) }), { global: true })
  add('history show', { source: '!chat|room|codex', id: '!ID', project: '项目ID', 'no-project': true }, '读取会话的消息及操作记录。', async ({ opts, store }) => {
    if (opts.project && opts['no-project']) throw usageError('请选择一个会话范围')
    const source = choose(required(opts, 'source'), ['chat', 'room', 'codex'], 'source')
    return output(await historyShow(store, {
      source, id: required(opts, 'id'), project: opts['no-project'] ? general.id : opts.project || store.pref('current') || store.list()[0]?.id,
    }))
  }, { global: true })
  const getText = (opts, max) => {
    if (Boolean(opts.text) === Boolean(opts.file)) throw usageError('请使用 --text 或 --file')
    const text = secrets.redact(opts.file ? fileText(opts.file, 1) : opts.text).trim()
    if (!text || text.length > max) throw usageError('文本需要 1 至 ' + max + ' 字')
    return text
  }
  const events = (ctx) => {
    if (ctx.opts.events && !ctx.json) throw usageError('--events 需同时使用 --json')
    return Boolean(ctx.opts.events)
  }
  function chatSession(ctx, key = 'session') {
    const id = required(ctx.opts, key)
    if (!activity.hasTable(ctx.store.db, 'agent_sessions')) throw Error('找不到会话')
    return sessions.getSession(ctx.store.db, ctx.project.id, id)
  }

  add('chat list', { query: '关键词' }, '列出和搜索研究助手会话。', (ctx) =>
    output({ project: ref(ctx.project), sessions: activity.hasTable(ctx.store.db, 'agent_sessions')
      ? sessions.listSessions(ctx.store.db, ctx.project.id, ctx.opts.query) : [] }))
  add('chat show', sessionArg, '查看对话、生成状态及待确认的操作编号。', (ctx) => output(chatSession(ctx)))
  add('chat export', sessionArg, '将会话导出为 JSON 文本。', (ctx) => output(chatSession(ctx)))
  add('chat skills', {}, '列出研究助手可使用的技能。', () =>
    output({ skills: skills.listSkills() }), { noDb: true, global: true })
  add('chat settings', {}, '查看当前模型设置和密钥配置状态。', (ctx) =>
    output(settings(ctx)), { global: true })
  write('chat new', { title: '名称', mode: 'ask|plan|agent' }, '创建研究助手会话。', async (ctx) => {
    const data = { title: ctx.opts.title?.trim() || '新对话', mode: modeOf(ctx.opts) || 'ask' }
    if (!ctx.opts.apply) return preview({ project: ref(ctx.project), ...data })
    return applied({ session: await agentRequest(ctx, 'createSession', data) })
  })
  for (const [name, op, summary] of [
    ['rename', 'renameSession', '重命名研究助手会话。'],
    ['remove', 'removeSession', '删除研究助手会话及其消息。'],
  ]) {
    write('chat ' + name, { ...sessionArg, ...(name === 'rename' ? { title: '!名称' } : {}) }, summary, async (ctx) => {
      const { id, title } = chatSession(ctx)
      const data = { sessionId: id, title: name === 'rename' ? required(ctx.opts, 'title') : title }
      if (!ctx.opts.apply) return preview(data)
      return applied({ result: await agentRequest(ctx, op, data) })
    })
  }

  write('chat config', { provider: 'deepseek|openai|custom|ollama|mock', 'base-url': 'URL', model: 'ID', effort: 'default|low|medium|high|xhigh', stream: 'on|off' },
    '设置研究助手的模型、地址及流式输出。', async (ctx) => {
      const current = settings(ctx)
      const provider = choose(ctx.opts.provider, PROVIDERS, 'provider', current.provider)
      const changed = provider !== current.provider
      const stream = choose(ctx.opts.stream, ['on', 'off'], 'stream')
      const defaults = gateway.normalizeSettings({ provider })
      const baseUrl = ctx.opts['base-url'] ?? (changed ? defaults.baseUrl : current.baseUrl)
      const next = {
        ...current, provider, baseUrl: provider === 'mock' ? defaults.baseUrl : apiEndpoint(baseUrl),
        model: ctx.opts.model ?? (changed ? defaults.model : current.model),
        effort: choose(ctx.opts.effort, ['default','low','medium','high','xhigh'], 'effort', changed ? 'default' : current.effort),
        stream: stream === undefined ? current.stream : stream === 'on',
      }
      if (!changed && current.hasKey && next.baseUrl !== current.baseUrl)
        throw Error('更改此 API 地址前请移除原地址的密钥')
      delete next.hasKey
      delete next.keyStorage
      if (!ctx.opts.apply) return preview({ settings: next })
      return applied({ settings: await agentRequest(ctx, 'saveSettings', { settings: next }) })
    }, { global: true })

  for (const [name, op] of [['key-save', 'saveKey'], ['key-clear', 'clearKey']]) {
    write('chat ' + name, { provider: '提供方' }, name === 'key-save'
      ? '从 EVIDENT_MODEL_API_KEY 读取密钥并使用系统加密存储。' : '移除指定提供方的已存密钥。', async (ctx) => {
      const provider = choose(ctx.opts.provider, PROVIDERS, 'provider', settings(ctx).provider)
      if (!ctx.opts.apply) return preview({ provider })
      const key = name === 'key-save' ? process.env.EVIDENT_MODEL_API_KEY?.trim() : undefined
      if (name === 'key-save' && !key) throw usageError('请设置 EVIDENT_MODEL_API_KEY')
      return applied({ provider, settings: await agentRequest(ctx, op, { provider, key }) })
    }, { global: true })
  }

  write('chat test', {}, '对当前模型发送最小连接测试。', async (ctx) => {
    const { provider, baseUrl, model } = settings(ctx)
    if (!ctx.opts.apply) return preview({ provider, baseUrl, model })
    if (provider !== 'mock') apiEndpoint(baseUrl)
    return foreground(async (signal) => applied({ result: await agentRequest(ctx, 'testConnection', {}, signal) }))
  }, { global: true })

  write('chat send', {
    ...messageArgs, session: 'ID', mode: 'ask|plan|agent', task: 'ID', dataset: '数据集', skill: 'ID', 'context-file': '路径', events: true,
  }, '发送研究问题。Agent 模式的写入建议需要单独确认。', async (ctx) => {
    const stream = events(ctx)
    const session = ctx.opts.session ? chatSession(ctx) : null
    const mode = modeOf(ctx.opts) || session?.mode || 'ask'
    const text = getText(ctx.opts, 20000)
    if (ctx.opts['no-project'] && ctx.opts.task) throw usageError('非项目聊天不能绑定实验任务')
    const taskId = ctx.opts.task && taskOf(ctx.project, ctx.opts.task).id
    const dataset = ctx.opts.dataset
    if (ctx.opts['no-project'] && dataset) throw usageError('非项目聊天不能绑定数据集')
    if (ctx.opts['no-project'] && ctx.opts.skill) throw usageError('非项目聊天不能调用项目技能')
    const skill = ctx.opts['no-project'] ? '' : skills.resolveSkill({ skill: ctx.opts.skill, text })
    const context = ctx.opts['context-file'] ? secrets.redact(fileText(ctx.opts['context-file'], 1)).slice(0, 8000) : ''
    const { provider, baseUrl, model, effort } = settings(ctx)
    const data = { project: ref(ctx.project), sessionId: session?.id, mode, taskId, dataset, skill, provider, baseUrl, model, effort, text, context }
    if (!ctx.opts.apply) return preview(data)
    if (provider !== 'mock') apiEndpoint(baseUrl)
    return foreground(async (signal) => {
      const result = await agentRequest(ctx, 'send', { sessionId: session?.id, mode, text, taskId, dataset, skill, context }, signal, stream)
      if (result.cancelled) throw new CliError('CHAT_CANCELLED', '模型生成已停止', result, signal.aborted ? 130 : 1)
      if (result.message.status === 'error') throw new CliError('CHAT_FAILED', result.message.content, result)
      const pending = result.message.tools.filter((tool) => tool.status === 'pending')
      const commands = pending.map((tool) => 'evident chat confirm --session ' + result.sessionId +
        ' --message ' + result.message.id + ' --tool ' + tool.id)
      const plain = [result.message.content, ...commands].join('\n')
      return output({ applied: true, ...result }, plain)
    })
  })

  write('chat stop', { request: '!ID' }, '按请求编号停止正在生成的回复。', async (ctx) => {
    const requestId = required(ctx.opts, 'request')
    const live = activity.list(ctx.store.db, 'chat').some((entry) => entry.id === requestId && entry.project === ctx.project.id)
    if (!ctx.opts.apply) return preview({ requestId, running: live })
    const result = await agentRequest(ctx, 'stop', { requestId })
    if (!result.stopped) throw Error('没有找到此项目中正在生成的请求')
    return applied({ requestId, ...result })
  })

  for (const [name, op, label] of [['confirm', 'confirmTool', '确认并执行'], ['deny', 'denyTool', '拒绝']]) {
    write('chat ' + name, { ...sessionArg, message: '!ID', tool: '!ID' }, label + '模型提出的单条写入操作。', async (ctx) => {
      const session = chatSession(ctx)
      const messageId = required(ctx.opts, 'message')
      const toolId = required(ctx.opts, 'tool')
      const message = find(session.messages, messageId, '消息')
      const trace = find(message.tools, toolId, '操作')
      if (message.status !== 'done' || trace.status !== 'pending') throw Error('没有可处理的待确认操作')
      const data = { sessionId: session.id, messageId, toolId }
      if (!ctx.opts.apply) return preview({ ...data, title: trace.title, preview: trace.preview, args: trace.args })
      return applied({ ...data, message: await agentRequest(ctx, op, data) })
    })
  }

  const roomData = (ctx) => readRoom(ctx.store.db, ctx.project.id)
  const jobOf = (ctx, id) => find(roomData(ctx).jobs, id, '聊天室任务')
  function roomModelList(ctx) {
    const userData = path.dirname(ctx.db)
    const availability = createProviders({ userData }).status(ctx.store.pref('model-room-grok'))
    const connections = roomData(ctx).connections.map((row) => ({ ...row, hasKey: secrets.hasKey(userData, row.id) }))
    const local = [...localModels].map(([id, name]) => ({ id, name, available: Boolean(availability[id]) }))
    return { local, connections, grokInfo: availability.grokInfo }
  }

  add('room models', {}, '查看本机模型及项目中已配置的兼容 API。', (ctx) => output(roomModelList(ctx)))
  add('room list', { status: '状态' }, '列出聊天室任务，支持按状态筛选。', (ctx) =>
    output({ project: ref(ctx.project), jobs: roomData(ctx).jobs.filter((job) => !ctx.opts.status || job.status === ctx.opts.status) }))
  add('room show', { id: '!ID' }, '查看聊天室任务、模型回复及复核结果。', (ctx) =>
    output({ job: jobOf(ctx, required(ctx.opts, 'id')) }))
  add('room wait', { id: '!ID', timeout: '秒' }, '等待一个后台聊天室任务结束。', (ctx) => {
    const id = required(ctx.opts, 'id')
    const seconds = Number(ctx.opts.timeout ?? 120)
    if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 3600) throw usageError('--timeout 需要 1 至 3600 秒')
    return foreground(async (signal) => {
      const deadline = Date.now() + seconds * 1000
      let job = jobOf(ctx, id)
      while (job.status === 'running' && !signal.aborted && Date.now() < deadline) {
        await delay(250)
        job = jobOf(ctx, id)
      }
      if (signal.aborted) throw new CliError('WAIT_INTERRUPTED', '已停止等待', { job }, 130)
      if (job.status === 'running') throw new CliError('WAIT_TIMEOUT', '等待超时', { job })
      if (job.status === 'failed') throw new CliError('ROOM_FAILED', job.error || '聊天室任务失败', { job })
      if (job.status === 'interrupted') throw new CliError('ROOM_CANCELLED', '聊天室任务已停止', { job })
      return output({ job })
    })
  })

  async function runRoom(ctx, input, data) {
    const stream = events(ctx)
    if (stream && ctx.opts.background) throw usageError('--events 与 --background 分别用于前台和后台')
    if (!ctx.opts.apply) return preview(data)
    const request = { ...input, id: ctx.project.id }
    if (ctx.opts.background) {
      const jobId = await detach(ctx.db, request)
      return applied({ jobId, background: true })
    }
    return foreground(async (signal) => {
      const store = ctx.openWrite()
      let jobId
      const room = roomFor(store, ctx.db, () => {
        if (stream && jobId) {
          const job = readRoom(store.db, request.id).jobs.find((row) => row.id === jobId)
          if (job) ctx.emit('progress', { job })
        }
      })
      const stop = () => room.dispose()
      signal.addEventListener('abort', stop, { once: true })
      try {
        ({ jobId } = await room.handle(request))
        if (signal.aborted) stop()
        if (stream) ctx.emit('start', { jobId })
        const job = await room.wait(request.id, jobId)
        if (job.status === 'interrupted') throw new CliError('ROOM_CANCELLED', '聊天室任务已停止', { job }, signal.aborted ? 130 : 1)
        if (job.status !== 'completed') throw new CliError('ROOM_FAILED', job.error || '聊天室任务失败', { job })
        return applied({ jobId, job })
      } finally {
        signal.removeEventListener('abort', stop)
      }
    })
  }

  write('room send', {
    ...messageArgs, target: '!模型ID', cwd: '目录', write: true, 'command-dsh': true, 'dsh-write': true, review: 'off|medium|auto',
    reference: '任务ID', part: 'result|medium|high', 'include-reference-task': true, events: true, background: true,
  }, '向聊天室派发独立任务，可引用其他模型的答复或后台并行运行。', (ctx) => {
    const { opts } = ctx
    const target = required(opts, 'target')
    const { local, connections } = roomModelList(ctx)
    const model = find([...local, ...connections], target, '模型')
    if (model.available === false) throw Error('此本机模型尚未配置')
    const text = getText(opts, 10000)
    const directory = opts.cwd ? fs.realpathSync(opts.cwd) : ''
    if (directory && (!localModels.has(target) || !fs.statSync(directory).isDirectory()))
      throw usageError('工作目录用于本机模型')
    if (opts.write && (!directory || !['dsh', 'grok'].includes(target)))
      throw usageError('--write 需要 DSH 或 Grok，以及明确的 --cwd')
    if (opts['command-dsh'] && target !== 'grok') throw usageError('--command-dsh 仅用于 Grok')
    if (opts['dsh-write'] && !opts['command-dsh']) throw usageError('--dsh-write 需要 --command-dsh')
    if (opts['command-dsh'] && !directory) throw usageError('--command-dsh 需要明确的 --cwd')
    const reviewMode = choose(opts.review, ['off', 'medium', 'auto'], 'review', 'off')
    if (target !== 'dsh' && reviewMode !== 'off') throw usageError('自动复核适用于 DSH')
    const referenceId = opts.reference
    const referencePart = choose(opts.part, ['result', 'medium', 'high'], 'part', 'result')
    if (!referenceId && (opts.part || opts['include-reference-task'])) throw usageError('引用设置需要 --reference')
    if (referenceId && !jobOf(ctx, referenceId)[referencePart]?.text) throw Error('未找到被引用的回复')
    const input = { op: 'send', target, text, directory, write: Boolean(opts.write), commandDsh: Boolean(opts['command-dsh']),
      dshWrite: Boolean(opts['dsh-write']), reviewMode, referenceId,
      referencePart, includeReferenceTask: Boolean(opts['include-reference-task']) }
    return runRoom(ctx, input, { project: ref(ctx.project), ...input, model })
  })

  write('room review', { id: '!任务ID', effort: '!medium|high', events: true, background: true },
    '发起 DSH 结果的 Medium 或 High 复核。', (ctx) => {
      const job = jobOf(ctx, required(ctx.opts, 'id'))
      const effort = choose(required(ctx.opts, 'effort'), ['medium', 'high'], 'effort')
      return runRoom(ctx, { op: 'review', jobId: job.id, effort }, { jobId: job.id, effort, target: job.target, directory: job.directory })
    })
  write('room stop', { id: '!任务ID' }, '停止单个聊天室任务，保留已保存的回复。', async (ctx) => {
    const job = jobOf(ctx, required(ctx.opts, 'id'))
    if (!ctx.opts.apply) return preview({ jobId: job.id, status: job.status })
    const result = await roomFor(ctx.openWrite(), ctx.db).handle({ id: ctx.project.id, op: 'stop', jobId: job.id })
    if (!result.stopped) throw Error('此任务已结束')
    return applied({ jobId: job.id, ...result })
  })
  write('room connect', { id: '连接ID', name: '!名称', 'base-url': '!URL', model: '!ID' },
    '配置聊天室的兼容 API。用 EVIDENT_MODEL_API_KEY 提供新密钥。', async (ctx) => {
      const data = { connectionId: ctx.opts.id, name: required(ctx.opts, 'name'), model: required(ctx.opts, 'model'),
        baseUrl: apiEndpoint(required(ctx.opts, 'base-url')) }
      if (data.connectionId) find(roomData(ctx).connections, data.connectionId, '模型连接')
      if (!ctx.opts.apply) return preview(data)
      const result = await roomFor(ctx.openWrite(), ctx.db).handle({
        op: 'saveConnection', id: ctx.project.id, ...data, key: process.env.EVIDENT_MODEL_API_KEY,
      })
      return applied({ connections: result.connections })
    })
  write('room grok', { file: '可执行文件' }, '离线检查 Grok Build 独立 CLI，指定 --file 和 --apply 可保存路径。', async (ctx) => {
    if (!ctx.opts.file) {
      if (ctx.opts.apply) throw usageError('保存 Grok 路径需要 --file')
      return output(grokStatus(ctx.store.pref('model-room-grok')))
    }
    const file = fs.realpathSync(required(ctx.opts, 'file'))
    if (!grokStatus(file).file) throw usageError('请选择 Grok Build 的独立 CLI 可执行文件')
    if (!ctx.opts.apply) return preview({ file })
    const result = await roomFor(ctx.openWrite(), ctx.db).handle({ op: 'grok', id: ctx.project.id, file })
    return applied({ file, availability: result.availability })
  })
}
