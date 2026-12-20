function argument(s, start) {
  while (/\s/.test(s[start])) start++
  if (s[start] !== '{') throw Error('请检查表格命令的花括号')
  let depth = 1
  for (let i = start + 1; i < s.length; i++) {
    if (s[i] === '\\') {
      i++
      continue
    }
    if (s[i] === '{') depth++
    if (s[i] === '}' && !--depth) return [s.slice(start + 1, i), i + 1]
  }
  throw Error('表格中有未闭合的花括号')
}
function split(s, delimiter) {
  const parts = []
  let start = 0,
    depth = 0
  for (let i = 0; i < s.length; i++) {
    if (!depth && s.startsWith(delimiter, i)) {
      parts.push(s.slice(start, i))
      start = i + delimiter.length
      i = start - 1
      continue
    }
    if (s[i] === '\\') {
      i++
      continue
    }
    if (s[i] === '{') depth++
    if (s[i] === '}') depth--
  }
  parts.push(s.slice(start))
  return parts
}
function cell(input) {
  let text = input.trim(),
    cols = 1,
    rows = 1,
    align = ''
  for (let i = 0; i < 2; i++) {
    const op = text.match(/^\\(multicolumn|multirow)\s*/)
    if (!op) break
    const [count, n] = argument(text, op[0].length)
    const [format, m] = argument(text, n)
    const [content] = argument(text, m)
    if (!/^\d+$/.test(count) || +count < 1 || +count > 200) throw Error('合并行列数应为 1 到 200')
    if (op[1] === 'multirow') rows = +count
    else {
      cols = +count
      align = format.replace(/[^lcr]/g, '')
    }
    text = content
  }
  return { text, cols, rows, align }
}
export function tabular(source) {
  let s = source.replace(/(?<!\\)%.*$/gm, '').trim()
  const begin = /\\begin\{(tabular\*?|tabularx|longtable)\}(?:\[[^\]]*\])?/.exec(s)
  let layout = []
  if (begin) {
    let pos = begin.index + begin[0].length
    if (['tabular*', 'tabularx'].includes(begin[1])) pos = argument(s, pos)[1]
    const [spec, end] = argument(s, pos)
    layout =
      spec
        .replace(/\*\{(\d+)\}\{([lcr]+)\}/g, (_, n, cols) => cols.repeat(Math.min(+n, 100)))
        .replace(/[>@<!]\{[^{}]*\}/g, '')
        .match(/[lcrXpmb]/g) || []
    const close = s.indexOf('\\end{' + begin[1] + '}', end)
    if (close < 0) throw Error('等待表格结束命令')
    s = s.slice(end, close)
  }
  s = s
    .replace(/\\(?:cmidrule|cline)(?:\[[^\]]*\])?(?:\([^)]*\))?\{[^}]+\}/g, '')
    .replace(/\\(?:addlinespace|toprule|bottomrule|midrule|hline)(?:\[[^\]]*\])?/g, '')
    .replace(/\\tabularnewline/g, '\\\\')
  const occupied = []
  const rows = split(s, '\\\\')
    .map((r) => r.replace(/^\s*\[[^\]]*\]/, '').trim())
    .filter(Boolean)
    .map((row, i) => {
      let col = 0
      const output = []
      for (const part of split(row, '&')) {
        if (occupied[col] > i && !part.trim()) {
          col++
          continue
        }
        while (occupied[col] > i) col++
        const c = cell(part)
        if (!c.align) c.align = layout[col] || 'c'
        for (let j = 0; j < c.cols; j++) occupied[col + j] = i + c.rows
        col += c.cols
        output.push(c)
      }
      return output
    })
  if (!rows.length) throw Error('粘贴 LaTeX 表格以开始预览')
  return rows
}
