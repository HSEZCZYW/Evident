import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Copy, History } from 'lucide-react'
import { Button, Field, Select, date, useApp } from './ui'
import { continuityState, buildHandoff } from '../desktop/continuity.mjs'
import './continuity.css'

const ACTIONS = {
  all: '全部动作',
  resume: '续跑',
  handoff: '交接',
  report: '报告',
}
const KINDS = {
  note: '提示',
  block: '禁止动作',
}
const STATUS_LABELS = {
  missing: '待提交',
  pending: '排队中',
  running: '运行中',
  done: '已匹配并验证版本',
  recorded: '已导入，版本待核对',
  failed: '失败或中断',
  conflict: '配置冲突',
  review: '需人工复核',
}
const STATUS_REASONS = {
  missing: '尚未提交或没有匹配结果，确认脚本与范围后可补跑。',
  pending: '已进入队列，等待执行。',
  running: '正在执行，请核对对应作业状态。',
  done: '结果已匹配当前脚本版本与参数。',
  recorded: '结果已导入，但脚本版本尚未核对，需复核。',
  failed: '上次运行失败、中断或取消，核对后可选择重试。',
  conflict: '参数或脚本版本与在途作业冲突，需复核。',
  review: '历史排除或已完成作业缺少匹配结果，需人工复核。',
}
const CATEGORIES = [
  { id: 'missing', label: '待补', statuses: ['missing'] },
  { id: 'retry', label: '可选重试', statuses: ['failed'] },
  { id: 'review', label: '需复核', statuses: ['recorded', 'conflict', 'review'] },
  { id: 'inflight', label: '在途', statuses: ['pending', 'running'] },
  { id: 'done', label: '已完成', statuses: ['done'] },
]
const RULES_PAGE = 20
const ROWS_PAGE = 50
const CHECKPOINTS_PAGE = 10

function countIn(counts, statuses) {
  return statuses.reduce((sum, status) => sum + (Number(counts?.[status]) || 0), 0)
}

function statusLabel(status) {
  return STATUS_LABELS[status] || status || '未知状态'
}

function statusReason(status) {
  return STATUS_REASONS[status] || '状态未知，请人工复核该项进度与来源。'
}

function errorText(err) {
  return err?.message || String(err)
}

function formatTime(value) {
  if (!value) return ''
  try {
    return date(value)
  } catch {
    return ''
  }
}

export function Continuity({
  taskId = '',
  studyId,
  defaultOpen = false,
  embedded = false,
}) {
  const { p, jobs, change, toast, open } = useApp()
  const [expanded, setExpanded] = useState(defaultOpen)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')

  const [ruleTaskId, setRuleTaskId] = useState(null)
  const [ruleAction, setRuleAction] = useState('all')
  const [ruleKind, setRuleKind] = useState('note')
  const [ruleText, setRuleText] = useState('')

  const [goal, setGoal] = useState('')
  const [next, setNext] = useState('')
  const [reason, setReason] = useState('')

  const [rowFilter, setRowFilter] = useState('all')
  const [rowLimit, setRowLimit] = useState(ROWS_PAGE)
  const [ruleLimit, setRuleLimit] = useState(RULES_PAGE)
  const [checkpointLimit, setCheckpointLimit] = useState(CHECKPOINTS_PAGE)

  const tasks = Array.isArray(p?.tasks) ? p.tasks : []
  const studies = Array.isArray(p?.studies) ? p.studies : []
  const contextTask = taskId ? tasks.find((task) => task.id === taskId) : null
  const restrictTask = contextTask?.id || ''
  const allowedTasks = restrictTask ? [contextTask] : tasks
  const allowedStudies = studies.filter(
    (study) =>
      study &&
      tasks.some((task) => task.id === study.taskId) &&
      (!restrictTask || study.taskId === restrictTask),
  )

  const [pickedStudyId, setPickedStudyId] = useState(() => {
    if (studyId !== undefined) return ''
    return allowedStudies[0]?.id || ''
  })

  useEffect(() => {
    if (studyId !== undefined) return
    const valid = studies.filter(
      (study) =>
        study &&
        tasks.some((task) => task.id === study.taskId) &&
        (!restrictTask || study.taskId === restrictTask),
    )
    setPickedStudyId((previous) =>
      valid.some((study) => study.id === previous) ? previous : valid[0]?.id || '',
    )
  }, [p?.id, restrictTask, studyId])

  const desiredStudyId = studyId !== undefined ? studyId : pickedStudyId
  const activeStudy =
    studies.find(
      (study) =>
        study &&
        study.id === desiredStudyId &&
        tasks.some((task) => task.id === study.taskId) &&
        (!restrictTask || study.taskId === restrictTask),
    ) || null
  const activeTask = activeStudy
    ? tasks.find((task) => task.id === activeStudy.taskId) || null
    : null

  const stateResult = useMemo(() => {
    try {
      const value = continuityState(p)
      return {
        rules: Array.isArray(value?.rules) ? value.rules : [],
        checkpoints: Array.isArray(value?.checkpoints) ? value.checkpoints : [],
        error: '',
      }
    } catch (err) {
      return { rules: [], checkpoints: [], error: errorText(err) }
    }
  }, [p])
  const rules = stateResult.rules
  const checkpoints = stateResult.checkpoints

  const handoffResult = useMemo(() => {
    if (!expanded || !activeStudy || !activeTask) return { value: null, error: '' }
    try {
      return {
        value: buildHandoff(p, Array.isArray(jobs) ? jobs : [], {
          taskId: activeTask.id,
          studyId: activeStudy.id,
        }),
        error: '',
      }
    } catch (err) {
      return { value: null, error: errorText(err) }
    }
  }, [expanded, p, jobs, activeStudy?.id, activeTask?.id])
  const handoff = handoffResult.value

  const matchingCheckpoints = useMemo(() => {
    if (!activeStudy || !activeTask) return []
    return checkpoints.filter(
      (checkpoint) =>
        checkpoint &&
        checkpoint.studyId === activeStudy.id &&
        checkpoint.taskId === activeTask.id,
    )
  }, [checkpoints, activeStudy?.id, activeTask?.id])

  const visibleRules = useMemo(() => {
    if (!restrictTask) return rules
    return rules.filter((rule) => !rule.taskId || rule.taskId === restrictTask)
  }, [rules, restrictTask])

  const defaultRuleTask = activeTask?.id || restrictTask || ''
  const effectiveRuleTaskId =
    ruleTaskId === null
      ? defaultRuleTask
      : ruleTaskId === '' || allowedTasks.some((task) => task.id === ruleTaskId)
        ? ruleTaskId
        : defaultRuleTask

  const studyKey = activeStudy ? `${activeStudy.taskId}:${activeStudy.id}` : 'none'

  useEffect(() => {
    setGoal('')
    setNext('')
    setReason('')
    setError('')
    setRowFilter('all')
    setRowLimit(ROWS_PAGE)
    setCheckpointLimit(CHECKPOINTS_PAGE)
  }, [p?.id, studyKey])

  useEffect(() => {
    setRuleTaskId(defaultRuleTask)
  }, [p?.id, activeStudy?.id, restrictTask])

  useEffect(() => {
    setExpanded(defaultOpen)
    setError('')
    setRuleAction('all')
    setRuleKind('note')
    setRuleText('')
    setGoal('')
    setNext('')
    setReason('')
    setRowFilter('all')
    setRowLimit(ROWS_PAGE)
    setRuleLimit(RULES_PAGE)
    setCheckpointLimit(CHECKPOINTS_PAGE)
  }, [p?.id])

  async function act(key, fn) {
    if (busy) return
    setBusy(key)
    setError('')
    try {
      await fn()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy('')
    }
  }

  async function addRule(event) {
    event.preventDefault()
    if (busy || stateResult.error) return
    const text = ruleText.trim()
    if (!text) {
      setError('请填写规则内容')
      return
    }
    if (text.length > 500) {
      setError('规则内容最多 500 字')
      return
    }
    const target = effectiveRuleTaskId
    if (target && !tasks.some((task) => task.id === target)) {
      setError('请选择有效的规则目标')
      return
    }
    if (!Object.hasOwn(ACTIONS, ruleAction) || !Object.hasOwn(KINDS, ruleKind)) {
      setError('规则范围无效')
      return
    }
    await act('addRule', async () => {
      await change('continuity', {
        op: 'addRule',
        taskId: target,
        text,
        action: ruleAction,
        kind: ruleKind,
      })
      setRuleText('')
      toast?.('已添加续接规则')
    })
  }

  async function removeRule(id) {
    if (!id || busy) return
    await act('removeRule', async () => {
      await change('continuity', { op: 'removeRule', id })
      toast?.('已撤销规则')
    })
  }

  async function saveCheckpoint(event) {
    event.preventDefault()
    if (busy || stateResult.error) return
    if (!activeStudy || !activeTask) {
      setError('请先选择有效的实验方案')
      return
    }
    const nextGoal = goal.trim()
    const nextStep = next.trim()
    const nextReason = reason.trim()
    if (!nextGoal) {
      setError('请填写续接目标')
      return
    }
    if (!nextStep) {
      setError('请填写下一步')
      return
    }
    if (nextGoal.length > 300) {
      setError('目标最多 300 字')
      return
    }
    if (nextStep.length > 300) {
      setError('下一步最多 300 字')
      return
    }
    if (nextReason.length > 200) {
      setError('阻塞原因最多 200 字')
      return
    }
    await act('checkpoint', async () => {
      await change('continuity', {
        op: 'checkpoint',
        taskId: activeTask.id,
        studyId: activeStudy.id,
        goal: nextGoal,
        next: nextStep,
        reason: nextReason,
      })
      setGoal('')
      setNext('')
      setReason('')
      toast?.('已保存检查点')
    })
  }

  async function removeCheckpoint(id) {
    if (!id || busy) return
    await act('removeCheckpoint', async () => {
      await change('continuity', { op: 'removeCheckpoint', id })
      toast?.('已删除检查点')
    })
  }

  async function copyHandoff() {
    if (!handoff || !handoff.canShare || !handoff.markdown || busy) return
    setBusy('copy')
    setError('')
    try {
      await navigator.clipboard.writeText(handoff.markdown)
      toast?.('已复制交接卡到剪贴板，粘贴前请先核验，内容不会执行')
    } catch (err) {
      setError('复制失败：' + errorText(err))
    } finally {
      setBusy('')
    }
  }

  function toggleRowFilter(id) {
    setRowFilter((current) => (current === id ? 'all' : id))
    setRowLimit(ROWS_PAGE)
  }

  const taskTitle = (id) => {
    if (!id) return '项目级'
    return '任务：' + (tasks.find((task) => task.id === id)?.title || '已移除任务')
  }

  const counts = handoff?.counts || {}
  const rows = Array.isArray(handoff?.rows) ? handoff.rows : []
  const activeCategory = CATEGORIES.find((category) => category.id === rowFilter)
  const filteredRows = activeCategory
    ? rows.filter((row) => activeCategory.statuses.includes(row.status))
    : rows
  const shownRules = visibleRules.slice(0, ruleLimit)
  const shownRows = filteredRows.slice(0, rowLimit)
  const latestCheckpoint = handoff?.checkpoint || matchingCheckpoints[0] || null
  const olderCheckpoints = matchingCheckpoints.slice(1, Math.max(1, checkpointLimit))
  const applicableRules = Array.isArray(handoff?.rules) ? handoff.rules : []
  const blocked = Array.isArray(handoff?.blocked) ? handoff.blocked : []

  return (
    <section
      className={'box continuity' + (embedded ? ' embedded' : '')}
      aria-label="记忆与续接"
    >
      <div className="continuity-head">
        <div className="continuity-headmain">
          <h2>
            <button
              type="button"
              className="continuity-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              <History size={15} />
              <span>记忆与续接</span>
            </button>
          </h2>
          <span className="continuity-meta">
            规则 {visibleRules.length} · 检查点 {matchingCheckpoints.length}
          </span>
          {activeStudy && (
            <span className="continuity-meta continuity-current">
              当前：{activeTask?.title || '任务已移除'} / {activeStudy.title}
            </span>
          )}
          {!activeStudy && (
            <span className="continuity-meta">未选择实验方案</span>
          )}
        </div>
        <small className="continuity-hint">仅记录与文字交接，不执行、不授权</small>
      </div>

      {expanded && (
        <div className="continuity-body">
          {stateResult.error && (
            <p className="bad" role="alert">
              续接状态读取失败：{stateResult.error}
            </p>
          )}

          {!activeStudy && (
            <div className="continuity-top">
              {studyId === undefined && allowedStudies.length > 0 ? (
                <Field label="实验方案">
                  <Select
                    value={activeStudy?.id || ''}
                    items={[
                      ['', '不选择方案（仅管理规则）'],
                      ...allowedStudies.map((study) => [study.id, study.title]),
                    ]}
                    onChange={(event) => setPickedStudyId(event.target.value)}
                  />
                </Field>
              ) : (
                <p className="continuity-empty">
                  当前未选择有效的实验方案。仍可在下方管理项目或任务规则；选择方案后可查看逐项进度、检查点与交接卡。
                </p>
              )}
            </div>
          )}

          {activeStudy && studyId === undefined && (
            <div className="continuity-top">
              <Field label="实验方案">
                <Select
                  value={activeStudy.id}
                  items={[
                    ['', '不选择方案（仅管理规则）'],
                    ...allowedStudies.map((study) => [study.id, study.title]),
                  ]}
                  onChange={(event) => setPickedStudyId(event.target.value)}
                />
              </Field>
            </div>
          )}

          <p className="continuity-note">
            规则、检查点和交接卡只用于续接参考；禁止动作会限制对应操作，不能用于授予权限。交接卡只读，不会执行任何操作。
          </p>

          <section className="continuity-section" aria-label="规则管理">
            <div className="between">
              <h3>规则管理</h3>
              <small>
                {visibleRules.length} 条{restrictTask ? '（项目与当前任务）' : '（项目与任务）'}
              </small>
            </div>
            <form className="continuity-ruleform" onSubmit={addRule}>
              <div className="continuity-formgrid">
                <Field label="规则目标">
                  <Select
                    value={effectiveRuleTaskId}
                    disabled={!!busy || !!stateResult.error}
                    items={[
                      ['', '项目级（全部任务）'],
                      ...allowedTasks.map((task) => [task.id, '任务：' + task.title]),
                    ]}
                    onChange={(event) => setRuleTaskId(event.target.value)}
                  />
                </Field>
                <Field label="适用动作">
                  <Select
                    value={ruleAction}
                    disabled={!!busy || !!stateResult.error}
                    items={Object.entries(ACTIONS)}
                    onChange={(event) => setRuleAction(event.target.value)}
                  />
                </Field>
                <Field label="规则类型">
                  <Select
                    value={ruleKind}
                    disabled={!!busy || !!stateResult.error}
                    items={Object.entries(KINDS)}
                    onChange={(event) => setRuleKind(event.target.value)}
                  />
                </Field>
              </div>
              <Field label="规则内容">
                <textarea
                  rows={2}
                  maxLength={500}
                  value={ruleText}
                  disabled={!!busy || !!stateResult.error}
                  placeholder="例如：续跑前先核对脚本版本与数据路径，不要复用未核验的结果。"
                  onChange={(event) => setRuleText(event.target.value)}
                />
              </Field>
              <div className="between continuity-formfoot">
                <small>
                  {ruleKind === 'block'
                    ? '禁止动作：匹配该动作时会被拦截，不会因此获得权限。'
                    : '提示：仅作为续接和交接时的阅读提醒。'}
                  {' · '}
                  {ruleText.length}/500
                </small>
                <Button
                  type="submit"
                  tone="primary"
                  disabled={!ruleText.trim() || !!busy || !!stateResult.error}
                >
                  添加规则
                </Button>
              </div>
            </form>

            <div className="continuity-list">
              {!shownRules.length && <p>尚无规则。可添加项目级或任务级提示与禁止动作。</p>}
              {shownRules.map((rule) => (
                <div
                  className={'continuity-item' + (rule.kind === 'block' ? ' block' : '')}
                  key={rule.id}
                >
                  <div className="continuity-itemhead">
                    <span
                      className={
                        'continuity-tag' + (rule.kind === 'block' ? ' danger' : ' note')
                      }
                    >
                      {KINDS[rule.kind] || rule.kind}
                    </span>
                    <span className="continuity-tag subtle">
                      {ACTIONS[rule.action] || rule.action}
                    </span>
                    <span className="continuity-tag subtle">{taskTitle(rule.taskId)}</span>
                    <span className="grow" />
                    <small>{formatTime(rule.at)}</small>
                    <Button
                      type="button"
                      tone="bare"
                      disabled={!!busy || !!stateResult.error}
                      title="撤销规则"
                      onClick={() => removeRule(rule.id)}
                    >
                      撤销
                    </Button>
                  </div>
                  <p className="continuity-text">{rule.text}</p>
                </div>
              ))}
              {visibleRules.length > ruleLimit && (
                <Button
                  type="button"
                  onClick={() => setRuleLimit((value) => value + RULES_PAGE)}
                >
                  显示更多规则（剩余 {visibleRules.length - ruleLimit}）
                </Button>
              )}
            </div>
          </section>

          {activeStudy && !handoffResult.error && handoff && (
            <>
              <section className="continuity-section" aria-label="实验进度">
                <div className="between wrap">
                  <h3>实验进度与续接</h3>
                  <div className="row wrap continuity-tagsline">
                    <span className="continuity-tag subtle">
                      {handoff.remote ? '远程任务' : '本地任务'}
                    </span>
                    {handoff.signature && (
                      <small
                        className="continuity-signature"
                        title={'交接指纹：' + handoff.signature}
                      >
                        指纹 {String(handoff.signature).slice(0, 12)}
                      </small>
                    )}
                  </div>
                </div>

                <div className="continuity-studyline">
                  <b>{handoff.taskTitle || activeTask?.title || '任务'}</b>
                  <span>·</span>
                  <span>{handoff.studyTitle || activeStudy.title}</span>
                  {handoff.stale && <span className="continuity-warn">检查点已过期</span>}
                </div>

                {handoff.stale && (
                  <p className="continuity-warning" role="alert">
                    检查点已过期：自此检查点之后进度、规则或方案已有变化，请按当前逐项状态核验后再续接。
                  </p>
                )}
                {handoff.checkpoint && !handoff.stale && (
                  <p className="continuity-ok">最新检查点与当前进度一致。</p>
                )}

                {!!blocked.length ? (
                  <div className="continuity-blocked" role="alert">
                    <b>当前续跑限制</b>
                    <ul>
                      {blocked.map((item, index) => (
                        <li key={index}>{item}</li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <p className="continuity-ok">当前没有额外续跑限制。</p>
                )}

                <div className="continuity-cats" role="group" aria-label="进度分类">
                  {CATEGORIES.map((category) => (
                    <button
                      key={category.id}
                      type="button"
                      className={
                        'continuity-cat ' +
                        category.id +
                        (rowFilter === category.id ? ' selected' : '')
                      }
                      aria-pressed={rowFilter === category.id}
                      title={
                        category.id === 'review'
                          ? `已导入待核对 ${Number(counts.recorded) || 0} · 配置冲突 ${Number(counts.conflict) || 0} · 人工复核 ${Number(counts.review) || 0}`
                          : category.id === 'inflight'
                            ? `排队中 ${Number(counts.pending) || 0} · 运行中 ${Number(counts.running) || 0}`
                            : undefined
                      }
                      onClick={() => toggleRowFilter(category.id)}
                    >
                      <small>{category.label}</small>
                      <strong>{countIn(counts, category.statuses)}</strong>
                    </button>
                  ))}
                  <button
                    type="button"
                    className={'continuity-cat all' + (rowFilter === 'all' ? ' selected' : '')}
                    aria-pressed={rowFilter === 'all'}
                    onClick={() => {
                      setRowFilter('all')
                      setRowLimit(ROWS_PAGE)
                    }}
                  >
                    <small>全部</small>
                    <strong>{rows.length}</strong>
                  </button>
                </div>

                <div className="between continuity-rowhead">
                  <small>
                    {activeCategory ? activeCategory.label : '全部'} {filteredRows.length} 项
                    {filteredRows.length > rowLimit
                      ? ` · 已显示 ${Math.min(rowLimit, filteredRows.length)}`
                      : ''}
                  </small>
                  {rowFilter !== 'all' && (
                    <Button
                      type="button"
                      tone="bare"
                      onClick={() => {
                        setRowFilter('all')
                        setRowLimit(ROWS_PAGE)
                      }}
                    >
                      清除筛选
                    </Button>
                  )}
                </div>

                {shownRows.length > 0 ? (
                  <div className="table-scroll">
                    <table className="continuity-rows">
                      <thead>
                        <tr>
                          <th>数据集</th>
                          <th>方法</th>
                          <th>种子</th>
                          <th>状态与原因</th>
                        </tr>
                      </thead>
                      <tbody>
                        {shownRows.map((row, index) => {
                          const result = row.resultId
                            ? (p.runs || []).find((run) => run.id === row.resultId)
                            : null
                          const job = row.jobId
                            ? (Array.isArray(jobs) ? jobs : []).find(
                                (item) => item.id === row.jobId,
                              )
                            : null
                          const label = statusLabel(row.status)
                          const reasonText = statusReason(row.status)
                          const statusTone =
                            row.status === 'done'
                              ? ' good'
                              : ['conflict', 'failed', 'review'].includes(row.status)
                                ? ' bad'
                                : ''
                          return (
                            <tr
                              key={[
                                row.dataset,
                                row.method,
                                row.seed,
                                row.resultId,
                                row.jobId,
                                index,
                              ].join('|')}
                            >
                              <td>{row.dataset}</td>
                              <td>{row.method}</td>
                              <td>{row.seed}</td>
                              <td>
                                <div className={'continuity-rowstatus' + statusTone}>
                                  {result ? (
                                    <button
                                      type="button"
                                      className="link"
                                      onClick={() => open('run', result)}
                                    >
                                      {label}
                                    </button>
                                  ) : job ? (
                                    <button
                                      type="button"
                                      className="link"
                                      onClick={() => open('job', job)}
                                    >
                                      {label}
                                    </button>
                                  ) : (
                                    <span>{label}</span>
                                  )}
                                  <small>{reasonText}</small>
                                </div>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p>当前分类没有运行项。</p>
                )}
                {filteredRows.length > rowLimit && (
                  <Button
                    type="button"
                    onClick={() => setRowLimit((value) => value + ROWS_PAGE)}
                  >
                    继续显示运行项（剩余 {filteredRows.length - rowLimit}）
                  </Button>
                )}

                <div className="continuity-subsection">
                  <div className="between">
                    <h4>本次适用规则</h4>
                    <small>全部 · 续跑 · 交接</small>
                  </div>
                  {applicableRules.length ? (
                    <ul className="continuity-applicable">
                      {applicableRules.map((rule) => (
                        <li
                          key={rule.id}
                          className={rule.kind === 'block' ? 'block' : ''}
                        >
                          <span
                            className={
                              'continuity-tag' +
                              (rule.kind === 'block' ? ' danger' : ' note')
                            }
                          >
                            {KINDS[rule.kind] || rule.kind}
                          </span>
                          <span className="continuity-tag subtle">
                            {ACTIONS[rule.action] || rule.action}
                          </span>
                          <span className="continuity-text">{rule.text}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p>没有适用于本次续跑或交接的规则。</p>
                  )}
                </div>
              </section>

              <section className="continuity-section" aria-label="检查点">
                <div className="between">
                  <h3>检查点</h3>
                  <small>最新在前 · {matchingCheckpoints.length} 个</small>
                </div>

                {latestCheckpoint ? (
                  <div className="continuity-checkpoint latest">
                    <div className="between wrap">
                      <b>最新检查点</b>
                      <div className="row wrap">
                        {handoff.stale && (
                          <span className="continuity-warn">已过期</span>
                        )}
                        <small>{formatTime(latestCheckpoint.at)}</small>
                      </div>
                    </div>
                    <dl>
                      <dt>目标</dt>
                      <dd>{latestCheckpoint.goal}</dd>
                      <dt>下一步</dt>
                      <dd>{latestCheckpoint.next}</dd>
                      <dt>阻塞原因</dt>
                      <dd>{latestCheckpoint.reason || '未填写'}</dd>
                    </dl>
                    <div className="between wrap">
                      {latestCheckpoint.signature ? (
                        <small
                          className="continuity-signature"
                          title={'检查点签名：' + latestCheckpoint.signature}
                        >
                          签名 {String(latestCheckpoint.signature).slice(0, 16)}
                        </small>
                      ) : (
                        <span />
                      )}
                      <Button
                        type="button"
                        tone="bare"
                        disabled={!!busy || !!stateResult.error}
                        onClick={() => removeCheckpoint(latestCheckpoint.id)}
                      >
                        删除检查点
                      </Button>
                    </div>
                  </div>
                ) : (
                  <p>尚无匹配当前方案的检查点。</p>
                )}

                {olderCheckpoints.length > 0 && (
                  <div className="continuity-list">
                    <small>历史检查点</small>
                    {olderCheckpoints.map((checkpoint) => (
                      <div className="continuity-checkpoint" key={checkpoint.id}>
                        <div className="between wrap">
                          <small>{formatTime(checkpoint.at)}</small>
                          <Button
                            type="button"
                            tone="bare"
                            disabled={!!busy || !!stateResult.error}
                            onClick={() => removeCheckpoint(checkpoint.id)}
                          >
                            删除检查点
                          </Button>
                        </div>
                        <dl>
                          <dt>目标</dt>
                          <dd>{checkpoint.goal}</dd>
                          <dt>下一步</dt>
                          <dd>{checkpoint.next}</dd>
                          <dt>阻塞原因</dt>
                          <dd>{checkpoint.reason || '未填写'}</dd>
                        </dl>
                      </div>
                    ))}
                  </div>
                )}
                {matchingCheckpoints.length > checkpointLimit && (
                  <Button
                    type="button"
                    onClick={() =>
                      setCheckpointLimit((value) => value + CHECKPOINTS_PAGE)
                    }
                  >
                    显示更多检查点（剩余 {matchingCheckpoints.length - checkpointLimit}）
                  </Button>
                )}

                <form className="continuity-checkpoint-form" onSubmit={saveCheckpoint}>
                  <h4>保存新检查点</h4>
                  <div className="continuity-formgrid">
                    <Field label="目标">
                      <textarea
                        rows={2}
                        maxLength={300}
                        value={goal}
                        disabled={!!busy || !!stateResult.error}
                        placeholder="这次续接要达成的目标…"
                        onChange={(event) => setGoal(event.target.value)}
                      />
                    </Field>
                    <Field label="下一步">
                      <textarea
                        rows={2}
                        maxLength={300}
                        value={next}
                        disabled={!!busy || !!stateResult.error}
                        placeholder="下次继续时的具体动作…"
                        onChange={(event) => setNext(event.target.value)}
                      />
                    </Field>
                    <Field label="阻塞原因">
                      <textarea
                        rows={2}
                        maxLength={200}
                        value={reason}
                        disabled={!!busy || !!stateResult.error}
                        placeholder="可留空；说明等待、失败或待确认事项…"
                        onChange={(event) => setReason(event.target.value)}
                      />
                    </Field>
                  </div>
                  <div className="between continuity-formfoot">
                    <small>
                      目标 {goal.length}/300 · 下一步 {next.length}/300 · 阻塞原因{' '}
                      {reason.length}/200
                    </small>
                    <Button
                      type="submit"
                      tone="primary"
                      disabled={
                        !goal.trim() ||
                        !next.trim() ||
                        !!busy ||
                        !!stateResult.error
                      }
                    >
                      保存检查点
                    </Button>
                  </div>
                </form>
              </section>

              <section className="continuity-section" aria-label="交接卡">
                <div className="between">
                  <h3>交接卡预览</h3>
                  <small>只读文字 · 不执行、不授权</small>
                </div>
                <p className="continuity-note">
                  可粘贴给聊天室或协作模型；请先核验任务、逐项进度、检查点与签名。交接卡仅为文字说明，模型仅可阅读，不会执行任何操作。
                </p>
                {handoff.canShare ? (
                  <>
                    {handoff.markdown ? (
                      <pre
                        className="continuity-markdown"
                        aria-label="交接卡内容"
                      >
                        {handoff.markdown}
                      </pre>
                    ) : (
                      <p className="continuity-warning" role="alert">
                        当前交接卡内容为空，无法复制。
                      </p>
                    )}
                    <div className="between wrap">
                      <small>
                        预览只读；显式复制后粘贴到聊天室，粘贴前请先核验。
                      </small>
                      <Button
                        type="button"
                        icon={Copy}
                        tone="primary"
                        disabled={!handoff.markdown || !!busy}
                        onClick={copyHandoff}
                      >
                        复制到剪贴板
                      </Button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="continuity-blocked" role="alert">
                      <b>当前不可分享交接卡</b>
                      <p>存在续跑限制，处理完成前不可复制或发卡，也不会生成交接卡内容。</p>
                    </div>
                    <div className="row wrap">
                      <Button type="button" icon={Copy} disabled title="当前不可分享">
                        复制到剪贴板
                      </Button>
                      <small>禁分享时不可复制；请先核验当前限制与规则。</small>
                    </div>
                  </>
                )}
              </section>
            </>
          )}

          {activeStudy && handoffResult.error && (
            <p className="bad" role="alert">
              无法生成续接信息：{handoffResult.error}
            </p>
          )}

          {error && (
            <p className="bad continuity-error" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </section>
  )
}

export default Continuity
