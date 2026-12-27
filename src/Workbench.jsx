import { useEffect, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Database,
  Folder,
  FolderOpen,
  ListChecks,
  Minus,
  PanelLeft,
  Play,
  Plus,
  Search,
  Settings2,
  Sparkles,
  X,
} from 'lucide-react'
import { Logo, useApp } from './ui'

const groups = [
  ['研究资料', ['library', 'plans', 'mentor']],
  ['实验与数据', ['tasks', 'study', 'files', 'experiments', 'results']],
  ['论文与图表', ['plot', 'table', 'writing']],
]

function Tool({ title, icon: Icon, action, pressed }) {
  return (
    <button
      className="ide-icon"
      aria-label={title}
      title={title}
      aria-pressed={pressed}
      onClick={action}
    >
      <Icon size={16} />
    </button>
  )
}

export function WorkbenchBar({ collapsed, toggle }) {
  const { p, open, go, jobs } = useApp()
  const count = jobs.filter((j) => j.status === 'running').length
  return (
    <div className="ide-bar research-bar">
      <button
        className="ide-brand"
        title="返回科研工作台"
        aria-label="返回科研工作台"
        onClick={() => go('home')}
      >
        <Logo />
      </button>
      <button className="ide-project" title={'切换项目 · ' + p.name} onClick={() => open('projects')}>
        <span>{p.name}</span>
        <ChevronDown size={14} />
      </button>
      <Tool icon={PanelLeft} title="切换项目面板 (Alt+1)" action={toggle} pressed={!collapsed} />
      <Tool icon={Plus} title="新建项目" action={() => open('create')} />
      <div className="ide-spacer" />
      <button className="ide-config" onClick={() => go('experiments')} title="查看任务队列和实验记录">
        <span>{count ? count + ' 个实验运行中' : '本地实验'}</span>
        <ChevronRight size={13} />
      </button>
      <button
        className="ide-play"
        title="配置并启动实验"
        aria-label="配置并启动实验"
        onClick={() => open('launch')}
      >
        <Play size={17} />
      </button>
      <div className="ide-spacer" />
      <button className="search-trigger" onClick={() => open('search')} title="快速查找 (Ctrl+K)">
        <Search size={16} />
        查找<kbd>Ctrl K</kbd>
      </button>
      <button className="assistant-trigger" onClick={() => open('assistant')}>
        <Sparkles size={16} />
        研究助手
      </button>
      <Tool icon={Settings2} title="项目与存储" action={() => open('settings')} />
    </div>
  )
}

export function ProjectPane({ page, nav, toggle, resize }) {
  const { p, go, open, runs } = useApp()
  const [folded, fold] = useState([])
  const counts = {
    library: p.papers.length,
    plans: p.plans.filter((x) => !x.done).length,
    mentor: p.mentor?.entries?.length || 0,
    tasks: p.tasks?.length || 0,
    study: p.studies?.length || 0,
    experiments: p.runs.length,
    results: runs.length,
  }
  const row = (id) => {
    const [, label, Icon] = nav.find(([key]) => id === key)
    return (
      <button
        key={id}
        data-page={id}
        className="project-node"
        aria-current={page === id ? 'page' : undefined}
        onClick={() => go(id)}
      >
        <Icon size={15} />
        <span>{label}</span>
        {counts[id] != null && (
          <small title={id === 'plans' ? '未完成计划' : id === 'results' ? '有效实验记录' : label}>
            {counts[id]}
          </small>
        )}
      </button>
    )
  }
  return (
    <>
      <nav className="project-pane" aria-label="项目浏览器">
        <header className="tool-heading">
          <b>项目</b>
          <div className="space" />
          <Tool title="创建新项目" icon={Plus} action={() => open('create')} />
          <Tool title="收起项目面板" icon={Minus} action={toggle} />
        </header>
        <div className="project-tree">
          <button
            className="project-root"
            title={p.name + ' · 切换项目'}
            onClick={() => open('projects')}
          >
            <FolderOpen size={16} />
            <b>{p.name}</b>
            <ChevronDown size={14} />
          </button>
          {row('home')}
          {row('model-room')}
          {row('conversation-history')}
          {groups.map(([group, ids]) => {
            const shut = folded.includes(group)
            return (
              <section key={group}>
                <button
                  className="project-group"
                  aria-expanded={!shut}
                  onClick={() => fold(shut ? folded.filter((x) => x !== group) : [...folded, group])}
                >
                  {shut ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  <Folder size={15} />
                  {group}
                </button>
                {!shut && ids.map(row)}
              </section>
            )
          })}
        </div>
        <button className="panel-bottom" onClick={() => open('projects')}>
          <Database size={14} /> 项目列表 <ChevronRight size={14} />
        </button>
      </nav>
      <div
        className="project-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整项目面板宽度"
        title="拖动调整宽度，双击还原"
        onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId))
            resize(Math.max(178, Math.min(350, e.clientX - 47)))
        }}
        onDoubleClick={() => resize(224)}
      />
    </>
  )
}

export function OpenPages({ nav, page, items, remove }) {
  const { go } = useApp()
  const active = useRef()
  useEffect(() => {
    active.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [page, items])
  return (
    <nav
      className="page-strip"
      aria-label="最近访问的页面"
      onWheel={(e) => {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY
      }}
    >
      {items.map((id) => {
        const [, label, Icon] = nav.find(([key]) => key === id)
        return (
          <div
            key={id}
            className={'page-tab' + (page === id ? ' chosen' : '')}
            ref={page === id ? active : null}
            onAuxClick={(e) => {
              if (e.button === 1 && id !== 'home') remove(id)
            }}
          >
            <button title={label} aria-current={page === id ? 'page' : undefined} onClick={() => go(id)}>
              <Icon size={15} />
              <span>{label}</span>
            </button>
            {id !== 'home' && (
              <button aria-label={'关闭' + label} title="关闭标签" onClick={() => remove(id)}>
                <X size={13} />
              </button>
            )}
          </div>
        )
      })}
    </nav>
  )
}

export function WorkbenchStatus({ title }) {
  const { p, go, open, runs, jobs } = useApp()
  const active = jobs.filter((j) => ['running', 'pending'].includes(j.status)).length
  return (
    <footer className="work-status">
      <button onClick={() => open('projects')} title={p.name}>
        <FolderOpen size={13} />
        <span>{p.name}</span>
      </button>
      <ChevronRight size={12} />
      {title}
      <div className="space" />
      <button onClick={() => go('plans')}>
        <ListChecks size={13} />
        {p.plans.filter((x) => !x.done).length} 项待办
      </button>
      <button onClick={() => go('experiments')}>
        {active ? active + ' 个任务进行中' : runs.length + ' 条有效记录'}
      </button>
      <button onClick={() => open('settings')}>
        <Database size={13} />
        {p.example ? '合成数据' : '本地存储'}
      </button>
    </footer>
  )
}
