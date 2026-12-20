import { useState, useRef } from 'react'
import { toPng } from 'html-to-image'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import { Copy, Download, Clipboard, ArrowRight } from 'lucide-react'
import { Button, Head, invoke, useApp } from './ui'
import { tabular } from './tabular.mjs'

const example = String.raw`\begin{tabular}{lccc}
\toprule
Method & ACC $\uparrow$ & NMI $\uparrow$ & F1 $\uparrow$ \\
\midrule
Baseline & 0.716 & 0.528 & 0.641 \\
Variant A & 0.722 & 0.541 & 0.659 \\
Ours & \textbf{0.738} & \textbf{0.552} & \textbf{0.674} \\
\bottomrule
\end{tabular}`
function Content({ value }) {
  const text = value
    .replace(/\\(?:textbf|mathbf|underline|emph|textit|mathrm|text|makecell)\{([^{}]*)\}/g, '$1')
    .replace(/\\(?:bfseries|bf|small|scriptsize|footnotesize|centering)\b/g, '')
    .replace(/\\(?:cellcolor|color)\{[^}]*\}/g, '')
    .replace(/\\([%&#_$])/g, '$1')
  const bold = /\\(?:textbf|mathbf|bfseries|bf)\b/.test(value)
  const line = value.includes('\\underline')
  return (
    <span
      style={{
        fontWeight: bold ? 700 : 400,
        textDecoration: line ? 'underline' : '',
        fontStyle: /\\(?:emph|textit)/.test(value) ? 'italic' : '',
      }}
    >
      {text
        .split(/(\$[^$]+\$|\\\\)/)
        .map((s, i) =>
          s === '\\\\' ? (
            <br key={i} />
          ) : s.startsWith('$') && s.endsWith('$') && s.length > 1 ? (
            <span
              key={i}
              dangerouslySetInnerHTML={{
                __html: katex.renderToString(s.slice(1, -1), {
                  throwOnError: false,
                  trust: false,
                  maxExpand: 300,
                  maxSize: 20,
                }),
              }}
            />
          ) : (
            s.replace(/\\pm\b/g, '±')
          ),
        )}
    </span>
  )
}
export default function Table() {
  const { p, change, toast, go } = useApp()
  const [value, set] = useState(p.tableText ?? p.snapshots.at(-1)?.tex ?? example)
  const [size, font] = useState(17)
  const [header, head] = useState(1)
  const [space, gap] = useState(14)
  const panel = useRef()
  let rows, error
  try {
    rows = tabular(value)
  } catch (e) {
    error = e.message
  }
  function update(v) {
    set(v)
    change('tableText', v)
  }
  async function image(copy) {
    const src = await toPng(panel.current, { pixelRatio: 3, backgroundColor: '#fff' })
    if (copy) {
      const blob = new Blob([Uint8Array.from(atob(src.split(',')[1]), (c) => c.charCodeAt(0))], {
        type: 'image/png',
      })
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
      toast('图片已复制')
    } else await invoke('image', { image: src })
  }
  return (
    <>
      <Head title="三线表速绘" subtitle="粘贴 tabular 表格，即时预览并复制到论文或幻灯片。">
        <Button onClick={() => go('writing')}>
          论文与溯源 <ArrowRight size={15} />
        </Button>
        <Button icon={Copy} disabled={!rows} onClick={() => image(true)}>
          复制图片
        </Button>
        <Button icon={Download} disabled={!rows} tone="primary" onClick={() => image(false)}>
          导出 PNG
        </Button>
      </Head>
      <section className="box stack">
        <div className="between wrap">
          <h3>表格预览</h3>
          <div className="row wrap">
            {[
              ['字号', size, font, 9, 40],
              ['列距', space, gap, 3, 40],
              ['表头行', header, head, 1, 10],
            ].map(([k, n, edit, min, max]) => (
              <label className="row" key={k}>
                {k}
                <input
                  type="number"
                  min={min}
                  max={max}
                  style={{ width: 70 }}
                  value={n}
                  onChange={(e) => edit(Math.min(max, Math.max(min, +e.target.value)))}
                />
              </label>
            ))}
          </div>
        </div>
        <div className="scroll printarea">
          {error ? (
            <p>{error}</p>
          ) : (
            <div
              ref={panel}
              className="paperTable"
              style={{ '--font': size + 'px', '--pad': space + 'px' }}
            >
              <table>
                <tbody>
                  {rows.map((row, i) => (
                    <tr key={i} className={i === header - 1 ? 'mid' : ''}>
                      {row.map((c, j) => (
                        <td
                          key={j}
                          rowSpan={c.rows}
                          colSpan={c.cols}
                          style={{
                            textAlign: { l: 'left', r: 'right', c: 'center' }[c.align] || 'left',
                          }}
                        >
                          <Content value={c.text} />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
      <section className="box stack" style={{ marginTop: 18 }}>
        <div className="between wrap">
          <h3>LaTeX 表格代码</h3>
          <div className="row">
            <Button onClick={() => update(example)}>载入示例</Button>
            <Button disabled={!p.snapshots.length} onClick={() => update(p.snapshots.at(-1).tex)}>
              最近结果表
            </Button>
            <Button icon={Clipboard} onClick={() => navigator.clipboard.writeText(value)}>
              复制代码
            </Button>
          </div>
        </div>
        <textarea
          rows={12}
          value={value}
          className="mono"
          spellCheck={false}
          onChange={(e) => update(e.target.value)}
        />
        <small>
          支持常见 booktabs、合并行列、粗体、下划线和行内数学公式。自定义宏与复杂列宽请在 LaTeX
          环境中核对。
        </small>
      </section>
    </>
  )
}
