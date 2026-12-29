import { useEffect, useMemo, useState } from 'react'
import { ClipboardList, Download, FolderOpen, Play, Plus, Trash2 } from 'lucide-react'
import { Button, Empty, Field, Head, Select, invoke, useApp } from './ui'
import { expandStudy, normalizeStudy, studyManifest, studyProgress, STUDY_KINDS, STUDY_STATES } from '../desktop/study.mjs'
import { Continuity } from './Continuity'
import { ExecutionPanel } from './ExecutionPanel'
import { PLAN_INTENT_EVENT, peekPlanIntent } from './ExecutionPanel'
import './study.css'

const newDataset = () => ({ id: crypto.randomUUID(), name: '', seeds: '1, 2, 3' })
const newVariant = (method = '') => ({ id: crypto.randomUUID(), method, params: '{}' })
const newDraft = (taskId = '') => ({
  title: '', taskId, kind: 'ablation', datasetArgument: 'dataset',
  datasets: [newDataset()], variants: [newVariant('Full')],
})

function StudyEditor({ taskId, onSave, onCancel }) {
  const { p } = useApp()
  const [draft, setDraft] = useState(() => newDraft(taskId))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  let plan = null
  let problem = ''
  try {
    plan = normalizeStudy({
      ...draft,
      datasets: draft.datasets.map(({ name, seeds }) => ({ name, seeds: seeds.trim().split(/[，,\s]+/).filter(Boolean) })),
      variants: draft.variants.map(({ method, params }) => ({ method, params: JSON.parse(params) })),
    })
  } catch (err) {
    problem = err.message
  }
  const rows = plan ? expandStudy(plan) : []
  function update(field, rowId, values) {
    setDraft((old) => ({ ...old, [field]: old[field].map((row) => row.id === rowId ? { ...row, ...values } : row) }))
  }
  function remove(field, rowId) {
    setDraft((old) => ({ ...old, [field]: old[field].filter((row) => row.id !== rowId) }))
  }
  async function submit(event) {
    event.preventDefault()
    if (!plan || busy) return
    setBusy(true)
    try { await onSave(plan) } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  return (
    <form className="box stack study-editor" onSubmit={submit}>
      <h2>设计实验方案</h2>
      <div className="study-fields">
        <Field label="方案名称"><input value={draft.title} maxLength={200} required onChange={(e) => setDraft({ ...draft, title: e.target.value })} /></Field>
        <Field label="关联任务"><Select value={draft.taskId} required
          items={[['', '请选择实验任务'], ...(p.tasks || []).map((task) => [task.id, task.title])]}
          onChange={(e) => setDraft({ ...draft, taskId: e.target.value })} /></Field>
        <Field label="实验类型"><Select value={draft.kind} items={Object.entries(STUDY_KINDS)}
          onChange={(e) => setDraft({ ...draft, kind: e.target.value })} /></Field>
      </div>
      <Field label="脚本的数据集参数名" hint="例如 dataset 或 data。程序将传递 --参数名 数据集值；仅单数据集可留空。">
        <input value={draft.datasetArgument} onChange={(e) => setDraft({ ...draft, datasetArgument: e.target.value })} />
      </Field>
      <div className="between"><h3>数据集与随机种子</h3>
        <Button type="button" icon={Plus} onClick={() => setDraft({ ...draft, datasets: [...draft.datasets, newDataset()] })}>添加数据集</Button>
      </div>
      {draft.datasets.map((row) => (
        <div className="study-edit-row" key={row.id}>
          <Field label="数据集"><input required value={row.name} onChange={(e) => update('datasets', row.id, { name: e.target.value })} /></Field>
          <Field label="种子"><input required value={row.seeds} onChange={(e) => update('datasets', row.id, { seeds: e.target.value })} /></Field>
          <Button icon={Trash2} type="button" tone="bare" title="移除数据集" disabled={draft.datasets.length === 1} onClick={() => remove('datasets', row.id)} />
        </div>
      ))}
      <div className="between"><h3>方法与配置</h3>
        <Button type="button" icon={Plus} onClick={() => setDraft({ ...draft, variants: [...draft.variants, newVariant()] })}>添加变体</Button>
      </div>
      {draft.variants.map((row) => (
        <div className="study-edit-row" key={row.id}>
          <Field label="方法名称"><input required value={row.method} onChange={(e) => update('variants', row.id, { method: e.target.value })} /></Field>
          <Field label="参数 JSON"><input className="mono" required value={row.params}
            onChange={(e) => update('variants', row.id, { params: e.target.value })} /></Field>
          <Button icon={Trash2} type="button" tone="bare" title="移除变体" disabled={draft.variants.length === 1} onClick={() => remove('variants', row.id)} />
        </div>
      ))}
      <p>方法名用于结果隔离，实际参数必须由你的脚本支持。每个数据集使用本行种子，所有变体共享这些种子。</p>
      {plan ? <div className="study-preview">
        <strong>共 {rows.length} 次运行，保存方案后仍需主动选择脚本并确认提交。</strong>
        <div className="table-scroll"><table><thead><tr><th>数据集</th><th>方法</th><th>种子</th><th>参数</th></tr></thead>
          <tbody>{rows.slice(0, 8).map((row, i) => <tr key={i}><td>{row.dataset}</td><td>{row.method}</td><td>{row.seed}</td>
            <td className="study-params">{JSON.stringify(row.params)}</td></tr>)}</tbody></table></div>
        {rows.length > 8 && <small>其余 {rows.length - 8} 次可在保存后查看完整运行清单。</small>}
      </div> : <small className="muted">{problem}</small>}
      {error && <p className="bad" role="alert">{error}</p>}
      <div className="row">
        <Button type="submit" tone="primary" disabled={!plan || busy}>确认范围并保存方案</Button>
        <Button type="button" disabled={busy} onClick={onCancel}>取消</Button>
      </div>
    </form>
  )
}

export function Study() {
  const { p, taskId, jobs, change, go, open, openTask, analyze, toast } = useApp()
  const studies = p.studies || []
  const tasks = p.tasks || []
  const [taskFilter, setTaskFilter] = useState(tasks.some((task) => task.id === taskId) ? taskId : '')
  const [selected, setSelected] = useState(studies.find((study) => study.taskId === taskId)?.id || '')
  const [editing, setEditing] = useState(false)
  const [statusFilter, setStatusFilter] = useState('all')
  const [limit, setLimit] = useState(50)
  const [retry, setRetry] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const scopedStudies = studies.filter((item) => !taskFilter || item.taskId === taskFilter)
  const study = scopedStudies.find((item) => item.id === selected) || scopedStudies[0]
  const linked = tasks.find((task) => task.id === study?.taskId)
  const progress = useMemo(() => study ? studyProgress(study, p, jobs) : null, [study, p, jobs])
  const rows = progress?.rows.filter((row) => statusFilter === 'all' || row.status === statusFilter) || []
  const eligible = (progress?.counts.missing || 0) + (retry ? progress?.counts.failed || 0 : 0)

  useEffect(() => {
    const intent = peekPlanIntent()
    const intended = intent && intent.projectId === p.id
      ? studies.find((item) => item.id === intent.studyId)
      : null
    if (intended) {
      setTaskFilter(intended.taskId || '')
      setSelected(intended.id)
    } else {
      setTaskFilter(tasks.some((task) => task.id === taskId) ? taskId : '')
      setSelected('')
    }
    setStatusFilter('all')
    setLimit(50)
    setRetry(false)
    setError('')
  }, [taskId, p.id])

  useEffect(() => {
    function onIntent(event) {
      const intent = event && event.detail
      if (!intent || intent.projectId !== p.id) return
      const target = studies.find((item) => item.id === intent.studyId)
      if (!target) return
      setTaskFilter(target.taskId || '')
      setSelected(target.id)
      setStatusFilter('all')
      setLimit(50)
      setRetry(false)
      setError('')
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener(PLAN_INTENT_EVENT, onIntent)
      return () => window.removeEventListener(PLAN_INTENT_EVENT, onIntent)
    }
    return undefined
  }, [p.id, p.studies])

  async function run(action) {
    if (busy) return
    setBusy(true)
    setError('')
    try { await action() } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  async function bind() {
    const script = await invoke('script')
    if (!script) return
    await invoke('studyBind', { id: p.id, studyId: study.id, script })
    toast('脚本版本已确认')
  }
  async function submit() {
    const outcome = await invoke('studySubmit', { id: p.id, studyId: study.id, retryFailed: retry })
    if (outcome.submitted) toast('已提交 ' + outcome.submitted + ' 次运行')
  }
  return (
    <div className="study-page">
      <Head title="实验方案" subtitle="把确认后的实验范围变成可跟踪、可续跑的任务清单。">
        <Button onClick={() => { openTask(linked?.id || taskFilter, 'study'); open('assistant') }}>与研究助手设计</Button>
        <Button icon={Plus} tone="primary" disabled={!tasks.length || editing} onClick={() => setEditing(true)}>新建方案</Button>
      </Head>
      <Continuity
        taskId={taskFilter}
        studyId={study && linked ? study.id : ''}
      />
      {!editing && <div className="box">
        <Field label="筛选实验任务"><Select value={taskFilter}
          items={[['', '全部实验任务'], ...tasks.map((task) => [task.id, task.title])]}
          onChange={(event) => { setTaskFilter(event.target.value); setSelected(''); setStatusFilter('all'); setError('') }} /></Field>
      </div>}
      {!tasks.length && <section className="box"><Empty icon={ClipboardList} title="先关联实验任务"
        detail="实验方案与结果使用同一任务编号，避免同名实验相互覆盖。">
        <Button onClick={() => go('tasks')}>前往实验任务</Button>
      </Empty></section>}
      {editing ? <StudyEditor taskId={tasks.some((task) => task.id === taskFilter) ? taskFilter : ''} onCancel={() => setEditing(false)}
        onSave={async (plan) => {
          const response = await change('study', { op: 'add', study: plan })
          const saved = response?.project?.studies?.[0]
          if (saved) { setTaskFilter(saved.taskId); setSelected(saved.id); setEditing(false); setStatusFilter('all'); toast('已保存运行清单') }
        }} /> : !study && tasks.length > 0 && <section className="box"><Empty icon={ClipboardList} title="还没有实验方案"
          detail="先确定数据集、变体和种子，保存后可以检查进度、导出清单并提交本地任务。">
          <Button tone="primary" onClick={() => setEditing(true)}>设计第一个方案</Button>
        </Empty></section>}
      {!editing && study && progress && <>
        <section className="box study-summary">
          <Field label="实验方案"><Select value={study.id} items={scopedStudies.map((item) => [item.id, item.title])}
            onChange={(e) => { setSelected(e.target.value); setStatusFilter('all'); setLimit(50); setRetry(false); setError('') }} /></Field>
          <div className="stack"><b>{STUDY_KINDS[study.kind]} · {linked?.title || '任务已移除'}</b>
            <div className="row wrap">
              {linked && <><Button tone="bare" onClick={() => openTask(linked.id)}>查看任务</Button>
                <Button tone="bare" onClick={() => analyze(linked.id)}>结果分析</Button></>}
              <Button icon={Download} onClick={() => invoke('export', { name: 'study-manifest.json', text: JSON.stringify(studyManifest(study), null, 2) })}
                >导出运行清单</Button>
              <Button icon={Download} onClick={() => invoke('studyRunner')}>导出批量脚本</Button>
              <Button icon={Trash2} tone="bare" title="删除方案" disabled={busy} onClick={() => {
                if (window.confirm('删除该实验方案？已存在的任务和结果会保留。'))
                  run(async () => { await change('study', { op: 'remove', id: study.id }); setSelected('') })
              }} />
            </div>
          </div>
        </section>
        <div className="study-counts">
          <div className="box"><small>计划运行</small><strong>{progress.total}</strong></div>
          {Object.entries(STUDY_STATES).filter(([status]) => progress.counts[status]).map(([status, label]) =>
            <button key={status} className={'box study-count' + (statusFilter === status ? ' selected' : '')}
              onClick={() => { setStatusFilter(statusFilter === status ? 'all' : status); setLimit(50) }}>
              <small>{label}</small><strong>{progress.counts[status]}</strong></button>)}
        </div>
        <ExecutionPanel
          studyId={study.id}
          taskId={linked?.id || study.taskId}
          study={study}
        />
        <section className="box stack">
          <h3>运行设置</h3>
          <p>{study.binding ? '脚本：' + study.binding.script : '尚未绑定执行脚本。先选择可信脚本并核对其参数接口。'}</p>
          {study.binding && <small className="mono">SHA-256 {study.binding.version}</small>}
          <p>{linked?.remote ? '远程任务可导出运行清单，在服务器上执行后同步结果。' :
            '本地队列每批最多 100 次，串行执行。已有匹配结果、未核对版本、配置冲突和在途任务都会跳过。'}</p>
          <details>
            <summary>在终端运行清单（可选并行）</summary>
            <p>将运行清单与批量脚本保存到实验目录，先预览命令。每次尝试在独立工作目录运行，训练脚本应自行正确定位数据，避免共享绝对输出路径。</p>
            <pre className="study-command">python run_study.py --manifest study-manifest.json --script train.py --output results/study-runs</pre>
            <p>确认范围、脚本及计算资源后，追加 <code>--execute --limit 1</code> 试跑。通过后可去掉限制，指定 <code>--workers 2</code> 或 <code>--devices 0,1</code>。只在明确需要补跑时使用 <code>--retry-failed</code>。</p>
          </details>
          <div className="row wrap">
            <Button icon={FolderOpen} disabled={busy || !linked || linked.remote} onClick={() => run(bind)}>
              {study.binding ? '重新确认脚本' : '选择 Python 脚本'}
            </Button>
            <label className="row"><input type="checkbox" checked={retry} onChange={(e) => setRetry(e.target.checked)} /> 同时重试失败项</label>
            <Button icon={Play} tone="primary" disabled={busy || !linked || linked.remote || !study.binding || !eligible}
              onClick={() => run(submit)}>提交下一批（{Math.min(eligible, 100)}）</Button>
            <Button tone="bare" onClick={() => go('experiments')}>查看运行队列</Button>
          </div>
          {error && <p className="bad" role="alert">{error}</p>}
        </section>
        <section className="box stack">
          <div className="between"><h3>运行明细 · {rows.length}</h3>
            <Select value={statusFilter} items={[['all', '全部状态'], ...Object.entries(STUDY_STATES)]}
              onChange={(e) => { setStatusFilter(e.target.value); setLimit(50) }} /></div>
          <div className="table-scroll">
            <table><thead><tr><th>数据集</th><th>方法</th><th>种子</th><th>参数</th><th>状态</th></tr></thead>
              <tbody>{rows.slice(0, limit).map((row) => (
                <tr key={JSON.stringify([row.dataset, row.method, row.seed])}>
                  <td>{row.dataset}</td><td>{row.method}</td><td>{row.seed}</td><td className="study-params">{JSON.stringify(row.params)}</td>
                  <td className={row.status === 'done' ? 'good' : ['conflict', 'failed', 'review'].includes(row.status) ? 'bad' : ''}>
                    {row.resultId ? <button className="link" onClick={() => open('run', p.runs.find((run) => run.id === row.resultId))}>
                      {STUDY_STATES[row.status]}</button> : row.jobId ? <button className="link" onClick={() => open('job', jobs.find((job) => job.id === row.jobId))}>
                      {STUDY_STATES[row.status]}</button> : STUDY_STATES[row.status]}
                  </td>
                </tr>
              ))}</tbody>
            </table>
          </div>
          {rows.length > limit && <Button onClick={() => setLimit((n) => n + 50)}>继续显示</Button>}
          {!rows.length && <p>当前状态没有运行项。</p>}
        </section>
      </>}
    </div>
  )
}
