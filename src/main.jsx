import { lazy, Suspense, useState, useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import {
  LayoutDashboard,
  LibraryBig,
  BookOpen,
  ListChecks,
  FlaskConical,
  ChartNoAxesCombined,
  NotebookPen,
  Settings2,
  Plus,
  Minus,
  Square,
  X,
  ChevronRight,
  FolderOpen,
  ArrowDownToLine,
  ArrowRight,
  FolderPlus,
  HardDrive,
  Upload,
  History,
  Sparkles,
  FileUp,
  Check,
  Play,
  ArrowUpRight,
  Table2,
  TerminalSquare,
  FolderKanban,
  ChartSpline,
  Keyboard,
  Copy,
  GraduationCap,
  ClipboardList,
  MessagesSquare,
  ChartColumn,
  AlertTriangle,
} from 'lucide-react'
import { Context, useApp, Button, Field, Modal, Submit, Empty, invoke, date } from './ui'
import { WorkbenchBar, WorkbenchStatus, ProjectPane, OpenPages, workbenchExecutionOverview } from './Workbench'
import { version } from '../package.json'
import { ClaimEditor } from './Claims'
import { Results, Import, Trace, RunInfo, Assistant } from './Results'
import { SideChat } from './agent/SideChat'
import { ModelRoom } from './ModelRoom'
import { OpenMausRoom } from './OpenMausRoom'
import { ConversationHistory } from './ConversationHistory'
import general from '../desktop/chat-scope.json'
import { Experiments, Launch, JobDetails } from './Experiments'
import { PlanEdit, Library, PaperEdit, Manuscript } from './Research'
import { PlanHub, Tasks, NewTask, Discover } from './Notes'
import { Mentor } from './Mentor'
import { Study } from './Study'
import { LocalUsage } from './LocalUsage'
import { Files, Login, FileView } from './Files'
const IDE = lazy(() => import('./IDE'))
import { Plot } from './Plot'
import Table from './Table'
import { activeRuns, attention } from '../desktop/domain.mjs'
import { researchBrief } from '../desktop/brief.mjs'
import '@fontsource-variable/inter'
import './style.css'
import './studio.css'
import './ide.css'
import './jet.css'
import './workbench.css'

// Default chat room is the vendored OpenMausBot frontend + runtime. The old
// ModelRoom stays in the codebase (and in the `modelRoom` IPC action) as the
// rollback path; set localStorage.evidentChatRoom = 'legacy' or use the
// button in OpenMausRoom to return to it.
const chatRoom = (() => {
  try { return localStorage.getItem('evidentChatRoom') === 'legacy' ? ModelRoom : OpenMausRoom } catch { return OpenMausRoom }
})()

const nav = [
  ['home', '工作台', LayoutDashboard, Home],
  ['library', '文献库', LibraryBig, Library],
  ['plans', '研究计划', ListChecks, PlanHub],
  ['mentor', '科研导师', GraduationCap, Mentor],
  ['model-room', chatRoom === ModelRoom ? '多模型聊天室（旧版）' : 'OpenMaus 聊天室', MessagesSquare, chatRoom],
  ['conversation-history', '会话记录', History, ConversationHistory],
  ['local-usage', '模型用量', ChartColumn, LocalUsage],
  ['tasks', '实验任务', FolderKanban, Tasks],
  ['study', '实验方案', ClipboardList, Study],
  ['files', '文件与终端', TerminalSquare, Files],
  ['experiments', '实验中心', FlaskConical, Experiments],
  ['results', '结果分析', ChartNoAxesCombined, Results],
  ['plot', '科研绘图', ChartSpline, Plot],
  ['table', '三线表速绘', Table2, Table],
  ['writing', '论文工作室', NotebookPen, Manuscript],
]
const dialogs = {
  discover: Discover,
  file: FileView,
  login: Login,
  newtask: NewTask,
  claim: ClaimEditor,
  projects: Projects,
  create: ProjectForm,
  settings: Settings,
  search: SearchAll,
  plan: PlanEdit,
  paper: PaperEdit,
  import: Import,
  trace: Trace,
  run: RunInfo,
  launch: Launch,
  job: JobDetails,
  assistant: Assistant,
  shortcuts: Shortcuts,
}
const SHORTCUTS = [
  ['Ctrl+K', '搜索项目、任务、计划和文献'],
  ['Ctrl+L', '打开或聚焦研究助手'],
  ['Ctrl+/', '查看快捷键'],
  ['Ctrl+Tab', '切换最近打开的研究页面'],
  ['Alt+1', '显示或隐藏项目树'],
  ['Ctrl+O', '在文件与终端中打开本机文件'],
  ['Ctrl+S', '保存当前文件'],
  ['Shift+F10', '运行当前 Python 文件'],
  ['Alt+F12', '显示或收起终端'],
  ['F11', '隐藏工作台左侧导航'],
]
function Shortcuts() {
  return (
    <Modal title="快捷键">
      <div className="shortcut-list">
        {SHORTCUTS.map(([keys, label]) => (
          <div key={keys}>
            <kbd>{keys}</kbd>
            <span>{label}</span>
          </div>
        ))}
      </div>
    </Modal>
  )
}
function Home() {
  const { p, list, open, go, choose, call, runs, jobs, focusTask, toast } = useApp()
  const plans = p.plans.filter((x) => !x.done)
  const example = list.find((x) => x.example)
  const alerts = attention(p, runs, jobs)
  const brief = researchBrief(p, runs, jobs)
  const executionOverview = workbenchExecutionOverview(p, jobs, runs)
  function followBrief() {
    if (brief.action === 'example') {
      if (example) choose(example.id).then(() => go('results'))
      else call('create', { name: '聚类方法比较', example: true }).then(() => go('results'))
      return
    }
    if (brief.action === 'import') {
      open('import')
      return
    }
    if (brief.taskId) focusTask(brief.taskId)
    go(brief.action)
  }
  const quick = [
    [FileUp, '导入结果', 'CSV、JSON 或 TSV', () => open('import')],
    [FolderKanban, '实验任务', '任务、数据与分析', () => go('tasks')],
    [TerminalSquare, '连接服务器', 'SSH 终端与文件传输', () => go('files')],
    [ChartSpline, '科研绘图', 'CSV 与智能样式调整', () => go('plot')],
    [Sparkles, '研究助手', '询问结果、打开页面、起草计划', () => open('assistant')],
  ]
  return (
    <div className="home">
      <section className="project-overview">
        <div className="overview-title">
          <FolderOpen size={25} />
          <h1 title={p.name}>{p.name}</h1>
          {p.example && <em>合成数据</em>}
          <div className="space" />
          <Button tone="bare" icon={Keyboard} onClick={() => open('shortcuts')}>
            快捷键
          </Button>
          <Button icon={Plus} onClick={() => open('create')}>
            新建项目
          </Button>
          <Button icon={brief.tone === 'running' ? Play : ArrowRight} tone="primary" onClick={followBrief}>
            {brief.actionLabel}
          </Button>
        </div>
        <section className="brief" aria-label="今日研究">
          <p className="brief-kicker">{brief.kicker}</p>
          <h2>{brief.title}</h2>
          <p className="brief-detail">{brief.detail}</p>
          {brief.sentence && (
            <blockquote className="brief-sentence">
              <p>{brief.sentence}</p>
              <small>{brief.caveat}</small>
              <Button
                icon={Copy}
                onClick={() => navigator.clipboard.writeText(brief.markdown).then(() => toast('已复制结论和排名'))}
              >
                复制给同事或论文笔记
              </Button>
            </blockquote>
          )}
          {!!brief.board.length && (
            <ol className="brief-board">
              {brief.board.map((row) => (
                <li key={row.method} className={row.lead ? 'lead' : ''}>
                  <b>
                    {row.method}
                    {row.lead ? ' · 领先' : ''}
                  </b>
                  <span className="brief-track" aria-hidden="true">
                    <i style={{ width: row.width + '%' }} />
                  </span>
                  <span>
                    {row.label}
                    <small> n={row.n}</small>
                  </span>
                </li>
              ))}
            </ol>
          )}
        </section>
        <section className={'exec-home' + (executionOverview.blocked ? ' blocked' : '')} aria-label="执行状态与下一步">
          <div className="between wrap">
            <div className="row wrap">
              {executionOverview.blocked ? <AlertTriangle size={16} /> : <ClipboardList size={16} />}
              <h3>执行状态与下一步</h3>
              {executionOverview.blocked
                ? <span className="exec-badge bad">{executionOverview.blockedTasks.length} 项受阻</span>
                : executionOverview.activeCount
                  ? <span className="exec-badge warn">{executionOverview.activeCount} 项在途</span>
                  : <span className="exec-badge ok">可生成只读计划</span>}
            </div>
            <Button tone="bare" onClick={() => go('study')}>前往实验方案与执行</Button>
          </div>
          {executionOverview.blocked ? (
            <ul>
              {executionOverview.blockedTasks.slice(0, 5).map((item) => (
                <li key={item.id}>
                  <button className="link" onClick={() => { focusTask(item.taskId); go('study') }}>
                    {item.title || item.taskTitle || '实验任务'}
                  </button>
                  {' · '}{item.reason}
                  <small> — 下一步：{item.next}</small>
                </li>
              ))}
            </ul>
          ) : null}
          <p className="exec-home-next">下一步：{executionOverview.nextStep}</p>
        </section>
        <ol className="research-path" aria-label="研究路径">
          {[
            ['plans', '制定计划', p.plans.length > 0],
            ['tasks', '关联任务', (p.tasks || []).length > 0],
            ['experiments', '运行或导入', runs.length > 0 || jobs.length > 0],
            ['results', '分析结果', runs.length > 0],
            ['writing', '写入论文', Boolean(String(p.manuscript || '').trim())],
          ].map(([id, label, done], index, steps) => {
            const current = !done && steps.slice(0, index).every((step) => step[2])
            return (
              <li key={id}>
                <button
                  className={[done ? 'done' : '', current ? 'current' : ''].filter(Boolean).join(' ')}
                  onClick={() => go(id)}
                >
                  <b>{index + 1}</b>
                  {label}
                </button>
              </li>
            )
          })}
        </ol>
        <div className="overview-stats">
          {[
            [LibraryBig, 'library', '篇文献', p.papers.length],
            [FolderKanban, 'tasks', '个实验任务', p.tasks?.length || 0],
            [ChartNoAxesCombined, 'results', '条有效记录', runs.length],
            [ListChecks, 'plans', '项待办', plans.length],
          ].map(([Icon, id, label, n]) => (
            <button key={id} onClick={() => go(id)}>
              <Icon size={15} />
              <b>{n}</b>
              {label}
            </button>
          ))}
        </div>
      </section>
      {!!alerts.length && (
        <section className="attention box">
          <div className="between">
            <h2>
              需要处理 <em>{alerts.length}</em>
            </h2>
          </div>
          {alerts.map((item) => (
            <button
              key={item.kind + item.id}
              className="projectline"
              onClick={() => {
                if (item.taskId) focusTask(item.taskId)
                if (item.kind === 'plan') open('plan', (p.plans || []).find((plan) => plan.id === item.id))
                else go(item.page)
              }}
            >
              <div className="grow">
                <b>{item.title}</b>
                {item.detail && <p>{item.detail}</p>}
              </div>
              <ChevronRight size={16} />
            </button>
          ))}
        </section>
      )}
      <div className="home-panes">
        <div className="quick">
          <h2>快速操作</h2>
          {quick.map(([Icon, name, desc, act]) => (
            <button key={name} onClick={act}>
              <span className="symbol">
                <Icon size={17} />
              </span>
              <div>
                <b>{name}</b>
                <p>{desc}</p>
              </div>
              <ArrowUpRight className="jump" size={15} />
            </button>
          ))}
        </div>
        <div className="home-lists">
          <section className="box">
            <div className="between">
              <h2>最近项目</h2>
              <Button tone="bare" onClick={() => open('projects')}>
                全部项目 <ChevronRight size={14} />
              </Button>
            </div>
            {list.slice(0, 4).map((x) => (
              <button
                className="projectline"
                key={x.id}
                onClick={() => (x.id === p.id ? go(runs.length ? 'results' : 'plans') : choose(x.id))}
              >
                <span className="symbol">
                  <FolderOpen size={20} />
                </span>
                <div className="grow">
                  <b>{x.name}</b>
                  <p>
                    {x.papers} 篇文献 · {x.runs} 条记录
                  </p>
                </div>
                <small>{date(x.updated)}</small>
              </button>
            ))}
            {!example && (
              <button
                className="projectline"
                onClick={() =>
                  call('create', { name: '聚类方法比较', example: true }).then(() => go('results'))
                }
              >
                <span className="symbol green">
                  <ChartNoAxesCombined size={20} />
                </span>
                <div className="grow">
                  <b>
                    聚类方法比较 <em>示例</em>
                  </b>
                  <p>用合成数据体验结果溯源</p>
                </div>
                <ChevronRight size={16} />
              </button>
            )}
          </section>
          <section className="box">
            <div className="between">
              <h2>
                待办事项 <em>{plans.length}</em>
              </h2>
              <Button tone="bare" icon={Plus} onClick={() => open('plan')}>
                添加
              </Button>
            </div>
            {plans.length ? (
              plans.slice(0, 5).map((x) => (
                <button className="projectline" key={x.id} onClick={() => open('plan', x)}>
                  <span className="circle" />
                  <b className="grow">{x.title}</b>
                  <small>{x.due}</small>
                </button>
              ))
            ) : (
              <div className="zero">
                <ListChecks size={28} />
                <p>当前项目暂无待办</p>
                <button className="link" onClick={() => open('plan')}>
                  添加第一项计划
                </button>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  )
}
function Projects() {
  const { list, p, open, choose, restore } = useApp()
  return (
    <Modal title="切换项目">
      <div className="stack">
        {list.map((x) => (
          <button key={x.id} className="projectline" onClick={() => choose(x.id)}>
            <FolderOpen size={19} />
            <b className="grow">{x.name}</b>
            {p.id === x.id && <Check size={16} />}
          </button>
        ))}
        <Button icon={FolderPlus} onClick={() => open('create')}>
          新建项目
        </Button>
        <Button icon={History} onClick={restore}>
          从备份恢复
        </Button>
      </div>
    </Modal>
  )
}
function ProjectForm({ data }) {
  const { call, close, go, change } = useApp()
  const [name, set] = useState(data?.name || '')
  async function save() {
    if (data) await change('name', name.trim())
    else {
      await call('create', { name })
      go('home')
    }
    close()
  }
  return (
    <Modal title={data ? '重命名项目' : '新建项目'}>
      <Field label="项目名称">
        <input
          autoFocus
          placeholder="为你的研究命名"
          maxLength={80}
          value={name}
          onChange={(e) => set(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && name.trim() && !e.nativeEvent.isComposing) save()
          }}
        />
      </Field>
      <Submit disabled={!name.trim()} label={data ? '保存' : '创建项目'} onClick={save} />
    </Modal>
  )
}
function Settings() {
  const { p, open, location, restore, toast } = useApp()
  const [key, enter] = useState('')
  const [ready, set] = useState(false)
  useEffect(() => {
    invoke('hasKey').then(set)
  }, [])
  return (
    <Modal title="项目与存储">
      <div className="stack">
        <h3>{p.name}</h3>
        <Button icon={NotebookPen} onClick={() => open('create', p)}>
          重命名项目
        </Button>
        <Button
          icon={ArrowDownToLine}
          onClick={async () => {
            if (await invoke('backup', { id: p.id })) toast('项目已备份')
          }}
        >
          导出项目备份
        </Button>
        <Button icon={Upload} onClick={restore}>
          从备份恢复为新项目
        </Button>
        <p>
          备份包含实验记录、文献元数据、计划、表格和论文。PDF
          和脚本保留本机路径，队列日志仅保存在本机数据库中。
        </p>
        <hr />
        <h3>DeepSeek · {ready ? '本机已配置' : '待配置'}</h3>
        <input
          type="password"
          autoComplete="off"
          placeholder="输入新密钥"
          value={key}
          onChange={(e) => enter(e.target.value)}
        />
        <Button
          disabled={!key.trim()}
          onClick={async () => {
            await invoke('saveKey', { key })
            enter('')
            set(true)
            toast('已加密保存')
          }}
        >
          保存到本机
        </Button>
        <h3>本地数据库</h3>
        <p>{location}</p>
        <Button icon={HardDrive} onClick={() => invoke('folder')}>
          打开数据目录
        </Button>
        <small>Evident {version} · 本地工作空间</small>
      </div>
    </Modal>
  )
}
function SearchAll() {
  const { p, go, open, list, choose, focusTask } = useApp()
  const [q, set] = useState('')
  const hits = [
    ...nav.map(([id, n, Icon]) => [n, '前往', () => go(id), Icon]),
    ...list.map((x) => [x.name, '项目', () => choose(x.id), FolderOpen]),
    ...p.plans.map((x) => [x.title, '计划', () => open('plan', x), ListChecks]),
    ...(p.tasks || []).map((x) => [
      x.title,
      '任务',
      () => {
        focusTask(x.id)
        go('tasks')
      },
      FolderKanban,
    ]),
    ...p.papers.map((x) => [x.title, '文献', () => open('paper', x), BookOpen]),
    ...p.runs
      .slice()
      .reverse()
      .map((x) => [
        x.dataset + ' / ' + x.method + ' / ' + x.seed,
        '实验',
        () => open('run', x),
        FlaskConical,
      ]),
  ]
    .filter(([name]) => name.toLowerCase().includes(q.toLowerCase()))
    .slice(0, 25)
  return (
    <Modal title="快速查找">
      <input
        autoFocus
        placeholder="搜索项目、任务、计划、文献和实验…"
        value={q}
        onChange={(e) => set(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) hits[0]?.[2]()
        }}
      />
      {hits.map(([n, type, act, Icon], i) => (
        <button key={i} className="projectline" onClick={act}>
          <Icon size={16} />
          <span className="grow">{n}</span>
          <small>{type}</small>
        </button>
      ))}
      {!hits.length && <Empty title="没有找到匹配项" />}
    </Modal>
  )
}

function App() {
  const [state, setState] = useState(null)
  const [page, setPage] = useState('home')
  const [openedIDE, setOpenedIDE] = useState(false)
  const [modal, setModal] = useState(null)
  const [collapsed, collapse] = useState(() => localStorage.getItem('projectPane') === 'hidden')
  const [width, setWidth] = useState(() =>
    Math.max(178, Math.min(350, Number(localStorage.getItem('projectWidth')) || 224)),
  )
  const [pages, setPages] = useState(['home'])
  function togglePanel() {
    collapse((v) => !v)
  }
  useEffect(() => {
    localStorage.setItem('projectPane', collapsed ? 'hidden' : 'shown')
  }, [collapsed])
  useEffect(() => {
    localStorage.setItem('projectWidth', String(width))
  }, [width])
  useEffect(() => {
    const keys = (e) => {
      if (page === 'files' || document.querySelector('dialog[open]')) return
      if (e.altKey && e.key === '1') {
        e.preventDefault()
        togglePanel()
      }
      if (e.ctrlKey && e.key === 'Tab') {
        e.preventDefault()
        go(pages[(pages.indexOf(page) + (e.shiftKey ? -1 : 1) + pages.length) % pages.length])
      }
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  }, [page, pages])
  function closePage(id) {
    if (id === 'home') return
    if (id === page) go(pages[Math.max(0, pages.indexOf(id) - 1)])
    setPages((old) => old.filter((x) => x !== id))
  }
  const [notice, notify] = useState('')
  const [problem, error] = useState('')
  const [dataset, select] = useState('')
  const [target, setTarget] = useState()
  const [incoming, setIncoming] = useState()
  const [taskId, setTaskId] = useState('')
  const [taskTabs, setTaskTabs] = useState({})
  const [watchSeq, bumpWatch] = useState(0)
  const [assistantOpen, setAssistantOpen] = useState(false)
  const [sidechatWidth, setSidechatWidth] = useState(400)
  const [sidechatFocus, setSidechatFocus] = useState(0)
  const [historyChat, setHistoryChat] = useState(null)
  const [historyRoom, setHistoryRoom] = useState(null)
  const [chatGeneral, setChatGeneral] = useState(false)
  const [roomGeneral, setRoomGeneral] = useState(false)
  const timer = useRef()
  const selected = useRef()
  const close = () => {
    setModal(null)
    error('')
  }
  function open(name, data) {
    error('')
    if (name === 'assistant') {
      setAssistantOpen(true)
      setSidechatFocus((n) => n + 1)
      if (state?.project?.id)
        invoke('agent', { id: state.project.id, op: 'savePanel', open: true, width: sidechatWidth }).catch(() => {})
      return
    }
    setModal({ name, data })
  }
  function go(id) {
    close()
    if (id === 'files') setOpenedIDE(true)
    else setPages((old) => (old.includes(id) ? old : [...old, id]))
    setPage(id)
    document.querySelector('.research-view')?.scrollTo(0, 0)
  }
  function toast(text) {
    notify(text)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => notify(''), 3200)
  }
  async function call(action, data = {}) {
    const result = await invoke(action, data)
    if (!result?.project) return
    if (action === 'change' && result.project.id !== selected.current) return
    if (selected.current !== result.project.id) {
      setOpenedIDE(false)
      setPages(['home'])
      select('')
      setTarget()
      setIncoming()
      setTaskId('')
    }
    selected.current = result.project.id
    setState(result)
    return result
  }
  useEffect(() => {
    call('state').then((s) => s?.project?.id && invoke('flow', { id: s.project.id, op: 'watch' }))
    const unsubscribe = window.evident.subscribe(async (id) => {
      if (id !== selected.current) return
      const next = await invoke('refresh', { id })
      if (selected.current === id) {
        setState(next)
        bumpWatch((n) => n + 1)
      }
    })
    function shortcut(e) {
      if (e.key === 'Escape') setAssistantOpen(false)
      if (e.ctrlKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        open('search')
      }
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'l') {
        e.preventDefault()
        setAssistantOpen(true)
        setSidechatFocus((n) => n + 1)
        if (selected.current)
          invoke('agent', { id: selected.current, op: 'savePanel', open: true }).catch(() => {})
      }
      const typing =
        e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable)
      if (!typing && e.ctrlKey && !e.shiftKey && !e.altKey && e.key === '/') {
        e.preventDefault()
        open('shortcuts')
      }
    }
    function fail(e) {
      e.preventDefault()
      const message = (e.reason?.message || String(e.reason)).split('Error: ').pop()
      if (document.querySelector('dialog[open]')) error(message)
      else toast(message)
    }
    window.addEventListener('keydown', shortcut, true)
    window.addEventListener('unhandledrejection', fail)
    return () => {
      unsubscribe()
      window.removeEventListener('keydown', shortcut, true)
      window.removeEventListener('unhandledrejection', fail)
    }
  }, [])
  useEffect(() => {
    const id = state?.project?.id
    if (!id) return
    invoke('agent', { id, op: 'bootstrap' })
      .then((boot) => {
        if (boot?.panel?.width) setSidechatWidth(boot.panel.width)
        if (boot?.panel?.open) setAssistantOpen(true)
      })
      .catch(() => {})
  }, [state?.project?.id])
  if (!state) return <div className="loading">{notice || '正在打开研究空间…'}</div>
  const { project: p, jobs } = state
  const runs = activeRuns(p.runs)
  const task = (p.tasks || []).find((t) => t.id === taskId)
  const change = (field, value) => call('change', { id: p.id, field, value })
  const choose = async (id) => {
    await call('state', { id })
    invoke('flow', { id, op: 'watch' })
    go('home')
  }
  const restore = async () => {
    if (await call('restore')) go('home')
  }
  const [, title, , Page] = nav.find((x) => x[0] === page)
  const Dialog = dialogs[modal?.name]
  return (
    <Context.Provider
      value={{
        ...state,
        p,
        change,
        choose,
        go,
        call,
        open,
        close,
        runs,
        task,
        dataset,
        select,
        toast,
        restore,
        problem,
        files: (task) => {
          setTarget({ ...task })
          go('files')
        },
        taskId,
        watchSeq,
        historyRoom,
        roomGeneral,
        setRoomGeneral: (value) => { setRoomGeneral(value); setHistoryRoom(null) },
        clearHistoryRoom: () => setHistoryRoom(null),
        openHistoryChat: async (project, session) => {
          if (!session) session = (await invoke('agent', { id: project, op: 'createSession' })).id
          await invoke('agent', { id: project, op: 'savePanel', sessionId: session, open: true })
          if (project !== general.id && p.id !== project) await call('state', { id: project })
          setChatGeneral(project === general.id)
          setHistoryChat({ project, session })
          setAssistantOpen(true)
          setSidechatFocus((value) => value + 1)
        },
        openHistoryRoom: async (project, job) => {
          if (project !== general.id && p.id !== project) await call('state', { id: project })
          setRoomGeneral(project === general.id)
          setHistoryRoom({ project, job })
          go('model-room')
        },
        taskTab: taskTabs[taskId] || 'task',
        setTaskTab: (tab) => setTaskTabs((prev) => ({ ...prev, [taskId]: tab || 'task' })),
        focusTask: (id) => setTaskId(id || ''),
        openTask: (id, page = 'tasks') => {
          setTaskId(id || '')
          go(page)
        },
        plot: (data = {}) => {
          const source =
            typeof data.source === 'string'
              ? data.source
              : data.source == null
                ? ''
                : String(data.source)
          setIncoming({ ...data, taskId: data.taskId || '', source })
          go('plot')
        },
        analyze: (id) => {
          setTaskId(id || '')
          go('results')
        },
      }}
    >
      <div
        className={
          'shell ' +
          (page === 'files' ? 'coding' : 'research') +
          (collapsed ? ' collapsed' : '') +
          (assistantOpen ? ' with-sidechat' : '')
        }
        data-page={page}
        style={{ '--panel-width': width + 'px', '--sidechat-width': sidechatWidth + 'px' }}
      >
        <aside aria-label="工具窗口">
          {nav.map(([id, n, Icon]) => (
            <button
              className={'nav ' + (id === page ? 'active' : '')}
              key={id}
              onClick={() => go(id)}
              title={n}
              aria-label={n}
              aria-current={id === page ? 'page' : undefined}
            >
              <Icon size={18} />
              <span>{n}</span>
              {id === 'experiments' && jobs.some((j) => j.status === 'running') && <i className="dot" />}
            </button>
          ))}
          <div className="space" />
          <button className="nav" title="项目与存储" onClick={() => open('settings')}>
            <Settings2 size={18} />
            <span>项目设置</span>
          </button>
        </aside>
        <div className="body">
          <div className="top">
            <div id="ide-header" />
            {page !== 'files' && <WorkbenchBar collapsed={collapsed} toggle={togglePanel} />}
            <div className="controls">
              {[
                ['minimize', Minus, '最小化'],
                ['maximize', Square, '最大化'],
                ['close', X, '关闭'],
              ].map(([id, Icon, label]) => (
                <button title={label} key={id} onClick={() => invoke(id)}>
                  <Icon size={id === 'maximize' ? 13 : 16} />
                </button>
              ))}
            </div>
          </div>
          <main>
            {page !== 'files' && !collapsed && (
              <ProjectPane page={page} nav={nav} toggle={togglePanel} resize={setWidth} />
            )}
            {page !== 'files' && <OpenPages page={page} nav={nav} items={pages} remove={closePage} />}
            <div className="research-shell">
              <div className="research-view">
                {openedIDE && (
                  <Suspense fallback={<div className="inner">正在载入编辑器…</div>}>
                    <IDE key={p.id} target={target} active={page === 'files'} />
                  </Suspense>
                )}
                {page !== 'plot' && page !== 'files' && (
                  <div className="inner" key={page + p.id}>
                    <Page target={target} />
                  </div>
                )}
                <div className="inner" hidden={page !== 'plot'} key={'plot:' + p.id}>
                  <Plot incoming={incoming} />
                </div>
              </div>
            </div>
            {page !== 'files' && <WorkbenchStatus title={title} />}
          </main>
          <SideChat
            key={chatGeneral ? general.id : p.id}
            standalone={chatGeneral}
            onScopeChange={(value) => { setHistoryChat(null); setChatGeneral(value) }}
            open={assistantOpen}
            width={sidechatWidth}
            focusToken={sidechatFocus}
            requestedSession={historyChat}
            onWidth={setSidechatWidth}
            onNavigate={(target) => {
              if (target?.taskId) setTaskId(target.taskId)
              if (target?.page) go(target.page)
            }}
            onClose={() => {
              setAssistantOpen(false)
              invoke('agent', { id: p.id, op: 'savePanel', open: false, width: sidechatWidth }).catch(() => {})
            }}
          />
          <div className="side-rail" aria-label="右侧工具">
            <button
              className={'nav' + (assistantOpen ? ' active' : '')}
              title="研究助手 (Ctrl+L)"
              aria-label="研究助手"
              aria-pressed={assistantOpen}
              onClick={() => {
                const next = !assistantOpen
                setAssistantOpen(next)
                if (next) setSidechatFocus((n) => n + 1)
                invoke('agent', {
                  id: p.id,
                  op: 'savePanel',
                  open: next,
                  width: sidechatWidth,
                }).catch(() => {})
              }}
            >
              <Sparkles size={18} />
              <span>研究助手</span>
            </button>
          </div>
        </div>
      </div>
      {Dialog && <Dialog key={modal.name} data={modal.data} />}
      {notice && <div className="toast">{notice}</div>}
    </Context.Provider>
  )
}
createRoot(document.getElementById('root')).render(<App />)
