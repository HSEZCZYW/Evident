import { useMemo, useState } from 'react'
import { BookOpen, ClipboardCheck, Download, GraduationCap, Plus, Trash2 } from 'lucide-react'
import { Button, Empty, Field, Head, Select, date, invoke, useApp } from './ui'
import { MENTOR_KINDS, MENTOR_MODES, mentorMarkdown, mentorState, researchEvidence, reviewIsStale } from '../desktop/mentor.mjs'
import './mentor.css'

const FILTERS = [
  ['all', '全部记录'],
  ['decision', '研究决策'],
  ['principle', '科研原则'],
  ['review', '证据复核'],
]

export function Mentor() {
  const { p, taskId, runs, change, open, openTask, analyze, go, toast, select } = useApp()
  const tasks = p.tasks || []
  const mentor = mentorState(p)
  const [scope, setScope] = useState(tasks.some((task) => task.id === taskId) ? taskId : '')
  const [dataset, setDataset] = useState('')
  const [filter, setFilter] = useState('all')
  const [tab, setTab] = useState('evidence')
  const [draft, setDraft] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const currentScope = tasks.some((task) => task.id === scope) ? scope : ''
  const selectedTask = tasks.find((task) => task.id === currentScope)
  const datasets = [...new Set(runs.filter((run) => !currentScope || run.taskId === currentScope).map((run) => run.dataset))]
  const currentDataset = datasets.includes(dataset) ? dataset : ''
  const review = useMemo(() => researchEvidence(p, { taskId: currentScope, dataset: currentDataset }),
    [p, currentScope, currentDataset])
  const entries = mentor.entries.filter((entry) =>
    (!currentScope || entry.taskId === currentScope) &&
    (!currentDataset || !entry.dataset || entry.dataset === currentDataset) &&
    (filter === 'all' || entry.kind === filter))

  async function edit(action, message) {
    setBusy(true)
    setError('')
    try {
      const response = await change('mentor', action)
      if (!response) return false
      if (message) toast(message)
      return true
    } catch (err) {
      setError(err.message)
      return false
    } finally {
      setBusy(false)
    }
  }
  function askMentor() {
    select(currentDataset)
    if (selectedTask) openTask(selectedTask.id, 'mentor')
    else openTask('', 'mentor')
    open('assistant')
  }
  function selectScope(value) {
    setScope(value)
    setDataset('')
    setDraft(null)
  }
  async function saveDraft(event) {
    event.preventDefault()
    if (await edit({ op: 'add', ...draft, owner: 'researcher', taskId: currentScope, dataset: currentDataset }, '已保存科研记录'))
      setDraft(null)
  }
  function startDraft(kind) {
    setTab('journal')
    setFilter('all')
    setDraft({ kind, title: '', text: '' })
  }

  return (
    <div className="mentor-page">
      <Head title="科研导师" subtitle="核对实验证据，保存研究判断，积累可复用的方法论。">
        <Button icon={GraduationCap} onClick={askMentor}>与研究助手讨论</Button>
        <Button icon={Plus} tone="primary" disabled={busy} onClick={() => startDraft('decision')}>记录决策</Button>
      </Head>
      <section className="box mentor-settings">
        <Field label="导师模式" hint="仅在该项目启用。伴随或简洁指导会将相关已保存原则与决策标题作为模型参考。">
          <Select value={mentor.mode} disabled={busy}
            items={Object.entries(MENTOR_MODES)}
            onChange={(event) => edit({ op: 'mode', mode: event.target.value }, '导师模式已更新')} />
        </Field>
        <Field label="研究范围">
          <Select value={currentScope} items={[['', '全项目'], ...tasks.map((task) => [task.id, task.title])]}
            onChange={(event) => selectScope(event.target.value)} />
        </Field>
        <Field label="数据集">
          <Select value={currentDataset} items={[['', '全部数据集'], ...datasets]}
            onChange={(event) => { setDataset(event.target.value); setDraft(null) }} />
        </Field>
      </section>
      {error && <p className="mentor-error" role="alert">{error}</p>}
      <div className="mentor-tabs" role="group" aria-label="导师工作区">
        <Button tone={tab === 'evidence' ? 'primary' : 'bare'} icon={ClipboardCheck}
          onClick={() => setTab('evidence')}>证据检查</Button>
        <Button tone={tab === 'journal' ? 'primary' : 'bare'} icon={BookOpen}
          onClick={() => setTab('journal')}>决策与原则 · {mentor.entries.length}</Button>
      </div>
      {tab === 'evidence' ? (
        <>
          <div className="mentor-metrics">
            <div className="box"><small>有效实验记录</small><strong>{review.runIds.length}</strong></div>
            <div className="box"><small>独立实验组</small><strong>{review.groups.length}</strong></div>
            <div className="box"><small>待核对事项</small><strong>{review.issues.length}</strong></div>
          </div>
          <section className="box stack">
            <div className="between">
              <h3>本地证据检查</h3>
              <Button icon={ClipboardCheck} disabled={busy}
                onClick={async () => {
                  if (await edit({ op: 'add', kind: 'review', taskId: currentScope, dataset: currentDataset }, '已保存本次复核')) {
                    setFilter('all')
                    setTab('journal')
                  }
                }}>保存复核记录</Button>
            </div>
            {!review.issues.length && <p className="good">当前检查没有发现所列类型的异常。</p>}
            {review.issues.map((issue, index) => (
              <div key={index} className="mentor-issue">
                <span className="mentor-issue-dot" aria-hidden="true" />
                <p>{issue.message}</p>
                {issue.code.startsWith('claim') || issue.code === 'table-source' ?
                  <Button tone="bare" onClick={() => go('writing')}>论文复核</Button> :
                  tasks.some((task) => task.id === issue.taskId) ?
                    <Button tone="bare" onClick={() => analyze(issue.taskId)}>查看结果</Button> : null}
              </div>
            ))}
            <p className="muted">检查涉及重复运行、指标缺失、配对覆盖、配置一致性和论文关联变更。因果归因、训练公平性和证据强度仍需研究者判断。</p>
          </section>
          {!!review.groups.length && <section className="box stack">
            <h3>按实验任务与数据集核对</h3>
            <div className="table-scroll">
              <table>
                <thead><tr><th>实验任务</th><th>数据集</th><th>记录数</th><th>方法数</th><th>指标数</th><th /></tr></thead>
                <tbody>{review.groups.map((group) => (
                  <tr key={JSON.stringify([group.taskId, group.dataset])}>
                    <td>{group.task}</td><td>{group.dataset}</td><td>{group.runs}</td><td>{group.methods}</td><td>{group.metrics}</td>
                    <td><Button tone="bare" onClick={() => {
                      if (group.taskId && tasks.some((task) => task.id === group.taskId)) openTask(group.taskId)
                      else analyze('')
                    }}>打开</Button></td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          </section>}
        </>
      ) : (
        <section className="box stack">
          <div className="row wrap">
            {FILTERS.map(([value, label]) =>
              <Button key={value} tone={filter === value ? 'primary' : 'bare'} onClick={() => setFilter(value)}>{label}</Button>)}
            <div className="space" />
            <Button icon={Plus} disabled={busy} onClick={() => startDraft('principle')}>记录原则</Button>
            <Button icon={Download} disabled={!entries.length} onClick={() =>
              invoke('export', { name: 'research-mentor.md', text: mentorMarkdown(p, entries) })}>导出 Markdown</Button>
          </div>
          {draft && <form className="mentor-entry-form stack" onSubmit={saveDraft}>
            <h3>{MENTOR_KINDS[draft.kind]} · {selectedTask?.title || '全项目'}</h3>
            <Field label="标题"><input required maxLength={200} value={draft.title}
              onChange={(event) => setDraft({ ...draft, title: event.target.value })} /></Field>
            <Field label={draft.kind === 'decision' ? '选择、理由和待核实的证据' : '原则、适用条件和依据'}>
              <textarea required rows={5} maxLength={20000} value={draft.text}
                onChange={(event) => setDraft({ ...draft, text: event.target.value })} />
            </Field>
            <div className="row">
              <Button type="submit" tone="primary" disabled={busy || !draft.title.trim() || !draft.text.trim()}>保存记录</Button>
              <Button type="button" disabled={busy} onClick={() => setDraft(null)}>取消</Button>
            </div>
          </form>}
          {!entries.length && <Empty icon={BookOpen} title="当前范围暂无记录" detail="记录实验选择、依据和复盘结果，后续可以追溯。" />}
          {entries.map((entry) => {
            const linked = tasks.find((task) => task.id === entry.taskId)
            const sameScope = entry.taskId === currentScope && entry.dataset === currentDataset
            return (
              <article key={entry.id} className="mentor-record">
                <div className="between">
                  <div><h3>{entry.title}</h3><small>{MENTOR_KINDS[entry.kind]} · {entry.owner === 'researcher' ? '研究者记录' : 'AI 建议（经确认保存）'} · {date(entry.at)}</small></div>
                  <Button icon={Trash2} tone="bare" title="删除记录" disabled={busy} onClick={() => {
                    if (window.confirm('删除这条科研记录？')) edit({ op: 'remove', id: entry.id }, '已删除记录')
                  }} />
                </div>
                <p className="mentor-record-text">{entry.text}</p>
                <div className="row wrap">
                  {linked ? <Button tone="bare" onClick={() => openTask(linked.id)}>{linked.title}</Button> :
                    <small>{entry.taskId ? '原实验任务已移除' : '全项目'}</small>}
                  {entry.dataset && <small>{entry.dataset}</small>}
                  {entry.kind === 'review' && <>
                    <small>关联 {entry.runIds.length} 条运行记录</small>
                    {sameScope ? <span className={reviewIsStale(entry, review) ? 'bad' : 'good'}>
                      {reviewIsStale(entry, review) ? '需要重新复核' : '与当前检查一致'}
                    </span> : null}
                  </>}
                </div>
              </article>
            )
          })}
        </section>
      )}
    </div>
  )
}
