'use strict'

const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { summarize, checks, scopedRuns, activeRuns, lower } = require('../domain.mjs')
const { ablation, analysisReport, compareSeeds } = require('../comparison.mjs')
const { briefFromStore } = require('../brief.mjs')
const { record } = require('../store.cjs')

const PAGES = {
  home: '工作台',
  library: '文献库',
  plans: '研究计划',
  tasks: '实验任务',
  files: '文件与终端',
  experiments: '实验中心',
  results: '结果分析',
  plot: '科研绘图',
  table: '三线表速绘',
  writing: '论文工作室',
}

const TOOLS = [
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
  const runs = scopedRuns(activeRuns(project.runs || []), args.taskId || taskId || '')
  const names = [...new Set(runs.map((run) => run.dataset))]
  if (args.dataset && names.includes(args.dataset)) return { runs, dataset: args.dataset }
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

function schemas(mode) {
  return TOOLS.filter((tool) => mode === 'agent' || tool.risk !== 'write').map((tool) => ({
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
  const args = parseArgs(rawArgs)
  const project = ctx.store.get(ctx.projectId)
  if (tool.risk === 'write' && !ctx.confirmed) {
    return {
      pending: true,
      name,
      title: tool.title,
      args,
      preview: previewWrite(tool, args, project),
    }
  }
  const result = await run(tool.name, args, { ...ctx, project })
  return { pending: false, name, title: tool.title, args, result }
}

function previewWrite(tool, args, project) {
  if (tool.name === 'create_task') return '新建实验任务「' + String(args.title || '') + '」，目录 ' + String(args.path || '')
  if (tool.name === 'save_plan') return '保存研究计划「' + String(args.title || '') + '」'
  if (tool.name === 'save_report') {
    const task = findTask(project || { tasks: [] }, { taskId: args.taskId })
    return '把分析报告写入「' + (task?.title || '当前任务') + '」的 analysis 目录，不覆盖已有文件'
  }
  return tool.title
}

function metricOf(table, requested) {
  if (!table?.metrics?.length) return ''
  return table.metrics.includes(requested) ? requested : table.metrics[0]
}

function minimizeOf(project, metric) {
  const directions = project.directions || {}
  return Boolean(directions[metric] ?? lower(metric))
}

async function run(name, args, ctx) {
  const { project, store, projectId } = ctx
  if (name === 'research_brief') return briefFromStore(project, store.jobs(projectId))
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
    const baseline = methods.includes(args.baseline) ? args.baseline : methods[0]
    const variant = methods.includes(args.variant) ? args.variant : methods.find((method) => method !== baseline)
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
  if (name === 'save_report') {
    const task = findTask(project, { taskId: args.taskId || ctx.taskId })
    if (!task) throw Error('请先指定实验任务')
    const scope = datasetOf(project, args, task.id)
    if (!scope.dataset) throw Error('这个任务还没有可写入的结果')
    const table = summarize(scope.runs.filter((run) => !run.excluded), scope.dataset)
    const metric = metricOf(table, args.metric)
    const methods = metric ? table.rows.filter((row) => row.cells[metric]).map((row) => row.method) : []
    const baseline = methods.includes(args.baseline) ? args.baseline : methods[0] || ''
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

function enrichContext(project, text, context, taskId) {
  const parts = [String(context || '').trim()]
  const source = String(text || '')
  if (/@当前实验|@当前任务/.test(source)) {
    const task = (project.tasks || []).find((item) => item.id === taskId)
    parts.push(task ? '引用任务：' + JSON.stringify(publicTask(task)) : '引用任务：当前未选择具体实验任务')
  }
  if (/@实验结果/.test(source)) {
    const scope = datasetOf(project, {}, taskId)
    if (!scope.dataset) parts.push('引用结果：还没有可分析的实验记录。')
    else {
      const table = summarize(scope.runs.filter((run) => !run.excluded), scope.dataset)
      parts.push('引用结果：' + JSON.stringify(compactTable(table)))
    }
  }
  for (const task of project.tasks || []) {
    if (task.title && source.includes('@' + task.title)) parts.push('引用任务：' + JSON.stringify(publicTask(task)))
  }
  return parts.filter(Boolean).join('\n\n').slice(0, 8000)
}

module.exports = { TOOLS, PAGES, schemas, execute, enrichContext, toolOf }
