// Exact two-sided sign test, excluding equal pairs. Work in log space for large n.
function binomialTail(n, k) {
  let term = -n * Math.LN2
  let sum = term
  for (let i = 1; i <= k; i++) {
    term += Math.log(n - i + 1) - Math.log(i)
    sum = term + Math.log1p(Math.exp(sum - term))
  }
  return Math.min(1, 2 * Math.exp(sum))
}

export function ablation(table, metric, baseline, minimize) {
  const base = table.rows.find((r) => r.method === baseline)
  if (!base?.cells[metric]) return []
  return table.rows
    .filter((r) => r.method !== baseline && r.cells[metric])
    .map((row) => {
      const compared = compareSeeds(row.cells[metric].records, base.cells[metric].records, metric, minimize)
      const delta = row.cells[metric].mean - base.cells[metric].mean
      return {
        method: row.method,
        baseline,
        metric,
        mean: row.cells[metric].mean,
        sd: row.cells[metric].sd,
        baseMean: base.cells[metric].mean,
        delta,
        relative: base.cells[metric].mean ? delta / Math.abs(base.cells[metric].mean) : null,
        ...compared,
      }
    })
}

export function analysisReport({ table, directions = {}, task, source, ablationRows = [] }) {
  const lines = [
    '# ' + (task?.title || table.dataset) + ' 分析报告',
    '',
    '- 数据集：' + table.dataset,
    '- 生成时间：' + new Date().toISOString(),
    source ? '- 数据来源：' + source : null,
    task?.id ? '- 任务 ID：' + task.id : null,
    task?.path ? '- 实验目录：' + (task.remote ? task.remote + ' ' : '') + task.path : null,
    '',
    '## 均值与样本标准差',
    '',
    '| 方法 | ' + table.metrics.join(' | ') + ' |',
    '| --- | ' + table.metrics.map(() => '---').join(' | ') + ' |',
  ].filter((x) => x !== null)
  for (const row of table.rows) {
    lines.push(
      '| ' +
        row.method +
        ' | ' +
        table.metrics
          .map((m) => {
            const cell = row.cells[m]
            if (!cell) return '—'
            return cell.mean.toFixed(4) + (cell.sd === null ? '' : ' ± ' + cell.sd.toFixed(4))
          })
          .join(' | ') +
        ' |',
    )
  }
  lines.push('', '## 说明', '', '均值为有效种子的算术平均。样本标准差使用 n − 1。单次运行不报告标准差。', '')
  if (ablationRows.length) {
    lines.push('## 消融比较', '', '| 方法 | 对照 | 指标 | 均值差 | 配对 | 胜/平/负 | p |', '| --- | --- | --- | --- | --- | --- | --- |')
    for (const row of ablationRows) {
      lines.push(
        '| ' +
          [
            row.method,
            row.baseline,
            row.metric,
            row.delta.toFixed(5),
            row.count,
            row.wins + '/' + row.ties + '/' + row.losses,
            row.p === null ? '—' : Number(row.p.toPrecision(5)),
          ].join(' | ') +
          ' |',
      )
    }
    lines.push('', '配对比较仅使用共同种子。双侧符号检验未做多重比较校正。', '')
  }
  const missing = table.metrics.filter((m) => table.rows.some((r) => !r.cells[m]))
  if (missing.length) lines.push('缺失指标：' + missing.join('、') + '。', '')
  lines.push('本报告由 Evident 根据已导入记录生成，不替代对原始日志和实验条件的核对。')
  return lines.join('\n')
}

export function compareSeeds(a, b, metric, minimize) {
  const baseline = new Map(b.map((r) => [r.seed, r.metrics[metric]]))
  let wins = 0,
    losses = 0,
    ties = 0,
    sum = 0
  for (const run of a) {
    if (!baseline.has(run.seed)) continue
    const delta = run.metrics[metric] - baseline.get(run.seed)
    sum += delta
    if (delta === 0) ties++
    else if (minimize ? delta < 0 : delta > 0) wins++
    else losses++
  }
  const count = wins + losses + ties
  return {
    count,
    wins,
    losses,
    ties,
    difference: count ? sum / count : null,
    p: wins + losses ? binomialTail(wins + losses, Math.min(wins, losses)) : null,
  }
}

function xml(s) {
  return String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}
export function figure(table, metric, colors) {
  const data = table.rows.filter((r) => r.cells[metric])
  const bounds = data.flatMap((r) => r.cells[metric].records.map((x) => x.metrics[metric]))
  const lo = Math.min(0, ...bounds),
    hi = Math.max(0, ...bounds)
  const left = Math.max(160, ...data.map((r) => r.method.length * 15 + 25))
  const width = left + 760,
    height = 132 + data.length * 55
  const x = (v) => left + ((v - lo) * 580) / (hi - lo || 1)
  const parts = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' +
      width +
      ' ' +
      height +
      '" width="' +
      width +
      '" height="' +
      height +
      '">',
    '<rect width="100%" height="100%" fill="white"/>',
    '<g font-family="Arial, sans-serif" font-size="16" fill="#252522">',
    '<text x="16" y="30" font-weight="bold">' + xml(table.dataset) + ' · ' + xml(metric) + '</text>',
    '<text x="' + (left + 618) + '" y="30">Mean ± SD</text>',
  ]
  for (let i = 0; i <= 5; i++) {
    const val = lo + ((hi - lo || 1) * i) / 5
    parts.push(
      '<path stroke="#e4e3e0" d="M' + x(val) + ' 50 V' + (height - 67) + '"/>',
      '<text text-anchor="middle" x="' +
        x(val) +
        '" y="' +
        (height - 43) +
        '">' +
        Number(val.toPrecision(4)) +
        '</text>',
    )
  }
  data.forEach((row, i) => {
    const y = 80 + i * 55
    const cell = row.cells[metric]
    const color = colors[table.rows.indexOf(row) % colors.length]
    parts.push(
      '<text x="16" y="' + (y + 5) + '">' + xml(row.method) + '</text>',
      '<rect fill="' +
        color +
        '" opacity=".3" x="' +
        Math.min(x(0), x(cell.mean)) +
        '" y="' +
        (y - 10) +
        '" width="' +
        Math.abs(x(cell.mean) - x(0)) +
        '" height="20"/>',
    )
    for (const r of cell.records)
      parts.push(
        '<circle cx="' +
          x(r.metrics[metric]) +
          '" cy="' +
          y +
          '" r="4" fill="' +
          color +
          '" stroke="white"/>',
      )
    parts.push(
      '<text x="' +
        (left + 618) +
        '" y="' +
        (y + 5) +
        '">' +
        cell.mean.toFixed(3) +
        (cell.sd === null ? '' : ' ± ' + cell.sd.toFixed(3)) +
        '</text>',
    )
  })
  parts.push(
    '<text x="16" y="' +
      (height - 8) +
      '" font-size="13">Bars: arithmetic means. Points: individual runs. SD: sample standard deviation.</text></g></svg>',
  )
  return parts.join('\n')
}
