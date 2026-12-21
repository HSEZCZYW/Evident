import { useState } from 'react'
import { Sparkles, X } from 'lucide-react'
import { Button, Field, useApp, invoke } from './ui'
import { checks, latex, scopedRuns, summarize } from '../desktop/domain.mjs'

export function AssistantPanel({ onClose }) {
  const { p, runs, dataset, task, taskId } = useApp()
  const scoped = scopedRuns(runs, taskId)
  const names = [...new Set(scoped.map((r) => r.dataset))]
  const current = names.includes(dataset) ? dataset : names[0]
  const table = current ? summarize(scoped.filter((r) => !r.excluded), current) : { rows: [], metrics: [], dataset: '' }
  const notes = table.rows.length ? checks(table, p.directions).join('\n') : '还没有可分析的实验记录。'
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [session, setSession] = useState('')
  const [messages, setMessages] = useState([])
  const [error, setError] = useState('')
  const context = [
    task ? '当前任务：' + task.title : '当前范围：' + (taskId || '全项目'),
    '数据集：' + (current || '无'),
    notes,
    table.rows.length ? latex(table, p.directions) : '',
  ]
    .filter(Boolean)
    .join('\n\n')

  async function send() {
    const text = draft.trim()
    if (!text || busy) return
    setBusy(true)
    setError('')
    setDraft('')
    setMessages((prev) => [...prev, { role: 'user', text }])
    try {
      const result = await invoke('dshChat', {
        id: p.id,
        message: text,
        context,
        session,
      })
      if (result.session) setSession(result.session)
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          text: result.answer || '没有返回内容',
          truncated: result.truncated,
        },
      ])
    } catch (e) {
      setError(e?.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <aside className="assistant-side" aria-label="研究助手">
      <div className="between wrap">
        <b>
          <Sparkles size={16} /> 研究助手
        </b>
        <button className="btn bare" title="关闭研究助手" onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      <small>使用本机已保存的 API Key 调用模型。只发送当前任务摘要和你的问题，不读取密钥内容。</small>
      <details open>
        <summary>本地检查</summary>
        <pre className="assistant-notes">{notes}</pre>
      </details>
      <div className="assistant-log">
        {!messages.length && <p className="muted">可以直接问当前结果的含义、局限或下一步实验。</p>}
        {messages.map((item, i) => (
          <div key={i} className={'assistant-msg ' + item.role}>
            <small>{item.role === 'user' ? '我' : 'DeepSeek'}</small>
            <p>{item.text}</p>
            {item.truncated && <small>回复较长，已显示前段内容。</small>}
          </div>
        ))}
      </div>
      {error && <div className="error">{error}</div>}
      <Field label="提问">
        <textarea
          rows={4}
          value={draft}
          disabled={busy}
          placeholder="例如：这两个方法的配对差异说明什么？"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              send()
            }
          }}
        />
      </Field>
      <div className="row wrap">
        <Button tone="primary" icon={Sparkles} disabled={busy || !draft.trim()} onClick={send}>
          {busy ? '正在询问…' : '发送'}
        </Button>
        <Button
          disabled={busy}
          onClick={() => {
            setSession('')
            setMessages([])
            setError('')
          }}
        >
          新对话
        </Button>
      </div>
      <small>Ctrl+Enter 发送。本地检查仍可在结果分析页查看。</small>
    </aside>
  )
}
