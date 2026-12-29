import { useEffect, useMemo, useRef, useState } from 'react'
import { FolderOpen, MessagesSquare, Plus, Send, Settings2, Square, X } from 'lucide-react'
import { Button, Empty, Field, Head, Modal, Select, date, invoke, useApp } from './ui'
import { MarkdownMessage } from './agent/MarkdownMessage'
import { ChatIdentity, profileText } from './ChatIdentity'
import { RoomHandoff } from './RoomHandoff'
import { ReplyBody } from './ReplyBody'
import { buildHandoff } from '../desktop/continuity.mjs'
import general from '../desktop/chat-scope.json'
import './model-room.css'
import './reply-body.css'

const stages = { dispatch: '等待模型回传', medium: 'Medium 复核中', high: 'High 复核中' }
const verdicts = { pass: '通过', issues: '发现问题', inconclusive: '证据不足', escalate: '需要深入复核' }
const acceptanceLabels = { unaccepted: '未验收', needs_review: '需核对', accepted: '已验收' }
const taskStateLabels = {
  pending_plan: '待计划', pending_confirm: '待确认', executing: '执行中',
  blocked: '受阻', verifying: '核验中', approved: '已通过', failed: '失败', cancelled: '已取消',
}
const dispatchLabels = {
  pending: '待派发', running: '运行中', completed: '已回传', failed: '失败',
  timeout: '超时', interrupted: '已停止', invalid: '派工块无效', none: '未请求派工', no_receipt: '未回执',
}
const blankConnection = { name: '', model: '', baseUrl: '', key: '' }

function defaultTimeoutSec(target) {
  return target === 'dsh' ? 1200 : 300
}

function RoomSettings({ room, run, close }) {
  const [form, setForm] = useState(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  async function submit(op, fields) {
    setSaving(true)
    setError('')
    try {
      await run(op, fields)
      if (op === 'saveConnection') setForm(null)
    } catch (error) {
      setError(error.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal title="模型与连接" close={close}>
      <dl className="model-room-connections">
        <dt>DeepSeek · DSH</dt>
        <dd>{room.availability.dsh ? '已发现本机 DSH' : '需要 Python 和 dsh-collab'}</dd>
        <dt>GPT · Codex</dt>
        <dd>
          {room.availability.codex ? '已发现 CLI，发送时使用本机 ChatGPT 登录' : '需要安装并登录 Codex CLI'}
        </dd>
        <dt>Grok Build</dt>
        <dd className="row wrap">
          <span title={room.availability.grokInfo?.file}>{room.availability.grokInfo?.message}</span>
          <Button type="button" disabled={saving} onClick={() => submit('grok')}>
            选择 CLI
          </Button>
        </dd>
        <dt>Antigravity</dt>
        <dd>预留</dd>
        {room.connections.map((item) => (
          <RoomConnection key={item.id} item={item} edit={() => setForm({ ...item, key: '' })} />
        ))}
      </dl>
      {!form && (
        <Button icon={Plus} onClick={() => setForm(blankConnection)}>
          添加 OpenAI 兼容模型
        </Button>
      )}
      {form && (
        <form
          className="model-room-api"
          onSubmit={(event) => {
            event.preventDefault()
            submit('saveConnection', { ...form, connectionId: form.id })
          }}
        >
          {[
            ['name', '显示名称', '例如 Qwen'],
            ['baseUrl', 'API 地址', 'https://example.com/v1'],
            ['model', '模型 ID', '服务商提供的模型 ID'],
            ['key', 'API Key', form.id ? '留空沿用已保存的密钥' : '使用系统加密保存'],
          ].map(([name, label, placeholder]) => (
            <Field key={name} label={label}>
              <input
                value={form[name]}
                placeholder={placeholder}
                autoComplete="off"
                type={name === 'key' ? 'password' : 'text'}
                required={name !== 'key' || !form.id}
                onChange={(event) => setForm({ ...form, [name]: event.target.value })}
              />
            </Field>
          ))}
          <div className="row">
            <Button type="button" onClick={() => setForm(null)} disabled={saving}>
              取消
            </Button>
            <Button type="submit" tone="primary" disabled={saving}>
              保存连接
            </Button>
          </div>
        </form>
      )}
      {error && (
        <p className="model-room-error" role="alert">
          {error}
        </p>
      )}
    </Modal>
  )
}

function RoomConnection({ item, edit }) {
  return (
    <>
      <dt>{item.name}</dt>
      <dd className="row wrap">
        <span>{item.model}</span>
        <Button type="button" onClick={edit}>
          编辑
        </Button>
      </dd>
    </>
  )
}

function RoomReply({ label, result, onQuote }) {
  const usage = usageText(result.usage)
  const truncation = result.truncation
  const notice = !result.truncated
    ? ''
    : truncation?.reason === 'dsh_answer_truncated'
      ? `回复已截断（DSH 上游自报）：已保留 ${truncation.retainedLength ?? result.text.length} 字，`
        + (Number.isFinite(truncation.omittedLength) ? `省略 ${truncation.omittedLength} 字` : '后续内容被上游省略')
        + '；证据不完整。'
      : truncation && Number.isFinite(truncation.retainedLength) && Number.isFinite(truncation.omittedLength)
        ? `回复已截断：原文 ${truncation.originalLength ?? result.text.length} 字，已保留 ${truncation.retainedLength} 字，`
          + `省略 ${truncation.omittedLength} 字（上限 ${truncation.limit} 字）；证据不完整。`
        : `回复已截断，证据不完整；已保留 ${result.text.length} 字。`
  return (
    <div className="model-room-reply">
      <div className="model-room-byline">
        <ChatIdentity meta={result.meta} fallback={label} />
        {result.verdict && <span>复核结论：{verdicts[result.verdict] || result.verdict}</span>}
        <Button type="button" tone="bare" onClick={onQuote}>
          引用
        </Button>
      </div>
      <ReplyBody text={result.text} truncated={Boolean(result.truncated)} />
      {usage && <small>{usage}</small>}
      {result.truncated && <small className="model-room-warning">{notice}</small>}
      {result.toolErrors > 0 && <small>DSH 报告 {result.toolErrors} 次工具失败，请查看复核结果。</small>}
    </div>
  )
}

function usageText(usage) {
  if (!usage || typeof usage !== 'object') return ''
  const parts = []
  if (Number.isFinite(usage.promptTokens)) parts.push('输入 ' + usage.promptTokens)
  if (Number.isFinite(usage.completionTokens)) parts.push('输出 ' + usage.completionTokens)
  if (Number.isFinite(usage.totalTokens)) parts.push('合计 ' + usage.totalTokens)
  if (!parts.length) return ''
  return (usage.estimated === false ? 'API 报告 Token 用量：' : '估算 Token 用量：') + parts.join(' · ')
}

function RoomReference({ job }) {
  const info =
    job.referenceInfo ||
    (job.referenceId ? { jobId: job.referenceId, part: job.referencePart, sourceIncomplete: false } : null)
  const stale = Boolean(job.referenceStale)
  return (
    <details>
      <summary>
        引用的回复 · {profileText(job.referenceMeta, '来源未记录').provider}
        {info?.sourceIncomplete ? ' · 来源不完整（已截断）' : ''}
        {stale ? ' · 引用已过期' : ''}
      </summary>
      {info && (
        <small className={info.sourceIncomplete ? 'model-room-warning' : undefined}>
          来源任务 {info.jobId} · {info.part === 'result' ? '模型回复' : info.part + ' 复核'}
          {info.sourceIncomplete ? ' · 引用已截断，请核对原文' : ''}
          {info.taskTruncated ? ' · 附带的原任务已截断' : ''}
        </small>
      )}
      {stale && (
        <small className="model-room-warning" role="status">
          引用的来源结果已变化，引用已过期；请重新引用，系统不会自动改稿。
        </small>
      )}
      {job.referenceMeta && <ChatIdentity meta={job.referenceMeta} />}
      <p>{job.reference}</p>
    </details>
  )
}

function RoomAcceptance({ job, disabled, decide }) {
  const acceptance = job.acceptance || { status: 'unaccepted', accepted: false, reasons: [] }
  const status = acceptance.status || (acceptance.accepted ? 'accepted' : 'unaccepted')
  const needsReview = status === 'needs_review' || acceptance.reasons?.length > 0
  return (
    <div className={'model-room-acceptance model-room-acceptance-' + status} role="status">
      <div className="model-room-acceptance-head">
        <strong>任务{acceptanceLabels[status] || '未验收'}</strong>
        {job.status === 'completed' && !acceptance.accepted && <span>模型已返回，请核对交付内容。</span>}
        {job.result && job.status !== 'running' && !acceptance.accepted && (
          <Button
            type="button"
            disabled={disabled}
            onClick={() =>
              decide({ jobId: job.id, accepted: true, confirm: needsReview })
            }
          >
            {needsReview ? '核对后确认验收' : '确认验收'}
          </Button>
        )}
        {acceptance.accepted && job.status !== 'running' && (
          <Button
            type="button"
            disabled={disabled}
            onClick={() => decide({ jobId: job.id, accepted: false })}
          >
            撤销验收
          </Button>
        )}
      </div>
      {acceptance.reasons?.length > 0 && (
        <ul>
          {acceptance.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function ModelRoom() {
  const { p, roomGeneral } = useApp()
  const host = roomGeneral ? general.id : p.id
  return <Room key={host} host={host} />
}

function Room({ host }) {
  const { p, jobs, historyRoom, roomGeneral, setRoomGeneral, clearHistoryRoom, go } = useApp()
  const [handoff, setHandoff] = useState(null)
  const [room, setRoom] = useState(null)
  const [draft, setDraft] = useState('')
  const [target, setTarget] = useState('dsh')
  const [reviewMode, setReviewMode] = useState('off')
  const [write, setWrite] = useState(false)
  const [commandDsh, setCommandDsh] = useState(false)
  const [dshWrite, setDshWrite] = useState(false)
  const [allowGrok, setAllowGrok] = useState(false)
  const [reference, setReference] = useState(null)
  const [lockModel, setLockModel] = useState(false)
  const [timeoutSec, setTimeoutSec] = useState(String(defaultTimeoutSec('dsh')))
  const [now, setNow] = useState(Date.now())
  const [settings, setSettings] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const scroll = useRef(null)
  const textarea = useRef(null)
  const refresh = useRef(null)

  const handoffCard = useMemo(() => {
    if (!handoff) return null
    try {
      return buildHandoff(p, jobs, { taskId: handoff.taskId, studyId: handoff.studyId })
    } catch (error) {
      return { error: error.message }
    }
  }, [handoff, p, jobs])
  const handoffStale = Boolean(
    handoff &&
    (!handoffCard ||
      handoffCard.error ||
      !handoffCard.canShare ||
      handoffCard.attachmentSignature !== handoff.signature ||
      handoffCard.studyId !== handoff.studyId ||
      handoffCard.taskId !== handoff.taskId),
  )

  useEffect(() => {
    let live = true
    let revision = 0
    async function load() {
      const request = ++revision
      try {
        const state = await invoke('modelRoom', { id: host, op: 'state' })
        if (live && request === revision) setRoom(state)
      } catch (error) {
        if (live && request === revision) setError(error.message)
      }
    }
    refresh.current = load
    const unsubscribe = window.evident.subscribeRoom((id) => {
      if (id === host) load()
    })
    load()
    return () => {
      live = false
      unsubscribe()
    }
  }, [host])

  const last = room?.jobs.at(-1)
  const hasRunning = Boolean(room?.jobs.some((job) => job.status === 'running'))
  useEffect(() => {
    if (!scroll.current) return
    if (historyRoom?.project === host) {
      const job = document.getElementById('room-job-' + historyRoom.job)
      if (job) job.scrollIntoView({ block: 'start' })
    } else scroll.current.scrollTop = scroll.current.scrollHeight
  }, [last?.id, last?.stage, last?.status, historyRoom, host])

  useEffect(() => {
    if (!hasRunning) return undefined
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [hasRunning])

  async function run(op, fields) {
    const result = await invoke('modelRoom', { id: host, op, ...fields })
    await refresh.current?.()
    return result
  }

  async function act(op, fields) {
    setPending(true)
    setError('')
    try {
      if (op === 'send') clearHistoryRoom()
      await run(op, fields)
      if (op === 'send') {
        setDraft('')
        setHandoff(null)
        setReference(null)
        setWrite(false)
        setCommandDsh(false)
        setDshWrite(false)
        setAllowGrok(false)
      }
      if (op === 'directory' || op === 'clearDirectory') {
        setWrite(false)
        setDshWrite(false)
      }
    } catch (error) {
      setError(error.message)
    } finally {
      setPending(false)
    }
  }

  function quote(job, part) {
    setReference({
      id: job.id,
      part,
      label: part === 'result' ? job.label : part === 'medium' ? 'Medium' : 'High',
      includeTask: false,
    })
    textarea.current?.focus()
  }

  function changeTarget(next) {
    setTarget(next)
    setHandoff(null)
    setReference(null)
    setAllowGrok(false)
    setWrite(false)
    setCommandDsh(false)
    setDshWrite(false)
    setLockModel(false)
    setTimeoutSec(String(defaultTimeoutSec(next)))
  }

  function remainingSeconds(deadlineAt) {
    if (!deadlineAt) return null
    const time = Date.parse(deadlineAt)
    if (!Number.isFinite(time)) return null
    return Math.max(0, Math.ceil((time - now) / 1000))
  }

  if (!room) return <Empty title={error || '正在载入多模型聊天室'} />
  const available =
    target === 'auto' ? true : (room.availability[target] ?? room.connections.some((item) => item.id === target))
  const isDsh = target === 'dsh'
  const isGrok = target === 'grok'
  const isLocal = Object.hasOwn(room.availability, target)
  const selectedProfile = (room.models || []).find((item) => item.id === target)
  const timeoutNumber = Number(timeoutSec)
  const timeoutValid =
    Number.isInteger(timeoutNumber) && timeoutNumber >= 1 && timeoutNumber <= 1800
  const activeCount = room.jobs.filter((job) => job.status === 'running').length
  const canSend =
    !pending &&
    available &&
    draft.trim() &&
    (target !== 'grok' || allowGrok) &&
    (!commandDsh || Boolean(room.directory)) &&
    timeoutValid &&
    (!handoff || (!handoffStale && !write && !commandDsh && !dshWrite))
  const send = () =>
    act('send', {
      target,
      text: draft,
      reviewMode,
      write: handoff ? false : write,
      commandDsh: !handoff && isGrok && commandDsh,
      dshWrite: !handoff && isGrok && commandDsh && dshWrite,
      handoff,
      useDirectory: !handoff && Boolean(room.directory) && isLocal,
      referenceId: handoff ? undefined : reference?.id,
      referencePart: handoff ? undefined : reference?.part,
      includeReferenceTask: handoff ? undefined : reference?.includeTask,
      timeoutMs: timeoutValid ? timeoutNumber * 1000 : undefined,
      lockModel: target !== 'auto' && lockModel,
    })

  return (
    <section className="model-room" aria-label="多模型聊天室">
      <Head title="多模型聊天室">
        <Button onClick={() => { localStorage.removeItem('evidentChatRoom'); location.reload() }}>切换到 OpenMaus</Button>
        <div className="chat-scope" aria-label="聊天室范围">
          <button aria-pressed={!roomGeneral} onClick={() => setRoomGeneral(false)} title={p.name}>{p.name}</button>
          <button aria-pressed={roomGeneral} onClick={() => setRoomGeneral(true)}>{general.name}</button>
        </div>
        <Button onClick={() => go('conversation-history')}>会话记录</Button>
        <Button icon={Settings2} onClick={() => setSettings(true)}>
          模型与连接
        </Button>
      </Head>

      <div ref={scroll} className="model-room-log" aria-label="聊天记录" tabIndex={0}>
        {!room.jobs.length && (
          <Empty
            icon={MessagesSquare}
            title="向模型发送任务"
            detail="回复会自动回到这间聊天室。需要其他模型接手时，可以引用一条回复。"
          />
        )}
        {room.jobs.map((job) => (
          <article key={job.id} id={'room-job-' + job.id} className="model-room-turn" aria-label={'发给 ' + job.label}>
            <div className="model-room-user">
              <div className="model-room-byline">
                <strong>{job.origin === 'cli' ? 'CLI' : '我'} → {job.label}</strong>
                <span className={'model-room-state model-room-state-' + (job.taskState || 'pending_confirm')}>
                  {job.taskStateLabel || taskStateLabels[job.taskState] || '待确认'}
                </span>
                <time>{date(job.created)}</time>
              </div>
              <p>{job.text}</p>
              {job.selection && (
                <small className="model-room-selection">
                  {job.selection.manualLock ? '手动锁定 · ' : ''}
                  选择理由：{job.selection.reason} · 预计消耗：{job.selection.estimatedCost} · 退路：
                  {job.selection.fallback || '无'}
                  {job.selection.restricted ? ' · 受限模型（仅手动指定/授权）' : ''}
                </small>
              )}
              {job.reference && <RoomReference job={job} />}
            </div>
            {job.result?.text && (
              <RoomReply label={job.label} result={job.result} onQuote={() => quote(job, 'result')} />
            )}
            {job.status !== 'running' && !job.result?.text && (
              <div className="model-room-missing" role="note">
                {job.result ? '模型回复为空，未保存可显示正文。' : '缺少回复正文：此记录未保存模型回复全文，无法恢复。'}
              </div>
            )}
            {job.medium && (
              <RoomReply label="GPT · Medium 复核" result={job.medium} onQuote={() => quote(job, 'medium')} />
            )}
            {job.high && (
              <RoomReply label="GPT · High 复核" result={job.high} onQuote={() => quote(job, 'high')} />
            )}
            {job.status === 'running' && (
              <div className="model-room-running-wrap" role="status">
                <div className="model-room-running">
                  <span>{job.progress?.label || stages[job.stage] || '处理中'}…</span>
                  {job.deadlineAt && (
                    <span className="model-room-deadline">
                      截止 {new Date(job.deadlineAt).toLocaleTimeString('zh-CN', { hour12: false })}
                      {remainingSeconds(job.deadlineAt) !== null
                        ? '（剩余 ' + remainingSeconds(job.deadlineAt) + ' 秒）'
                        : ''}
                    </span>
                  )}
                  <Button icon={Square} onClick={() => act('stop', { jobId: job.id })} disabled={pending}>
                    停止
                  </Button>
                </div>
                <div
                  className="model-room-progress"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={job.progress?.percent ?? 0}
                >
                  <span style={{ width: Math.max(0, Math.min(100, job.progress?.percent ?? 0)) + '%' }} />
                </div>
              </div>
            )}
            {job.commandDsh && (
              <div className="model-room-dispatch">
                DeepSeek 子任务：{dispatchLabels[job.dispatchStatus] || job.dispatchStatus || '待派发'}
                {job.dispatchJobId ? ' · ' + job.dispatchJobId : ''}
              </div>
            )}
            {job.error && (
              <div className="model-room-error" role="status">
                {job.errorLabel ? job.errorLabel + '：' : ''}{job.error}
              </div>
            )}
            {job.dispatchError && (
              <div className="model-room-error" role="status">
                {job.dispatchError}
              </div>
            )}
            {job.recovery && (
              <details className="model-room-recovery">
                <summary>恢复与安全下一步：{job.recovery.nextStep}</summary>
                {job.recovery.done?.length > 0 && <small>已完成：{job.recovery.done.join('；')}</small>}
                {job.recovery.changed?.length > 0 && <small>变化：{job.recovery.changed.join('；')}</small>}
                {job.recovery.unknown?.length > 0 && <small>仍未知：{job.recovery.unknown.join('；')}</small>}
              </details>
            )}
            <RoomAcceptance
              job={job}
              disabled={pending}
              decide={(fields) => act('accept', fields)}
            />
            {job.target === 'dsh' && job.result && job.status !== 'running' && room.availability.codex && (
              <div className="row wrap model-room-review-actions">
                {!job.medium && (
                  <Button
                    disabled={pending}
                    onClick={() => act('review', { jobId: job.id, effort: 'medium' })}
                  >
                    用 Medium 复核
                  </Button>
                )}
                {['issues', 'escalate'].includes(job.medium?.verdict) && !job.high && (
                  <Button
                    disabled={pending}
                    onClick={() => act('review', { jobId: job.id, effort: 'high' })}
                  >
                    请 High 复核
                  </Button>
                )}
              </div>
            )}
          </article>
        ))}
      </div>

      <form
        className="model-room-compose"
        onSubmit={(event) => {
          event.preventDefault()
          if (canSend) send()
        }}
      >
        <details className="model-room-policy">
          <summary>模型能力、选择规则与预算</summary>
          <p className="model-room-note">
            预算：{room.budget?.label || '未接入统一预算模块（已保留派发前预留与结束对账入口）'}
          </p>
          <p className="model-room-note">
            交接范围：
            {handoff
              ? handoffStale
                ? '交接卡内容已变化，已禁止发送，请移除并重新附加。'
                : '仅附加交接卡内容；不附带工作目录或写入授权。'
              : '发送任务正文与主动引用的回复；目录与写入权限仅按本次显式勾选生效。'}
          </p>
          <ul className="model-room-models">
            {(room.models || []).map((profile) => (
              <li key={profile.id}>
                <strong>{profile.label}</strong> · {profile.role} · 能力：{profile.capabilities.join('、')} ·
                预计消耗：{profile.estimatedCost} · 退路：{profile.fallback || '无'}
                {profile.restricted ? ' · 受限模型（仅手动指定或明确授权升级）' : ''} ·
                {profile.available ? '当前可用' : '当前不可用'}
              </li>
            ))}
          </ul>
          <ul className="model-room-rules">
            {(room.rules || []).map((rule) => (
              <li key={rule}>{rule}</li>
            ))}
          </ul>
        </details>
        <div className="model-room-controls">
          <Field label="发送给">
            <Select
              aria-label="发送给"
              value={target}
              onChange={(event) => changeTarget(event.target.value)}
              items={[
                ['auto', '自动推荐（按能力与规则）'],
                ['dsh', 'DeepSeek · DSH'],
                ['codex-design', 'GPT-6.3 Astra · 设计'],
                ['codex', 'GPT · Codex Medium'],
                ['grok', 'Grok Build'],
                ...room.connections.map((item) => [item.id, item.name]),
              ]}
            />
          </Field>
          <Field label="执行超时（秒）">
            <input
              aria-label="执行超时（秒）"
              type="number"
              min="1"
              max="1800"
              step="1"
              value={timeoutSec}
              onChange={(event) => setTimeoutSec(event.target.value)}
            />
          </Field>
          {isDsh && (
            <Field label="DSH 回传后">
              <Select
                aria-label="DSH 回传后"
                value={reviewMode}
                onChange={(event) => setReviewMode(event.target.value)}
                items={[
                  ['auto', 'Medium 复核，复杂时用 High'],
                  ['medium', '用 Medium 复核'],
                  ['off', '只接收 DSH 回复'],
                ]}
              />
            </Field>
          )}
          {isLocal && !handoff && (
            <div className="model-room-directory">
              <Button
                icon={FolderOpen}
                type="button"
                title={room.directory || '使用临时目录'}
                disabled={pending}
                onClick={() => act('directory')}
              >
                {room.directory || '选择工作目录'}
              </Button>
              {room.directory && (
                <Button
                  icon={X}
                  type="button"
                  title="清除目录"
                  disabled={pending}
                  onClick={() => act('clearDirectory')}
                />
              )}
            </div>
          )}
        </div>
        {target !== 'auto' && (
          <label className="model-room-write">
            <input
              type="checkbox"
              checked={lockModel}
              onChange={(event) => setLockModel(event.target.checked)}
            />
            锁定此模型（记录手动选择理由，不自动切换）
          </label>
        )}
        {target !== 'auto' && selectedProfile && (
          <small className="model-room-selection-hint">
            {selectedProfile.role} · 预计消耗：{selectedProfile.estimatedCost} · 退路：
            {selectedProfile.fallback || '无'}
            {selectedProfile.restricted ? ' · GPT-6.3 仅在你手动指定或明确授权升级时使用' : ''}
          </small>
        )}
        {target === 'auto' && (
          <small className="model-room-note">
            发送时按能力、授权、数据范围和预算自动选择，实际选择与退路记录在任务卡中。
          </small>
        )}
        {!timeoutValid && (
          <small className="model-room-note model-room-warning">执行超时需为 1 至 1800 秒的整数。</small>
        )}
        {!roomGeneral && (handoff || p.studies?.length > 0) && (
          <RoomHandoff
            key={target}
            project={p}
            jobs={jobs}
            disabled={pending}
            value={handoff}
            onChange={(value) => {
              setHandoff(value)
              setWrite(false)
              setCommandDsh(false)
              setDshWrite(false)
              setAllowGrok(false)
            }}
          />
        )}
        {handoffStale && (
          <small className="model-room-note model-room-warning" role="alert">
            交接卡内容已变化，已禁止发送；请移除交接卡后重新附加。
          </small>
        )}
        {isDsh && room.directory && !handoff && (
          <label className="model-room-write">
            <input type="checkbox" checked={write} onChange={(event) => setWrite(event.target.checked)} />
            允许本次 DSH 修改选定目录
          </label>
        )}
        {isGrok && room.directory && !handoff && (
          <label className="model-room-write">
            <input type="checkbox" checked={write} onChange={(event) => setWrite(event.target.checked)} />
            允许本次 Grok 修改选定目录
          </label>
        )}
        {isGrok && !handoff && (
          <label className="model-room-write">
            <input
              type="checkbox"
              checked={commandDsh}
              onChange={(event) => {
                setCommandDsh(event.target.checked)
                if (!event.target.checked) setDshWrite(false)
              }}
            />
            允许本次 Grok 指挥 DeepSeek
          </label>
        )}
        {isGrok && commandDsh && room.directory && !handoff && (
          <label className="model-room-write">
            <input type="checkbox" checked={dshWrite} onChange={(event) => setDshWrite(event.target.checked)} />
            允许本次 DeepSeek 修改选定目录
          </label>
        )}
        {isGrok && commandDsh && !room.directory && (
          <small className="model-room-note">指挥 DeepSeek 前请先选择工作目录。</small>
        )}
        {!available && (
          <small className="model-room-note">此模型尚未就绪。请在「模型与连接」查看设置。</small>
        )}
        {target === 'grok' && available && (
          <label className="model-room-write">
            <input type="checkbox" checked={allowGrok} onChange={(event) => setAllowGrok(event.target.checked)} />
            本次允许调用 Grok Build，可能消耗额度
          </label>
        )}
        {activeCount > 0 && <small className="model-room-note">{activeCount} 个任务运行中，可以继续提交。</small>}
        {isDsh && reviewMode !== 'off' && !room.availability.codex && (
          <small className="model-room-note">当前未发现 Codex CLI。可以先选择只接收 DSH 回复。</small>
        )}
        {isDsh && reviewMode === 'off' && (
          <small className="model-room-note">复核默认关闭，不自动消耗 Codex 额度。</small>
        )}
        {reference && (
          <div className="model-room-reference">
            <span>附带 {reference.label} 的回复（最多保留首尾 4000 字）</span>
            <label className="model-room-write">
              <input
                type="checkbox"
                checked={reference.includeTask}
                onChange={(event) => setReference({ ...reference, includeTask: event.target.checked })}
              />
              附上原任务（最多保留首尾 2000 字）
            </label>
            <Button icon={X} type="button" tone="bare" title="移除引用" onClick={() => setReference(null)} />
          </div>
        )}
        <textarea
          ref={textarea}
          aria-label="任务内容"
          placeholder="输入要发送的任务"
          rows={3}
          maxLength={10000}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
        <div className="model-room-send">
          <small>
            {isLocal && room.directory && !handoff
              ? '任务内容及可见工具结果会发送给所选服务。'
              : '发送任务内容及主动引用的回复。'}
            {isDsh && reviewMode !== 'off' ? ' 复核时也会将任务和 DSH 摘要发送给 Codex。' : ''}
          </small>
          <Button icon={Send} type="submit" tone="primary" disabled={!canSend}>
            发送
          </Button>
        </div>
        {error && (
          <div className="model-room-error" role="alert">
            {error}
          </div>
        )}
      </form>
      {settings && <RoomSettings room={room} run={run} close={() => setSettings(false)} />}
    </section>
  )
}
