import { Fragment, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ClipboardList,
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
import { PLAN_INTENT_KEY, buildPlanIntent } from './ExecutionPanel'

const groups = [
  ['研究资料', ['library', 'plans', 'mentor']],
  ['实验与数据', ['tasks', 'study', 'files', 'experiments', 'results']],
  ['论文与图表', ['plot', 'table', 'writing']],
]

export function workbenchExecutionOverview(project = {}, jobs = [], runs = []) {
  const tasks = Array.isArray(project?.tasks) ? project.tasks.filter((task) => task && typeof task === 'object') : []
  const studies = Array.isArray(project?.studies) ? project.studies.filter((study) => study && typeof study === 'object') : []
  const jobList = Array.isArray(jobs) ? jobs.filter((job) => job && typeof job === 'object') : []
  const taskById = new Map(tasks.map((task) => [task.id, task]))
  const blockRules = Array.isArray(project?.continuity?.rules)
    ? project.continuity.rules.filter((rule) => rule && rule.kind === 'block' && (rule.action === 'all' || rule.action === 'resume'))
    : []
  const ruleBlocksTask = (taskId) => blockRules.some((rule) => !rule.taskId || rule.taskId === taskId)
  const activeJobs = jobList.filter((job) => ['pending', 'running'].includes(job.status))
  const blockedTasks = []
  const seen = new Set()
  const push = (taskId, studyId, reason, next, kind) => {
    const id = [taskId || '', studyId || '', reason || '', kind || ''].join('|')
    if (seen.has(id)) return
    seen.add(id)
    const task = taskById.get(taskId)
    const study = studies.find((item) => item.id === studyId)
    blockedTasks.push({
      id,
      kind: kind || 'execution',
      taskId: taskId || '',
      studyId: studyId || '',
      title: study?.title || task?.title || '实验任务',
      taskTitle: task?.title || '',
      reason,
      next,
    })
  }
  for (const study of studies) {
    const task = taskById.get(study.taskId)
    if (!task) {
      push(study.taskId || '', study.id || '', '实验方案关联的任务已移除', '重新关联已有实验任务或新建方案', 'target')
      continue
    }
    if (ruleBlocksTask(task.id)) {
      push(task.id, study.id, '记忆规则禁止续跑', '到「记忆与续接」核对并解除阻断规则', 'rules')
      continue
    }
    const failedJob = jobList.find((job) => job.studyId === study.id && ['failed', 'interrupted'].includes(job.status))
    if (failedJob) {
      push(task.id, study.id, '存在失败或中断的运行作业', '查看失败日志；仅显式勾选重试失败项或停止明确归属作业', 'job')
      continue
    }
    if (task.remote) {
      push(task.id, study.id, '远端任务无本地可靠执行回执', '生成只读计划，仅导出清单、运行器与核查步骤', 'remote')
      continue
    }
    if (!study.binding) {
      push(task.id, study.id, '尚未绑定本地 Python 脚本', '到实验方案选择并确认脚本后重新预检', 'script')
      continue
    }
    if (activeJobs.some((job) => job.studyId === study.id)) {
      push(task.id, study.id, '存在排队或运行中的作业', '等待完成；必要时仅取消未启动项或停止明确归属作业', 'inflight')
      continue
    }
  }
  for (const job of jobList) {
    if (!['failed', 'interrupted'].includes(job.status)) continue
    if (studies.some((study) => study.id === job.studyId || study.taskId === job.taskId)) continue
    const task = taskById.get(job.taskId)
    if (task) push(task.id, '', '存在失败或中断的运行作业', '查看失败日志并核对所属方案', 'job')
  }
  if (!studies.length && blockRules.length) {
    push('', '', '存在阻断续跑的项目规则', '先到「记忆与续接」核对规则', 'rules')
  }
  let nextStep = ''
  if (blockedTasks.length) nextStep = blockedTasks[0].next
  else if (activeJobs.length) nextStep = '等待在途作业完成，或核对归属后停止明确作业；重启后先刷新实际状态。'
  else if (studies.length) {
    const unbound = studies.find((study) => !study.binding && !taskById.get(study.taskId)?.remote)
    nextStep = unbound ? '为实验方案绑定脚本后生成只读执行计划，默认只试跑 1 项。' : '生成只读执行计划并核对预检、范围与预算，再确认试跑。'
  } else if (tasks.length) nextStep = '先设计实验方案，再生成只读执行计划。'
  else nextStep = '先创建实验任务，再设计实验方案。'
  return {
    blocked: blockedTasks.length > 0,
    blockedTasks,
    activeCount: activeJobs.length,
    nextStep,
    totalStudies: studies.length,
  }
}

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
  const { p, open, go, jobs, runs = [] } = useApp()
  const count = jobs.filter((j) => j.status === 'running').length
  const overview = workbenchExecutionOverview(p, jobs, runs)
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
        <span>{count ? count + ' 个实验运行中' : overview.blocked ? overview.blockedTasks.length + ' 项执行受阻' : '本地实验'}</span>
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
  const { p, go, open, runs, toast, taskId, focusTask } = useApp()
  const [folded, fold] = useState([])
  const studies = Array.isArray(p.studies) ? p.studies : []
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
  function startPlan() {
    const study = studies.find((item) => item.taskId === taskId) || studies[0]
    if (!study) { go('study'); return }
    let intent = null
    try {
      if (typeof sessionStorage !== 'undefined') {
        intent = buildPlanIntent(p.id, study.id, 1)
        sessionStorage.setItem(PLAN_INTENT_KEY, JSON.stringify(intent))
      }
    } catch {
      // 会话存储不可用时仍允许跳转到方案页手动生成计划。
    }
    if (intent) {
      try {
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof window.CustomEvent === 'function') {
          window.dispatchEvent(new window.CustomEvent('evident:execution-intent', { detail: intent }))
        }
      } catch {
        // 事件通知失败时方案页仍可从会话存储读取意图。
      }
    }
    if (typeof toast === 'function') toast('已打开实验方案，正在生成只读执行计划')
    if (study.taskId && typeof focusTask === 'function') focusTask(study.taskId)
    go('study')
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
                {!shut && ids.map((id) => (
                  <Fragment key={id}>
                    {row(id)}
                    {id === 'study' && studies.length > 0 && (
                      <button
                        className="project-exec-intent"
                        title="发起只读执行计划并跳转到实验方案页确认"
                        onClick={startPlan}
                      >
                        <ClipboardList size={13} />
                        预检并生成执行计划
                      </button>
                    )}
                  </Fragment>
                ))}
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
  const overview = workbenchExecutionOverview(p, jobs, runs)
  return (
    <footer className="work-status">
      <button onClick={() => open('projects')} title={p.name}>
        <FolderOpen size={13} />
        <span>{p.name}</span>
      </button>
      <ChevronRight size={12} />
      {title}
      <div className="space" />
      <button
        className={overview.blocked ? 'exec-status-alert' : ''}
        onClick={() => go('study')}
        title={'执行下一步：' + overview.nextStep}
      >
        {overview.blocked ? <AlertTriangle size={13} /> : <ClipboardList size={13} />}
        <span>
          {overview.blocked
            ? overview.blockedTasks.length + ' 项受阻 · ' + (overview.blockedTasks[0]?.reason || '需处理')
            : '下一步：' + overview.nextStep}
        </span>
      </button>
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
