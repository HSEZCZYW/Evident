#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { ReadOnlyStore, defaultDbPath } = require('../desktop/read-only-store.cjs')
const pkg = require('../package.json')

class CliError extends Error {
  constructor(code, message, details, exitCode = 1) {
    super(message)
    this.code = code
    this.details = details
    this.exitCode = exitCode
  }
}

let modulesPromise
function modules() {
  if (!modulesPromise) {
    const load = (name) => import(pathToFileURL(path.join(__dirname, '..', 'desktop', name)).href)
    modulesPromise = Promise.all([load('domain.mjs'), load('brief.mjs'), load('mentor.mjs'), load('comparison.mjs'), load('study.mjs')])
      .then(([domain, brief, mentor, comparison, study]) => ({ domain, brief, mentor, comparison, study }))
  }
  return modulesPromise
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function sortedUnique(values) {
  return [...new Set(values)].sort((a, b) => String(a).localeCompare(String(b)))
}

function parseArgs(args, options = {}, maxPositionals = 1) {
  const positionals = []
  const values = Object.create(null)
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const equal = arg.indexOf('=')
    const name = equal === -1 ? arg.slice(2) : arg.slice(2, equal)
    let value = equal === -1 ? undefined : arg.slice(equal + 1)
    const kind = Object.hasOwn(options, name) && options[name]
    if (!kind) throw new CliError('USAGE', '未知选项：--' + name, null, 2)
    if (kind === 'boolean') {
      if (value !== undefined) throw new CliError('USAGE', '选项 --' + name + ' 不接受值', null, 2)
      values[name] = true
    } else {
      if (value === undefined) {
        value = args[++i]
        if (value === undefined || value.startsWith('--')) throw new CliError('USAGE', '选项 --' + name + ' 缺少值', null, 2)
      }
      values[name] = value
    }
  }
  if (positionals.length > maxPositionals) {
    throw new CliError('USAGE', '参数过多：' + positionals.slice(maxPositionals).join(' '), null, 2)
  }
  return { positionals, values }
}

function requireOption(opts, name) {
  if (opts[name] === undefined || opts[name] === '') throw new CliError('USAGE', '缺少必需选项 --' + name, null, 2)
  return opts[name]
}

function resolveProject(store, query) {
  const rows = store.list()
  if (!rows.length) throw new CliError('NO_PROJECTS', 'Evident 中还没有项目。', { db: store.path })
  if (query === undefined) {
    const current = store.pref('current')
    if (current && rows.some((row) => row.id === current)) return store.get(current)
    return store.get(rows[0].id)
  }
  let row = rows.find((item) => item.id === query)
  if (!row) {
    const lowerQuery = query.toLowerCase()
    const named = rows.filter((item) => String(item.name).toLowerCase() === lowerQuery)
    if (named.length === 1) row = named[0]
    else if (named.length > 1) {
      throw new CliError('PROJECT_AMBIGUOUS', '存在多个同名项目，请改用项目 ID。', { matches: named.map((x) => ({ id: x.id, name: x.name })) })
    }
  }
  if (!row) {
    const matches = rows.filter((item) => item.id.toLowerCase().startsWith(query.toLowerCase()))
    if (matches.length === 1) row = matches[0]
    else if (matches.length > 1) {
      throw new CliError('PROJECT_AMBIGUOUS', '项目 ID 前缀不唯一，请提供更长的 ID。', { matches: matches.map((x) => ({ id: x.id, name: x.name })) })
    }
  }
  if (!row) {
    throw new CliError('PROJECT_NOT_FOUND', '找不到项目：' + query, { available: rows.map((x) => ({ id: x.id, name: x.name })) })
  }
  return store.get(row.id)
}

function projectRef(project) {
  return { id: project.id, name: project.name }
}

function scopeFor(project, taskId) {
  const active = modulesPromiseValue.domain.activeRuns(asArray(project.runs))
  if (!taskId) return { active, scoped: active, task: null }
  const task = asArray(project.tasks).find((item) => item.id === taskId)
  if (!task) {
    throw new CliError('UNKNOWN_TASK', '找不到任务：' + taskId, {
      available: asArray(project.tasks).map((x) => ({ id: x.id, title: x.title })),
    })
  }
  return { active, scoped: modulesPromiseValue.domain.scopedRuns(active, taskId), task }
}

// Set once the command has awaited modules(); keeps helper signatures small.
let modulesPromiseValue

function directionOf(project, metric, override) {
  if (override !== undefined) {
    if (!['higher', 'lower'].includes(override)) {
      throw new CliError('USAGE', '--direction 只能是 higher 或 lower', null, 2)
    }
    return override === 'lower'
  }
  return Boolean((project.directions || {})[metric] ?? modulesPromiseValue.domain.lower(metric))
}

function directionName(minimize) {
  return minimize ? 'lower' : 'higher'
}

function datasetTable(scope, dataset) {
  const table = modulesPromiseValue.domain.summarize(scope, dataset)
  const available = sortedUnique(scope.map((run) => run.dataset))
  if (!available.includes(dataset)) {
    throw new CliError('UNKNOWN_DATASET', '找不到数据集：' + dataset, { available })
  }
  return table
}

function serializedCell(cell) {
  if (!cell) return null
  return { n: cell.n, mean: cell.mean, sd: cell.sd, runIds: cell.records.map((record) => record.id) }
}

function serializedSummary(table, project, metricFilter) {
  const { checks, lower } = modulesPromiseValue.domain
  const metrics = metricFilter ? table.metrics.filter((m) => m === metricFilter) : table.metrics
  const recordRows = table.rows.map((row) => ({
    method: row.method,
    cells: Object.fromEntries(metrics.map((m) => [m, row.cells[m] || null])),
  }))
  const trimmed = { ...table, metrics, rows: recordRows }
  return {
    dataset: table.dataset,
    metrics,
    directions: Object.fromEntries(metrics.map((m) => [m, directionName(Boolean((project.directions || {})[m] ?? lower(m)))])),
    rows: table.rows.map((row) => ({
      method: row.method,
      cells: Object.fromEntries(metrics.map((m) => [m, serializedCell(row.cells[m])])),
    })),
    checks: checks(trimmed, project.directions || {}),
  }
}

function fmtCell(cell) {
  if (!cell) return '—'
  return cell.mean.toFixed(4) + (cell.sd === null || cell.sd === undefined ? '' : ' ± ' + cell.sd.toFixed(4)) + ' (n=' + cell.n + ')'
}

function tableText(summary) {
  const lines = ['数据集 ' + summary.dataset + '（方向：' + summary.metrics.map((m) => m + '=' + summary.directions[m]).join('，') + '）', '']
  lines.push('| 方法 | ' + summary.metrics.join(' | ') + ' |')
  lines.push('| --- | ' + summary.metrics.map(() => '---').join(' | ') + ' |')
  for (const row of summary.rows) lines.push('| ' + row.method + ' | ' + summary.metrics.map((m) => fmtCell(row.cells[m])).join(' | ') + ' |')
  if (summary.checks.length) {
    lines.push('', '检查提示：')
    for (const note of summary.checks) lines.push('- ' + note)
  }
  return lines.join('\n')
}

function errorFromMissing(error) {
  if (error && error.code === 'DB_NOT_FOUND') return new CliError('DB_NOT_FOUND', error.message)
  return error
}

const COMMANDS = []

COMMANDS.push({
  name: 'capabilities',
  usage: 'evident capabilities [--json]',
  summary: '列出命令、参数和是否需要显式执行。',
  options: {},
  maxPositionals: 0,
  run({ args }) {
    parseArgs(args, {}, 0)
    const commands = COMMANDS.map(({ name, usage, summary, mutates }) => ({
      name, usage, summary, mutates: mutates === true, requiresApply: mutates === true,
    }))
    return {
      data: { name: 'evident', version: pkg.version, access: 'read-write', defaultAccess: 'read-only', commandCount: commands.length, commands },
      text: ['Evident 命令行 ' + pkg.version + '（共 ' + commands.length + ' 个命令，写入或执行需 --apply）', '', ...commands.map((c) => c.usage + '\n  ' + c.summary)].join('\n'),
    }
  },
})

COMMANDS.push({
  name: 'project list',
  usage: 'evident project list [--json]',
  summary: '列出所有项目及其规模，不切换当前项目。',
  options: {},
  maxPositionals: 0,
  run({ store, args }) {
    parseArgs(args, {}, 0)
    const current = store.pref('current') || ''
    const projects = store.list().map((row) => ({
      id: row.id,
      name: row.name,
      updated: row.updated,
      runs: row.runs ?? 0,
      papers: row.papers ?? 0,
      example: Boolean(row.example),
      current: row.id === current,
    }))
    const lines = projects.length
      ? ['当前 | 项目 | ID | 记录 | 文献 | 更新时间', '--- | --- | --- | ---: | ---: | ---', ...projects.map((p) => [p.current ? '*' : '', p.name, p.id, p.runs, p.papers, p.updated || ''].join(' | '))]
      : ['还没有项目。']
    return { data: { currentId: current || null, projects }, text: lines.join('\n') }
  },
})

COMMANDS.push({
  name: 'project show',
  usage: 'evident project show [项目名或ID] [--json]',
  summary: '显示一个项目的只读概览；省略项目时使用当前项目。',
  options: {},
  maxPositionals: 1,
  run({ store, args }) {
    const { positionals } = parseArgs(args, {}, 1)
    const project = resolveProject(store, positionals[0])
    const jobs = store.jobs(project.id)
    const { activeRuns } = modulesPromiseValue.domain
    const { mentorState } = modulesPromiseValue.mentor
    const runs = asArray(project.runs)
    const active = activeRuns(runs)
    const plans = asArray(project.plans)
    const mentor = mentorState(project)
    const data = {
      id: project.id,
      name: project.name,
      updated: project.updated || '',
      created: project.at || '',
      example: Boolean(project.example),
      counts: {
        runs: runs.length,
        activeRuns: active.length,
        excludedRuns: runs.length - active.length,
        plans: plans.length,
        openPlans: plans.filter((plan) => !plan.done).length,
        papers: asArray(project.papers).length,
        tasks: asArray(project.tasks).length,
        studies: asArray(project.studies).length,
        mentorEntries: mentor.entries.length,
        snapshots: asArray(project.snapshots).length,
        claims: asArray(project.claims).length,
        journals: asArray(project.journals).length,
        jobs: jobs.length,
        manuscriptChars: String(project.manuscript || '').length,
      },
      datasets: sortedUnique(active.map((run) => run.dataset)),
      methods: sortedUnique(active.map((run) => run.method)),
      metrics: sortedUnique(active.flatMap((run) => Object.keys(run.metrics || {}))),
      directions: project.directions || {},
      tasks: asArray(project.tasks).map(({ id, title, path: taskPath, remote }) => ({ id, title, path: taskPath, remote: remote || '' })),
      studies: asArray(project.studies).map(({ id, title, kind }) => ({ id, title, kind })),
    }
    const counts = Object.entries(data.counts).map(([key, value]) => key + '=' + value).join(' · ')
    const lines = [
      data.name + (data.example ? '（示例项目）' : ''),
      'ID: ' + data.id,
      '更新时间: ' + data.updated,
      '计数: ' + counts,
      '数据集: ' + (data.datasets.join('、') || '—'),
      '方法: ' + (data.methods.join('、') || '—'),
      '指标: ' + (data.metrics.join('、') || '—'),
    ]
    if (data.tasks.length) lines.push('任务:', ...data.tasks.map((task) => '- ' + task.title + ' [' + task.id + '] ' + task.path))
    if (data.studies.length) lines.push('实验方案:', ...data.studies.map((study) => '- ' + study.title + ' [' + study.id + '] ' + study.kind))
    return { data, text: lines.join('\n') }
  },
})

COMMANDS.push({
  name: 'brief',
  usage: 'evident brief [项目名或ID] [--json]',
  summary: '生成工作台的“今日研究”摘要与可复制的 Markdown 结论。',
  options: {},
  maxPositionals: 1,
  run({ store, args }) {
    const { positionals } = parseArgs(args, {}, 1)
    const project = resolveProject(store, positionals[0])
    const data = modulesPromiseValue.brief.briefFromStore(project, store.jobs(project.id))
    return { data: { projectId: project.id, projectName: project.name, ...data }, text: data.markdown }
  },
})

COMMANDS.push({
  name: 'results summary',
  usage: 'evident results summary [项目名或ID] [--task ID] [--dataset 名称] [--metric 名称] [--json]',
  summary: '按数据集汇总有效记录的均值、样本标准差、n 和检查提示。',
  options: { task: 'value', dataset: 'value', metric: 'value' },
  maxPositionals: 1,
  run({ store, args }) {
    const { positionals, values } = parseArgs(args, this.options, 1)
    const project = resolveProject(store, positionals[0])
    const taskId = values.task || ''
    const { scoped } = scopeFor(project, taskId)
    const { summarize } = modulesPromiseValue.domain
    let datasets = sortedUnique(scoped.map((run) => run.dataset))
    if (values.dataset !== undefined) {
      if (!datasets.includes(values.dataset)) throw new CliError('UNKNOWN_DATASET', '找不到数据集：' + values.dataset, { available: datasets })
      datasets = [values.dataset]
    }
    const allMetrics = sortedUnique(scoped.flatMap((run) => Object.keys(run.metrics || {})))
    if (values.metric !== undefined && !allMetrics.includes(values.metric)) {
      throw new CliError('UNKNOWN_METRIC', '找不到指标：' + values.metric, { available: allMetrics })
    }
    const summaries = []
    for (const dataset of datasets) {
      const table = summarize(scoped, dataset)
      if (values.metric !== undefined && !table.metrics.includes(values.metric)) continue
      summaries.push(serializedSummary(table, project, values.metric))
    }
    if (!summaries.length) throw new CliError('NO_DATA', '当前范围内没有可汇总的实验记录。')
    const data = { projectId: project.id, projectName: project.name, taskId, scope: taskId ? 'task' : 'all', datasets: summaries }
    return { data, text: summaries.map(tableText).join('\n\n') }
  },
})

function comparisonInputs(project, values, needMethods) {
  const taskId = values.task || ''
  const { scoped } = scopeFor(project, taskId)
  const dataset = requireOption(values, 'dataset')
  const metric = requireOption(values, 'metric')
  const table = datasetTable(scoped, dataset)
  if (!table.metrics.includes(metric)) {
    throw new CliError('UNKNOWN_METRIC', '数据集 ' + dataset + ' 中没有指标：' + metric, { available: table.metrics })
  }
  const methods = table.rows.filter((row) => row.cells[metric]).map((row) => row.method)
  for (const name of needMethods) {
    const method = requireOption(values, name)
    if (!methods.includes(method)) throw new CliError('UNKNOWN_METHOD', '找不到有效方法：' + method, { available: methods })
  }
  return { taskId, dataset, metric, table, methods, minimize: directionOf(project, metric, values.direction) }
}

COMMANDS.push({
  name: 'results compare',
  usage: 'evident results compare [项目名或ID] --dataset D --metric M --method-a A --method-b B [--task ID] [--direction higher|lower] [--json]',
  summary: '对两种方法做共同种子配对比较，报告胜/平/负、平均差和双侧符号检验 p 值。',
  options: { task: 'value', dataset: 'value', metric: 'value', 'method-a': 'value', 'method-b': 'value', direction: 'value' },
  maxPositionals: 1,
  run({ store, args }) {
    const { positionals, values } = parseArgs(args, this.options, 1)
    const project = resolveProject(store, positionals[0])
    const { taskId, dataset, metric, table, minimize } = comparisonInputs(project, values, ['method-a', 'method-b'])
    const methodA = values['method-a']
    const methodB = values['method-b']
    if (methodA === methodB) throw new CliError('USAGE', '--method-a 和 --method-b 必须是两种不同方法', null, 2)
    const rowA = table.rows.find((row) => row.method === methodA)
    const rowB = table.rows.find((row) => row.method === methodB)
    const cellA = rowA.cells[metric]
    const cellB = rowB.cells[metric]
    const comparison = modulesPromiseValue.comparison.compareSeeds(cellA.records, cellB.records, metric, minimize)
    const data = {
      projectId: project.id,
      projectName: project.name,
      taskId,
      dataset,
      metric,
      direction: directionName(minimize),
      methodA: { name: methodA, n: cellA.n, mean: cellA.mean, sd: cellA.sd },
      methodB: { name: methodB, n: cellB.n, mean: cellB.mean, sd: cellB.sd },
      comparison,
      note: '配对按同任务、同数据集、同种子；差值 = A − B；p 为双侧精确符号检验（剔除平局），未做多重比较校正。',
    }
    const lines = [
      dataset + ' / ' + metric + ' · ' + (minimize ? '越低越好' : '越高越好'),
      methodA + ': ' + fmtCell(cellA),
      methodB + ': ' + fmtCell(cellB),
      'A − B 配对平均差: ' + (comparison.difference === null ? '—' : comparison.difference.toFixed(5)) + ' · 配对数: ' + comparison.count,
      'A 胜/平/负: ' + comparison.wins + '/' + comparison.ties + '/' + comparison.losses,
      '双侧符号检验 p: ' + (comparison.p === null ? '—' : comparison.p < 1e-8 ? '< 1e-8' : Number(comparison.p.toPrecision(5))),
      '',
      data.note,
    ]
    return { data, text: lines.join('\n') }
  },
})

COMMANDS.push({
  name: 'results ablation',
  usage: 'evident results ablation [项目名或ID] --dataset D --metric M --baseline 方法 [--task ID] [--direction higher|lower] [--json]',
  summary: '比较其余方法与指定基线的全记录均值差和共同种子配对差。',
  options: { task: 'value', dataset: 'value', metric: 'value', baseline: 'value', direction: 'value' },
  maxPositionals: 1,
  run({ store, args }) {
    const { positionals, values } = parseArgs(args, this.options, 1)
    const project = resolveProject(store, positionals[0])
    const { taskId, dataset, metric, table, minimize } = comparisonInputs(project, values, ['baseline'])
    const baseline = values.baseline
    const rows = modulesPromiseValue.comparison.ablation(table, metric, baseline, minimize)
    if (!rows.length) throw new CliError('NO_DATA', '基线与另一种方法没有可比较的有效记录。')
    const data = { projectId: project.id, projectName: project.name, taskId, dataset, metric, direction: directionName(minimize), baseline, rows }
    const lines = [
      dataset + ' / ' + metric + ' · 基线 ' + baseline + ' · ' + (minimize ? '越低越好' : '越高越好'),
      '| 方法 | 全记录均值差 | 配对平均差 | 配对数 | 胜/平/负 | p |',
      '| --- | ---: | ---: | ---: | --- | ---: |',
      ...rows.map((row) => '| ' + row.method + ' | ' + row.delta.toFixed(5) + ' | ' + (row.difference === null ? '—' : row.difference.toFixed(5)) + ' | ' + row.count + ' | ' + row.wins + '/' + row.ties + '/' + row.losses + ' | ' + (row.p === null ? '—' : row.p.toPrecision(5)) + ' |'),
      '',
      '全记录均值差 = 方法均值 − 基线均值；配对差不跨任务，p 未做多重比较校正。',
    ]
    return { data, text: lines.join('\n') }
  },
})

COMMANDS.push({
  name: 'results report',
  usage: 'evident results report [项目名或ID] --dataset D [--task ID] [--metric M] [--baseline 方法] [--json]',
  summary: '生成 Markdown 分析报告；可选附带某个指标相对基线的消融比较。',
  options: { task: 'value', dataset: 'value', metric: 'value', baseline: 'value', direction: 'value' },
  maxPositionals: 1,
  run({ store, args }) {
    const { positionals, values } = parseArgs(args, this.options, 1)
    const project = resolveProject(store, positionals[0])
    const taskId = values.task || ''
    const { scoped, task } = scopeFor(project, taskId)
    const dataset = requireOption(values, 'dataset')
    const table = datasetTable(scoped, dataset)
    const metric = values.metric || table.metrics[0]
    if (!metric || !table.metrics.includes(metric)) {
      throw new CliError('UNKNOWN_METRIC', '找不到指标：' + metric, { available: table.metrics })
    }
    const minimize = directionOf(project, metric, values.direction)
    let ablationRows = []
    if (values.baseline !== undefined) {
      const methods = table.rows.filter((row) => row.cells[metric]).map((row) => row.method)
      if (!methods.includes(values.baseline)) throw new CliError('UNKNOWN_METHOD', '找不到有效方法：' + values.baseline, { available: methods })
      ablationRows = modulesPromiseValue.comparison.ablation(table, metric, values.baseline, minimize)
    }
    const markdown = modulesPromiseValue.comparison.analysisReport({
      table,
      directions: { ...(project.directions || {}), [metric]: minimize },
      task: task || undefined,
      source: task ? task.path : '',
      ablationRows,
    })
    const data = { projectId: project.id, projectName: project.name, taskId, dataset, metric, baseline: values.baseline || null, format: 'markdown', markdown }
    return { data, text: markdown }
  },
})

COMMANDS.push({
  name: 'results export',
  usage: 'evident results export [项目名或ID] [--task ID] [--json]',
  summary: '把当前范围内的全部有效运行记录导出为 CSV 文本（只写到标准输出）。',
  options: { task: 'value' },
  maxPositionals: 1,
  run({ store, args }) {
    const { positionals, values } = parseArgs(args, this.options, 1)
    const project = resolveProject(store, positionals[0])
    const taskId = values.task || ''
    const { scoped } = scopeFor(project, taskId)
    const text = modulesPromiseValue.domain.exportRuns(scoped)
    return { data: { projectId: project.id, projectName: project.name, taskId, rowCount: scoped.length, format: 'csv', csv: text }, text }
  },
})

COMMANDS.push({
  name: 'evidence review',
  aliases: ['evidence'],
  usage: 'evident evidence review [项目名或ID] [--task ID] [--dataset 名称] [--json]',
  summary: '运行本地证据复核：有效记录、缺失指标、重复运行、种子覆盖、配置差异和论文关联变化。',
  options: { task: 'value', dataset: 'value' },
  maxPositionals: 1,
  run({ store, args }) {
    const { positionals, values } = parseArgs(args, this.options, 1)
    const project = resolveProject(store, positionals[0])
    const taskId = values.task || ''
    const dataset = values.dataset || ''
    if (taskId) scopeFor(project, taskId)
    const review = modulesPromiseValue.mentor.researchEvidence(project, { taskId, dataset })
    const summary = modulesPromiseValue.mentor.reviewText(review)
    return { data: { projectId: project.id, projectName: project.name, taskId, dataset, summary, review }, text: summary }
  },
})

COMMANDS.push({
  name: 'mentor list',
  usage: 'evident mentor list [项目名或ID] [--json]',
  summary: '列出科研导师模式、已保存的复核、研究决策和科研原则。',
  options: {},
  maxPositionals: 1,
  run({ store, args }) {
    const { positionals } = parseArgs(args, {}, 1)
    const project = resolveProject(store, positionals[0])
    const state = modulesPromiseValue.mentor.mentorState(project)
    const data = { projectId: project.id, projectName: project.name, mode: state.mode, modeLabel: modulesPromiseValue.mentor.MENTOR_MODES[state.mode] || state.mode, entries: state.entries }
    const lines = ['导师模式: ' + data.modeLabel + ' · 记录数: ' + data.entries.length]
    for (const entry of data.entries) {
      lines.push('- [' + (modulesPromiseValue.mentor.MENTOR_KINDS[entry.kind] || entry.kind) + '] ' + entry.title + ' · ' + entry.at + (entry.taskId ? ' · 任务 ' + entry.taskId : '') + (entry.dataset ? ' · 数据集 ' + entry.dataset : ''))
    }
    return { data, text: lines.join('\n') }
  },
})

COMMANDS.push({
  name: 'mentor export',
  usage: 'evident mentor export [项目名或ID] [--json]',
  summary: '把科研导师记录导出为 Markdown 文本。',
  options: {},
  maxPositionals: 1,
  run({ store, args }) {
    const { positionals } = parseArgs(args, {}, 1)
    const project = resolveProject(store, positionals[0])
    const state = modulesPromiseValue.mentor.mentorState(project)
    const markdown = modulesPromiseValue.mentor.mentorMarkdown(project, state.entries)
    return { data: { projectId: project.id, projectName: project.name, markdown }, text: markdown }
  },
})

COMMANDS.push({
  name: 'study list',
  usage: 'evident study list [项目名或ID] [--json]',
  summary: '列出实验方案及其待提交、排队、运行、完成、失败等只读进度。',
  options: {},
  maxPositionals: 1,
  run({ store, args }) {
    const { positionals } = parseArgs(args, {}, 1)
    const project = resolveProject(store, positionals[0])
    const jobs = store.jobs(project.id)
    const studies = asArray(project.studies).map((study) => {
      const progress = modulesPromiseValue.study.studyProgress(study, project, jobs)
      return {
        id: study.id,
        title: study.title,
        kind: study.kind,
        kindLabel: modulesPromiseValue.study.STUDY_KINDS[study.kind] || study.kind,
        taskId: study.taskId,
        datasets: asArray(study.datasets).map((dataset) => dataset.name),
        variants: asArray(study.variants).map((variant) => variant.method),
        total: progress.total,
        counts: progress.counts,
        binding: study.binding ? { script: study.binding.script, version: study.binding.version } : null,
      }
    })
    const lines = studies.length ? [] : ['当前项目没有实验方案。']
    for (const study of studies) {
      const counts = Object.entries(study.counts).filter(([, value]) => value).map(([key, value]) => key + '=' + value).join(' · ')
      lines.push(study.title + ' [' + study.id + '] · ' + study.kindLabel + ' · ' + study.total + ' 项' + (counts ? ' · ' + counts : ''))
    }
    return { data: { projectId: project.id, projectName: project.name, studies }, text: lines.join('\n') }
  },
})

COMMANDS.push({
  name: 'jobs list',
  aliases: ['jobs'],
  usage: 'evident jobs list [项目名或ID] [--status 状态] [--full] [--json]',
  summary: '查看实验队列作业及其状态；默认省略日志，--full 返回完整记录。',
  options: { status: 'value', full: 'boolean' },
  maxPositionals: 1,
  run({ store, args }) {
    const { positionals, values } = parseArgs(args, this.options, 1)
    const project = resolveProject(store, positionals[0])
    const all = store.jobs(project.id)
    const counts = {}
    for (const job of all) counts[job.status] = (counts[job.status] || 0) + 1
    const filtered = values.status ? all.filter((job) => job.status === values.status) : all
    const jobs = filtered.map((job) => values.full ? job : {
      id: job.id,
      status: job.status,
      method: job.method,
      dataset: job.dataset,
      seed: job.seed,
      builtin: Boolean(job.builtin),
      taskId: job.taskId || '',
      studyId: job.studyId || '',
      at: job.at || job.created || '',
      started: job.started || '',
      finished: job.finished || '',
      error: job.error || '',
    })
    const countText = Object.entries(counts).map(([key, value]) => key + '=' + value).join(' · ')
    const lines = ['作业 ' + filtered.length + ' / ' + all.length + (countText ? ' · ' + countText : '')]
    for (const job of jobs) lines.push('- ' + job.status + ' · ' + job.dataset + ' / ' + job.method + ' / seed ' + job.seed + (job.error ? ' · ' + job.error : ''))
    return { data: { projectId: project.id, projectName: project.name, total: all.length, counts, jobs }, text: lines.join('\n') }
  },
})

COMMANDS.push(...require('./workflows.cjs')({ CliError, parseArgs, requireOption, resolveProject }))
COMMANDS.push(...require('./budget.cjs')({ CliError, parseArgs, requireOption, resolveProject }))
COMMANDS.push(...require('./group.cjs')({ CliError, parseArgs, requireOption, resolveProject }))

function resolveCommand(tokens) {
  let best = null
  let bestLength = 0
  for (const command of COMMANDS) {
    for (const name of [command.name, ...(command.aliases || [])]) {
      const parts = name.split(' ')
      if (parts.length <= bestLength || parts.length > tokens.length) continue
      if (parts.every((part, index) => tokens[index] === part)) {
        best = command
        bestLength = parts.length
      }
    }
  }
  return best ? { command: best, args: tokens.slice(bestLength) } : null
}

function globalHelp() {
  return [
    'Evident 命令行 ' + pkg.version,
    '',
    '用法: evident <命令> [项目名或ID] [选项]',
    '查询和预览使用只读模式。写入、运行和同步需显式添加 --apply。省略项目时使用当前项目。',
    '',
    ...COMMANDS.map((command) => '  ' + command.usage + '\n    ' + command.summary),
    '',
    '全局选项:',
    '  --json          输出一个机器可读的 JSON 对象：{ ok, readOnly, command, data }',
    '  --db PATH       指定 research.sqlite；默认使用 Evident 的用户数据目录',
    '  --apply         执行预览所示的写入、运行或同步',
    '  -h, --help      显示本帮助',
    '',
    '环境变量: EVIDENT_DB 可代替 --db；EVIDENT_USER_DATA 可代替默认用户数据目录。',
    '退出码: 0 成功；1 执行失败；2 命令用法错误。',
  ].join('\n')
}

function parseGlobal(argv) {
  let json = false
  let db = ''
  const rest = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') json = true
    else if (arg === '--db') {
      db = argv[++i]
      if (!db || db.startsWith('--')) throw new CliError('USAGE', '--db 需要一个数据库路径', null, 2)
    } else if (arg.startsWith('--db=')) {
      db = arg.slice(5)
      if (!db) throw new CliError('USAGE', '--db 需要一个数据库路径', null, 2)
    } else rest.push(arg)
  }
  return { json, db, rest }
}

async function main(argv) {
  let opts
  try {
    opts = parseGlobal(argv)
  } catch (error) {
    return finishError(error, argv.includes('--json'), null)
  }
  if (!opts.rest.length || ['help', '--help', '-h'].includes(opts.rest[0])) {
    process.stdout.write(globalHelp() + '\n')
    return 0
  }
  const resolved = resolveCommand(opts.rest)
  if (!resolved) return finishError(new CliError('USAGE', '未知命令：' + opts.rest[0] + '。运行 evident --help 查看可用命令。', null, 2), opts.json, null)
  if (resolved.args.includes('--help') || resolved.args.includes('-h')) {
    process.stdout.write('用法: ' + resolved.command.usage + '\n\n' + resolved.command.summary + '\n')
    return 0
  }

  const { command, args } = resolved
  let store
  let writableStore
  let readOnly = true
  let streamed = false
  try {
    const db = path.resolve(opts.db || defaultDbPath())
    const parsed = parseArgs(args, command.options, command.maxPositionals)
    const apply = parsed.values.apply === true
    if (command.name !== 'capabilities' && !command.noDb && !command.optionalDb) {
      store = new ReadOnlyStore(db)
    }
    modulesPromiseValue = await modules()
    const openWrite = () => {
      if (!apply) throw new Error('写入需要 --apply')
      if (!writableStore) {
        const { Store } = require('../desktop/store.cjs')
        const initialize = command.optionalDb === true
        if (initialize) fs.mkdirSync(path.dirname(db), { recursive: true })
        else if (!fs.existsSync(db)) throw new CliError('DB_NOT_FOUND', '找不到数据库：' + db)
        writableStore = new Store(db, { initialize, recoverJobs: false })
      }
      readOnly = false
      return writableStore
    }
    if (apply) readOnly = false
    const emit = (event, data) => {
      streamed = true
      process.stdout.write(JSON.stringify({ ok: true, readOnly, command: command.name, event, data }) + '\n')
    }
    const result = await command.run({
      store, openWrite, db, args, parsed, json: opts.json, emit, modules: modulesPromiseValue,
    })
    if (opts.json) {
      process.stdout.write(JSON.stringify({ ok: true, readOnly, command: command.name, data: result.data }, null, streamed ? 0 : 2) + '\n')
    } else if (result.text !== undefined) {
      process.stdout.write(String(result.text).replace(/\n?$/, '\n'))
    }
    return 0
  } catch (error) {
    return finishError(errorFromMissing(error), opts.json, command.name, readOnly, streamed)
  } finally {
    writableStore?.close()
    store?.close()
  }
}

function finishError(error, json, command, readOnly = true, streamed = false) {
  const code = error && error.code ? error.code : 'ERROR'
  const message = error && error.message ? error.message : String(error)
  if (process.env.EVIDENT_DEBUG && error && error.stack) process.stderr.write(error.stack + '\n')
  if (json) {
    const payload = { ok: false, readOnly, command: command || null, error: { code, message } }
    if (error && error.details !== undefined && error.details !== null) payload.error.details = error.details
    process.stdout.write(JSON.stringify(payload, null, streamed ? 0 : 2) + '\n')
  } else {
    process.stderr.write('evident: ' + message + '\n')
    if (code === 'USAGE') process.stderr.write('运行 evident --help 查看用法。\n')
  }
  return error && Number.isInteger(error.exitCode) ? error.exitCode : 1
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code },
    (error) => {
      process.stderr.write('evident: ' + (error && error.message ? error.message : String(error)) + '\n')
      process.exitCode = 1
    },
  )
}

module.exports = { main, resolveProject, defaultDbPath }
