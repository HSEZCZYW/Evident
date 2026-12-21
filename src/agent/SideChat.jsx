import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUp,
  ChevronDown,
  Copy,
  History,
  Infinity,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCcw,
  Settings2,
  Square,
  X,
} from 'lucide-react'
import { Button, Field, useApp, invoke } from '../ui'
import { checks, latex, scopedRuns, summarize } from '../../desktop/domain.mjs'
import { MarkdownMessage } from './MarkdownMessage'
import './agent.css'

const MODES = [
  ['ask', 'Ask'],
  ['plan', 'Plan'],
  ['agent', 'Agent'],
]
const PLACEHOLDER = '规划、分析，/ 技能，@ 上下文'
const FOLLOWUPS = ['分析当前实验结果', '解释配对差异', '检查缺失种子']

export function SideChat({ open, width, onClose, onWidth, focusToken }) {
  const { p, runs, dataset, task, taskId } = useApp()
  const scoped = scopedRuns(runs, taskId)
  const names = [...new Set(scoped.map((r) => r.dataset))]
  const currentDataset = names.includes(dataset) ? dataset : names[0]
  const table = currentDataset
    ? summarize(
        scoped.filter((r) => !r.excluded),
        currentDataset,
      )
    : { rows: [], metrics: [], dataset: '' }
  const notes = table.rows.length ? checks(table, p.directions).join('\n') : '还没有可分析的实验记录。'
  const context = [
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
  const [plusOpen, setPlusOpen] = useState(false)
  const [modeOpen, setModeOpen] = useState(false)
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

  const messages = session?.messages || []
  const usage = [...messages].reverse().find((item) => item.usage)?.usage
  const lastAssistant = [...messages].reverse().find((item) => item.role === 'assistant' && item.status === 'done')

  async function refresh(sessionId) {
    const boot = await invoke('agent', { id: p.id, op: 'bootstrap' })
    setSettings(boot.settings)
    setSessions(boot.sessions || [])
    const current = sessionId
      ? await invoke('agent', { id: p.id, op: 'getSession', sessionId })
      : boot.current
    setSession(current)
    if (current?.mode) setMode(current.mode)
    return current
  }

  useEffect(() => {
    refresh().catch((e) => setError(e?.message || String(e)))
  }, [p.id])

  useEffect(() => {
    if (open) inputRef.current?.focus()
  }, [open, focusToken])

  useEffect(() => {
    if (!window.evident?.subscribeAgent) return
    return window.evident.subscribeAgent((event) => {
      if (!event || event.projectId !== p.id) return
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
      if (event.type === 'done' || event.type === 'error' || event.type === 'cancelled') {
        setBusy(false)
        setRequestId('')
        refresh(event.sessionId).catch(() => {})
        if (event.type === 'error') setError(event.error || '生成失败')
      }
    })
  }, [p.id])

  useEffect(() => {
    if (stick && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [messages, stick, busy])

  const filtered = useMemo(() => sessions, [sessions])
  const modeLabel = MODES.find(([id]) => id === mode)?.[1] || 'Ask'

  async function ensureSession() {
    if (session?.id) return session
    const created = await invoke('agent', { id: p.id, op: 'createSession', mode })
    setSession(created)
    setSessions(await invoke('agent', { id: p.id, op: 'listSessions' }))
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
      if (replaceId) setEditing('')
      await invoke('agent', {
        id: p.id,
        op: 'send',
        sessionId: current.id,
        text: value,
        mode,
        context,
      })
      await refresh(current.id)
      await invoke('agent', { id: p.id, op: 'savePanel', open: true, sessionId: current.id, width })
    } catch (e) {
      setError(e?.message || String(e))
    } finally {
      setBusy(false)
      setRequestId('')
    }
  }

  async function stop() {
    if (!requestId) return
    await invoke('agent', { id: p.id, op: 'stop', requestId })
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
        <b>{session?.title || 'SideChat'}</b>
        <div className="sidechat-actions">
          <button
            className="sidechat-icon"
            title="新建对话"
            onClick={() =>
              invoke('agent', { id: p.id, op: 'createSession', mode }).then((created) => {
                setSession(created)
                setHistoryOpen(false)
              })
            }
          >
            <Plus size={15} />
          </button>
          <button className="sidechat-icon" title="历史记录" onClick={() => setHistoryOpen((v) => !v)}>
            <History size={15} />
          </button>
          <button className="sidechat-icon" title="模型设置" onClick={() => setSettingsOpen((v) => !v)}>
            <Settings2 size={15} />
          </button>
          <button className="sidechat-icon" title="关闭研究助手" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
      </header>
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
            </div>
          ))}
        </div>
      )}
      {settingsOpen && settings && (
        <form
          className="sidechat-settings"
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
      <div
        className="sidechat-log"
        ref={logRef}
        onScroll={(e) => {
          const el = e.currentTarget
          setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 48)
        }}
      >
        <button className="sidechat-status" onClick={() => setChecksOpen((v) => !v)}>
          <span>
            本地检查 · {table.rows.length ? table.rows.length + ' 条方法汇总' : '暂无实验记录'}
            {task ? ' · ' + task.title : ''}
          </span>
          <ChevronDown size={14} className={checksOpen ? 'open' : ''} />
        </button>
        {checksOpen && (
          <div className="sidechat-checks">
            <pre>{notes}</pre>
          </div>
        )}
        {!messages.length && <p className="sidechat-empty">询问当前实验、解释结果，或先选择模型后发送。</p>}
        {messages.map((item) => (
          <article key={item.id} className={'sidechat-msg ' + item.role}>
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
                <MarkdownMessage text={item.content || (item.status === 'streaming' ? '正在生成…' : '')} />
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
        {lastAssistant && !busy && (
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
        <textarea
          ref={inputRef}
          rows={2}
          value={draft}
          placeholder={PLACEHOLDER}
          onChange={(e) => {
            setDraft(e.target.value)
            e.target.style.height = 'auto'
            e.target.style.height = Math.min(160, e.target.scrollHeight) + 'px'
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              send(draft, editing)
            }
          }}
        />
        <div className="sidechat-composer-bar">
          <div className="sidechat-plus">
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
                <button
                  type="button"
                  onClick={() => {
                    setSettingsOpen(true)
                    setPlusOpen(false)
                  }}
                >
                  模型设置
                </button>
              </div>
            )}
          </div>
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
          <button className="sidechat-model" title="当前模型" onClick={() => setSettingsOpen(true)}>
            {settings ? settings.model : '选择模型'}
            <ChevronDown size={13} />
          </button>
          <span className="sidechat-usage">
            {usage ? (usage.estimated ? '估算 ' : '') + usage.totalTokens + ' tokens' : ''}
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
