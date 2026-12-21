import { useState } from 'react'
import { Link2, Unlink, LocateFixed } from 'lucide-react'
import { useApp, Modal, Field, Select, Button, Submit, item } from './ui'
import { unique, summarize, format, lower, scopedRuns } from '../desktop/domain.mjs'

function evidence(runs, dataset, metric) {
  return runs.filter((r) => r.dataset === dataset && Number.isFinite(r.metrics[metric]))
}
function match(text, quote) {
  const start = text.indexOf(quote)
  return start !== -1 && text.indexOf(quote, start + 1) === -1
}
export function ClaimEditor({ data }) {
  const { p, runs, change, close, taskId } = useApp()
  const claims = p.claims || []
  const existing = claims.find((x) => x.id === data.id)
  const boundTask = existing ? existing.taskId || '' : taskId || ''
  const scoped = scopedRuns(runs, boundTask)
  const names = unique(scoped.map((r) => r.dataset))
  const [dataset, setDataset] = useState(names.includes(data.dataset) ? data.dataset : names[0])
  const table = summarize(scoped, dataset)
  const [chosen, set] = useState(data.metric)
  const [quote, edit] = useState(data.quote)
  const metric = table.metrics.includes(chosen) ? chosen : table.metrics[0]
  const attachments = evidence(scoped, dataset, metric)
  const valid = quote.trim() && match(p.manuscript, quote.trim())
  async function confirm() {
    const claim = item({
      taskId: boundTask,
      quote: quote.trim(),
      dataset,
      metric,
      runIds: attachments.map((r) => r.id),
      minimize: p.directions[metric] ?? lower(metric),
    })
    await change('claims', [claim, ...claims.filter((c) => c.id !== data.id)])
    close()
  }
  return (
    <Modal title={existing ? '复核正文结论' : '关联正文结论'} wide>
      <div className="stack">
        <Field
          label="正文原句"
          hint={valid ? '在正文中找到唯一匹配。' : '请选择或粘贴正文中只出现一次的完整句子。'}
        >
          <textarea rows={3} value={quote} onChange={(e) => edit(e.target.value)} />
        </Field>
        {names.length ? (
          <>
            <div className="cols">
              <Field label="支撑数据集">
                <Select items={names} value={dataset} onChange={(e) => setDataset(e.target.value)} />
              </Field>
              <Field label="支撑指标">
                <Select items={table.metrics} value={metric} onChange={(e) => set(e.target.value)} />
              </Field>
            </div>
            <div className="pairlist">
              {table.rows
                .filter((x) => x.cells[metric])
                .map((row) => (
                  <div key={row.method}>
                    <small>{row.method}</small>
                    <b>{format(row.cells[metric], 4)}</b>
                  </div>
                ))}
            </div>
            <p>
              请核对结论与上方数据。确认后将关联当前 {attachments.length}{' '}
              条来源，数值来源、指标方向或原句变化时会提示复核。
            </p>
          </>
        ) : (
          <p>请先导入实验记录。</p>
        )}
        {existing && (
          <Button
            tone="bare"
            icon={Unlink}
            onClick={async () => {
              await change(
                'claims',
                claims.filter((x) => x.id !== data.id),
              )
              close()
            }}
          >
            解除关联
          </Button>
        )}
      </div>
      <Submit disabled={!valid || !attachments.length} label="确认关联" onClick={confirm} />
    </Modal>
  )
}
export function Claims({ editor, text }) {
  const { p, open, runs } = useApp()
  const claims = p.claims || []
  function link() {
    const el = editor.current
    open('claim', { quote: text.slice(el.selectionStart, el.selectionEnd) })
  }
  function locate(quote) {
    const start = text.indexOf(quote)
    editor.current.focus()
    editor.current.setSelectionRange(start, start + quote.length)
  }
  return (
    <section className="box">
      <div className="between">
        <h3>结论溯源 · {claims.length}</h3>
        <Button tone="bare" icon={Link2} onClick={link}>
          关联原句
        </Button>
      </div>
      {!claims.length && <p>选中正文中的一句结论，关联支持它的实验指标。</p>}
      {claims.map((claim) => {
        const scoped = scopedRuns(runs, claim.taskId)
        const ids = evidence(scoped, claim.dataset, claim.metric).map((r) => r.id)
        const linked = new Set(claim.runIds || [])
        const changed =
          ids.length !== linked.size ||
          ids.some((id) => !linked.has(id)) ||
          (p.directions[claim.metric] ?? lower(claim.metric)) !== claim.minimize
        const found = match(text, claim.quote)
        const sources = new Set(claim.runIds)
        return (
          <div key={claim.id} className="snapshot">
            <div className="between">
              <b>
                {claim.dataset} · {claim.metric}
              </b>
              <em className={!found || changed ? 'bad' : 'good'}>
                {!found ? '原句已变动' : changed ? '来源已变动' : '已关联'}
              </em>
            </div>
            <p>{claim.quote}</p>
            <details>
              <summary>关联时的 {sources.size} 条来源</summary>
              {p.runs
                .filter((r) => sources.has(r.id))
                .map((r) => (
                  <button key={r.id} className="projectline" onClick={() => open('run', r)}>
                    {r.method} · {r.seed} · {r.metrics[claim.metric]}
                  </button>
                ))}
            </details>
            <div className="row">
              <Button disabled={!found} icon={LocateFixed} onClick={() => locate(claim.quote)}>
                定位
              </Button>
              <Button onClick={() => open('claim', claim)}>复核结论</Button>
            </div>
          </div>
        )
      })}
    </section>
  )
}
