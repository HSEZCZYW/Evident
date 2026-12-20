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
