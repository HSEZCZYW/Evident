import { useState, useEffect } from 'react'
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

function TaskDetail({ task, summary, error, reload }) {
  const { p, change, open, files, toast, plot, analyze, go, jobs, focusTask, watchSeq } = useApp()
  const [tab, view] = useState('task')
  const [draft, edit] = useState('')
  const [writing, write] = useState(false)
  const [stale, setStale] = useState([])
  const [remoteInfo, setRemote] = useState(null)
  const [syncMin, setSync] = useState(String(task.syncMinutes || ''))
  const { path: file, remote } = task
  const items = summary?.items || []
  const reports = items.filter(
    (x) => /\.md$/i.test(x.name) && !/^(task|plan|任务说明)\.md$/i.test(x.name),
  )
  const scripts = items.filter((x) => /\.py$/i.test(x.name))
  const logs = items.filter((x) => /\.(log|txt|out|err)$/i.test(x.name))
  const figures = items.filter((x) => /\.(png|pdf|svg|plot\.json)$/i.test(x.name) || /\.plot\.json$/i.test(x.name))
  const list =
    tab === 'analysis'
      ? reports
      : tab === 'results'
        ? items.filter((x) => /\.(csv|tsv|jsonl?|xlsx)$/i.test(x.name))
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
    flow(p.id, 'stale', { taskId: task.id })
      .then((r) => setStale(r.stale || []))
      .catch(() => setStale([]))
  }, [task.id, summary?.items?.length, watchSeq])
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
    const name = 'analysis-' + new Date().toISOString().replace(/[.:]/g, '-') + '.md'
    const parent = await io(p.id, 'list', { file, remote })
    const folder = parent.entries.find((e) => e.dir && e.name === 'analysis')?.path || file
    await io(p.id, 'saveNote', { file: folder, remote, name, text: draft })
    write(false)
    edit('')
    reload()
  }
  return (
    <section className="box stack taskdetail">
      <div className="between wrap">
        <h2>
          {task.title} · {TASK_STATUSES[status]}
        </h2>
        <div className="row wrap">
          <Button icon={RefreshCw} title="重新读取" onClick={reload} />
          <Button icon={FolderOpen} onClick={() => files(task)}>
            文件与终端
          </Button>
          <Button onClick={() => analyze(task.id)}>结果分析</Button>
          <Button
            onClick={async () => {
              const csv = items.find((x) => /\.(csv|tsv)$/i.test(x.name))
              if (!csv) return toast('还没有可绘制的 CSV')
              plot({
                name: csv.name,
                text: await io(p.id, 'text', { file: csv.path, remote }),
                taskId: task.id,
              })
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
          remote ? files(task) : io(p.id, 'show', { file }).then((msg) => msg && toast(msg))
        }
      >
        {remote}
        {file} <ArrowUpRight size={13} />
      </button>
      {plan && (
        <button className="textleft" onClick={() => open('plan', plan)}>
          关联待办 · {plan.title}
        </button>
      )}
      {error && <div className="error">{error}</div>}
      {!!stale.length && (
        <div className="error">
          源文件已更新，请重新导入：{stale.map((f) => f.name).join('、')}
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
              onClick={async () => {
                setRemote(await flow(p.id, 'checkRemote', { taskId: task.id }))
                toast('已检查远程结果')
              }}
            >
              检查远程结果
            </Button>
            <Button
              tone="primary"
              onClick={async () => {
                const result = await flow(p.id, 'sync', { taskId: task.id })
                toast('已同步 ' + result.copied.length + ' 个文件到本地镜像')
                reload()
              }}
            >
              手动同步
            </Button>
            <input
              style={{ width: 88 }}
              value={syncMin}
              placeholder="分钟"
              onChange={(e) => setSync(e.target.value)}
            />
            <Button
              onClick={() =>
                change(
                  'tasks',
                  p.tasks.map((t) =>
                    t.id === task.id ? { ...t, syncMinutes: Number(syncMin) || 0 } : t,
                  ),
                )
              }
            >
              定时同步
            </Button>
          </div>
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
                ['results', '数据 ' + summary.results],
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
                        onClick={async () =>
                          open('import', await io(p.id, 'results', { file: x.path, remote, taskId: task.id }))
                        }
                      >
                        导入 {x.name} 到分析
                      </Button>
                      <Button
                        onClick={async () =>
                          plot({
                            name: x.name,
                            text: await io(p.id, 'text', { file: x.path, remote }),
                            taskId: task.id,
                          })
                        }
                      >
                        绘制 {x.name}
                      </Button>
                    </div>
                  ))}
              {list.map((x) => (
                <button
                  className="projectline"
                  key={x.path}
                  onClick={async () => {
                    if (/\.plot\.json$/i.test(x.name)) {
                      const config = JSON.parse(await io(p.id, 'text', { file: x.path, remote }))
                      const csv = items.find((f) => /\.(csv|tsv)$/i.test(f.name))
                      if (!csv) return toast('缺少可重新绘制的 CSV')
                      plot({
                        name: csv.name,
                        text: await io(p.id, 'text', { file: csv.path, remote }),
                        taskId: task.id,
                        config: config.config || config,
                      })
                      return
                    }
                    if (/\.(xlsx|pdf|svg)$/i.test(x.name))
                      files({ ...task, path: x.path.slice(0, x.path.lastIndexOf(x.name)) })
                    else open('file', { ...x, remote, taskId: task.id })
                  }}
                >
                  <FileText size={15} />
                  {x.path.slice(file.length + 1)}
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
  const { p, open, jobs, watchSeq } = useApp()
  const tasks = p.tasks || []
  const [selected, select] = useState('')
  const [filter, set] = useState('all')
  const [index, update] = useState({})
  const [revision, refresh] = useState(0)
  useEffect(() => {
    let cancel = false
    async function scan() {
      for (const t of tasks) {
        if (cancel) return
        let value
        try {
          value = { summary: await io(p.id, 'inspect', { file: t.path, remote: t.remote }) }
        } catch (e) {
          if (t.mirror) {
            try {
              value = { summary: await io(p.id, 'inspect', { file: t.mirror, remote: '' }) }
            } catch (err) {
              value = { error: err.message }
            }
          } else value = { error: e.message }
        }
        if (!cancel) update((prev) => ({ ...prev, [t.id]: value }))
      }
    }
    scan()
    return () => {
      cancel = true
    }
  }, [revision, watchSeq, p.updated, JSON.stringify(tasks.map((t) => t.id))])
  const statusOf = (t) => taskStatus(t, index[t.id]?.summary, jobs)
  const visible = tasks.filter((t) => filter === 'all' || statusOf(t) === filter)
  const task = visible.find((t) => t.id === selected) || visible[0]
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
                select(id)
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
                onClick={() => select(t.id)}
              >
                <b>{t.title}</b>
                <small>
                  {t.remote ? 'SSH' : '本机'} · {TASK_STATUSES[statusOf(t)]} ·{' '}
                  {index[t.id]?.error
                    ? '目录离线'
                    : s
                      ? s.results + ' 个数据文件'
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
            {...index[task.id]}
            reload={() => refresh(revision + 1)}
          />
        ) : (
          <section className="box">
            <Empty
              icon={FolderOpen}
              title="关联一个实验目录"
              detail="自动读取任务说明、Markdown 分析和两层子目录中的数据。"
            />
          </section>
        )}
      </div>
    </>
  )
}
