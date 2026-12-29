import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUp,
  ChevronDown,
  ClipboardList,
  Copy,
  History,
  Infinity,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCcw,
  Settings2,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import { Button, Field, useApp, invoke } from '../ui'
import { checks, latex, scopedRuns, summarize } from '../../desktop/domain.mjs'
import { MarkdownMessage } from './MarkdownMessage'
import { ChatIdentity } from '../ChatIdentity'
import { UsageBudget } from './UsageBudget'
import { requestExecutionPlan, selectExecutionStudy } from '../ExecutionPanel'
import general from '../../desktop/chat-scope.json'
import './agent.css'

const MODES = [
  ['ask', 'Ask'],
  ['plan', 'Plan'],
  ['agent', 'Agent'],
]
const PLACEHOLDER = '规划、分析，/ 技能，@ 上下文'
const FOLLOWUPS = ['总结今日研究', '比较当前两种方法', '检查缺失种子']

export function openExecutionPlan({
  project,
  taskId = '',
  standalone = false,
  navigate,
  go,
  focusTask,
  toast,
} = {}) {
  if (standalone) return null
  const study = selectExecutionStudy(project, taskId)
  if (!study) {
    if (typeof focusTask === 'function' && taskId) focusTask(taskId)
    if (typeof navigate === 'function') navigate({ page: 'study', taskId: taskId || '' })
    else if (typeof go === 'function') go('study')
    return null
  }
  requestExecutionPlan(project?.id || '', study.id, 1, study.taskId ? { taskId: study.taskId } : {})
  if (typeof toast === 'function') toast('已发起只读执行计划，请在实验方案页核对并确认')
  const target = { page: 'study', taskId: study.taskId || taskId || '', studyId: study.id }
  if (typeof navigate === 'function') navigate(target)
  else {
    if (typeof focusTask === 'function') focusTask(study.taskId || '')
    if (typeof go === 'function') go('study')
  }
  return target
}

export function SideChat({ open, width, onClose, onWidth, focusToken, onNavigate, requestedSession, standalone, onScopeChange }) {
  const app = useApp()
  const { p, runs, dataset, task, taskId } = standalone
    ? { p: general, runs: [], taskId: '' } : app
  const scoped = scopedRuns(runs, taskId)
  const executionStudy = standalone ? null : selectExecutionStudy(p, taskId)
  const names = [...new Set(scoped.map((r) => r.dataset))]
  const currentDataset = names.includes(dataset) ? dataset : names.length === 1 ? names[0] : ''
  const table = currentDataset
    ? summarize(
        scoped.filter((r) => !r.excluded),
        currentDataset,
      )
    : { rows: [], metrics: [], dataset: '' }
  const notes = table.rows.length ? checks(table, p.directions).join('\n')
    : names.length > 1 ? '请在结果分析页选择数据集，可选 ' + names.slice(0, 20).join('、')
    : '还没有可分析的实验记录。'
  const context = standalone ? '' : [
    task ? '当前任务：' + task.title : '当前范围：' + (taskId || '全项目'),
    '数据集：' + (currentDataset || '无'),
    notes,
    table.rows.length ? latex(table, p.directions) : '',
  ]
    .filter(Boolean)
    .join('\n\n')

  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [requestId, setRequestId] = useState('')
  const [session, setSession] = useState(null)
  const [sessions, setSessions] = useState([])
  const [query, setQuery] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsTab, setSettingsTab] = useState('model')
  const [plusOpen, setPlusOpen] = useState(false)
  const [modeOpen, setModeOpen] = useState(false)
  const [skills, setSkills] = useState([])
  const [skill, setSkill] = useState('')
  const [settings, setSettings] = useState(null)
  const [error, setError] = useState('')
  const [mode, setMode] = useState('ask')
  const [stick, setStick] = useState(true)
  const [editing, setEditing] = useState('')
  const [checksOpen, setChecksOpen] = useState(false)
  const logRef = useRef(null)
  const inputRef = useRef(null)
  const drag = useRef(null)
  const widthRef = useRef(width)
  widthRef.current = width
  const projectRef = useRef(p.id)
  const sessionRef = useRef(session?.id)
  projectRef.current = p.id
  sessionRef.current = session?.projectId === p.id ? session.id : ''

  const messages = session?.projectId === p.id ? session.messages || [] : []
  const usage = messages.findLast(item => item.role === 'assistant')?.usage
  const lastAssistant = [...messages].reverse().find((item) => item.role === 'assistant' && item.status === 'done')

  useEffect(() => {
    if (requestedSession?.project === p.id) refresh(requestedSession.session).catch((error) => setError(error.message))
  }, [requestedSession, p.id])

  async function refresh(sessionId) {
    const projectId = p.id
    const boot = await invoke('agent', { id: projectId, op: 'bootstrap' })
    if (projectRef.current !== projectId) return null
    setSettings(boot.settings)
    setSkills(standalone ? [] : boot.skills || [])
    setSessions(boot.sessions || [])
    const current = sessionId
      ? await invoke('agent', { id: projectId, op: 'getSession', sessionId })
      : boot.current
    if (projectRef.current !== projectId) return null
    setSession(current)
    if (current?.mode) setMode(current.mode)
    const streaming = current?.messages?.findLast((item) => item.role === 'assistant' && item.status === 'streaming')
    setBusy(Boolean(streaming))
    setRequestId(streaming?.requestId || '')
    return current
  }

  useEffect(() => {
    setSession(null)
    setSessions([])
    setDraft('')
    setSkill('')
    setEditing('')
    setError('')
    setBusy(false)
    setRequestId('')
    refresh().catch((e) => {
      if (projectRef.current === p.id) setError(e?.message || String(e))
    })
  }, [p.id])

  useEffect(() => {
    if (open) inputRef.current?.focus()
  }, [open, focusToken])

  useEffect(() => {
    if (!window.evident?.subscribeAgent) return
    return window.evident.subscribeAgent((event) => {
      if (!event || event.projectId !== projectRef.current || event.projectId !== p.id) return
      if (event.type === 'external') {
        refresh(sessionRef.current).catch(() => {})
        return
      }
      if (event.type === 'start') {
        setRequestId(event.requestId)
        setBusy(true)
        refresh(event.sessionId).catch(() => {})
      }
      if (event.type === 'delta') {
        setSession((prev) => {
          if (!prev || prev.id !== event.sessionId) return prev
          return {
            ...prev,
            messages: prev.messages.map((item) =>
              item.id === event.messageId ? { ...item, content: event.text, status: 'streaming' } : item,
            ),
          }
        })
      }
      if (event.type === 'tool') {
        setSession((prev) => {
          if (!prev || prev.id !== event.sessionId) return prev
          return {
            ...prev,
            messages: prev.messages.map((item) =>
              item.id === event.messageId ? { ...item, tools: event.tools || [] } : item,
            ),
          }
        })
      }
      if (event.type === 'navigate' && onNavigate) onNavigate(event)
      if (event.type === 'done' || event.type === 'error' || event.type === 'cancelled') {
        if (sessionRef.current && sessionRef.current !== event.sessionId) return
        setBusy(false)
        setRequestId('')
        refresh(event.sessionId).catch(() => {})
        if (event.type === 'error') setError(event.error || '生成失败')
      }
    })
  }, [p.id, onNavigate])

  useEffect(() => {
    if (stick && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [messages, stick, busy])

  const filtered = useMemo(() => sessions, [sessions])
  const modeLabel = MODES.find(([id]) => id === mode)?.[1] || 'Ask'
  const activeSkill = skills.find((item) => item.id === skill)
  const slash = !standalone && draft.match(/(?:^|\s)\/([^\s/\\]*)$/)
  const slashQuery = slash ? slash[1].toLowerCase() : ''
  const slashMatches = slash
    ? skills.filter((item) =>
        [item.title, item.id, ...(item.aliases || [])].some((alias) =>
          String(alias).toLowerCase().includes(slashQuery),
        ),
      )
    : []
  const mention = !standalone && draft.match(/(?:^|\s)@([^\s@]*)$/)
  const mentionQuery = mention ? mention[1].toLowerCase() : ''
  const mentionItems = mention
    ? [
        { token: '@当前实验', hint: '引用正在查看的任务' },
        { token: '@实验结果', hint: '引用当前范围的均值' },
        ...(p.tasks || []).map((item) => ({ token: '@' + item.title, hint: '实验任务' })),
      ].filter((item) => item.token.slice(1).toLowerCase().includes(mentionQuery))
    : []

  async function ensureSession() {
    if (session?.projectId === p.id) return session
    const created = await invoke('agent', { id: p.id, op: 'createSession', mode })
    if (projectRef.current === p.id) {
      setSession(created)
      const next = await invoke('agent', { id: p.id, op: 'listSessions' })
      if (projectRef.current === p.id) setSessions(next)
    }
    return created
  }

  async function send(text = draft, replaceId = '') {
    const value = String(text || '').trim()
    if (!value || busy) return
    setError('')
    setBusy(true)
    setDraft('')
    setStick(true)
    setPlusOpen(false)
    try {
      const current = await ensureSession()
      if (projectRef.current !== p.id) return
      if (replaceId) setEditing('')
      const result = await invoke('agent', {
        id: p.id,
        op: 'send',
        sessionId: current.id,
        text: value,
        mode,
        context,
        skill,
        taskId,
        dataset: currentDataset,
      })
      if (projectRef.current !== p.id) return
      if (result?.skill) setSkill(result.skill)
      await refresh(current.id)
      await invoke('agent', { id: p.id, op: 'savePanel', open: true, sessionId: current.id, width })
    } catch (e) {
      if (projectRef.current === p.id) setError(e?.message || String(e))
    } finally {
      if (projectRef.current === p.id) {
        setBusy(false)
        setRequestId('')
      }
    }
  }

  async function stop() {
    if (!requestId) return
    await invoke('agent', { id: p.id, op: 'stop', requestId })
  }

  function startExecutionPlan() {
    openExecutionPlan({
      project: p,
      taskId,
      standalone,
      navigate: onNavigate,
      go: app.go,
      focusTask: app.focusTask,
      toast: app.toast,
    })
  }

  function chooseSkill(id) {
    setSkill(id)
    setDraft((prev) => prev.replace(/(?:^|\s)\/[^\s/\\]*$/, '').trim())
    setPlusOpen(false)
    inputRef.current?.focus()
  }

  function chooseMention(token) {
    setDraft((prev) =>
      prev.replace(/(?:^|\s)@[^\s@]*$/, (chunk) => (/^\s/.test(chunk) ? chunk[0] : '') + token + ' '),
    )
    inputRef.current?.focus()
  }

  async function removeChat(id) {
    if (!window.confirm('删除这个会话？')) return
    const list = await invoke('agent', { id: p.id, op: 'removeSession', sessionId: id })
    setSessions(list)
    if (session?.id !== id) return
    if (!list[0]) {
      setSession(null)
      return
    }
    const next = await invoke('agent', { id: p.id, op: 'getSession', sessionId: list[0].id })
    setSession(next)
    setMode(next.mode || 'ask')
    await invoke('agent', { id: p.id, op: 'savePanel', sessionId: next.id, open: true })
  }

  function onDragStart(e) {
    drag.current = { x: e.clientX, width }
    const move = (ev) => {
      if (!drag.current) return
      const next = Math.min(720, Math.max(320, drag.current.width + (drag.current.x - ev.clientX)))
      onWidth(next)
    }
    const up = async () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      drag.current = null
      await invoke('agent', {
        id: p.id,
        op: 'savePanel',
        width: widthRef.current,
        open: true,
        sessionId: session?.id || '',
      })
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  return (
    <aside
      className={'sidechat' + (open ? '' : ' hidden')}
      aria-label="研究助手"
      aria-hidden={!open}
      style={{ width: open ? width : 0 }}
    >
      {open && <div className="sidechat-resizer" title="拖拽调整宽度" onMouseDown={onDragStart} />}
      <header className="sidechat-head">
        <b title={session?.title}>{session?.title || '研究助手'}</b>
        <div className="sidechat-actions">
          <button
            className="sidechat-icon"
            title="新建对话"
            disabled={busy}
            onClick={() =>
              invoke('agent', { id: p.id, op: 'createSession', mode }).then((created) => {
                if (projectRef.current !== p.id) return
                setSession(created)
                setSkill('')
                setDraft('')
                setHistoryOpen(false)
                refresh(created.id).catch(() => {})
              })
            }
          >
            <Plus size={15} />
          </button>
          <button className="sidechat-icon" title="历史记录" onClick={() => setHistoryOpen((v) => !v)}>
            <History size={15} />
          </button>
          <button
            className="sidechat-icon"
            title="模型设置"
            onClick={() => {
              setSettingsOpen((v) => {
                if (!v) setSettingsTab('model')
                return !v
              })
            }}
          >
            <Settings2 size={15} />
          </button>
          <button className="sidechat-icon" title="关闭研究助手" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
      </header>
      <div className="chat-scope" aria-label="研究助手会话范围">
        <button aria-pressed={!standalone} onClick={() => onScopeChange(false)} title={app.p.name}>{app.p.name}</button>
        <button aria-pressed={standalone} onClick={() => onScopeChange(true)}>{general.name}</button>
      </div>
      {historyOpen && (
        <div className="sidechat-history">
          <input
            value={query}
            placeholder="搜索会话"
            onChange={async (e) => {
              setQuery(e.target.value)
              setSessions(await invoke('agent', { id: p.id, op: 'listSessions', query: e.target.value }))
            }}
          />
          {filtered.map((item) => (
            <div key={item.id} className={'sidechat-history-item' + (session?.id === item.id ? ' on' : '')}>
              <button
                className="textleft"
                disabled={busy}
                onClick={async () => {
                  const next = await invoke('agent', { id: p.id, op: 'getSession', sessionId: item.id })
                  setSession(next)
                  setMode(next.mode || 'ask')
                  await invoke('agent', { id: p.id, op: 'savePanel', sessionId: item.id, open: true })
                  setHistoryOpen(false)
                }}
              >
                {item.title}
              </button>
              <button
                className="sidechat-icon"
                title="重命名会话"
                onClick={async () => {
                  const title = window.prompt('会话名称', item.title)
                  if (!title) return
                  await invoke('agent', { id: p.id, op: 'renameSession', sessionId: item.id, title })
                  setSessions(await invoke('agent', { id: p.id, op: 'listSessions', query }))
                  if (session?.id === item.id)
                    setSession(await invoke('agent', { id: p.id, op: 'getSession', sessionId: item.id }))
                }}
              >
                <Pencil size={13} />
              </button>
              <button className="sidechat-icon" title="删除会话" onClick={() => removeChat(item.id)}>
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
      {settingsOpen && settings && (
        <div className="sidechat-settings">
          <div className="sidechat-settings-tabs" role="tablist" aria-label="设置分类">
            <button
              type="button"
              role="tab"
              aria-selected={settingsTab === 'model'}
              className={settingsTab === 'model' ? 'on' : ''}
              onClick={() => setSettingsTab('model')}
            >
              模型设置
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={settingsTab === 'budget'}
              className={settingsTab === 'budget' ? 'on' : ''}
              onClick={() => setSettingsTab('budget')}
            >
              用量与预算
            </button>
          </div>
          {settingsTab === 'budget' ? (
            <UsageBudget projectId={p.id} taskId={taskId} />
          ) : (
            <form
              className="sidechat-settings-form"
              onSubmit={async (e) => {
                e.preventDefault()
                const form = new FormData(e.currentTarget)
                const next = await invoke('agent', {
                  id: p.id,
                  op: 'saveSettings',
                  settings: {
                    provider: form.get('provider'),
                    baseUrl: form.get('baseUrl'),
                    model: form.get('model'),
                    effort: form.get('effort'),
                    temperature: Number(form.get('temperature')),
                    maxTokens: Number(form.get('maxTokens')),
                    timeoutMs: Number(form.get('timeoutMs')),
                    stream: form.get('stream') === 'on',
                  },
                })
                const key = String(form.get('key') || '')
                if (key) await invoke('agent', { id: p.id, op: 'saveKey', provider: next.provider, key })
                setSettings(await invoke('agent', { id: p.id, op: 'bootstrap' }).then((boot) => boot.settings))
                setSettingsOpen(false)
              }}
            >
              <Field label="Provider">
                <select name="provider" defaultValue={settings.provider}>
                  <option value="deepseek">DeepSeek 官方 API</option>
                  <option value="openai">OpenAI-compatible</option>
                  <option value="custom">自定义 Base URL</option>
                  <option value="ollama">本地兼容服务</option>
                  <option value="mock">本地模拟模型</option>
                </select>
              </Field>
              <Field label="Base URL">
                <input name="baseUrl" defaultValue={settings.baseUrl} />
              </Field>
              <Field label="Model ID">
                <input name="model" defaultValue={settings.model} />
              </Field>
              <Field label="推理档位" hint="仅在模型支持 reasoning_effort 时指定。默认不传此参数。">
                <select name="effort" defaultValue={settings.effort}>
                  <option value="default">服务默认</option>
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                  <option value="xhigh">Extra High</option>
                </select>
              </Field>
              <Field label="API Key" hint={settings.hasKey ? '已保存加密密钥，留空则保持不变。' : '密钥只写入系统加密存储。'}>
                <input name="key" type="password" autoComplete="off" />
              </Field>
              <Field label="Temperature">
                <input name="temperature" type="number" step="0.1" min="0" max="2" defaultValue={settings.temperature} />
              </Field>
              <Field label="Max Output Tokens">
                <input name="maxTokens" type="number" min="16" defaultValue={settings.maxTokens} />
              </Field>
              <Field label="请求超时（毫秒）">
                <input name="timeoutMs" type="number" min="1000" defaultValue={settings.timeoutMs} />
              </Field>
              <label className="sidechat-check">
                <input name="stream" type="checkbox" defaultChecked={settings.stream} /> 流式输出
              </label>
              <div className="row wrap">
                <Button type="submit">保存设置</Button>
                <Button
                  type="button"
                  onClick={async () => {
                    try {
                      const result = await invoke('agent', { id: p.id, op: 'testConnection' })
                      setError('')
                      window.alert(result.preview || '连接成功')
                    } catch (e) {
                      setError(e?.message || String(e))
                    }
                  }}
                >
                  测试连接
                </Button>
              </div>
            </form>
          )}
        </div>
      )}
      <div
        className="sidechat-log"
        ref={logRef}
        onScroll={(e) => {
          const el = e.currentTarget
          setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 48)
        }}
      >
        {!standalone && <button className="sidechat-status" onClick={() => setChecksOpen((v) => !v)}>
          <span>
            本地检查 · {table.rows.length ? table.rows.length + ' 条方法汇总' : '暂无实验记录'}
            {task ? ' · ' + task.title : ''}
          </span>
          <ChevronDown size={14} className={checksOpen ? 'open' : ''} />
        </button>}
        {!standalone && (
          <button
            type="button"
            className="sidechat-status"
            title="发起只读执行计划并跳转到实验方案页确认"
            onClick={startExecutionPlan}
          >
            <ClipboardList size={13} />
            <span>{executionStudy ? '只读执行计划 · ' + executionStudy.title : '前往实验方案创建方案'}</span>
          </button>
        )}
        {checksOpen && !standalone && (
          <div className="sidechat-checks">
            <pre>{notes}</pre>
          </div>
        )}
        {!messages.length && <p className="sidechat-empty">{standalone ? '此聊天不会附带项目资料，也不能调用项目工具。' : '询问当前实验、解释结果，或先选择模型后发送。'}</p>}
        {messages.filter((item) => item.role === 'user' || item.role === 'assistant').map((item) => (
          <article key={item.id} className={'sidechat-msg ' + item.role}>
            <ChatIdentity meta={item.meta} user={item.role === 'user'} time={item.meta?.finished || item.created} />
            {item.role === 'user' ? (
              <div className="sidechat-user-bubble">
                <p>{item.content}</p>
                <button
                  className="sidechat-icon"
                  title="编辑后重新发送"
                  onClick={() => {
                    setEditing(item.id)
                    setDraft(item.content)
                    inputRef.current?.focus()
                  }}
                >
                  <Pencil size={13} />
                </button>
              </div>
            ) : (
              <>
                {item.status === 'streaming' && <div className="sidechat-status static">正在生成</div>}
                {(item.tools || []).length > 0 && (
                  <div className="sidechat-tools">
                    {item.tools.map((tool) => (
                      <div key={tool.id} className={'sidechat-tool ' + tool.status}>
                        <b>{tool.title || tool.name}</b>
                        <small>
                          {tool.status === 'pending'
                            ? tool.preview || '等待确认'
                            : tool.status === 'denied'
                              ? '已取消'
                              : tool.status === 'error'
                                ? String(tool.result || '失败')
                                : '已完成'}
                        </small>
                        {tool.status === 'pending' && item.status !== 'done' && <small>生成完成后可以确认此操作</small>}
                        {tool.status === 'pending' && item.status === 'done' && (
                          <div className="sidechat-tool-actions">
                            <button
                              type="button"
                              onClick={() =>
                                invoke('agent', {
                                  id: p.id,
                                  op: 'confirmTool',
                                  sessionId: session.id,
                                  messageId: item.id,
                                  toolId: tool.id,
                                  taskId,
                                }).then(() => refresh(session.id))
                              }
                            >
                              确认
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                invoke('agent', {
                                  id: p.id,
                                  op: 'denyTool',
                                  sessionId: session.id,
                                  messageId: item.id,
                                  toolId: tool.id,
                                }).then(() => refresh(session.id))
                              }
                            >
                              取消
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {item.status !== 'error' && <MarkdownMessage text={item.content || (item.status === 'streaming' ? '正在生成…' : '')} />}
                {item.status === 'cancelled' && <small className="sidechat-note">已停止生成</small>}
                {item.status === 'error' && <small className="error">{item.content || '生成失败'}</small>}
                {item.status !== 'streaming' && (
                  <div className="sidechat-msg-actions">
                    {item.content && (
                      <button
                        className="sidechat-icon"
                        title="复制回答"
                        onClick={() => navigator.clipboard.writeText(item.content)}
                      >
                        <Copy size={14} />
                      </button>
                    )}
                    <button
                      className="sidechat-icon"
                      title="重新生成"
                      onClick={() => {
                        const prev = [...messages].reverse().find((msg) => msg.role === 'user')
                        if (prev) send(prev.content)
                      }}
                    >
                      <RotateCcw size={14} />
                    </button>
                    <button
                      className="sidechat-icon"
                      title="更多操作"
                      onClick={() => {
                        setDraft(item.content || '')
                        inputRef.current?.focus()
                      }}
                    >
                      <MoreHorizontal size={14} />
                    </button>
                  </div>
                )}
              </>
            )}
          </article>
        ))}
        {lastAssistant && !busy && !standalone && (
          <div className="sidechat-followups">
            {FOLLOWUPS.map((text) => (
              <button key={text} type="button" onClick={() => send(text)}>
                {text}
              </button>
            ))}
          </div>
        )}
      </div>
      {error && (
        <div className="error sidechat-error">
          {error}
          <Button onClick={() => send(draft || [...messages].reverse().find((item) => item.role === 'user')?.content)}>
            重试
          </Button>
        </div>
      )}
      <div className="sidechat-composer">
        {activeSkill && (
          <button className="sidechat-skill" type="button" title="移除技能" onClick={() => setSkill('')}>
            {activeSkill.title}
            <X size={12} />
          </button>
        )}
        {mention && (
          <div className="sidechat-menu sidechat-skill-menu" role="listbox" aria-label="上下文">
            {mentionItems.length ? (
              mentionItems.map((item) => (
                <button key={item.token} type="button" onClick={() => chooseMention(item.token)}>
                  <b>{item.token}</b>
                  <small>{item.hint}</small>
                </button>
              ))
            ) : (
              <span>没有匹配的上下文</span>
            )}
          </div>
        )}
        {slash && (
          <div className="sidechat-menu sidechat-skill-menu" role="listbox" aria-label="技能">
            {slashMatches.length ? (
              slashMatches.map((item) => (
                <button key={item.id} type="button" onClick={() => chooseSkill(item.id)}>
                  <b>{item.title}</b>
                  <small>{item.description}</small>
                </button>
              ))
            ) : (
              <span>没有匹配的技能</span>
            )}
          </div>
        )}
        <textarea
          ref={inputRef}
          rows={2}
          value={draft}
          placeholder={standalone ? '输入消息' : PLACEHOLDER}
          onChange={(e) => {
            setDraft(e.target.value)
            e.target.style.height = 'auto'
            e.target.style.height = Math.min(160, e.target.scrollHeight) + 'px'
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && (slash || mention)) {
              e.preventDefault()
              setDraft((prev) => prev.replace(/(?:^|\s)(?:\/[^\s/\\]*|@[^\s@]*)$/, '').trim())
              return
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              if (slash && slashMatches[0] && !draft.replace(/(?:^|\s)\/[^\s/\\]*$/, '').trim()) {
                e.preventDefault()
                chooseSkill(slashMatches[0].id)
                return
              }
              if (mention && mentionItems[0] && !draft.replace(/(?:^|\s)@[^\s@]*$/, '').trim()) {
                e.preventDefault()
                chooseMention(mentionItems[0].token)
                return
              }
              e.preventDefault()
              send(draft, editing)
            }
          }}
        />
        <div className="sidechat-composer-bar">
          {!standalone && <div className="sidechat-plus">
            <button className="sidechat-round" title="添加上下文" onClick={() => setPlusOpen((v) => !v)}>
              <Plus size={15} />
            </button>
            {plusOpen && (
              <div className="sidechat-menu">
                <button
                  type="button"
                  onClick={() => {
                    setDraft((prev) => (prev ? prev + '\n' : '') + '@当前实验')
                    setPlusOpen(false)
                    inputRef.current?.focus()
                  }}
                >
                  @当前实验
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDraft((prev) => (prev ? prev + '\n' : '') + '@实验结果')
                    setPlusOpen(false)
                    inputRef.current?.focus()
                  }}
                >
                  @实验结果
                </button>
                {skills.map((item) => (
                  <button key={item.id} type="button" onClick={() => chooseSkill(item.id)}>
                    {item.title}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => {
                    setSettingsTab('model')
                    setSettingsOpen(true)
                    setPlusOpen(false)
                  }}
                >
                  模型设置
                </button>
              </div>
            )}
          </div>}
          <div className="sidechat-mode">
            <button className="sidechat-pill" title="对话模式" onClick={() => setModeOpen((v) => !v)}>
              <Infinity size={14} />
              {modeLabel}
              <ChevronDown size={13} />
            </button>
            {modeOpen && (
              <div className="sidechat-menu">
                {MODES.map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={mode === id ? 'on' : ''}
                    onClick={() => {
                      setMode(id)
                      setModeOpen(false)
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            className="sidechat-model"
            title="当前模型"
            onClick={() => {
              setSettingsTab('model')
              setSettingsOpen(true)
            }}
          >
            {settings ? settings.model : '选择模型'}
            <ChevronDown size={13} />
          </button>
          <span className="sidechat-usage">
            {usage && (Number.isFinite(usage.totalTokens)
              ? '本轮' + (usage.estimated ? '估算 ' : ' ') + usage.totalTokens + ' tokens'
              : '本轮用量不完整')}
          </span>
          {busy ? (
            <button className="sidechat-send stop" title="停止生成" onClick={stop}>
              <Square size={13} />
            </button>
          ) : (
            <button
              className="sidechat-send"
              title="发送"
              aria-label="发送"
              disabled={!draft.trim()}
              onClick={() => send(draft, editing)}
            >
              <ArrowUp size={15} />
            </button>
          )}
        </div>
      </div>
    </aside>
  )
}
