import { useState, useRef, useEffect } from 'react'
import { Claims } from './Claims'
import bibtex from 'bibtex-parse-js'
import {
  Plus,
  BookOpen,
  LibraryBig,
  Search,
  Clipboard,
  FileUp,
  Paperclip,
  ExternalLink,
  Trash2,
  Download,
  Circle,
  CheckCircle2,
  FileText,
  ChartColumn,
  RefreshCw,
  CalendarDays,
  ListChecks,
} from 'lucide-react'
import { Button, Modal, Submit, Empty, Field, Tabs, Head, date, invoke, useApp, item } from './ui'
import { summarize, fingerprint, latex, scopedRuns, tableRunIds } from '../desktop/domain.mjs'

function Remove({ onClick }) {
  const [sure, set] = useState(false)
  return (
    <Button icon={Trash2} tone="bare danger" onClick={() => (sure ? onClick() : set(true))}>
      {sure ? '再次点击确认删除' : '删除'}
    </Button>
  )
}
export function Plans() {
  const { p, open, change } = useApp()
  const [filter, set] = useState('all')
  const rows = p.plans
    .filter((x) => filter === 'all' || (x.done ? 'done' : 'pending') === filter)
    .sort((a, b) => Number(a.done) - Number(b.done) || (a.due || 'z').localeCompare(b.due || 'z'))
  return (
    <>
      <Head
        title="研究计划"
        subtitle={p.plans.filter((x) => x.done).length + ' / ' + p.plans.length + ' 已完成'}
      >
        <Button icon={Plus} tone="primary" onClick={() => open('plan')}>
          添加计划
        </Button>
      </Head>
      <section className="box">
        <Tabs
          items={[
            ['all', '全部'],
            ['pending', '待完成'],
            ['done', '已完成'],
          ]}
          value={filter}
          onChange={set}
        />
        {!rows.length ? (
          <Empty
            icon={ListChecks}
            title="这里还没有计划"
            detail="记录研究假设、实验方案或下一步要验证的问题。"
          />
        ) : (
          rows.map((x) => (
            <div className="listline" key={x.id}>
              <Button
                title={x.done ? '重新打开' : '完成计划'}
                icon={x.done ? CheckCircle2 : Circle}
                tone={'bare ' + (x.done ? 'done' : '')}
                onClick={() =>
                  change(
                    'plans',
                    p.plans.map((y) => (y.id === x.id ? { ...y, done: !y.done } : y)),
                  )
                }
              />
              <button
                className={'grow textleft ' + (x.done ? 'complete' : '')}
                onClick={() => open('plan', x)}
              >
                <b>{x.title}</b>
                <p>{x.note}</p>
              </button>
              {x.due && (
                <small className="row">
                  <CalendarDays size={14} />
                  {x.due}
                </small>
              )}
            </div>
          ))
        )}
      </section>
    </>
  )
}
export function PlanEdit({ data }) {
  const { p, change, close } = useApp()
  const [plan, set] = useState(() => data || item({ title: '', note: '', due: '', done: false }))
  const bind = (k) => ({ value: plan[k], onChange: (e) => set({ ...plan, [k]: e.target.value }) })
  const save = async (value) => {
    await change('plans', value)
    close()
  }
  return (
    <Modal title={data ? '编辑计划' : '添加计划'}>
      <div className="stack">
        <Field label="计划名称">
          <input autoFocus {...bind('title')} placeholder="要验证的研究问题" />
        </Field>
        <Field label="备注">
          <textarea rows={5} {...bind('note')} placeholder="假设、对照方法、评价标准…" />
        </Field>
        <Field label="截止日期">
          <input type="date" {...bind('due')} />
        </Field>
        {data && <Remove onClick={() => save(p.plans.filter((x) => x.id !== data.id))} />}
      </div>
      <Submit
        disabled={!plan.title.trim()}
        onClick={() =>
          save(data ? p.plans.map((x) => (x.id === plan.id ? plan : x)) : [plan, ...p.plans])
        }
      />
    </Modal>
  )
}

function identity(x) {
  return (x.doi || x.title).trim().toLowerCase()
}
function bibEntry(p) {
  const fields = { ...p.raw, title: p.title, author: p.authors, year: p.year, doi: p.doi }
  return (
    '@' +
    (p.entryType || 'article') +
    '{' +
    (p.cite || 'ref' + p.id.slice(0, 8)) +
    ',\n' +
    Object.entries(fields)
      .filter(([, v]) => v)
      .map(([k, v]) => '  ' + k + ' = {' + v + '}')
      .join(',\n') +
    '\n}'
  )
}
export function Library() {
  const { p, open, change, toast } = useApp()
  const [q, setQ] = useState('')
  const [remote, setRemote] = useState(null)
  const [busy, setBusy] = useState(false)
  const local = p.papers.filter((x) =>
    [x.title, x.authors, x.year, x.notes, x.doi].join(' ').toLowerCase().includes(q.toLowerCase()),
  )
  const list = remote || local
  const seen = new Set(p.papers.map(identity))
  async function add(rows) {
    if (!rows) return
    const fresh = rows.filter((x) => {
      if (seen.has(identity(x))) return false
      seen.add(identity(x))
      return true
    })
    if (fresh.length) await change('papers', [...fresh, ...p.papers])
    toast('已添加 ' + fresh.length + ' 篇，跳过 ' + (rows.length - fresh.length) + ' 篇重复文献')
  }
  async function search() {
    if (!q.trim() || busy) return
    setBusy(true)
    try {
      setRemote(await invoke('search', { query: q }))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Head title="文献库" subtitle={p.papers.length + ' 篇已收藏的文献'}>
        <Button
          disabled={busy}
          icon={RefreshCw}
          onClick={async () => {
            setBusy(true)
            try {
              const result = await invoke('zotero', { id: p.id })
              await change('papers', result.papers)
              setRemote(null)
              setQ('')
              toast('已从 Zotero 同步 ' + result.total + ' 篇文献，保留项目笔记')
            } finally {
              setBusy(false)
            }
          }}
        >
          同步 Zotero
        </Button>
        <Button
          icon={FileUp}
          onClick={async () => {
            const text = await invoke('bib')
            if (!text) return
            const entries = bibtex.toJSON(text).filter((e) => e.entryTags?.title)
            if (!entries.length) throw Error('找不到含标题的文献记录')
            await add(
              entries.map(({ citationKey, entryType, entryTags: t }) =>
                item({
                  title: t.title,
                  authors: t.author || '',
                  year: t.year || '',
                  doi: t.doi || '',
                  cite: citationKey,
                  notes: '',
                  raw: t,
                  entryType,
                }),
              ),
            )
          }}
        >
          导入 BibTeX
        </Button>
        <Button icon={Plus} tone="primary" onClick={() => open('paper')}>
          添加文献
        </Button>
      </Head>
      <section className="box">
        <div className="row">
          <input
            className="grow"
            placeholder="在项目中查找标题、作者、DOI 或笔记"
            value={q}
            disabled={busy}
            onChange={(e) => {
              setQ(e.target.value)
              setRemote(null)
            }}
          />
          <Button icon={Search} disabled={!q.trim() || busy} onClick={search}>
            {busy ? '检索中…' : '联网检索 Crossref'}
          </Button>
        </div>
        <div className="between rowtitle">
          <h3>
            {remote ? 'Crossref 检索结果' : '项目文献'} · {list.length}
          </h3>
          {remote ? (
            <Button
              tone="bare"
              onClick={() => {
                setRemote(null)
                setQ('')
              }}
            >
              返回文献库
            </Button>
          ) : (
            <Button
              tone="bare"
              icon={Download}
              disabled={!local.length}
              onClick={() =>
                invoke('export', { name: 'references.bib', text: local.map(bibEntry).join('\n\n') })
              }
            >
              导出 BibTeX
            </Button>
          )}
        </div>
        {!list.length ? (
          <Empty
            icon={LibraryBig}
            title={q ? '暂无匹配结果' : '建立项目文献库'}
            detail="可导入 Zotero 导出的 .bib 文件，或输入关键词联网搜索。"
          />
        ) : (
          list.map((x) => (
            <div className="listline" key={x.id}>
              <span className="symbol">
                <BookOpen size={18} />
              </span>
              {remote ? (
                <div className="grow">
                  <b>{x.title}</b>
                  <p>
                    {x.authors} · {x.year}
                  </p>
                </div>
              ) : (
                <button className="textleft grow" onClick={() => open('paper', x)}>
                  <b>{x.title}</b>
                  <p>
                    {x.authors} {x.year} {x.notes && ' · ' + x.notes}
                  </p>
                </button>
              )}
              {x.doi && (
                <Button
                  icon={ExternalLink}
                  title="打开 DOI"
                  tone="bare"
                  onClick={() => invoke('doi', { doi: x.doi })}
                />
              )}
              {remote ? (
                <Button disabled={seen.has(identity(x))} onClick={() => add([x])}>
                  {seen.has(identity(x)) ? '已收藏' : '收藏'}
                </Button>
              ) : (
                <>
                  {(x.file || x.attachment) && (
                    <Button icon={FileText} onClick={() => invoke('view', { id: p.id, paper: x.id })}>
                      PDF
                    </Button>
                  )}
                  <Button
                    title="复制 LaTeX 引用"
                    icon={Clipboard}
                    tone="bare"
                    onClick={async () => {
                      await navigator.clipboard.writeText(
                        '\\cite{' + (x.cite || 'ref' + x.id.slice(0, 8)) + '}',
                      )
                      toast('已复制引用')
                    }}
                  />
                </>
              )}
            </div>
          ))
        )}
      </section>
    </>
  )
}
export function PaperEdit({ data }) {
  const { p, change, close } = useApp()
  const [paper, set] = useState(
    () => data || item({ title: '', authors: '', year: '', cite: '', doi: '', notes: '' }),
  )
  const bind = (k) => ({
    value: paper[k] || '',
    onChange: (e) => set({ ...paper, [k]: e.target.value }),
  })
  const save = async (rows) => {
    await change('papers', rows)
    close()
  }
  return (
    <Modal title={data ? '文献与笔记' : '添加文献'} wide>
      <div className="stack">
        <Field label="标题">
          <input autoFocus {...bind('title')} />
        </Field>
        <Field label="作者">
          <input {...bind('authors')} />
        </Field>
        <div className="cols">
          <Field label="年份">
            <input {...bind('year')} />
          </Field>
          <Field label="引用键">
            <input placeholder={'ref' + paper.id.slice(0, 8)} {...bind('cite')} />
          </Field>
        </div>
        <Field label="DOI">
          <input {...bind('doi')} placeholder="10.…" />
        </Field>
        <Field label="我的注释 · 阅读笔记" hint="保存在当前项目中，文献列表可直接搜索">
          <textarea rows={4} {...bind('notes')} />
        </Field>
        <Button
          icon={Paperclip}
          onClick={async () => {
            const file = await invoke('pdf')
            if (file)
              set({ ...paper, file, title: paper.title || file.split(/[\\/]/).pop().slice(0, -4) })
          }}
        >
          {paper.file || '关联本地 PDF'}
        </Button>
        {data && <Remove onClick={() => save(p.papers.filter((x) => x.id !== paper.id))} />}
      </div>
      <Submit
        disabled={!paper.title.trim()}
        onClick={() =>
          save(data ? p.papers.map((x) => (x.id === paper.id ? paper : x)) : [paper, ...p.papers])
        }
      />
    </Modal>
  )
}

export function Manuscript() {
  const { p, runs, change, go, toast, open } = useApp()
  const [text, setText] = useState(p.manuscript)
  const [status, setStatus] = useState('已保存到本机')
  const sequence = useRef(0)
  const editor = useRef()
  useEffect(() => {
    if (status === '已保存到本机') setText(p.manuscript)
  }, [p.manuscript, status])
  async function save(value, snapshots) {
    const version = ++sequence.current
    setText(value)
    setStatus('保存中…')
    try {
      if (snapshots) await change('document', { manuscript: value, snapshots })
      else await change('manuscript', value)
      if (version === sequence.current) setStatus('已保存到本机')
    } catch (e) {
      setStatus('保存失败，请导出当前内容')
      throw e
    }
  }
  const linked = p.snapshots
    .filter((x) => text.includes('% evident:' + x.id + '\n'))
    .map((x) => {
      const table = summarize(scopedRuns(runs, x.taskId), x.dataset)
      const block = '% evident:' + x.id + '\n' + x.tex + '\n% end:' + x.id
      return {
        ...x,
        block,
        changed: !text.includes(block),
        table,
        stale: fingerprint(table, p.directions) !== x.fingerprint,
      }
    })
  async function refresh(x) {
    const table = summarize(scopedRuns(runs, x.taskId), x.dataset)
    const tex = latex(table, p.directions, x.precision)
    const saved = p.snapshots.map((s) =>
      s.id === x.id
        ? {
            ...s,
            taskId: x.taskId || '',
            at: new Date().toISOString(),
            tex,
            runIds: tableRunIds(table),
            fingerprint: fingerprint(table, p.directions),
          }
        : s,
    )
    await save(
      text.replace(x.block, () => '% evident:' + x.id + '\n' + tex + '\n% end:' + x.id),
      saved,
    )
  }
  return (
    <>
      <Head title="论文工作室" subtitle={status + ' · ' + text.length + ' 字符'}>
        <Button onClick={() => go('table')}>速绘表格</Button>
        <Button icon={ChartColumn} onClick={() => go('results')}>
          选择结果表
        </Button>
        <Button
          icon={Download}
          tone="primary"
          onClick={() => invoke('export', { name: p.name + '.tex', text })}
        >
          导出 .tex
        </Button>
      </Head>
      <div className="studio">
        <section className="box editor">
          <div className="between">
            <h3>LaTeX 源码</h3>
            <Button
              icon={Clipboard}
              tone="bare"
              onClick={async () => {
                await navigator.clipboard.writeText(text)
                toast('已复制全文')
              }}
            >
              复制
            </Button>
          </div>
          <textarea
            ref={editor}
            spellCheck={false}
            value={text}
            onChange={(e) => save(e.target.value)}
            placeholder={'\\section{引言}\n\n在这里撰写论文，或从结果分析插入表格。'}
          />
        </section>
        <div className="stack">
          <Claims editor={editor} text={text} />
          <section className="box">
            <h3>表格复核 · {linked.length}</h3>
            {!linked.length && <p>在结果分析中插入表格后，可跟踪数据来源和数值变化。</p>}
            {linked.map((x) => (
              <div className="snapshot" key={x.id}>
                <div className="between">
                  <b>{x.dataset}</b>
                  <em className={x.changed || x.stale ? 'bad' : 'good'}>
                    {x.changed ? '手动修改' : x.stale ? '需要复核' : '已核对'}
                  </em>
                </div>
                <small>
                  {date(x.at)} · {(x.runIds || []).length} 条来源
                  {x.taskId ? ' · 任务 ' + x.taskId : ' · 全项目'}
                </small>
                <details>
                  <summary>来源记录</summary>
                  {p.runs
                    .filter((r) => (x.runIds || []).includes(r.id))
                    .map((r) => (
                      <button className="projectline" key={r.id} onClick={() => open('run', r)}>
                        {r.method} · Seed {r.seed}
                      </button>
                    ))}
                </details>
                {x.stale && !x.changed && !!x.table.rows.length && (
                  <Button icon={RefreshCw} onClick={() => refresh(x)}>
                    使用最新结果更新
                  </Button>
                )}
                {x.changed && <small>保留手动编辑，请对照数据复核。</small>}
              </div>
            ))}
          </section>
          <section className="box">
            <h3>插入文献引用</h3>
            {!p.papers.length && (
              <Button tone="bare" icon={LibraryBig} onClick={() => go('library')}>
                前往文献库
              </Button>
            )}
            {p.papers.map((x) => (
              <button
                className="projectline"
                key={x.id}
                onClick={() => {
                  const el = editor.current
                  const token = '\\cite{' + (x.cite || 'ref' + x.id.slice(0, 8)) + '}'
                  const start = el.selectionStart
                  save(text.slice(0, start) + token + text.slice(el.selectionEnd))
                  requestAnimationFrame(() => {
                    el.focus()
                    el.setSelectionRange(start + token.length, start + token.length)
                  })
                }}
              >
                {x.title}
              </button>
            ))}
          </section>
        </div>
      </div>
    </>
  )
}
