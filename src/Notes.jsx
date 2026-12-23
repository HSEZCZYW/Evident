import { useState, useEffect, useRef } from 'react'
import ReactMarkdown from 'react-markdown'
import gfm from 'remark-gfm'
import {
  FileUp,
  Plus,
  FileText,
  Download,
  FolderOpen,
  RefreshCw,
  ArrowUpRight,
  Check,
} from 'lucide-react'
import {
  Button,
  Head,
  Field,
  Modal,
  Empty,
  Submit,
  Tabs,
  Select,
  invoke,
  useApp,
  item,
  date,
} from './ui'
import { Plans } from './Research'
import { taskStatus, TASK_STATUSES } from '../desktop/domain.mjs'
const io = (id, op, data = {}) => invoke('workspace', { id, op, ...data })
const flow = (id, op, data = {}) => invoke('flow', { id, op, ...data })
export function Markdown({ text }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[gfm]}
        components={{
          img: ({ alt }) => <span>{alt}</span>,
          a: ({ children }) => <span>{children}</span>,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
}
export function PlanHub() {
  const [tab, set] = useState('todo')
  return (
    <>
      <div className="row sectiontabs">
        <Tabs
          items={[
            ['todo', '待办清单'],
            ['journal', '研究日志'],
          ]}
          value={tab}
          onChange={set}
        />
      </div>
      {tab === 'todo' ? <Plans /> : <Journal />}
    </>
  )
}
function Journal() {
  const { p, change } = useApp()
  const [current, set] = useState(p.journals?.[0])
  const [draft, edit] = useState(null)
  const [q, search] = useState('')
  const notes = p.journals || []
  async function save() {
    const row = { ...draft, at: new Date().toISOString() }
    await change('journals', [row, ...notes.filter((n) => n.id !== row.id)])
    set(row)
    edit(null)
  }
  return (
    <>
      <Head title="研究日志" subtitle="Markdown · 按最近编辑排序">
        <Button
          icon={FileUp}
          disabled={!!draft}
          onClick={async () => {
            const f = await invoke('markdown')
            if (f) edit(item(f))
          }}
        >
          读取 Markdown
        </Button>
        <Button
          tone="primary"
          disabled={!!draft}
          icon={Plus}
          onClick={() =>
            edit(
              item({
                title: new Date().toLocaleDateString('sv-SE') + ' 研究日志',
                text: '## 今日进展\n\n\n## 观察与问题\n\n\n## 下一步\n\n- [ ] ',
              }),
            )
          }
        >
          新建日志
        </Button>
      </Head>
      <div className="notebook">
        <section className="box">
          <input value={q} placeholder="搜索日志" onChange={(e) => search(e.target.value)} />
          {notes
            .filter((n) => (n.title + n.text).includes(q))
            .map((n) => (
              <button
                disabled={!!draft}
                className={'noteitem ' + (n.id === current?.id ? 'selected' : '')}
                key={n.id}
                onClick={() => set(n)}
              >
                <b>{n.title}</b>
                <small>{date(n.at)}</small>
              </button>
            ))}
        </section>
        <section className="box stack">
          {draft ? (
            <>
              <input value={draft.title} onChange={(e) => edit({ ...draft, title: e.target.value })} />
              <textarea
                rows={16}
                className="mono"
                value={draft.text}
                onChange={(e) => edit({ ...draft, text: e.target.value })}
              />
              <div className="row">
                <Button onClick={() => edit(null)}>取消</Button>
                <Button tone="primary" disabled={!draft.title.trim()} onClick={save}>
                  保存日志
                </Button>
              </div>
              <Markdown text={draft.text} />
            </>
          ) : current ? (
            <>
              <div className="between wrap">
                <h2>{current.title}</h2>
                <div className="row">
                  <Button onClick={() => edit(current)}>编辑</Button>
                  <Button
                    icon={Download}
                    onClick={() => invoke('export', { name: current.title + '.md', text: current.text })}
                  >
                    导出 .md
                  </Button>
                </div>
              </div>
              <Markdown text={current.text} />
            </>
          ) : (
            <Empty title="选择或创建研究日志" />
          )}
        </section>
      </div>
    </>
  )
}

export function NewTask({ data }) {
  const { p, close, change } = useApp()
  const [dir, pick] = useState('')
  const [create, set] = useState(true)
  const [title, name] = useState('')
  const [text, edit] = useState('')
  const [plan, bind] = useState('')
  const [remote, host] = useState('')
  const [server, update] = useState(null)
  useEffect(() => {
    io(p.id, 'status').then(update)
  }, [])
  async function submit() {
    const path = create ? await io(p.id, 'create', { file: dir, title, text, remote }) : dir
    if (p.tasks?.some((t) => t.path === path && t.remote === remote)) throw Error('该目录已在任务列表中')
    const task = item({ title: title.trim() || path.split(/[\\/]/).pop() || path, path, remote, plan })
    await change('tasks', [task, ...(p.tasks || [])])
    data.select(task.id)
    close()
  }
  return (
    <Modal title="添加实验任务" wide>
      <div className="stack">
        <Tabs
          items={[
            [true, '创建标准目录'],
            [false, '关联已有目录'],
          ]}
          value={create}
          onChange={set}
        />
        <p>
          每个任务独立存放 TASK.md、results、analysis、figures 和
          logs。已有目录保留原结构，按文件名与内容识别。
        </p>
        {server?.name && (
          <Select
            value={remote}
            items={[['', '本机'], server.name]}
            onChange={(e) => {
              host(e.target.value)
              pick(e.target.value ? server.home : '')
            }}
          />
        )}
        <Field label={create ? '父目录' : '实验目录'}>
          <div className="row">
            <input value={dir} onChange={(e) => pick(e.target.value)} />
            {!remote && (
              <Button
                icon={FolderOpen}
                onClick={async () => {
                  const f = await invoke('directory')
                  if (f) pick(f)
                }}
              >
                选择
              </Button>
            )}
          </div>
        </Field>
        <Field label="关联待办">
          <Select
            value={plan}
            items={[['', '无'], ...p.plans.map((x) => [x.id, x.title])]}
            onChange={(e) => {
              const t = p.plans.find((x) => x.id === e.target.value)
              bind(e.target.value)
              if (t) {
                name(t.title)
                edit(t.note)
              }
            }}
          />
        </Field>
        <Field label={create ? '任务名称 / 文件夹名' : '显示名（可选）'}>
          <input value={title} onChange={(e) => name(e.target.value)} />
        </Field>
        {create && (
          <Field label="GPT 任务说明 · Markdown">
            <textarea
              rows={7}
              value={text}
              onChange={(e) => edit(e.target.value)}
              placeholder={'粘贴研究目标、对照方法和验收标准…\n- [ ] 运行实验\n- [ ] 生成分析报告'}
            />
          </Field>
        )}
      </div>
      <Submit
        label={create ? '创建任务' : '关联任务'}
        disabled={!dir || (create && !title.trim())}
        onClick={submit}
      />
    </Modal>
  )
}

function TaskDetail({ task, summary, offline: offlineProp, error, reload }) {
  const { p, change, open, files, toast, plot, analyze, go, jobs, focusTask, watchSeq, taskTab, setTaskTab } = useApp()
  const tab = taskTab || 'task'
  const view = (next) => setTaskTab(next)
  const [draft, edit] = useState('')
  const [writing, write] = useState(false)
  const [stale, setStale] = useState([])
  const [remoteInfo, setRemote] = useState(null)
  const [syncMin, setSync] = useState(
    task.syncMinutes == null ? '' : String(task.syncMinutes),
  )
  const [pending, setPending] = useState('')
  const [actionError, setActionError] = useState('')
  const [syncTip, setSyncTip] = useState('')
  const [pendingConfig, setPendingConfig] = useState(null)
  const busyRef = useRef('')
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const { path: file, remote } = task
  const offline = !!summary?.offline || !!offlineProp
  const rootFile = offline ? task.mirror || file : file
  const rootRemote = offline ? '' : remote
  const items = summary?.items || []
  const reports = items.filter(
    (x) => /\.md$/i.test(x.name) && !/^(task|plan|任务说明)\.md$/i.test(x.name),
  )
  const dataFiles = items.filter(
    (x) => /\.(csv|tsv|jsonl?|xlsx)$/i.test(x.name) && !/\.plot\.json$/i.test(x.name),
  )
  const csvFiles = dataFiles.filter((x) => /\.(csv|tsv)$/i.test(x.name))
  const importFiles = dataFiles.filter((x) => /\.(csv|tsv|jsonl?)$/i.test(x.name))
  const scripts = items.filter(
    (x) => /\.py$/i.test(x.name) && !/\.plot\.py$/i.test(x.name),
  )
  const logs = items.filter((x) => /\.(log|txt|out|err)$/i.test(x.name))
  const figures = items.filter(
    (x) => /\.(png|pdf|svg)$/i.test(x.name) || /\.plot\.json$/i.test(x.name),
  )
  const list =
    tab === 'analysis'
      ? reports
      : tab === 'results'
        ? dataFiles
        : tab === 'scripts'
          ? scripts
          : tab === 'logs'
            ? logs
            : tab === 'figures'
              ? figures
              : items
  const runs = p.runs.filter((r) => r.taskId === task.id)
  const plan = p.plans.find((x) => x.id === task.plan)
  const status = taskStatus(task, summary, jobs)
  const done = status === 'done'
  useEffect(() => {
    focusTask(task.id)
    let cancel = false
    flow(p.id, 'stale', { taskId: task.id })
      .then((r) => {
        if (!cancel) setStale(r?.stale || [])
      })
      .catch(() => {
        if (!cancel) setStale([])
      })
    return () => {
      cancel = true
    }
  }, [task.id, summary?.items?.length, watchSeq])
  async function run(key, fn) {
    if (busyRef.current) return
    busyRef.current = key
    setPending(key)
    setActionError('')
    try {
      await fn()
    } catch (e) {
      if (alive.current) setActionError(e?.message || String(e))
    } finally {
      busyRef.current = ''
      if (alive.current) setPending('')
    }
  }
  async function handoff() {
    const destination = (remote ? remote + ' ' : '') + file
    const brief = [
      '请在以下实验目录完成任务并保留已有产物。',
      destination,
      summary.task,
      '将原始数据和汇总 CSV 放入 results，图放入 figures，运行日志放入 logs，分析报告放入 analysis/*.md。',
      '报告记录运行命令、数据来源、配置、种子、指标与异常。用于导入的 CSV 包含 dataset、method、seed 和数值指标列，不同配置使用不同方法名。',
      '完成后在 TASK.md 更新勾选项与状态。只有验收通过才标记“状态：已完成”。',
    ].join('\n\n')
    await navigator.clipboard.writeText(brief)
    toast('任务说明和目录约定已复制')
  }
  async function toggle() {
    await change(
      'tasks',
      p.tasks.map((t) => (t.id === task.id ? { ...t, done: !done } : t)),
    )
  }
  async function save() {
    await run('save', async () => {
      const name = 'analysis-' + new Date().toISOString().replace(/[.:]/g, '-') + '.md'
      const parent = await io(p.id, 'list', { file: rootFile, remote: rootRemote })
      if (!alive.current) return
      const folder = parent.entries.find((e) => e.dir && e.name === 'analysis')?.path || rootFile
      await io(p.id, 'saveNote', { file: folder, remote: rootRemote, name, text: draft })
      if (!alive.current) return
      write(false)
      edit('')
      reload()
    })
  }
  async function plotItem(x) {
    await run('plot:' + x.path, async () => {
      const text = await io(p.id, 'text', { file: x.path, remote: x.remote })
      if (!alive.current) return
      plot({
        name: x.name,
        text,
        taskId: task.id,
        source: x.sourcePath || x.path,
      })
    })
  }
  async function importItem(x) {
    await run('import:' + x.path, async () => {
      const result = await io(p.id, 'results', {
        file: x.path,
        remote: x.remote,
        taskId: task.id,
      })
      if (!alive.current) return
      open('import', result)
    })
  }
  async function readPlotConfig(x) {
    await run('readPlot:' + x.path, async () => {
      const saved = await flow(p.id, 'readPlot', { taskId: task.id, file: x.path })
      if (!alive.current) return
      const rows = Array.isArray(saved?.rows) ? saved.rows : []
      if (!rows.length) {
        setPendingConfig({
          config: saved?.config ?? null,
          source: saved?.source,
          name: saved?.name,
          file: x.path,
        })
        return
      }
      setPendingConfig(null)
      plot({
        name: saved?.name || x.name.replace(/\.plot\.json$/i, '') || 'figure',
        rows,
        config: saved?.config,
        source: typeof saved?.source === 'string' ? saved.source : '',
        taskId: task.id,
      })
    })
  }
  async function usePendingCsv(x) {
    const saved = pendingConfig
    if (!saved) return
    await run('plot:' + x.path, async () => {
      const text = await io(p.id, 'text', { file: x.path, remote: x.remote })
      if (!alive.current) return
      setPendingConfig(null)
      plot({
        name: x.name,
        text,
        config: saved.config || undefined,
        taskId: task.id,
        source: x.sourcePath || x.path,
        redraw: true,
      })
    })
  }
  function openItem(x) {
    if (/\.plot\.json$/i.test(x.name)) return readPlotConfig(x)
    if (/\.(xlsx|pdf|svg)$/i.test(x.name)) {
      const parent = x.path.slice(0, x.path.length - x.name.length)
      files({ ...task, path: parent, remote: x.remote })
      return
    }
    open('file', {
      ...x,
      path: x.path,
      remote: x.remote,
      taskId: task.id,
      sourcePath: x.sourcePath || x.path,
    })
  }
  async function checkRemote() {
    if (busyRef.current) return
    busyRef.current = 'checkRemote'
    setPending('checkRemote')
    setActionError('')
    try {
      const info = await flow(p.id, 'checkRemote', { taskId: task.id })
      if (!alive.current) return
      setRemote(info)
      toast('已检查远程结果')
    } catch (e) {
      if (alive.current) setActionError(e?.message || String(e))
    } finally {
      busyRef.current = ''
      if (alive.current) setPending('')
    }
  }
  async function manualSync() {
    if (busyRef.current) return
    busyRef.current = 'sync'
    setPending('sync')
    setActionError('')
    try {
      const result = await flow(p.id, 'sync', { taskId: task.id })
      if (!alive.current) return
      toast('已同步 ' + (result?.copied?.length || 0) + ' 个文件到本地镜像')
      reload()
    } catch (e) {
      if (alive.current) setActionError(e?.message || String(e))
    } finally {
      busyRef.current = ''
      if (alive.current) setPending('')
    }
  }
  async function saveSyncMinutes() {
    if (busyRef.current) return
    const raw = String(syncMin).trim()
    let minutes
    if (raw === '') minutes = 0
    else if (/^\d+$/.test(raw)) minutes = Number(raw)
    else minutes = NaN
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 35791) {
      setSyncTip('同步间隔须为 0（停用）或 1–35791 的整数')
      return
    }
    setSyncTip('')
    busyRef.current = 'minutes'
    setPending('minutes')
    setActionError('')
    try {
      await change(
        'tasks',
        p.tasks.map((t) => (t.id === task.id ? { ...t, syncMinutes: minutes } : t)),
      )
      if (alive.current) toast('已保存定时同步设置')
    } catch (e) {
      if (alive.current) setActionError(e?.message || String(e))
    } finally {
      busyRef.current = ''
      if (alive.current) setPending('')
    }
  }
  return (
    <section className="box stack taskdetail">
      <div className="between wrap">
        <h2>
          {task.title} · {TASK_STATUSES[status]}
        </h2>
        <div className="row wrap">
          <Button icon={RefreshCw} title="重新读取" onClick={reload} />
          <Button
            icon={FolderOpen}
            onClick={() => files({ ...task, path: rootFile, remote: rootRemote })}
          >
            文件与终端
          </Button>
          <Button onClick={() => analyze(task.id)}>结果分析</Button>
          <Button onClick={() => { focusTask(task.id); go('study') }}>实验方案</Button>
          <Button onClick={() => { focusTask(task.id); go('mentor') }}>证据复核</Button>
          <Button
            disabled={!!pending}
            onClick={() => {
              if (!csvFiles.length) return toast('还没有可绘制的 CSV')
              if (csvFiles.length > 1) {
                view('results')
                return toast('有多份 CSV，请在数据页选择要绘制的文件')
              }
              plotItem(csvFiles[0])
            }}
          >
            科研绘图
          </Button>
          <Button onClick={() => go('writing')}>论文归档</Button>
          <Button onClick={() => go('plans')}>研究日志</Button>
          <Button tone={done ? '' : 'primary'} icon={Check} onClick={toggle}>
            {done ? '重新打开' : '标记完成'}
          </Button>
        </div>
      </div>
      <button
        className="textleft link"
        onClick={() =>
          rootRemote
            ? files({ ...task, path: rootFile, remote: rootRemote })
            : io(p.id, 'show', { file: rootFile }).then((msg) => msg && toast(msg))
        }
      >
        {rootRemote}
        {rootFile} <ArrowUpRight size={13} />
      </button>
      {plan && (
        <button className="textleft" onClick={() => open('plan', plan)}>
          关联待办 · {plan.title}
        </button>
      )}
      {error && <div className="error">{error}</div>}
      {actionError && <div className="error">{actionError}</div>}
      {remote && (
        <div className="box stack">
          <b>{offline ? '当前显示：离线镜像' : '当前显示：远端目录'}</b>
          <small>
            {offline
              ? 'SSH 未连接，正在读取本地镜像' + (task.mirror ? ' ' + task.mirror : '')
              : remote + ' · ' + file}
          </small>
          {task.lastSync && (
            <small>
              最近一次同步 {task.lastSync}
              {Number.isFinite(task.lastSyncFiles) ? ' · 新写入 ' + task.lastSyncFiles + ' 个文件' : ''}
            </small>
          )}
          {task.syncError && (
            <div className="error">
              同步失败：{task.syncError}
              <Button disabled={!!pending} onClick={manualSync}>
                重试同步
              </Button>
            </div>
          )}
        </div>
      )}
      {!!stale.length && (
        <div className="error">
          源文件已更新，请重新导入：{stale.map((f) => f.name).join('、')}
        </div>
      )}
      {pendingConfig && (
        <div className="box stack">
          <b>旧版绘图配置未保存数据</b>
          <small>请明确选择用于重绘的 CSV 来源，不会自动使用第一个文件。</small>
          <div className="row wrap">
            {csvFiles.map((x) => (
              <Button
                key={x.path + '|' + (x.remote || '')}
                disabled={!!pending}
                onClick={() => usePendingCsv(x)}
              >
                选择 {x.relative || x.name} 重绘
              </Button>
            ))}
            {!csvFiles.length && <small>当前任务没有可用于重绘的 CSV 文件。</small>}
            <Button disabled={!!pending} onClick={() => setPendingConfig(null)}>
              取消
            </Button>
          </div>
        </div>
      )}
      {remote && (
        <div className="box stack">
          <b>远程实验</b>
          <small>
            {remote} · {file}
            {task.mirror ? ' · 本地镜像 ' + task.mirror : ''}
            {task.lastSync ? ' · 上次同步 ' + task.lastSync : ''}
          </small>
          <div className="row wrap">
            <Button
              disabled={!!pending}
              onClick={checkRemote}
            >
              检查远程结果
            </Button>
            <Button
              tone="primary"
              disabled={!!pending}
              onClick={manualSync}
            >
              手动同步
            </Button>
            <input
              style={{ width: 88 }}
              value={syncMin}
              placeholder="分钟"
              disabled={!!pending}
              onChange={(e) => setSync(e.target.value)}
            />
            <Button
              disabled={!!pending}
              onClick={saveSyncMinutes}
            >
              定时同步
            </Button>
          </div>
          {pending === 'sync' && <small>正在同步…</small>}
          {syncTip && <div className="error">{syncTip}</div>}
          {remoteInfo && (
            <small>
              远程数据 {remoteInfo.results} · 日志 {remoteInfo.logs} · 图 {remoteInfo.figures} · 报告{' '}
              {remoteInfo.reports}
            </small>
          )}
        </div>
      )}
      {summary && (
        <>
          <div className="row wrap">
            <Tabs
              items={[
                ['task', '任务说明'],
                ['scripts', '脚本 ' + scripts.length],
                ['results', '数据 ' + dataFiles.length],
                ['logs', '日志 ' + logs.length],
                ['figures', '图表 ' + figures.length],
                ['analysis', '分析 ' + reports.length],
                ['all', '全部文件'],
              ]}
              value={tab}
              onChange={view}
            />
          </div>
          {tab === 'task' ? (
            <>
              <div className="row wrap">
                <Button onClick={handoff}>复制给 Codex</Button>
                {task.done !== undefined && (
                  <Button
                    onClick={() =>
                      change(
                        'tasks',
                        p.tasks.map((t) => (t.id === task.id ? { ...t, done: undefined } : t)),
                      )
                    }
                  >
                    恢复自动判断
                  </Button>
                )}
              </div>
              <small>
                {summary.total ? '清单 ' + summary.done + ' / ' + summary.total + ' · ' : ''}
                {runs.length} 条已导入记录 · {summary.items.length} 个文件
                {summary.items.length >= 1000 ? '（已达显示上限）' : ''}
              </small>
              <Markdown text={summary.task || '目录中尚无 TASK.md。可在文件与终端中上传任务说明。'} />
              {runs.map((r) => (
                <button className="projectline" key={r.id} onClick={() => open('run', r)}>
                  {r.method} · {r.dataset} · Seed {r.seed}
                </button>
              ))}
            </>
          ) : (
            <>
              {tab === 'analysis' && (
                <>
                  {writing ? (
                    <>
                      <textarea
                        rows={10}
                        value={draft}
                        onChange={(e) => edit(e.target.value)}
                        placeholder="粘贴 GPT 的 Markdown 分析…"
                      />
                      <div className="row">
                        <Button onClick={() => write(false)}>取消</Button>
                        <Button tone="primary" disabled={!draft.trim()} onClick={save}>
                          保存到实验目录
                        </Button>
                      </div>
                    </>
                  ) : (
                    <Button icon={Plus} onClick={() => write(true)}>
                      添加 GPT 分析
                    </Button>
                  )}
                </>
              )}
              {!list.length && <p>该目录还没有相应文件。</p>}
              {tab === 'results' &&
                list
                  .filter((x) => /\.(csv|tsv|jsonl?)$/i.test(x.name))
                  .map((x) => (
                    <div className="row wrap" key={x.path + '-act'}>
                      <Button
                        disabled={!!pending}
                        onClick={() => importItem(x)}
                      >
                        导入 {list.filter((f) => f.name === x.name).length > 1 ? x.relative || x.name : x.name} 到分析
                      </Button>
                      <Button
                        disabled={!!pending}
                        onClick={() => plotItem(x)}
                      >
                        绘制 {list.filter((f) => f.name === x.name).length > 1 ? x.relative || x.name : x.name}
                      </Button>
                    </div>
                  ))}
              {list.map((x) => (
                <button
                  className="projectline"
                  key={x.path + '|' + (x.remote || '')}
                  onClick={() => openItem(x)}
                >
                  <FileText size={15} />
                  {x.relative || x.path.slice(file.length + 1)}
                </button>
              ))}
            </>
          )}
        </>
      )}
      <details>
        <summary>运行记录</summary>
        <RunLog task={task} />
      </details>
      <details>
        <summary>目录管理</summary>
        <Button
          onClick={() =>
            change(
              'tasks',
              p.tasks.filter((t) => t.id !== task.id),
            )
          }
        >
          从列表移除，保留文件
        </Button>
      </details>
    </section>
  )
}
function RunLog({ task }) {
  const { p, change } = useApp()
  const [command, setCommand] = useState(task.command || '')
  const [params, setParams] = useState(task.paramsText || '')
  const logs = task.runLog || []
  return (
    <div className="stack">
      <Field label="运行命令">
        <input value={command} onChange={(e) => setCommand(e.target.value)} />
      </Field>
      <Field label="参数">
        <input value={params} onChange={(e) => setParams(e.target.value)} />
      </Field>
      <Button
        onClick={() =>
          change(
            'tasks',
            p.tasks.map((t) =>
              t.id === task.id
                ? {
                    ...t,
                    command,
                    paramsText: params,
                    runLog: [
                      { at: new Date().toISOString(), command, params, outputs: task.path },
                      ...(t.runLog || []),
                    ].slice(0, 40),
                  }
                : t,
            ),
          )
        }
      >
        记录本次运行
      </Button>
      {logs.map((row, i) => (
        <small key={i}>
          {row.at} · {row.command} · {row.params}
        </small>
      ))}
    </div>
  )
}
export function Discover() {
  const { p, change, close } = useApp()
  const [address, set] = useState('')
  const [server, update] = useState()
  const [remote, host] = useState('')
  const [result, found] = useState()
  const [selected, select] = useState([])
  const [busy, wait] = useState(false)
  useEffect(() => {
    io(p.id, 'status').then(update)
  }, [])
  function reset(dir) {
    set(dir)
    found()
    select([])
  }
  async function scan() {
    wait(true)
    try {
      const response = await io(p.id, 'discover', { remote, file: address })
      response.found = response.found.filter(
        (f) => !p.tasks?.some((t) => t.path === f.path && t.remote === remote),
      )
      found(response)
      select(response.found)
    } finally {
      wait(false)
    }
  }
  return (
    <Modal wide title="扫描项目目录">
      <div className="stack">
        <p>
          检查项目根目录及子目录，识别 TASK.md、Python 脚本、结果表和 results/analysis/figures/logs。关联后会监听目录变化。
        </p>
        {server?.name && (
          <Select
            disabled={busy}
            items={[['', '本机'], server.name]}
            value={remote}
            onChange={(e) => {
              host(e.target.value)
              reset(e.target.value ? server.home : '')
            }}
          />
        )}
        <div className="row">
          <input
            disabled={busy}
            placeholder="项目根目录"
            value={address}
            onChange={(e) => reset(e.target.value)}
          />
          {!remote && (
            <Button
              icon={FolderOpen}
              disabled={busy}
              onClick={async () => {
                const f = await invoke('directory')
                if (f) reset(f)
              }}
            >
              选择
            </Button>
          )}
          <Button onClick={scan} disabled={busy || !address}>
            {busy ? '扫描中…' : '扫描'}
          </Button>
        </div>
        {result && (
          <>
            <div className="between">
              <small>
                {result.found.length} 个新目录 · {result.skipped} 个跳过
              </small>
              <Button tone="bare" onClick={() => select(selected.length ? [] : result.found)}>
                {selected.length ? '取消全选' : '全选'}
              </Button>
            </div>
            <div style={{ maxHeight: '35vh', overflow: 'auto' }}>
              {result.found.map((f) => (
                <label className="listline" key={f.path}>
                  <input
                    style={{ width: 16 }}
                    type="checkbox"
                    checked={selected.includes(f)}
                    onChange={(e) =>
                      select(e.target.checked ? [...selected, f] : selected.filter((x) => x !== f))
                    }
                  />
                  <b className="grow">{f.name}</b>
                  <small>{f.reason}</small>
                </label>
              ))}
            </div>
          </>
        )}
      </div>
      <Submit
        disabled={!selected.length || busy}
        label={'关联 ' + selected.length + ' 个目录'}
        onClick={async () => {
          await change('tasks', [
            ...selected.map((f) => item({ title: f.name, path: f.path, remote })),
            ...(p.tasks || []),
          ])
          if (!remote && address) await change('watchRoots', [...new Set([...(p.watchRoots || []), address])])
          close()
        }}
      />
    </Modal>
  )
}
export function Tasks() {
  const { p, open, jobs, watchSeq, taskId, focusTask } = useApp()
  const tasks = p.tasks || []
  const [filter, set] = useState('all')
  const [index, update] = useState({})
  const [revision, refresh] = useState(0)
  const scanSeq = useRef(0)
  useEffect(() => {
    let cancel = false
    const seq = ++scanSeq.current
    async function scan() {
      for (const t of tasks) {
        if (cancel || seq !== scanSeq.current) return
        let value
        try {
          const summary = await flow(p.id, 'inspectTask', { taskId: t.id })
          value = { summary, offline: !!summary?.offline }
        } catch (e) {
          value = { error: e?.message || String(e) }
        }
        if (cancel || seq !== scanSeq.current) return
        update((prev) => ({ ...prev, [t.id]: value }))
      }
    }
    scan()
    return () => {
      cancel = true
    }
  }, [revision, watchSeq, p.updated, JSON.stringify(tasks.map((t) => t.id))])
  const statusOf = (t) => taskStatus(t, index[t.id]?.summary, jobs)
  const dataCount = (s) => {
    if (!s) return null
    if (Array.isArray(s.items))
      return s.items.filter(
        (x) => /\.(csv|tsv|jsonl?|xlsx)$/i.test(x.name) && !/\.plot\.json$/i.test(x.name),
      ).length
    return s.results
  }
  const visible = tasks.filter((t) => filter === 'all' || statusOf(t) === filter)
  const task = tasks.find((t) => t.id === taskId) || visible.find((t) => t.id === taskId) || visible[0]
  return (
    <>
      <Head
        title="实验任务"
        subtitle={
          tasks.length +
          ' 个目录 · ' +
          tasks.filter((t) => statusOf(t) === 'done').length +
          ' 个已完成'
        }
      >
        <Button icon={FolderOpen} onClick={() => open('discover')}>
          扫描项目
        </Button>
        <Button
          onClick={async () => {
            const root = await invoke('directory')
            if (!root) return
            const result = await flow(p.id, 'discoverRoot', { root })
            refresh(revision + 1)
          }}
        >
          监视并发现
        </Button>
        <Button
          icon={Plus}
          tone="primary"
          onClick={() =>
            open('newtask', {
              select: (id) => {
                focusTask(id)
                set('all')
              },
            })
          }
        >
          添加任务
        </Button>
      </Head>
      <div className="notebook">
        <section className="box stack">
          <Tabs
            items={[
              ['all', '全部'],
              ['pending', '待运行'],
              ['running', '运行中'],
              ['done', '已完成'],
              ['failed', '失败'],
            ]}
            value={filter}
            onChange={set}
          />
          {visible.map((t) => {
            const s = index[t.id]?.summary
            return (
              <button
                className={'noteitem ' + (t.id === task?.id ? 'selected' : '')}
                key={t.id}
                onClick={() => focusTask(t.id)}
              >
                <b>{t.title}</b>
                <small>
                  {t.remote ? 'SSH' : '本机'} · {TASK_STATUSES[statusOf(t)]} ·{' '}
                  {index[t.id]?.error
                    ? '目录离线'
                    : index[t.id]?.offline || s?.offline
                      ? '离线镜像' + (s ? ' · ' + dataCount(s) + ' 个数据文件' : '')
                      : s
                        ? dataCount(s) + ' 个数据文件'
                        : '读取中…'}
                </small>
              </button>
            )
          })}
        </section>
        {task ? (
          <TaskDetail
            key={task.id}
            task={task}
            summary={index[task.id]?.summary}
            offline={index[task.id]?.offline}
            error={index[task.id]?.error}
            reload={() => refresh(revision + 1)}
          />
        ) : (
          <section className="box">
            <Empty
              icon={FolderOpen}
              title="关联一个实验目录"
              detail="自动读取任务说明、Markdown 分析和两层子目录中的数据。"
            >
              <Button
                tone="primary"
                icon={Plus}
                onClick={() =>
                  open('newtask', {
                    select: (id) => {
                      focusTask(id)
                      set('all')
                    },
                  })
                }
              >
                添加任务
              </Button>
              <Button icon={FolderOpen} onClick={() => open('discover')}>
                扫描项目
              </Button>
            </Empty>
          </section>
        )}
      </div>
    </>
  )
}
