import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Folder, History, MessageCircle, MessagesSquare, Plus, RefreshCw } from 'lucide-react'
import { Button, date, Empty, Head, invoke, useApp } from './ui'
import { MarkdownMessage } from './agent/MarkdownMessage'
import { ChatIdentity, profileText } from './ChatIdentity'
import { ReplyBody } from './ReplyBody'
import general from '../desktop/chat-scope.json'
import './conversation-history.css'
import './reply-body.css'

const SOURCE = { chat: '研究助手', room: '聊天室' }
const STATUS = {
  running: '运行中', completed: '已完成', failed: '失败', interrupted: '已停止',
  streaming: '生成中', error: '失败', cancelled: '已取消',
  pending: '待确认', applying: '执行中', done: '已完成', denied: '已拒绝',
}
const VERDICT = { pass: '通过', issues: '发现问题', inconclusive: '证据不足', escalate: '需要深入复核' }
const keyFor = (row) => row.source + ':' + row.id

function truncationNotice(truncated, truncation, text) {
  if (!truncated) return ''
  if (truncation?.reason === 'dsh_answer_truncated') {
    return `此回复已截断（DSH 上游自报）：已保留 ${truncation.retainedLength ?? String(text || '').length} 字，`
      + (Number.isFinite(truncation.omittedLength) ? `省略 ${truncation.omittedLength} 字` : '后续内容被上游省略')
      + '；证据不完整。'
  }
  if (truncation && Number.isFinite(truncation.retainedLength) && Number.isFinite(truncation.omittedLength)) {
    return `此回复已截断：已保留 ${truncation.retainedLength} 字，省略 ${truncation.omittedLength} 字（上限 ${truncation.limit} 字）；证据不完整。`
  }
  return '此回复已截断，证据不完整。'
}

function Message({ role, meta, fallback, content, time, status, tools = [], prefix, truncated, truncation, missing }) {
  return (
    <article className={'conversation-message ' + role}>
      <ChatIdentity meta={meta} user={role === 'user'} fallback={fallback} prefix={prefix} time={meta?.finished || time} />
      {content && (role === 'user' ? <p>{content}</p> : <ReplyBody text={content} truncated={Boolean(truncated)} />)}
      {missing && <small className="conversation-missing">{missing}</small>}
      {status && status !== 'done' && <small>{STATUS[status] || status}</small>}
      {truncated && <small className="model-room-warning">{truncationNotice(truncated, truncation, content)}</small>}
      {tools.map((tool) => tool && (
        <details className="conversation-tool" key={tool.id}>
          <summary>{tool.title || tool.name} · {STATUS[tool.status] || tool.status}</summary>
          {tool.preview && <p>{tool.preview}</p>}
          {tool.result != null && <pre>{typeof tool.result === 'string' ? tool.result : JSON.stringify(tool.result, null, 2)}</pre>}
        </details>
      ))}
    </article>
  )
}

function Transcript({ detail, select }) {
  const { job } = detail
  if (!job) return detail.messages.map((m) => (
    <Message key={m.id} role={m.role} meta={m.meta} content={m.content} status={m.status} time={m.created} tools={m.tools} />
  ))
  return (
    <>
      <Message role="user" meta={{ origin: job.origin }} content={job.text} time={job.created} />
      {job.reference && (
        <div className="conversation-reference">
          <Message role="assistant" prefix="引用" meta={job.referenceMeta} fallback="来源未记录" content={job.reference} />
          {job.referenceId && <Button onClick={() => select('room:' + job.referenceId)}>查看原任务</Button>}
        </div>
      )}
      {['result', 'medium', 'high'].map((part) => {
        const reply = job[part]
        if (!reply) return null
        return <Message key={part} role="assistant" meta={reply.meta} fallback={part === 'result' ? job.label : 'Codex · ' + part + ' 复核'}
          content={reply.text} truncated={reply.truncated} truncation={reply.truncation} status={VERDICT[reply.verdict]}
          missing={!reply.text ? '缺少回复正文：此记录未保存回复全文，无法恢复。' : ''} />
      })}
      {job.status !== 'running' && !job.result?.text && (
        <Message role="assistant" meta={job.meta} fallback={job.label}
          missing={job.result ? '模型回复为空，未保存可显示正文。' : '缺少回复正文：此记录未保存模型回复全文，无法恢复。'} />
      )}
      {job.status !== 'completed' && <Message role="assistant" meta={job.stageMeta || job.meta} fallback={job.label}
        status={job.error || STATUS[job.status]} time={job.updated || job.created} />}
    </>
  )
}

export function ConversationHistory() {
  const { p, watchSeq, openHistoryChat, openHistoryRoom } = useApp()
  const [projects, setProjects] = useState([])
  const [expanded, setExpanded] = useState({})
  const [query, setQuery] = useState('')
  const [selection, setSelection] = useState('')
  const [detail, setDetail] = useState(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const refresh = () => setRevision((value) => value + 1)
  useEffect(() => {
    let timer
    const schedule = () => {
      if (!timer) timer = setTimeout(() => { timer = null; refresh() }, 180)
    }
    const room = window.evident.subscribeRoom(schedule)
    const chat = window.evident.subscribeAgent((event) => {
      if (['start', 'done', 'cancelled', 'error', 'sessions', 'delta', 'tool'].includes(event.type)) schedule()
    })
    return () => { clearTimeout(timer); room(); chat() }
  }, [])
  useEffect(() => {
    let active = true
    invoke('conversationHistory', { op: 'list' }).then((result) => {
      if (!active) return
      setProjects(result)
      setError('')
    }).catch((failure) => {
      if (active) setError(failure.message)
    }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [revision, watchSeq])

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return projects.map((project) => ({
      ...project,
      conversations: project.conversations.filter((row) => {
        const info = profileText(row.meta, row.label)
        return !needle || [project.name, row.title, SOURCE[row.source], ...Object.values(info)].join(' ').toLowerCase().includes(needle)
      }).map((row) => ({ ...row, project: project.id, projectName: project.name })),
    })).filter((project) => !needle || project.conversations.length)
  }, [projects, query])
  const entries = filtered.flatMap((group) => group.conversations)
  const current = entries.find((entry) => keyFor(entry) === selection) ||
    entries.reduce((recent, row) => !recent || recent.updated < row.updated ? row : recent, null)
  useEffect(() => {
    if (current && !query && keyFor(current) !== selection) setSelection(keyFor(current))
  }, [current, query, selection])
  const { source, id, project, updated } = current || {}
  useEffect(() => {
    if (!id) return
    let active = true
    invoke('conversationHistory', { op: 'show', source, project, conversation: id }).then((result) => {
      if (active) { setDetail(result); setError('') }
    }).catch((failure) => { if (active) { setDetail(null); setError(failure.message) } })
    return () => { active = false }
  }, [source, project, id, updated, revision])
  const visible = id && detail?.source === source && detail.project === project && (detail.id || detail.job?.id) === id
  const open = (promise) => promise.catch((failure) => setError(failure.message))
  return (
    <>
      <Head title="会话记录">
        <Button icon={MessagesSquare} onClick={() => open(openHistoryRoom(p.id))}>多模型聊天室</Button>
        <Button icon={Plus} onClick={() => open(openHistoryChat(general.id))}>新建非项目聊天</Button>
        <Button icon={RefreshCw} onClick={refresh}>刷新</Button>
      </Head>
      <div className="conversation-history">
        <aside className="conversation-index" aria-label="项目与会话">
          <input className="conversation-search" type="search" aria-label="搜索项目、会话或模型"
            placeholder="搜索项目、会话或模型" value={query} onChange={(event) => setQuery(event.target.value)} />
          <div className="conversation-groups">
            {filtered.map((group) => {
              const standalone = group.id === general.id
              const Icon = standalone ? MessageCircle : Folder
              const shown = Boolean(query.trim()) || (expanded[group.id] ?? (standalone || group.id === p.id || group.id === project))
              return (
                <section className="conversation-group" key={group.id}>
                  <div className="conversation-group-head">
                    <button type="button" aria-expanded={shown} className="conversation-project"
                      onClick={() => setExpanded((old) => ({ ...old, [group.id]: !shown }))}>
                      {shown ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                      <Icon size={16} />
                      <b title={group.name}>{group.name}</b>
                      <small>{group.conversations.length}</small>
                    </button>
                    <button className="conversation-add" title={'新建聊天 · ' + group.name}
                      onClick={() => open(openHistoryChat(group.id))}><Plus size={15} /></button>
                  </div>
                  {shown && (group.conversations.length ? group.conversations.map((entry) => {
                    const info = profileText(entry.meta, entry.label)
                    const model = [SOURCE[entry.source], info.provider, entry.meta?.reportedModel || entry.meta?.model, info.effort].filter(Boolean).join(' · ')
                    return (
                      <button type="button" key={keyFor(entry)} className="conversation-entry"
                        aria-current={entry.id === id && entry.source === source ? 'true' : undefined}
                        onClick={() => setSelection(keyFor(entry))}>
                        <b title={entry.title}>{entry.title}</b>
                        <small title={model}>{model}</small>
                        <small>{entry.updated && date(entry.updated)} · {STATUS[entry.status] || entry.status}</small>
                      </button>
                    )
                  }) : <p className="conversation-note">暂无消息</p>)}
                </section>
              )
            })}
            {!filtered.length && <p className="conversation-note">{loading ? '正在读取…' : '没有匹配的会话'}</p>}
          </div>
        </aside>
        <section className="conversation-detail" aria-label="会话内容">
          {error && <p role="alert" className="conversation-error">{error}</p>}
          {visible ? (
            <>
              <header className="conversation-title">
                <div>
                  <h2 title={current.title}>{current.title}</h2>
                  <small>{current.projectName} · {SOURCE[source]} · {STATUS[current.status] || current.status}</small>
                </div>
                {source === 'chat' ? <Button onClick={() => open(openHistoryChat(project, id))}>在研究助手打开</Button> :
                  <Button onClick={() => open(openHistoryRoom(project, id))}>在聊天室打开</Button>}
              </header>
              <div className="conversation-transcript" key={keyFor(current)}>
                {detail.truncated && (
                  <p className="conversation-missing" role="status">
                    会话记录超出展示上限，较早的 {detail.messages?.length ? '消息' : '记录'}已省略。
                  </p>
                )}
                <Transcript detail={detail} select={(key) => { setQuery(''); setSelection(key) }} />
              </div>
            </>
          ) : !error && <Empty icon={History} title={id || loading ? '正在读取会话…' : query ? '没有匹配的会话' : '暂无聊天记录'}
            detail={!id && !query && !loading ? '在研究助手或多模型聊天室发送消息后，会话会自动保存在这里。' : ''} />}
        </section>
      </div>
    </>
  )
}
