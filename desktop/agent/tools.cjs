'use strict'

const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { summarize, checks, scopedRuns, activeRuns, lower, fingerprint } = require('../domain.mjs')
const { mentorState, researchEvidence } = require('../mentor.mjs')
const { normalizeStudy, expandStudy, studyProgress } = require('../study.mjs')
const { ablation, analysisReport, compareSeeds } = require('../comparison.mjs')
const { briefFromStore } = require('../brief.mjs')
const { record } = require('../store.cjs')
const { redact } = require('./secrets.cjs')

const RULE_ACTIONS = ['all', 'resume', 'handoff', 'report']
const core = require('../continuity.mjs')

function safeText(value, max = 500) {
  return typeof value === 'string' ? redact(value).slice(0, max) : ''
}

function publicRule(rule) {
  if (!rule || typeof rule !== 'object') return null
  if (rule.source !== 'user') return null
  if (!RULE_ACTIONS.includes(rule.action) || !['note', 'block'].includes(rule.kind)) return null
  if (typeof rule.text !== 'string' || !rule.text.trim()) return null
  return {
    id: safeText(rule.id, 100),
    at: safeText(rule.at, 80),
    taskId: typeof rule.taskId === 'string' ? rule.taskId.slice(0, 200) : '',
    text: safeText(rule.text, 500),
    action: rule.action,
    kind: rule.kind,
    source: 'user',
  }
}

function activeRulesFor(project, taskId, actions = RULE_ACTIONS) {
  const scopeId = typeof taskId === 'string' ? taskId : ''
  const wanted = Array.isArray(actions) ? actions : [actions]
  const rules = []
  const seen = new Set()
  for (const action of wanted) {
    if (!RULE_ACTIONS.includes(action)) continue
    const list = core.activeRules(project, scopeId, action)
    if (!Array.isArray(list)) continue
    for (const raw of list) {
      const rule = publicRule(raw)
      if (!rule) continue
      if (rule.taskId && (!scopeId || rule.taskId !== scopeId)) continue
      if (!(rule.action === 'all' || rule.action === action)) continue
      const key = rule.id || JSON.stringify([rule.at, rule.taskId, rule.text, rule.action, rule.kind])
      if (seen.has(key)) continue
      seen.add(key)
      rules.push(rule)
    }
  }
  return rules.sort((a, b) => String(b.at).localeCompare(String(a.at)))
}

function scopeRules(project, taskId) {
  return activeRulesFor(project, taskId, RULE_ACTIONS)
}

function blockRuleFor(project, taskId, action) {
  return activeRulesFor(project, taskId, [action]).find((rule) =>
    rule.kind === 'block' && (rule.action === 'all' || rule.action === action)) || null
}

function reportBlockRule(project, targetTaskId, currentTaskId) {
  const ids = [...new Set([targetTaskId, currentTaskId].filter((id) => typeof id === 'string' && id))]
  for (const id of ids) {
    const rule = blockRuleFor(project, id, 'report')
    if (rule) return rule
  }
  return null
}

function assertReportAllowed(project, targetTaskId, currentTaskId) {
  const rule = reportBlockRule(project, targetTaskId, currentTaskId)
  if (rule) throw Error('连续记忆规则禁止写入分析报告：' + (rule.text || '禁止 report'))
}

const PAGES = {
  home: '工作台',
  library: '文献库',
  plans: '研究计划',
  mentor: '科研导师',
  tasks: '实验任务',
  study: '实验方案',
  files: '文件与终端',
  experiments: '实验中心',
  results: '结果分析',
  plot: '科研绘图',
  table: '三线表速绘',
  writing: '论文工作室',
}

const TOOLS = [
  {
    name: 'list_studies',
    title: '查看实验方案',
    risk: 'read',
    description: '查看已保存实验方案的研究范围、总运行数及进度。可指定实验任务编号。',
    parameters: { type: 'object', properties: { taskId: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'get_handoff',
    title: '查看任务交接卡',
    risk: 'read',
    description: '读取指定实验方案的只读交接摘要。必须明确方案编号；任务编号取自当前已选范围或显式选择，不能跨当前已选任务。只返回安全摘要和交接卡文本，不含文件路径、参数、密钥或检查点原始记录，也不能启动或提交实验。',
    parameters: {
      type: 'object',
      properties: { taskId: { type: 'string' }, studyId: { type: 'string' } },
      required: ['studyId'],
      additionalProperties: false,
    },
  },
  {
    name: 'save_study',
    title: '保存实验运行清单',
    risk: 'write',
    description: '用户确定实验范围后，生成可复现的任务绑定运行清单。预览包含所有数据集、种子、方法和参数，确认后保存。不会创建脚本或启动实验。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' }, taskId: { type: 'string' },
        kind: { type: 'string', enum: ['ablation', 'sensitivity', 'custom'] },
        datasetArgument: { type: 'string', description: '实际脚本的数据集参数名称，不含 --。仅单个数据集可留空。' },
        datasets: { type: 'array', items: { type: 'object', properties: {
          name: { type: 'string' }, seeds: { type: 'array', items: { type: 'string' } },
        }, required: ['name', 'seeds'], additionalProperties: false } },
        variants: { type: 'array', items: { type: 'object', properties: {
          method: { type: 'string' }, params: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean'] } },
        }, required: ['method', 'params'], additionalProperties: false } },
      },
      required: ['title', 'taskId', 'kind', 'datasetArgument', 'datasets', 'variants'],
      additionalProperties: false,
    },
  },
  {
    name: 'project_overview',
    title: '项目概览',
    risk: 'read',
    description: '读取当前项目的任务数、实验记录数、文献数和计划数。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'research_brief',
    title: '今日研究',
    risk: 'read',
    description: '给出当前项目的下一步、领先方法和可复制结论句。数字只来自已导入记录。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_tasks',
    title: '列出实验任务',
    risk: 'read',
    description: '列出当前项目的实验任务，不含密钥和远程凭据。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'inspect_task',
    title: '查看实验任务',
    risk: 'read',
    description: '查看一个实验任务的路径、同步状态和关联记录数。',
    parameters: {
      type: 'object',
      properties: { taskId: { type: 'string' }, title: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'summarize_results',
    title: '汇总实验结果',
    risk: 'read',
    description: '按数据集汇总当前范围的方法均值和样本标准差。',
    parameters: {
      type: 'object',
      properties: { dataset: { type: 'string' }, taskId: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'check_results',
    title: '本地检查',
    risk: 'read',
    description: '对当前结果做本地检查，返回缺失指标和配对条件提示。',
    parameters: {
      type: 'object',
      properties: { dataset: { type: 'string' }, taskId: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'compare_methods',
    title: '配对比较',
    risk: 'read',
    description: '比较两种方法在相同任务、数据集和种子上的指标。不编造 p 值。',
    parameters: {
      type: 'object',
      properties: {
        dataset: { type: 'string' },
        taskId: { type: 'string' },
        metric: { type: 'string' },
        baseline: { type: 'string' },
        variant: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mentor_review',
    title: '核对研究证据',
    risk: 'read',
    description: '本地检查任务内的指标、种子、配置与论文证据关联，仅返回检查摘要。指定任务编号和数据集可缩小范围。',
    parameters: {
      type: 'object',
      properties: { taskId: { type: 'string' }, dataset: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'mentor_notes',
    title: '查看科研记录',
    risk: 'read',
    description: '按当前研究范围读取最近保存的科研决策和原则。',
    parameters: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'save_mentor_entry',
    title: '保存科研决策或原则',
    risk: 'write',
    description: '提出一条科研决策或原则，完整展示给研究者确认后保存为 AI 建议。记录必须明确理由与待核对证据。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['decision', 'principle'] },
        title: { type: 'string' },
        text: { type: 'string' },
        taskId: { type: 'string' },
        dataset: { type: 'string' },
      },
      required: ['kind', 'title', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_jobs',
    title: '查看实验队列',
    risk: 'read',
    description: '列出当前项目的实验队列状态。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_plans',
    title: '列出研究计划',
    risk: 'read',
    description: '列出当前项目的研究计划标题。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_papers',
    title: '列出文献',
    risk: 'read',
    description: '列出当前项目文献库中的标题和年份。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'open_page',
    title: '打开页面',
    risk: 'navigate',
    description: '打开 Evident 的一个功能页面，例如结果分析或实验任务。',
    parameters: {
      type: 'object',
      properties: {
        page: { type: 'string', enum: Object.keys(PAGES) },
        taskId: { type: 'string' },
      },
      required: ['page'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_task',
    title: '新建实验任务',
    risk: 'write',
    description: '在用户确认后，把一个已有目录登记为实验任务。不会创建目录，也不会启动实验。',
    parameters: {
      type: 'object',
      properties: { title: { type: 'string' }, path: { type: 'string' } },
      required: ['title', 'path'],
      additionalProperties: false,
    },
  },
  {
    name: 'save_plan',
    title: '保存研究计划',
    risk: 'write',
    description: '在用户确认后，把一份研究计划写入当前项目。',
    parameters: {
      type: 'object',
      properties: { title: { type: 'string' }, text: { type: 'string' } },
      required: ['title', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'save_report',
    title: '写入分析报告',
    risk: 'write',
    description: '在用户确认后，把当前任务的均值、标准差和消融比较写入 analysis 目录。不覆盖已有报告。',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        dataset: { type: 'string' },
        metric: { type: 'string' },
        baseline: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
]

function publicTask(task) {
  return {
    id: task.id,
    title: task.title,
    path: task.path,
    remote: Boolean(task.remote),
    lastSync: task.lastSync || '',
    lastSyncFiles: Number(task.lastSyncFiles) || 0,
    syncError: task.syncError || '',
    syncMinutes: Number(task.syncMinutes) || 0,
  }
}

function findTask(project, args = {}) {
  const tasks = project.tasks || []
  if (args.taskId) return tasks.find((task) => task.id === args.taskId) || null
  if (args.title) {
    const title = String(args.title).trim()
    const hits = tasks.filter((task) => task.title === title)
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) throw Error('有多个同名任务，请改用任务编号')
  }
  return null
}

function datasetOf(project, args = {}, taskId) {
  const selected = args.taskId ?? taskId ?? ''
  if (selected && !findTask(project, { taskId: selected })) throw Error('找不到实验任务')
  const runs = scopedRuns(activeRuns(project.runs || []), selected)
  const names = [...new Set(runs.map((run) => run.dataset))]
  if (args.dataset) {
    if (!names.includes(args.dataset)) throw Error('指定范围内找不到数据集')
    return { runs, dataset: args.dataset }
  }
  if (names.length > 1) throw Error('请指定数据集，可选 ' + names.slice(0, 20).join('、'))
  return { runs, dataset: names[0] || '' }
}

function compactTable(table) {
  return {
    dataset: table.dataset,
    metrics: table.metrics,
    rows: table.rows.map((row) => ({
      method: row.method,
      cells: Object.fromEntries(
        table.metrics.map((metric) => {
          const cell = row.cells[metric]
          return [metric, cell ? { n: cell.n, mean: cell.mean, sd: cell.sd } : null]
        }),
      ),
    })),
  }
}

function schemas(mode, { mentorNotes = true } = {}) {
  return TOOLS.filter((tool) => (mode === 'agent' || tool.risk !== 'write') &&
    (mentorNotes || !['mentor_notes', 'save_mentor_entry'].includes(tool.name))).map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }))
}

function toolOf(name) {
  return TOOLS.find((tool) => tool.name === name) || null
}

function parseArgs(raw) {
  if (!raw) return {}
  if (typeof raw === 'object') return raw
  try {
    const value = JSON.parse(String(raw))
    return value && typeof value === 'object' ? value : {}
  } catch {
    throw Error('工具参数不是有效 JSON')
  }
}

async function execute(name, rawArgs, ctx) {
  const tool = toolOf(name)
  if (!tool) throw Error('未知工具')
  if (tool.risk === 'write' && ctx.mode !== 'agent') throw Error('当前模式不能执行写入')
  if (ctx.mentorNotes === false && ['mentor_notes', 'save_mentor_entry'].includes(name))
    throw Error('请先开启科研导师或明确请求使用科研记录')
  let args = { ...parseArgs(rawArgs) }
  const currentScope = !args.taskId || args.taskId === ctx.taskId
  if (currentScope && ctx.taskId && args.taskId === '') args.taskId = ctx.taskId
  if (name === 'inspect_task' && !args.taskId && !args.title && ctx.taskId) args.taskId = ctx.taskId
  if (name === 'get_handoff') {
    if (ctx.taskId && args.taskId && args.taskId !== ctx.taskId)
      throw Error('不能读取当前已选任务之外的交接卡')
    if (!args.taskId && ctx.taskId) args.taskId = ctx.taskId
  }
  if (currentScope && ctx.dataset && !args.dataset &&
      ['summarize_results', 'check_results', 'compare_methods', 'mentor_review', 'save_report'].includes(name)) {
    args.dataset = ctx.dataset
  }
  const project = ctx.store.get(ctx.projectId)
  if (tool.risk === 'write') {
    const prepared = prepareWrite(tool, args, project, ctx.taskId)
    args = prepared.args
    if (!ctx.confirmed) return { pending: true, name, title: tool.title, ...prepared }
    if (ctx.guard && prepared.guard !== ctx.guard) throw Error('实验数据或任务目录已变化，请重新提出操作并确认')
  }
  const result = await run(tool.name, args, { ...ctx, project })
  return { pending: false, name, title: tool.title, args, result }
}

function prepareWrite(tool, args, project, currentTaskId) {
  const text = (value, limit, label) => {
    if (typeof value !== 'string' || !value.trim() || value.length > limit) throw Error(label + '无效或过长')
    return value.trim()
  }
  if (tool.name === 'create_task') {
    const title = text(args.title, 200, '任务标题')
    const taskPath = text(args.path, 2000, '实验路径')
    return { args: { title, path: taskPath }, preview: '登记实验任务「' + title + '」\n目录：' + taskPath,
      guard: JSON.stringify([title, taskPath]) }
  }
  if (tool.name === 'save_study') {
    const study = normalizeStudy({ ...args, taskId: args.taskId || currentTaskId })
    const task = findTask(project, { taskId: study.taskId })
    if (!task) throw Error('请先关联已有实验任务')
    const content = JSON.stringify(study, null, 2)
    if (content.length > 20000) throw Error('方案预览过长，请按任务或扫描参数拆分')
    return { args: study, guard: JSON.stringify([task.id, task.title, task.path, task.remote]),
      preview: '实验方案「' + study.title + '」\n关联：' + task.title + '\n共 ' + expandStudy(study).length + ' 次运行\n' + content }
  }
  if (tool.name === 'save_plan' || tool.name === 'save_mentor_entry') {
    const title = text(args.title, 200, '标题')
    const content = text(args.text, 10000, '正文')
    if (tool.name === 'save_plan') return { args: { title, text: content }, preview: '保存研究计划「' + title + '」\n' + content,
      guard: JSON.stringify([title, content]) }
    const taskId = args.taskId ?? currentTaskId ?? ''
    if (typeof taskId !== 'string' || (taskId && !findTask(project, { taskId }))) throw Error('找不到关联实验任务')
    if (!['decision', 'principle'].includes(args.kind)) throw Error('科研记录类型无效')
    const dataset = typeof args.dataset === 'string' ? args.dataset : ''
    const task = taskId ? findTask(project, { taskId }) : null
    return { args: { kind: args.kind, title, text: content, taskId, dataset },
      preview: '保存 AI 建议「' + title + '」\n范围：' + (task?.title || '全项目') + (dataset ? ' / ' + dataset : '') + '\n' + content,
      guard: JSON.stringify([taskId, task?.title || '', task?.path || '', dataset]) }
  }
  if (tool.name === 'save_report') {
    const task = findTask(project, { taskId: args.taskId || currentTaskId })
    if (!task) throw Error('请先指定实验任务')
    assertReportAllowed(project, task.id, currentTaskId)
    const scope = datasetOf(project, { ...args, taskId: task.id }, task.id)
    if (!scope.dataset) throw Error('这个任务还没有可写入的结果')
    const table = summarize(scope.runs, scope.dataset)
    const metric = metricOf(table, args.metric)
    const methods = table.rows.filter((row) => row.cells[metric]).map((row) => row.method)
    const baseline = methodOf(methods, args.baseline)
    return { args: { taskId: task.id, dataset: scope.dataset, metric, baseline },
      preview: '把分析报告写入「' + task.title + '」的 analysis 目录\n' + (task.mirror || task.path) +
        '\n数据集：' + scope.dataset + '，指标：' + metric + '，基线：' + baseline,
      guard: JSON.stringify([task.id, task.title, task.path, task.remote, task.mirror, fingerprint(table, project.directions || {})]) }
  }
  throw Error('未知写入操作')
}

function metricOf(table, requested) {
  if (!table?.metrics?.length) return ''
  if (requested && !table.metrics.includes(requested)) throw Error('找不到指定指标')
  return requested || table.metrics[0]
}

function methodOf(methods, requested) {
  if (requested && !methods.includes(requested)) throw Error('找不到指定方法')
  return requested || methods[0] || ''
}

function minimizeOf(project, metric) {
  const directions = project.directions || {}
  return Boolean(directions[metric] ?? lower(metric))
}

async function run(name, args, ctx) {
  const { project, store, projectId } = ctx
  if (name === 'research_brief') return briefFromStore(project, store.jobs(projectId))
  if (name === 'list_studies') {
    const taskId = args.taskId ?? ctx.taskId ?? ''
    if (taskId && !findTask(project, { taskId })) throw Error('找不到实验任务')
    const studies = (project.studies || []).filter((study) => !taskId || study.taskId === taskId)
    const jobs = store.jobs(projectId)
    return { count: studies.length, studies: studies.slice(0, 12).map((study) => {
      const progress = studyProgress(study, project, jobs)
      return { id: study.id, title: study.title, taskId: study.taskId, kind: study.kind,
        total: progress.total, counts: progress.counts, methods: study.variants.map((row) => row.method).slice(0, 30),
        datasets: study.datasets.map((row) => row.name) }
    }) }
  }
  if (name === 'get_handoff') {
    const studyId = typeof args.studyId === 'string' ? args.studyId.trim() : ''
    if (!studyId) throw Error('请明确指定实验方案编号')
    const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : ''
    if (ctx.taskId && taskId && taskId !== ctx.taskId)
      throw Error('不能读取当前已选任务之外的交接卡')
    if (!taskId) throw Error('请明确指定实验任务，或先在当前范围选择实验任务')
    const task = findTask(project, { taskId })
    if (!task) throw Error('找不到实验任务')
    const study = (project.studies || []).find((item) => item && item.id === studyId)
    if (!study) throw Error('找不到实验方案')
    if (study.taskId !== task.id) throw Error('实验方案与实验任务不匹配')
    const jobs = store.jobs(projectId)
    const handoff = core.buildHandoff(project, jobs, { taskId: task.id, studyId: study.id })
    if (!handoff || typeof handoff !== 'object') throw Error('交接卡生成失败')
    const blocked = (Array.isArray(handoff.blocked) ? handoff.blocked : [])
      .filter((item) => typeof item === 'string' && item.trim())
      .slice(0, 20)
      .map((item) => redact(item.trim()).slice(0, 300))
    const handoffBlocks = activeRulesFor(project, task.id, ['resume', 'handoff'])
      .filter((rule) => rule.kind === 'block' &&
        (rule.action === 'all' || rule.action === 'resume' || rule.action === 'handoff'))
    if (!blocked.length && handoffBlocks.length) {
      for (const rule of handoffBlocks.slice(0, 20))
        blocked.push(redact('续跑或交接受规则限制：' + rule.text).slice(0, 300))
    }
    const resumeBlocked = blocked.length > 0 || handoffBlocks.length > 0
    const canShare = handoff.canShare === true && !resumeBlocked
    const counts = {}
    if (handoff.counts && typeof handoff.counts === 'object') {
      for (const [key, value] of Object.entries(handoff.counts)) {
        if (/^[a-z]+$/.test(key) && Number.isFinite(value)) counts[key] = value
      }
    }
    const rows = (Array.isArray(handoff.rows) ? handoff.rows : []).slice(0, 200).map((row) => ({
      dataset: safeText(row?.dataset, 180),
      method: safeText(row?.method, 500),
      seed: safeText(String(row?.seed ?? ''), 64),
      status: safeText(row?.status, 40),
      resultId: safeText(row?.resultId, 100),
      jobId: safeText(row?.jobId, 100),
    }))
    const rawRules = Array.isArray(handoff.rules)
      ? handoff.rules : activeRulesFor(project, task.id, ['all', 'resume', 'handoff'])
    const rules = rawRules.map(publicRule).filter((rule) => rule &&
      (rule.taskId === '' || rule.taskId === task.id) &&
      (rule.action === 'all' || rule.action === 'resume' || rule.action === 'handoff'))
    let markdown = canShare && typeof handoff.markdown === 'string'
      ? redact(handoff.markdown).slice(0, 20000) : ''
    const privateValues = [
      task.path, task.mirror, typeof task.remote === 'string' ? task.remote : '',
      study.binding && study.binding.script, handoff.checkpoint && handoff.checkpoint.id,
      handoff.checkpoint && handoff.checkpoint.signature, handoff.signature,
    ].filter((value) => typeof value === 'string' && value.length >= 4)
    for (const value of new Set(privateValues)) markdown = markdown.split(value).join('')
    return {
      projectId: safeText(handoff.projectId || projectId, 100),
      taskId: task.id,
      studyId: study.id,
      taskTitle: safeText(handoff.taskTitle ?? task.title, 200),
      studyTitle: safeText(handoff.studyTitle ?? study.title, 200),
      remote: Boolean(handoff.remote ?? task.remote),
      counts,
      rows,
      rules,
      stale: Boolean(handoff.stale),
      blocked,
      canShare,
      markdown,
    }
  }
  if (name === 'project_overview') {
    return {
      name: project.name,
      tasks: (project.tasks || []).length,
      runs: (project.runs || []).length,
      papers: (project.papers || []).length,
      plans: (project.plans || []).length,
      jobs: store.jobs(projectId).length,
    }
  }
  if (name === 'list_tasks') return (project.tasks || []).map(publicTask)
  if (name === 'mentor_review') {
    const taskId = args.taskId ?? ctx.taskId ?? ''
    if (taskId && !findTask(project, { taskId })) throw Error('找不到实验任务')
    const review = researchEvidence(project, { taskId, dataset: args.dataset || '' })
    return { taskId, dataset: review.dataset, effectiveRuns: review.runIds.length,
      groupCount: review.groups.length, issueCount: review.issues.length, groups: review.groups.slice(0, 20),
      issues: review.issues.slice(0, 60), note: '本地检查不等同于因果归因或统计显著性验证。' }
  }
  if (name === 'mentor_notes') {
    const taskId = args.taskId ?? ctx.taskId ?? ''
    if (taskId && !findTask(project, { taskId })) throw Error('找不到实验任务')
    return mentorState(project).entries.filter((entry) => entry.kind !== 'review' &&
      (!taskId || !entry.taskId || entry.taskId === taskId)).slice(0, 12)
      .map(({ kind, owner, title, text, at, taskId, dataset }) => ({ kind, owner, title, text: text.slice(0, 1200), at, taskId, dataset }))
  }
  if (name === 'inspect_task') {
    const task = findTask(project, args)
    if (!task) throw Error('找不到实验任务')
    const runs = (project.runs || []).filter((run) => run.taskId === task.id)
    return { ...publicTask(task), runs: runs.length, datasets: [...new Set(runs.map((run) => run.dataset))] }
  }
  if (name === 'summarize_results' || name === 'check_results') {
    const scope = datasetOf(project, args, ctx.taskId)
    if (!scope.dataset) return { dataset: '', notes: ['还没有可分析的实验记录。'], rows: [] }
    const table = summarize(scope.runs.filter((run) => !run.excluded), scope.dataset)
    if (name === 'check_results') return { dataset: scope.dataset, notes: checks(table, project.directions || {}) }
    return compactTable(table)
  }
  if (name === 'compare_methods') {
    const scope = datasetOf(project, args, ctx.taskId)
    if (!scope.dataset) return { dataset: '', note: '还没有可分析的实验记录。' }
    const table = summarize(scope.runs.filter((run) => !run.excluded), scope.dataset)
    const metric = metricOf(table, args.metric)
    if (!metric) return { dataset: table.dataset, note: '没有数值指标。' }
    const methods = table.rows.filter((row) => row.cells[metric]).map((row) => row.method)
    const baseline = methodOf(methods, args.baseline)
    const variant = args.variant ? methodOf(methods, args.variant) : methods.find((method) => method !== baseline)
    if (!baseline || !variant || baseline === variant) {
      return { dataset: table.dataset, metric, note: '至少需要两种方法才能配对比较。' }
    }
    const base = table.rows.find((row) => row.method === baseline)
    const other = table.rows.find((row) => row.method === variant)
    const compared = compareSeeds(other.cells[metric].records, base.cells[metric].records, metric, minimizeOf(project, metric))
    return {
      dataset: table.dataset,
      metric,
      baseline,
      variant,
      minimize: minimizeOf(project, metric),
      ...compared,
      note: '只配对同一任务、数据集和种子。p 值是未校正的双侧精确符号检验。',
    }
  }
  if (name === 'list_jobs') {
    return store.jobs(projectId).slice(0, 40).map((job) => ({
      id: job.id,
      method: job.method,
      dataset: job.dataset,
      seed: job.seed,
      status: job.status,
      taskId: job.taskId || '',
      error: job.error || '',
    }))
  }
  if (name === 'list_plans') {
    return (project.plans || []).map((plan) => ({ id: plan.id, title: plan.title, status: plan.status || '' }))
  }
  if (name === 'list_papers') {
    return (project.papers || []).slice(0, 40).map((paper) => ({
      id: paper.id,
      title: paper.title,
      year: paper.year || '',
    }))
  }
  if (name === 'open_page') {
    const page = String(args.page || '')
    if (!PAGES[page]) throw Error('不能打开这个页面')
    const task = args.taskId ? findTask(project, { taskId: args.taskId }) : null
    if (args.taskId && !task) throw Error('找不到实验任务')
    if (typeof ctx.navigate === 'function') ctx.navigate({ page, taskId: task ? task.id : '' })
    return { opened: page, title: PAGES[page], taskId: task ? task.id : '' }
  }
  if (name === 'create_task') {
    const title = String(args.title || '').trim()
    const taskPath = String(args.path || '').trim()
    if (!title || !taskPath) throw Error('新建任务需要标题和已有目录')
    if (!path.isAbsolute(taskPath) || !fs.existsSync(taskPath) || !fs.statSync(taskPath).isDirectory())
      throw Error('目录不存在')
    const tasks = [...(project.tasks || [])]
    if (tasks.some((task) => task.path === taskPath && !task.remote)) throw Error('这个目录已经是实验任务')
    const task = { id: randomUUID(), title, path: taskPath, remote: false, syncMinutes: 0, syncError: '' }
    store.change(projectId, { field: 'tasks', value: [...tasks, task] })
    return publicTask(task)
  }
  if (name === 'save_plan') {
    const title = String(args.title || '').trim()
    const text = String(args.text || '').trim()
    if (!title || !text) throw Error('研究计划需要标题和内容')
    const plan = record({ title, text, status: '草稿' })
    store.change(projectId, { field: 'plans', value: [...(project.plans || []), plan] })
    return { id: plan.id, title: plan.title }
  }
  if (name === 'save_mentor_entry') {
    const next = store.change(projectId, { field: 'mentor', value: { ...args, op: 'add', owner: 'assistant' } })
    const entry = mentorState(next).entries[0]
    return { id: entry.id, title: entry.title, taskId: entry.taskId, kind: entry.kind }
  }
  if (name === 'save_study') {
    const next = store.change(projectId, { field: 'study', value: { op: 'add', study: args } })
    const study = next.studies[0]
    return { id: study.id, taskId: study.taskId, title: study.title, total: expandStudy(study).length }
  }
  if (name === 'save_report') {
    const task = findTask(project, { taskId: args.taskId || ctx.taskId })
    if (!task) throw Error('请先指定实验任务')
    assertReportAllowed(project, task.id, ctx.taskId)
    const scope = datasetOf(project, args, task.id)
    if (!scope.dataset) throw Error('这个任务还没有可写入的结果')
    const table = summarize(scope.runs.filter((run) => !run.excluded), scope.dataset)
    const metric = metricOf(table, args.metric)
    const methods = metric ? table.rows.filter((row) => row.cells[metric]).map((row) => row.method) : []
    const baseline = methodOf(methods, args.baseline)
    const text = analysisReport({
      table,
      directions: project.directions || {},
      task,
      ablationRows: baseline && metric ? ablation(table, metric, baseline, minimizeOf(project, metric)) : [],
    })
    const flow = require('../flow.cjs')
    const file = await flow.saveReport(task, text)
    return { path: file, dataset: table.dataset, taskId: task.id }
  }
  throw Error('未知工具')
}

function enrichContext(project, text, context, taskId, dataset = '') {
  const parts = []
  if (taskId || dataset) {
    if (taskId && !findTask(project, { taskId })) throw Error('找不到实验任务')
    if (dataset) datasetOf(project, { dataset }, taskId)
    parts.push('当前范围 ' + JSON.stringify({ taskId, dataset }))
  }
  const source = String(text || '')
  if (/@当前实验|@当前任务/.test(source)) {
    const task = (project.tasks || []).find((item) => item.id === taskId)
    parts.push(task ? '引用任务：' + JSON.stringify(publicTask(task)) : '引用任务：当前未选择具体实验任务')
  }
  if (/@实验结果/.test(source)) {
    const scope = datasetOf(project, { dataset }, taskId)
    if (!scope.dataset) parts.push('引用结果：还没有可分析的实验记录。')
    else {
      const table = summarize(scope.runs.filter((run) => !run.excluded), scope.dataset)
      parts.push('引用结果：' + JSON.stringify(compactTable(table)))
    }
  }
  for (const task of project.tasks || []) {
    if (task.title && source.includes('@' + task.title)) parts.push('引用任务：' + JSON.stringify(publicTask(task)))
  }
  parts.push(String(context || '').trim())
  const full = parts.filter(Boolean).join('\n\n')
  return full.length <= 8000 ? full : full.slice(0, 7950) + '\n[摘要已截断，请按任务和数据集调用工具核对原始结果]'
}

module.exports = { TOOLS, PAGES, schemas, execute, enrichContext, toolOf, scopeRules, activeRulesFor }
