import { summarize, lower, format, activeRuns } from './domain.mjs'
import { compareSeeds } from './comparison.mjs'

const PREFERRED = ['ACC', 'Accuracy', 'F1', 'NMI', 'AUC', 'mAP']

function pickMetric(table) {
  return PREFERRED.find((name) => table.metrics.includes(name)) || table.metrics[0] || ''
}

function emptyBrief(partial) {
  return {
    sentence: '',
    caveat: '',
    markdown: '',
    board: [],
    dataset: '',
    metric: '',
    taskId: '',
    ...partial,
  }
}

export function researchBrief(project, runs = [], jobs = []) {
  const activeJobs = (jobs || []).filter((job) => job.status === 'running' || job.status === 'pending')
  const failedJobs = (jobs || []).filter((job) => job.status === 'failed')
  const tasks = project?.tasks || []
  const plans = (project?.plans || []).filter((plan) => !plan.done)
  const syncFailed = tasks.filter((task) => task.syncError)
  const usable = (runs || []).filter((run) => run && !run.excluded)

  if (activeJobs.length) {
    return emptyBrief({
      tone: 'running',
      kicker: '正在进行',
      title: activeJobs.length + ' 个实验还在跑',
      detail: '结果会在导入后更新。先看队列，避免重复启动同一配置。',
      action: 'experiments',
      actionLabel: '查看运行',
    })
  }

  if (!usable.length) {
    const started = tasks.length > 0 || plans.length > 0
    return emptyBrief({
      tone: started ? 'import' : 'start',
      kicker: started ? '下一步' : '从这里开始',
      title: started ? '还没有可以比较的结果' : '三分钟看完一次完整研究',
      detail: started
        ? '导入 CSV，或从实验任务里选择结果文件。只有相同任务、数据集和种子才会进入配对比较。'
        : '示例使用合成数据，演示导入、均值、配对和可复制的结论句。它不会写入你的真实实验目录。',
      action: started ? 'import' : 'example',
      actionLabel: started ? '导入结果' : '打开示例项目',
    })
  }

  const counts = new Map()
  for (const run of usable) counts.set(run.dataset, (counts.get(run.dataset) || 0) + 1)
  const dataset = [...counts.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))[0][0]
  const table = summarize(usable, dataset)
  const metric = pickMetric(table)
  if (!metric) {
    return emptyBrief({
      tone: 'import',
      kicker: '下一步',
      title: '已导入的记录里没有数值指标',
      detail: '检查 CSV 表头是否包含 ACC、NMI 这类数值列。',
      action: 'results',
      actionLabel: '打开结果分析',
      dataset,
    })
  }

  const minimize = Boolean((project?.directions || {})[metric] ?? lower(metric))
  const ranked = table.rows
    .filter((row) => row.cells[metric])
    .map((row) => ({ method: row.method, ...row.cells[metric] }))
    .sort((a, b) => (minimize ? a.mean - b.mean : b.mean - a.mean) || a.method.localeCompare(b.method))
  const best = ranked[0]
  const second = ranked[1]
  let sentence =
    best.method + ' 在 ' + dataset + ' 上的 ' + metric + ' 均值为 ' + format(best, 4) + '（n = ' + best.n + '）。'
  let caveat = '均值来自已导入且未排除的记录。样本标准差使用 n − 1，单次运行不报告标准差。'
  if (second) {
    const pair = compareSeeds(best.records, second.records, metric, minimize)
    if (pair.count) {
      sentence +=
        ' 与 ' +
        second.method +
        ' 的同种子配对为 ' +
        pair.wins +
        ' 胜 ' +
        pair.losses +
        ' 负' +
        (pair.ties ? ' ' + pair.ties + ' 平' : '') +
        '。'
      caveat += ' 配对只使用同一任务、数据集和种子。这里不把未校正的检验写成显著性结论。'
    } else {
      sentence += ' 下一名是 ' + second.method + '（' + format(second, 4) + '）。两组没有可配对的相同种子。'
    }
  }

  const peak = Math.max(...ranked.map((row) => Math.abs(row.mean)), 0) || 1
  const board = ranked.slice(0, 4).map((row, index) => ({
    method: row.method,
    label: format(row, 4),
    n: row.n,
    width: Math.max(8, Math.round((Math.abs(row.mean) / peak) * 100)),
    lead: index === 0,
  }))
  const markdown = [
    '**' + (project?.name || '项目') + ' · ' + dataset + '**',
    '',
    sentence,
    '',
    '| 方法 | ' + metric + ' | n |',
    '| --- | --- | --- |',
    ...ranked.slice(0, 6).map((row) => '| ' + row.method + ' | ' + format(row, 4) + ' | ' + row.n + ' |'),
    '',
    caveat,
  ].join('\n')

  let detail = dataset + ' · ' + metric + (minimize ? '（越低越好）' : '（越高越好）')
  if (syncFailed.length) detail += '。另有 ' + syncFailed.length + ' 个任务同步失败。'
  else if (failedJobs.length) detail += '。另有 ' + failedJobs.length + ' 个运行失败。'

  return {
    tone: 'result',
    kicker: '今日研究',
    title: best.method + ' 目前领先',
    detail,
    action: 'results',
    actionLabel: '打开结果分析',
    sentence,
    caveat,
    markdown,
    board,
    dataset,
    metric,
    taskId: '',
  }
}

export function briefFromStore(project, jobs) {
  return researchBrief(project, activeRuns(project.runs || []), jobs)
}
