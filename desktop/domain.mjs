import Papa from 'papaparse'

export const unique = (values) => [...new Set(values)]
export const key = (run) =>
  JSON.stringify([run.taskId || '', run.dataset, run.method, String(run.seed)])
export const pairKey = (run) => JSON.stringify([run.taskId || '', run.dataset, String(run.seed)])
export const scopedRuns = (runs, taskId) => taskId ? runs.filter((r) => r.taskId === taskId) : runs

// null preserves file assignments, while an empty string explicitly removes them.
export function prepareImport(batch, binding, existing = []) {
  const original = batch.map((r) => r.taskId || '')
  const tagged = batch.map((r) => ({ ...r, taskId: binding ?? r.taskId ?? '' }))
  const counts = new Map()
  for (const r of tagged) {
    const id = key(r)
    counts.set(id, (counts.get(id) || 0) + 1)
  }
  const existingKeys = new Set((existing || []).map(key))
  const duplicates = tagged.filter((r) => counts.get(key(r)) > 1)
  const reboundConflicts = tagged.filter(
    (r, i) =>
      binding != null &&
      original[i] !== '' &&
      String(binding) !== String(original[i]) &&
      existingKeys.has(key(r)),
  )
  const ids = unique(tagged.map((r) => r.taskId))
  return {
    tagged,
    conflict: duplicates.length > 0 || reboundConflicts.length > 0,
    duplicates,
    reboundConflicts,
    focus: ids.length === 1 ? ids[0] : '',
  }
}
export const TASK_STATUSES = {
  pending: '待运行',
  running: '运行中',
  done: '已完成',
  failed: '失败',
}
export function taskStatus(task, summary, jobs = []) {
  if (task?.done === true) return 'done'
  if (task?.done === false) return 'pending'
  if (task?.status && TASK_STATUSES[task.status] && task.statusLocked) return task.status
  const related = task?.id ? jobs.filter((j) => j?.taskId === task.id) : []
  // Store.jobs(project) returns newest first. A retry supersedes only its own run.
  const latest = new Map()
  const time = (job) => {
    const value = typeof job?.at === 'number' ? job.at : Date.parse(job?.at)
    return Number.isFinite(value) ? value : 0
  }
  for (const job of related) {
    const id = key(job)
    const previous = latest.get(id)
    if (!previous || time(job) > time(previous)) latest.set(id, job)
  }
  const statuses = [...latest.values()].map((j) => j.status)
  if (statuses.some((s) => s === 'running' || s === 'pending')) return 'running'
  if (statuses.includes('failed')) return 'failed'
  if (statuses.length && statuses.every((s) => s === 'done')) return 'done'
  const label = String(summary?.status || task?.remoteStatus || '').trim()
  if (/^(fail|failed|error|失败|出错)$/i.test(label)) return 'failed'
  if (/^(running|run|执行中|运行中)$/i.test(label)) return 'running'
  if (summary?.finished || /^(done|completed|已完成|完成)$/i.test(label)) return 'done'
  return 'pending'
}
export const lower = (metric) => /loss|error|rmse|mae|time|latency|mse|耗时|误差/i.test(metric)
export function checkMetrics(metrics) {
  if (
    !metrics ||
    typeof metrics !== 'object' ||
    Array.isArray(metrics) ||
    !Object.keys(metrics).length ||
    Object.entries(metrics).some(
      ([name, value]) => !name.trim() || name.length > 100 || !Number.isFinite(value),
    )
  )
    throw Error('指标必须是非空的名称与有限数值对')
  return metrics
}

function parseRow(row, index, file) {
  if (!row || typeof row !== 'object') throw Error('记录格式错误')
  const aliases = {
    taskid: 'taskId',
    studyid: 'studyId',
    attemptpath: 'attemptPath',
    dataset: 'dataset',
    data: 'dataset',
    数据集: 'dataset',
    method: 'method',
    model: 'method',
    方法: 'method',
    模型: 'method',
    seed: 'seed',
    随机种子: 'seed',
    version: 'version',
    commit: 'version',
    command: 'command',
    params: 'params',
    parameters: 'params',
    metrics: 'metrics',
  }
  const fields = {}
  const values = []
  const params = []
  for (const [name, raw] of Object.entries(row)) {
    const alias = Object.hasOwn(aliases, name.toLowerCase()) && aliases[name.toLowerCase()]
    if (alias) fields[alias] = raw
    else if (name.startsWith('param.')) params.push([name.slice(6), raw])
    else if (raw !== '' && raw !== null) values.push([name, raw])
  }
  const dataset = String(fields.dataset ?? '').trim()
  if (fields.taskId != null && !['string', 'number'].includes(typeof fields.taskId))
    throw Error('taskId 须为字符串或数字')
  const studyId = String(fields.studyId ?? '').trim()
  const attemptPath = String(fields.attemptPath ?? '').trim()
  if (studyId && (!String(fields.taskId ?? '').trim() || typeof fields.studyId !== 'string'))
    throw Error('方案结果必须包含原任务和实验方案编号')
  if (attemptPath && (!studyId || !/^[a-f0-9]{64}\/attempt-[a-f0-9]{32}$/.test(attemptPath)))
    throw Error('方案运行尝试路径无效')
  const method = String(fields.method ?? '').trim()
  const seed = String(fields.seed ?? '').trim()
  if (!dataset || !method || !seed) throw Error('缺少 dataset、method 或 seed')
  const unpack = (v) => (typeof v === 'string' ? JSON.parse(v) : v)
  const settings = unpack(fields.params || {})
  if (!settings || Array.isArray(settings) || typeof settings !== 'object')
    throw Error('params 须为 JSON 对象')
  if (fields.metrics) values.push(...Object.entries(unpack(fields.metrics)))
  const metrics = Object.fromEntries(
    values.map(([name, value]) => {
      if (
        !['number', 'string'].includes(typeof value) ||
        !String(value).trim() ||
        !Number.isFinite(Number(value))
      )
        throw Error(name + ' 不是数值，请用 param. 前缀标记参数列')
      return [name, Number(value)]
    }),
  )
  return {
    ...(Object.hasOwn(fields, 'taskId') ? { taskId: String(fields.taskId ?? '').trim() } : {}),
    ...(studyId ? { studyId } : {}),
    ...(attemptPath ? { attemptPath } : {}),
    dataset,
    method,
    seed,
    metrics: checkMetrics(metrics),
    params: { ...settings, ...Object.fromEntries(params) },
    version: String(fields.version || ''),
    command: String(fields.command || ''),
    source: file,
    row: index + 1,
    raw: row,
  }
}

export function parseRuns(text, file) {
  let rows
  const plain = text.replace(/^\uFEFF/, '').trim()
  if (/\.jsonl$/i.test(file))
    rows = plain
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  else if (/\.json$/i.test(file)) {
    const data = JSON.parse(plain)
    rows = Array.isArray(data) ? data : data.runs || [data]
  } else {
    const result = Papa.parse(plain, {
      header: true,
      skipEmptyLines: 'greedy',
      transformHeader: (h) => h.trim(),
    })
    if (result.errors.length || result.meta.renamedHeaders)
      throw Error(result.errors[0]?.message || '文件包含重复列名')
    rows = result.data
  }
  if (!Array.isArray(rows) || !rows.length || rows.length > 20000)
    throw Error('每次需导入 1 至 20000 条记录')
  const seen = new Set()
  return rows.map((row, i) => {
    try {
      const run = parseRow(row, i, file)
      if (seen.has(key(run))) throw Error('同一任务、数据集、方法和种子重复，请为不同配置使用不同方法名')
      seen.add(key(run))
      return run
    } catch (err) {
      throw Error('记录 ' + (i + 1) + ' · ' + err.message)
    }
  })
}

export function activeRuns(runs) {
  const map = new Map()
  for (const run of runs) if (!run.excluded) map.set(key(run), run)
  return [...map.values()]
}

export function stats(numbers) {
  const n = numbers.length
  if (!n) return null
  const mean = numbers.reduce((a, b) => a + b, 0) / n
  const sd = n > 1 ? Math.sqrt(numbers.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : null
  return { n, mean, sd }
}

export function summarize(runs, dataset) {
  const subset = runs.filter((r) => r.dataset === dataset)
  const metrics = unique(subset.flatMap((r) => Object.keys(r.metrics)))
  const groups = new Map()
  for (const r of subset) {
    if (!groups.has(r.method)) groups.set(r.method, [])
    groups.get(r.method).push(r)
  }
  const order = new Intl.Collator('en', { numeric: true })
  const rows = [...groups].map(([method, records]) => {
    const list = records.sort((a, b) => order.compare(a.seed, b.seed))
    const cells = Object.fromEntries(
      metrics.map((name) => {
        const records = list.filter((r) => Number.isFinite(r.metrics[name]))
        const summary = stats(records.map((r) => r.metrics[name]))
        return [name, summary && { ...summary, records }]
      }),
    )
    return { method, cells }
  })
  return { metrics, rows, dataset }
}

export function tableRunIds(table) {
  const ids = []
  const seen = new Set()
  for (const row of table.rows) {
    for (const cell of Object.values(row.cells)) {
      for (const record of cell?.records || []) {
        if (record.id && !seen.has(record.id)) {
          seen.add(record.id)
          ids.push(record.id)
        }
      }
    }
  }
  return ids
}

export function best(rows, metric, minimize) {
  const values = rows.map((r) => r.cells[metric]?.mean).filter(Number.isFinite)
  return minimize ? Math.min(...values) : Math.max(...values)
}
export function format(cell, precision = 3) {
  return cell
    ? cell.mean.toFixed(precision) + (cell.sd === null ? '' : ' ± ' + cell.sd.toFixed(precision))
    : '—'
}
export function escapeTex(value) {
  return String(value).replace(
    /[\\{}%$#&_~^]/g,
    (ch) =>
      ({
        '\\': '\\textbackslash{}',
        '~': '\\textasciitilde{}',
        '^': '\\textasciicircum{}',
      })[ch] || '\\' + ch,
  )
}

export function latex(table, directions = {}, precision = 3) {
  const { rows, metrics, dataset } = table
  const line = (cells) => cells.join(' & ') + ' \\\\'
  const headings = metrics.map(
    (m) => escapeTex(m) + ' $' + ((directions[m] ?? lower(m)) ? '\\downarrow' : '\\uparrow') + '$',
  )
  return [
    '\\begin{table}[htbp]',
    '\\centering',
    '\\caption{' + escapeTex(dataset) + '}',
    '\\begin{tabular}{l' + 'c'.repeat(metrics.length) + '}',
    '\\hline',
    line(['Method', ...headings]),
    '\\hline',
    ...rows.map((row) =>
      line([
        escapeTex(row.method),
        ...metrics.map((m) => {
          const cell = row.cells[m]
          if (!cell) return '--'
          const value = format(cell, precision).replace('±', '$\\pm$')
          return cell.mean === best(rows, m, directions[m] ?? lower(m))
            ? '\\textbf{' + value + '}'
            : value
        }),
      ]),
    ),
    '\\hline',
    '\\end{tabular}',
    '\\end{table}',
  ].join('\n')
}

export function csv(rows) {
  return '\ufeff' + Papa.unparse(rows, { escapeFormulae: true })
}
export function exportRuns(runs) {
  return csv(
    runs.map(({ taskId, dataset, method, seed, metrics, params, command, version }) => ({
      taskId: taskId || '',
      dataset,
      method,
      seed,
      metrics: JSON.stringify(metrics),
      params: JSON.stringify(params),
      command,
      version,
    })),
  )
}
export function fingerprint(table, directions) {
  return JSON.stringify(
    table.rows.map((r) => [
      r.method,
      table.metrics.map((m) => [m, directions[m] ?? lower(m), r.cells[m]?.records.map((x) => x.id)]),
    ]),
  )
}
export function checks(table, directions) {
  const { metrics, rows } = table
  if (!rows.length) return ['还没有实验数据。']
  const notes = []
  for (const m of metrics) {
    const available = rows.filter((r) => r.cells[m])
    const min = directions[m] ?? lower(m)
    const leaders = available.filter((r) => r.cells[m].mean === best(rows, m, min))
    notes.push(
      m +
        ' · ' +
        leaders.map((r) => r.method).join('、') +
        ' 的均值最' +
        (min ? '低' : '高') +
        '，' +
        format(leaders[0].cells[m]) +
        '（n = ' +
        leaders[0].cells[m].n +
        '）。',
    )
    if (available.length !== rows.length) notes.push(m + ' 有方法缺少该指标。')
    if (unique(available.map((r) => JSON.stringify(r.cells[m].records.map(pairKey).sort()))).length > 1)
      notes.push(m + ' 的任务与随机种子组合不一致，请复核比较条件。')
    if (available.some((r) => r.cells[m].n < 2)) notes.push(m + ' 有单次运行，无法估计样本标准差。')
  }
  for (const row of rows) {
    const configs = Object.values(row.cells)
      .flatMap((c) => c?.records || [])
      .map((r) => JSON.stringify(r.params))
    if (unique(configs).length > 1) notes.push(row.method + ' 混用了不同超参数配置，请核对分组。')
  }
  return notes
}

export function attention(project, runs = [], jobs = [], today = new Date().toISOString().slice(0, 10)) {
  const items = []
  for (const task of project?.tasks || []) {
    if (!task?.syncError) continue
    items.push({
      kind: 'sync',
      id: task.id,
      title: (task.title || '实验任务') + ' 同步失败',
      detail: String(task.syncError),
      page: 'tasks',
      taskId: task.id,
    })
  }
  for (const job of jobs || []) {
    if (job?.status !== 'failed') continue
    items.push({
      kind: 'job',
      id: job.id,
      title: (job.method || '实验') + ' 运行失败',
      detail: job.error || [job.dataset, job.seed].filter(Boolean).join(' · '),
      page: 'experiments',
      taskId: job.taskId || '',
    })
  }
  for (const plan of project?.plans || []) {
    if (plan?.done || !/^\d{4}-\d{2}-\d{2}/.test(String(plan.due || ''))) continue
    if (String(plan.due).slice(0, 10) >= today) continue
    items.push({
      kind: 'plan',
      id: plan.id,
      title: (plan.title || '研究计划') + ' 已过期',
      detail: String(plan.due).slice(0, 10),
      page: 'plans',
    })
  }
  const unbound = (runs || []).filter((run) => run && !run.taskId && !run.excluded).length
  if (unbound) {
    items.push({
      kind: 'unbound',
      id: 'unbound',
      title: unbound + ' 条有效记录未绑定任务',
      detail: '未绑定的记录仍可查看，跨实验比较时需要任务编号。',
      page: 'results',
    })
  }
  return items.slice(0, 8)
}
