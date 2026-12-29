import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  ClipboardList,
  Download,
  Eye,
  FileText,
  History,
  Play,
  RefreshCw,
  RotateCcw,
  Server,
  Square,
  StopCircle,
} from 'lucide-react'
import { Button, Empty, Field, Select, date, invoke, useApp } from './ui'
import { STUDY_STATES } from '../desktop/study.mjs'
import './execution.css'

export const PLAN_INTENT_KEY = 'evident.execution.intent'
export const PLAN_INTENT_EVENT = 'evident:execution-intent'

export const PREFLIGHT_LABELS = Object.freeze({
  pass: '通过',
  warn: '警告',
  block: '阻塞',
  unknown: '未知',
})

export const EXECUTION_LABELS = Object.freeze({
  pending_plan: '待计划',
  awaiting_confirm: '待确认',
  running: '执行中',
  blocked: '受阻',
  verifying: '核验中',
  passed: '已通过',
  failed: '失败',
  cancelled: '已取消',
})

export const JOB_LABELS = Object.freeze({
  pending: '排队中',
  running: '运行中',
  done: '已完成',
  failed: '失败',
  interrupted: '已中断',
  cancelled: '已取消',
})

export const VERIFICATION_LABELS = Object.freeze({
  passed: '通过',
  missing: '缺失',
  'old-version': '旧版',
  conflict: '冲突',
  running: '运行中',
  pending: '排队中',
  failed: '失败',
  cancelled: '已取消',
  unverified: '待核验',
  incomplete: '存在缺口',
  empty: '无可核验项',
})

const CHECK_LABELS = {
  target: '目标绑定',
  rules: '记忆规则',
  permission: '执行授权',
  'task-path': '工作目录',
  script: '脚本指纹',
  interpreter: '解释器',
  dependencies: '依赖',
  data: '数据路径',
  output: '输出位置',
  'output-conflict': '输出冲突',
  disk: '磁盘空间',
  queue: '队列',
  locks: '运行锁',
  gpu: 'GPU 设备',
  'remote-connection': '远端连接',
  'remote-host': '远端主机身份',
  'remote-directory': '远端目录',
  'remote-runtime': '远端运行环境',
  'remote-script': '远端脚本指纹',
  'remote-process': '远端进程',
  'remote-logs': '远端日志',
  'remote-artifacts': '远端产物',
}

const OPTION_LABELS = {
  datasets: '数据集范围',
  methods: '方法范围',
  seeds: '种子范围',
  retryFailed: '显式重试失败项',
  pilot: '只试跑一项',
  limit: '批次上限',
  concurrency: '并发上限',
  timeout: '单项超时',
  outputDir: '输出目录',
  effectiveOutputDir: '实际输出目录',
  devices: 'GPU 设备',
  transport: '执行方式',
  firstPilotOnly: '首轮只试跑',
  model: '关联模型',
}

const ACCEPTANCE_LABELS = {
  requiredMetrics: '必需指标',
  exitCodeZero: '退出码为 0',
  finiteMetrics: '指标为有限数值',
  seedMatch: '种子匹配',
  effectiveParamsMatch: '有效参数匹配',
  scriptVersionMatch: '脚本版本匹配',
  artifactProvenance: '产物来源可核对',
  separateModelReport: '模型回传独立记录',
}

const DISABLED_LABELS = {
  shell: '自由 Shell 命令',
  freeTextCommand: '自由文本拼接命令',
  installDependencies: '自动安装依赖',
  autoRemoteConnect: '自动新建远端连接',
  autoCleanupLocks: '自动清理运行锁',
  autoExpandPilot: '试跑后自动扩大批次',
  network: '自动外部网络请求',
}

const RECOVERY_PREFIX = 'evident.execution.recovery.v1:'

export function errorText(error) {
  const raw = error && typeof error === 'object' ? error.message || error.error || '' : error == null ? '' : String(error)
  let text = String(raw).trim()
  for (let i = 0; i < 3; i++) {
    const next = text.replace(/^Error invoking remote method '[^']*':\s*/i, '').replace(/^Error:\s*/i, '')
    if (next === text) break
    text = next
  }
  return text.trim() || '执行请求失败，请重试'
}

export function normalizePlanOptions(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('执行计划参数无效')
  const studyId = typeof input.studyId === 'string' ? input.studyId.trim() : ''
  if (!studyId) throw Error('请先选择实验方案')
  const rawLimit = input.limit === undefined || input.limit === null || input.limit === '' ? 1 : Number(input.limit)
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100) throw Error('批次上限须为 1 到 100 的整数')
  if (input.retryFailed !== undefined && typeof input.retryFailed !== 'boolean') throw Error('重试失败项必须是布尔值')
  const options = { studyId, limit: rawLimit }
  for (const name of ['dataset', 'method', 'seed']) {
    const value = input[name]
    if (value === undefined || value === null || value === '') continue
    if (typeof value !== 'string' && typeof value !== 'number') throw Error('筛选条件无效：' + name)
    const text = String(value).trim()
    if (!text) continue
    if (name === 'seed') {
      if (!/^\d{1,9}$/.test(text)) throw Error('种子须为非负整数')
      options.seed = String(Number(text))
    } else options[name] = text
  }
  if (input.retryFailed === true) options.retryFailed = true
  return options
}

export function buildPlanPayload(projectId, options) {
  if (typeof projectId !== 'string' || !projectId.trim()) throw Error('缺少项目编号')
  return { id: projectId, op: 'plan', options: normalizePlanOptions(options) }
}

export function assertConfirmable(plan, now = Date.now()) {
  if (!plan || typeof plan !== 'object') throw Error('请先生成并核对执行计划')
  if (plan.remote === true) throw Error('远端任务无可靠执行回执，仅可导出清单与核查步骤，不能提交队列')
  const mode = plan.execution && typeof plan.execution === 'object' ? plan.execution.mode : ''
  if (plan.exportOnly === true || (mode && mode !== 'queue'))
    throw Error('当前计划仅导出清单与运行器或核查步骤，不能提交现有队列')
  if (plan.status === 'empty') throw Error('计划没有可执行项')
  if (plan.status === 'blocked') {
    const reasons = Array.isArray(plan.reasons) ? plan.reasons.filter(Boolean) : []
    throw Error('计划受阻，不能确认提交' + (reasons.length ? '：' + reasons.join('；') : ''))
  }
  if (plan.status && plan.status !== 'ready') throw Error('当前计划状态不可确认提交')
  if (!plan.planId || !plan.signature) throw Error('执行计划不完整，请重新生成')
  if (!Array.isArray(plan.batch) || !plan.batch.length) throw Error('计划没有可提交的运行项')
  const expiry = Date.parse(plan.expiresAt || '')
  if (plan.expiresAt && Number.isFinite(expiry) && now > expiry) throw Error('执行计划已过期，请重新预览并确认')
  return true
}

export function buildApplyPayload(projectId, plan, now = Date.now()) {
  if (typeof projectId !== 'string' || !projectId.trim()) throw Error('缺少项目编号')
  assertConfirmable(plan, now)
  return { id: projectId, op: 'apply', plan }
}

export function buildShowPayload(projectId, studyId, planId) {
  if (typeof projectId !== 'string' || !projectId.trim()) throw Error('缺少项目编号')
  if (typeof studyId !== 'string' || !studyId.trim()) throw Error('请先选择实验方案')
  const payload = { id: projectId, op: 'show', studyId: studyId.trim() }
  if (typeof planId === 'string' && planId.trim()) payload.planId = planId.trim()
  return payload
}

export function buildCancelPayload(projectId, jobId, action, studyId = '') {
  if (typeof projectId !== 'string' || !projectId.trim()) throw Error('缺少项目编号')
  if (!['cancel-pending', 'stop-owned'].includes(action))
    throw Error('取消操作无效：仅支持取消尚未启动项或停止明确归属的作业')
  const id = typeof jobId === 'string' ? jobId.trim() : jobId == null ? '' : String(jobId).trim()
  if (!id && action === 'stop-owned') throw Error('取消或停止作业需要明确的作业编号')
  const payload = { id: projectId, op: 'cancel', action }
  if (id) payload.jobId = id
  const sid = typeof studyId === 'string' ? studyId.trim() : ''
  if (sid) payload.studyId = sid
  return payload
}

export function expiryState(plan, now = Date.now()) {
  const value = plan && typeof plan === 'object' ? plan.expiresAt : ''
  const expiry = Date.parse(value || '')
  if (!value || !Number.isFinite(expiry)) return { expired: false, label: '未提供有效期', remainingMs: null }
  if (now > expiry) return { expired: true, label: '已过期', remainingMs: 0 }
  const remainingMs = expiry - now
  const totalSeconds = Math.max(0, Math.floor(remainingMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  const label = minutes >= 60
    ? Math.floor(minutes / 60) + '小时' + (minutes % 60) + '分后过期'
    : minutes + '分' + String(seconds).padStart(2, '0') + '秒后过期'
  return { expired: false, label, remainingMs }
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  return '{' + Object.keys(value).sort().map((name) => JSON.stringify(name) + ':' + stableStringify(value[name])).join(',') + '}'
}

export function snapshotFromShow(show) {
  const data = show && typeof show === 'object' ? show : {}
  const verification = data.verification && typeof data.verification === 'object' ? data.verification : null
  const rows = Array.isArray(verification?.rows) ? verification.rows : []
  const evidence = {}
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const id = row.key || JSON.stringify([row.taskId || '', row.dataset || '', row.method || '', String(row.seed ?? '')])
    evidence[id] = {
      dataset: row.dataset || '',
      method: row.method || '',
      seed: String(row.seed ?? ''),
      status: row.status || 'missing',
      passed: row.passed === true,
      runId: row.runId || '',
      jobId: row.jobId || '',
      version: row.version || null,
      expectedVersion: row.expectedVersion || null,
      metrics: row.metrics ? stableStringify(row.metrics) : '',
      params: row.params ? stableStringify(row.params) : '',
      gaps: Array.isArray(row.gaps) ? row.gaps.map((gap) => (gap && typeof gap === 'object' ? gap.code || gap.message || '' : String(gap))).filter(Boolean) : [],
    }
  }
  const checkpoint = data.checkpoint && typeof data.checkpoint === 'object' ? data.checkpoint : null
  const next = []
  if (checkpoint && Array.isArray(checkpoint.next)) next.push(...checkpoint.next.map(String).filter(Boolean))
  else if (checkpoint && typeof checkpoint.next === 'string' && checkpoint.next.trim()) next.push(checkpoint.next.trim())
  return {
    schema: 1,
    at: verification?.checkedAt || checkpoint?.at || '',
    evidence,
    next: [...new Set(next)],
    remoteUnknown: Boolean(checkpoint?.remoteUnknown || data.state?.remoteUnknown),
  }
}

function entryLabel(entry) {
  if (!entry || typeof entry !== 'object') return String(entry || '未知运行项')
  const parts = [entry.dataset, entry.method, entry.seed !== undefined ? 'seed ' + entry.seed : ''].filter(Boolean)
  return parts.join(' · ') || entry.key || '运行项'
}

export function compareSnapshots(previous, current) {
  const before = previous && typeof previous === 'object' && previous.evidence ? previous.evidence : {}
  const after = current && typeof current === 'object' && current.evidence ? current.evidence : {}
  const completed = []
  const changed = []
  const stillUnknown = []
  const added = []
  const removed = []
  for (const [id, now] of Object.entries(after)) {
    const old = before[id]
    if (!old) {
      added.push({ key: id, status: now.status, evidence: now })
      if (now.status === 'passed') completed.push({ key: id, status: now.status, evidence: now })
      else stillUnknown.push({ key: id, status: now.status, evidence: now })
      continue
    }
    if (old.status !== 'passed' && now.status === 'passed') {
      completed.push({ key: id, previous: old.status, status: now.status, evidence: now, previousEvidence: old })
      continue
    }
    const fields = []
    for (const field of ['status', 'runId', 'jobId', 'version', 'expectedVersion', 'metrics', 'params']) {
      if ((old[field] ?? '') !== (now[field] ?? '')) fields.push(field)
    }
    if (fields.length) changed.push({ key: id, fields, previous: old, current: now })
    if (now.status !== 'passed') stillUnknown.push({ key: id, status: now.status, evidence: now })
  }
  for (const [id, old] of Object.entries(before)) {
    if (!after[id]) removed.push({ key: id, previous: old.status, evidence: old })
  }
  const safeNext = [...new Set(Array.isArray(current?.next) ? current.next : [])]
  if (current?.remoteUnknown) safeNext.push('远端观测未知：仅导出清单与核查步骤，不得声称已启动或完成。')
  if (stillUnknown.length && !safeNext.length) safeNext.push('存在未通过或缺失项：核对缺口后再决定是否显式重试，不自动扩大执行。')
  return {
    schema: 1,
    at: current?.at || '',
    completed,
    changed,
    stillUnknown,
    added,
    removed,
    safeNext: [...new Set(safeNext)],
  }
}

export function recoveryStorageKey(projectId, studyId) {
  return RECOVERY_PREFIX + String(projectId || '') + ':' + String(studyId || '')
}

function readSnapshot(projectId, studyId) {
  try {
    if (typeof localStorage === 'undefined') return null
    const raw = localStorage.getItem(recoveryStorageKey(projectId, studyId))
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && parsed.evidence ? parsed : null
  } catch {
    return null
  }
}

function writeSnapshot(projectId, studyId, snapshot) {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(recoveryStorageKey(projectId, studyId), JSON.stringify(snapshot))
  } catch {
    // 本地恢复缓存不可用时不影响只读状态展示。
  }
}

export function buildPlanIntent(projectId, studyId, limit = 1) {
  return { projectId, studyId, limit, at: Date.now() }
}

export function peekPlanIntent() {
  try {
    if (typeof sessionStorage === 'undefined') return null
    const raw = sessionStorage.getItem(PLAN_INTENT_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export function clearPlanIntent() {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(PLAN_INTENT_KEY)
  } catch {
    // 忽略会话存储不可用
  }
}

export function readPlanIntent() {
  try {
    if (typeof sessionStorage === 'undefined') return null
    const raw = sessionStorage.getItem(PLAN_INTENT_KEY)
    if (!raw) return null
    sessionStorage.removeItem(PLAN_INTENT_KEY)
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export function selectExecutionStudy(project, taskId = '') {
  const studies = Array.isArray(project?.studies)
    ? project.studies.filter((study) => study && typeof study === 'object' && study.id)
    : []
  if (!studies.length) return null
  if (taskId) {
    const matched = studies.find((study) => study.taskId === taskId)
    if (matched) return matched
  }
  return studies[0]
}

export function requestExecutionPlan(projectId, studyId, limit = 1, extra = {}) {
  const intent = {
    ...buildPlanIntent(projectId, studyId, limit),
    ...(extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {}),
  }
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(PLAN_INTENT_KEY, JSON.stringify(intent))
  } catch {
    // 会话存储不可用时仍允许跳转到方案页手动生成计划。
  }
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      const EventCtor = typeof window.CustomEvent === 'function'
        ? window.CustomEvent
        : (typeof CustomEvent === 'function' ? CustomEvent : null)
      if (EventCtor) window.dispatchEvent(new EventCtor(PLAN_INTENT_EVENT, { detail: intent }))
    }
  } catch {
    // 事件通知失败不影响保存意图。
  }
  return intent
}

export async function callExecution(payload) {
  if (typeof window !== 'undefined' && typeof window.evident?.execution === 'function') {
    return window.evident.execution(payload)
  }
  return invoke('execution', payload)
}

export function exportChecklistMarkdown(plan) {
  const item = plan && typeof plan === 'object' ? plan : {}
  const runner = item.runner || item.execution?.runner || null
  const checklist = Array.isArray(item.checklist) ? item.checklist : []
  const lines = [
    '# Evident 执行清单与核查步骤',
    '',
    '- 计划编号：' + (item.planId || '未提供'),
    '- 项目：' + (item.projectId || '未提供'),
    '- 任务：' + (item.taskTitle || '') + ' (' + (item.taskId || '未提供') + ')',
    '- 实验方案：' + (item.studyTitle || '') + ' (' + (item.studyId || '未提供') + ')',
    '- 创建时间：' + (item.createdAt || '未知'),
    '- 有效期至：' + (item.expiresAt || '未知'),
    '- 状态：' + (item.statusLabel || item.status || '未知'),
    '- 脚本：' + (item.script?.path || '未绑定'),
    '- 脚本绑定版本：' + (item.script?.bindingVersion || '未绑定'),
    '- 规则版本：' + (item.rules?.version || '未提供'),
    '',
    '> 本文件仅用于导出清单、运行器与人工核查步骤，不代表任务已在本地或远端启动或完成。',
    '',
    '## 运行器命令预览',
    '',
  ]
  if (runner && runner.command) {
    const args = Array.isArray(runner.args) ? runner.args.map((arg) => (/[\s"'`]/.test(String(arg)) ? JSON.stringify(String(arg)) : String(arg))) : []
    lines.push('```text', [runner.command, ...args].join(' '), '```', '')
  } else {
    lines.push('未提供运行器命令；现有队列模式计划只能在实验方案页确认后提交。', '')
  }
  if (item.exportOnly || item.remote) {
    lines.push('## 远端/导出说明', '', item.execution?.reason || '仅导出清单、运行器与核查步骤。', '')
  }
  lines.push('## 核查步骤', '')
  if (checklist.length) checklist.forEach((step, index) => lines.push((index + 1) + '. ' + step))
  else lines.push('1. 核对主机、目录、脚本指纹与运行环境。', '2. 用户确认资源与范围后再执行。', '3. 回收结果后按验收条件核验。')
  lines.push(
    '',
    '## 验收与回收',
    '',
    '- 必需指标：' + ((item.acceptance?.requiredMetrics || []).join('、') || '未声明'),
    '- 退出码、有限数值、seed、有效参数、脚本版本与产物来源需逐项核对。',
    '- 模型返回 completed 不自动等于科研通过；以证据核验与人工验收为准。',
    '- 回收结果后仅导入原项目、原任务与原方案，重复导入保持幂等，版本冲突不覆盖旧结果。',
    '',
  )
  return lines.join('\n')
}

function badgeTone(status) {
  const value = String(status || '')
  if (['pass', 'passed', 'done', 'ready', 'completed', 'approved'].includes(value)) return 'ok'
  if (['warn', 'warning', 'pending', 'running', 'verifying', 'awaiting_confirm', 'incomplete', 'unverified', 'old-version'].includes(value)) return 'warn'
  if (['block', 'blocked', 'failed', 'conflict', 'cancelled', 'INTERRUPTED', 'interrupted'].includes(value)) return 'bad'
  return 'unknown'
}

function Badge({ status, label }) {
  return <span className={'exec-badge ' + badgeTone(status)}>{label || PREFLIGHT_LABELS[status] || JOB_LABELS[status] || EXECUTION_LABELS[status] || VERIFICATION_LABELS[status] || status || '未知'}</span>
}

function boolText(value) {
  if (value === true) return '是'
  if (value === false) return '否'
  return '未知'
}

function textValue(value, fallback = '未提供') {
  if (value === undefined || value === null || value === '') return fallback
  if (Array.isArray(value)) return value.length ? value.join('、') : fallback
  if (typeof value === 'object') return stableStringify(value)
  return String(value)
}

function safeDate(value) {
  if (!value) return ''
  try {
    const parsed = Date.parse(value)
    if (!Number.isFinite(parsed)) return String(value)
    return date(value)
  } catch {
    return String(value)
  }
}

function hashShort(value) {
  if (!value) return '未提供'
  const text = String(value)
  return text.length > 16 ? text.slice(0, 12) + '…' + text.slice(-4) : text
}

function jobScope(jobs, studyId) {
  const list = Array.isArray(jobs) ? jobs.filter((job) => job && typeof job === 'object') : []
  if (!studyId) return list
  return list.filter((job) => !job.studyId || job.studyId === studyId)
}

function jobCounts(jobs) {
  const counts = { pending: 0, running: 0, done: 0, failed: 0, interrupted: 0, cancelled: 0, other: 0 }
  for (const job of jobs) {
    const status = job && typeof job.status === 'string' ? job.status : ''
    if (Object.hasOwn(counts, status)) counts[status]++
    else counts.other++
  }
  return counts
}

function verificationRows(show) {
  const rows = show?.verification?.rows
  return Array.isArray(rows) ? rows : []
}

function reportSummary(report) {
  if (report === null || report === undefined) return ''
  if (typeof report !== 'object') return String(report)
  const parts = []
  for (const name of ['status', 'decision', 'accepted', 'passed', 'summary', 'note', 'reason']) {
    if (report[name] !== undefined && report[name] !== null && report[name] !== '') parts.push(name + '=' + textValue(report[name]))
  }
  return parts.length ? parts.join(' · ') : stableStringify(report)
}

function planEntryCounts(plan) {
  const entries = Array.isArray(plan?.entries) ? plan.entries : []
  const selected = entries.filter((entry) => entry?.selected)
  const review = Array.isArray(plan?.review) ? plan.review : entries.filter((entry) => ['recorded', 'review', 'conflict'].includes(entry?.status))
  const skipped = Array.isArray(plan?.skipped) ? plan.skipped : entries.filter((entry) => !entry?.selected && !['recorded', 'review', 'conflict'].includes(entry?.status))
  return { total: entries.length, selected: selected.length, review: review.length, skipped: skipped.length }
}

function showJobsOf(show, fallbackJobs, studyId) {
  if (show && typeof show === 'object' && Array.isArray(show.jobs)) return jobScope(show.jobs, studyId)
  return jobScope(fallbackJobs, studyId)
}

export function ExecutionPanel({ studyId = '', taskId = '', study = null }) {
  const app = useApp() || {}
  const { p, jobs: projectJobs = [], open, toast } = app
  const projectId = p?.id || ''
  const activeStudy = study || (Array.isArray(p?.studies) ? p.studies.find((item) => item?.id === studyId) : null)
  const datasets = Array.isArray(activeStudy?.datasets) ? activeStudy.datasets.map((item) => item?.name).filter(Boolean) : []
  const methods = Array.isArray(activeStudy?.variants) ? activeStudy.variants.map((item) => item?.method).filter(Boolean) : []
  const seeds = useMemo(() => {
    const all = []
    for (const dataset of activeStudy?.datasets || []) {
      for (const seed of dataset?.seeds || []) {
        const value = String(seed)
        if (!all.includes(value)) all.push(value)
      }
    }
    return all.sort((a, b) => Number(a) - Number(b))
  }, [activeStudy])

  const [dataset, setDataset] = useState('')
  const [method, setMethod] = useState('')
  const [seed, setSeed] = useState('')
  const [retryFailed, setRetryFailed] = useState(false)
  const [limit, setLimit] = useState('1')
  const [planning, setPlanning] = useState(false)
  const [plan, setPlan] = useState(null)
  const [planError, setPlanError] = useState('')
  const [planStale, setPlanStale] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [confirmStep, setConfirmStep] = useState(false)
  const [confirmChecked, setConfirmChecked] = useState(false)
  const [applying, setApplying] = useState(false)
  const [applyResult, setApplyResult] = useState(null)
  const [applyError, setApplyError] = useState('')
  const [applyChanges, setApplyChanges] = useState([])
  const [show, setShow] = useState(null)
  const [showLoading, setShowLoading] = useState(false)
  const [showError, setShowError] = useState('')
  const [refreshedAt, setRefreshedAt] = useState('')
  const [recovery, setRecovery] = useState(null)
  const [watching, setWatching] = useState(true)
  const [cancelling, setCancelling] = useState(null)
  const [cancelMessage, setCancelMessage] = useState(null)
  const [cancelError, setCancelError] = useState('')
  const [exportError, setExportError] = useState('')
  const [entryFilter, setEntryFilter] = useState('all')
  const [entryLimit, setEntryLimit] = useState(50)
  const mounted = useRef(true)
  const showSeq = useRef(0)
  const jobsKeyRef = useRef('')
  const studyRef = useRef('')

  const optionsPreview = useMemo(() => {
    try {
      return normalizePlanOptions({ studyId, dataset, method, seed, retryFailed, limit })
    } catch (error) {
      return { error: errorText(error) }
    }
  }, [studyId, dataset, method, seed, retryFailed, limit])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    setPlan(null)
    setPlanError('')
    setPlanStale(false)
    setConfirmStep(false)
    setConfirmChecked(false)
    setApplyResult(null)
    setApplyError('')
    setApplyChanges([])
    setShow(null)
    setShowError('')
    setRecovery(null)
    setCancelMessage(null)
    setCancelError('')
    setExportError('')
    setDataset('')
    setMethod('')
    setSeed('')
    setRetryFailed(false)
    setLimit('1')
    setEntryFilter('all')
    setEntryLimit(50)
    jobsKeyRef.current = ''
    studyRef.current = studyId
    showSeq.current++
  }, [projectId, studyId])

  useEffect(() => {
    if (!plan) return undefined
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [plan])

  const loadShow = useCallback(async ({ silent = false, planId = '' } = {}) => {
    if (!projectId || !studyId) return null
    const seq = ++showSeq.current
    if (!silent) setShowLoading(true)
    setShowError('')
    try {
      const payload = buildShowPayload(projectId, studyId, planId)
      const result = await callExecution(payload)
      if (!mounted.current || seq !== showSeq.current) return null
      const normalized = result && typeof result === 'object' ? result : {}
      const snapshot = snapshotFromShow(normalized)
      const previous = readSnapshot(projectId, studyId)
      if (previous) setRecovery(compareSnapshots(previous, snapshot))
      else setRecovery(null)
      writeSnapshot(projectId, studyId, snapshot)
      setShow(normalized)
      setRefreshedAt(new Date().toISOString())
      return normalized
    } catch (error) {
      if (mounted.current && seq === showSeq.current) setShowError(errorText(error))
      return null
    } finally {
      if (mounted.current && seq === showSeq.current) setShowLoading(false)
    }
  }, [projectId, studyId])

  useEffect(() => {
    if (!projectId || !studyId) return
    loadShow()
  }, [projectId, studyId, loadShow])

  const projectJobsKey = useMemo(() => {
    const list = Array.isArray(projectJobs) ? projectJobs : []
    return list.map((job) => [job?.id || '', job?.status || '', job?.studyId || ''].join(':')).join('|')
  }, [projectJobs])

  useEffect(() => {
    if (!projectId || !studyId) return
    if (studyRef.current !== studyId) {
      studyRef.current = studyId
      jobsKeyRef.current = projectJobsKey
      return
    }
    if (!jobsKeyRef.current) {
      jobsKeyRef.current = projectJobsKey
      return
    }
    if (jobsKeyRef.current === projectJobsKey) return
    jobsKeyRef.current = projectJobsKey
    loadShow({ silent: true })
  }, [projectJobsKey, projectId, studyId, loadShow])

  const jobs = useMemo(() => showJobsOf(show, projectJobs, studyId), [show, projectJobs, studyId])
  const counts = useMemo(() => jobCounts(jobs), [jobs])
  const activeJobs = counts.pending + counts.running > 0
  const pendingJobs = jobs.filter((job) => job?.status === 'pending')

  useEffect(() => {
    if (!watching || !activeJobs || !projectId || !studyId) return undefined
    const timer = setInterval(() => { loadShow({ silent: true }) }, 1500)
    return () => clearInterval(timer)
  }, [watching, activeJobs, projectId, studyId, loadShow])

  async function runPlan(overrides = null) {
    if (planning) return
    setPlanError('')
    setApplyError('')
    setApplyChanges([])
    setApplyResult(null)
    setConfirmStep(false)
    setConfirmChecked(false)
    setPlanStale(false)
    let options
    try {
      options = normalizePlanOptions({
        studyId,
        dataset: overrides && overrides.dataset !== undefined ? overrides.dataset : dataset,
        method: overrides && overrides.method !== undefined ? overrides.method : method,
        seed: overrides && overrides.seed !== undefined ? overrides.seed : seed,
        retryFailed: overrides && overrides.retryFailed !== undefined ? overrides.retryFailed : retryFailed,
        limit: overrides && overrides.limit !== undefined ? overrides.limit : limit,
      })
    } catch (error) {
      setPlanError(errorText(error))
      return
    }
    setPlanning(true)
    try {
      const result = await callExecution(buildPlanPayload(projectId, options))
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error('执行计划返回格式无效')
      if (!mounted.current) return
      setPlan(result)
      setNow(Date.now())
      setEntryFilter('all')
      setEntryLimit(50)
    } catch (error) {
      if (!mounted.current) return
      setPlan(null)
      setPlanError(errorText(error))
    } finally {
      if (mounted.current) setPlanning(false)
    }
  }

  useEffect(() => {
    if (!projectId || !studyId) return undefined
    function applyIntent(intent) {
      if (!intent || intent.projectId !== projectId || intent.studyId !== studyId) return
      clearPlanIntent()
      const intentLimit = intent.limit === undefined ? 1 : intent.limit
      setDataset('')
      setMethod('')
      setSeed('')
      setRetryFailed(false)
      setLimit(String(intentLimit))
      runPlan({ studyId, dataset: '', method: '', seed: '', retryFailed: false, limit: intentLimit })
    }
    const stored = peekPlanIntent()
    if (stored && stored.projectId === projectId && stored.studyId === studyId) applyIntent(stored)
    function onIntent(event) {
      const intent = event && event.detail
      if (!intent || intent.projectId !== projectId || intent.studyId !== studyId) return
      applyIntent(intent)
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener(PLAN_INTENT_EVENT, onIntent)
      return () => window.removeEventListener(PLAN_INTENT_EVENT, onIntent)
    }
    return undefined
    // 仅在方案/项目变化时注册；侧栏发起的新意图通过会话存储或事件触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, studyId])

  async function applyPlan() {
    if (!plan || applying || !confirmChecked) return
    let payload
    try {
      payload = buildApplyPayload(projectId, plan)
    } catch (error) {
      setApplyError(errorText(error))
      setPlanStale(true)
      return
    }
    setApplying(true)
    setApplyError('')
    setApplyChanges([])
    setApplyResult(null)
    try {
      const result = await callExecution(payload)
      if (!mounted.current) return
      const jobIds = Array.isArray(result?.jobIds) ? result.jobIds : []
      const normalized = {
        status: result?.status || '',
        submitted: Number.isFinite(result?.submitted) ? result.submitted : jobIds.length,
        jobIds,
        duplicates: Array.isArray(result?.duplicates) ? result.duplicates : [],
        planId: result?.planId || plan.planId,
      }
      setApplyResult(normalized)
      setConfirmStep(false)
      setConfirmChecked(false)
      setPlanStale(true)
      if (typeof toast === 'function') toast(normalized.submitted ? '已提交 ' + normalized.submitted + ' 项运行' : '没有新增运行项')
      await loadShow({ silent: true })
    } catch (error) {
      if (!mounted.current) return
      const message = errorText(error)
      setApplyError(message)
      if (Array.isArray(error?.changes)) setApplyChanges(error.changes)
      else if (Array.isArray(error?.details?.changes)) setApplyChanges(error.details.changes)
      setConfirmChecked(false)
      setPlanStale(true)
      await loadShow({ silent: true })
    } finally {
      if (mounted.current) setApplying(false)
    }
  }

  async function cancelJob(jobId, action) {
    if (!projectId || cancelling) return
    let payload
    try {
      payload = buildCancelPayload(projectId, jobId, action, studyId)
    } catch (error) {
      setCancelError(errorText(error))
      return
    }
    const prompt = action === 'cancel-pending'
      ? '仅取消尚未启动的排队项，不影响运行中作业。确认取消？'
      : '仅停止明确归属当前项目的该作业，确认停止？'
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(prompt)) return
    setCancelling({ jobId, action })
    setCancelError('')
    setCancelMessage(null)
    try {
      const result = await callExecution(payload)
      if (!mounted.current) return
      setCancelMessage({ action, result: result && typeof result === 'object' ? result : {} })
      if (typeof toast === 'function') toast(action === 'cancel-pending' ? '已请求取消尚未启动项' : '已请求停止归属作业')
      await loadShow({ silent: true })
    } catch (error) {
      if (!mounted.current) return
      const message = errorText(error)
      setCancelError(message)
      if (error && error.code === 'REMOTE_EXPORT_ONLY' && error.export && typeof error.export === 'object') {
        const exported = error.export
        setCancelMessage({
          action,
          result: {
            ...exported,
            exportOnly: true,
            allowed: false,
            jobIds: Array.isArray(exported.jobIds) ? exported.jobIds : [],
            checklist: Array.isArray(error.checklist) && error.checklist.length
              ? error.checklist
              : (Array.isArray(exported.checklist) ? exported.checklist : []),
          },
        })
      }
    } finally {
      if (mounted.current) setCancelling(null)
    }
  }

  async function exportText(name, text) {
    setExportError('')
    try {
      await invoke('export', { name, text })
      if (typeof toast === 'function') toast('已导出 ' + name)
    } catch (error) {
      setExportError(errorText(error))
    }
  }

  async function exportRunnerScript() {
    setExportError('')
    try {
      await invoke('studyRunner')
      if (typeof toast === 'function') toast('已导出运行器脚本')
    } catch (error) {
      setExportError(errorText(error))
    }
  }

  function resetPlanForRetry() {
    setPlan(null)
    setPlanError('')
    setPlanStale(false)
    setConfirmStep(false)
    setConfirmChecked(false)
    setApplyResult(null)
    setApplyError('')
    setApplyChanges([])
  }

  if (!studyId) {
    return (
      <section className="box execution-panel" aria-label="执行预检与确认">
        <Empty icon={ClipboardList} title="先选择实验方案"
          detail="执行预检、计划确认、进度与验收都绑定到具体实验方案与任务。">
        </Empty>
      </section>
    )
  }

  const expiry = expiryState(plan, now)
  const planCounts = planEntryCounts(plan)
  const preflight = plan?.preflight && typeof plan.preflight === 'object' ? plan.preflight : null
  const capabilities = plan?.capabilities && typeof plan.capabilities === 'object' ? plan.capabilities : null
  const exportOnly = Boolean(plan && (plan.remote || plan.exportOnly || (plan.execution?.mode && plan.execution.mode !== 'queue')))
  const canConfirm = Boolean(plan && plan.status === 'ready' && !expiry.expired && !exportOnly && !planStale && !applyResult)
  const planEntries = Array.isArray(plan?.entries) ? plan.entries : []
  const filteredEntries = planEntries.filter((entry) => {
    if (entryFilter === 'all') return true
    if (entryFilter === 'selected') return entry.selected === true
    if (entryFilter === 'review') return ['recorded', 'review', 'conflict'].includes(entry.status)
    if (entryFilter === 'skipped') return !entry.selected && !['recorded', 'review', 'conflict'].includes(entry.status)
    if (entryFilter === 'blocked') return entry.reasonCode === 'plan-blocked' || entry.status === 'blocked' || entry.status === 'failed'
    return true
  })
  const state = show?.state && typeof show.state === 'object' ? show.state : null
  const verification = show?.verification && typeof show.verification === 'object' ? show.verification : null
  const checkpoint = show?.checkpoint && typeof show.checkpoint === 'object' ? show.checkpoint : null
  const verificationList = verificationRows(show)
  const verificationCounts = verification?.counts && typeof verification.counts === 'object' ? verification.counts : {}
  const stateStatus = state?.status || (verification?.passed ? 'passed' : activeJobs ? 'running' : 'pending_plan')
  const stateLabel = state?.statusLabel || EXECUTION_LABELS[stateStatus] || stateStatus
  const runner = plan?.runner || plan?.execution?.runner || null
  const checklist = Array.isArray(plan?.checklist) ? plan.checklist : []

  return (
    <section className="box execution-panel" aria-label="执行预检与确认">
      <div className="between execution-head">
        <div className="row wrap execution-title">
          <ClipboardList size={17} />
          <h2>执行预检与确认</h2>
          <Badge status={stateStatus} label={stateLabel} />
          {plan && <span className="exec-pill">{plan.statusLabel || (plan.status === 'ready' ? '待确认' : plan.status)}</span>}
        </div>
        <div className="row wrap">
          <Button icon={RefreshCw} disabled={showLoading} onClick={() => loadShow()}>
            {showLoading ? '查询中…' : '重新查询状态'}
          </Button>
          <Button icon={Play} tone="primary" disabled={planning} onClick={() => runPlan()}>
            {planning ? '生成中…' : '生成执行计划（只读）'}
          </Button>
        </div>
      </div>
      <p className="exec-note">
        预检与规划只读；默认只补缺失项并最多试跑 1 项。提交前必须由你核对并确认具体计划；失败项需单独勾选重试。模型返回 completed 不自动等于科研通过。
      </p>

      <div className="exec-form">
        <Field label="数据集">
          <Select value={dataset} items={[['', '全部数据集'], ...datasets.map((name) => [name, name])]}
            onChange={(event) => setDataset(event.target.value)} />
        </Field>
        <Field label="方法">
          <Select value={method} items={[['', '全部方法'], ...methods.map((name) => [name, name])]}
            onChange={(event) => setMethod(event.target.value)} />
        </Field>
        <Field label="随机种子">
          <Select value={seed} items={[['', '全部种子'], ...seeds.map((value) => [value, value])]}
            onChange={(event) => setSeed(event.target.value)} />
        </Field>
        <Field label="批次上限" hint="默认 1，范围 1–100">
          <input type="number" min="1" max="100" step="1" value={limit}
            onChange={(event) => setLimit(event.target.value)} />
        </Field>
        <label className="exec-check">
          <input type="checkbox" checked={retryFailed} onChange={(event) => setRetryFailed(event.target.checked)} />
          <span>显式允许重试失败项（failed 默认跳过）</span>
        </label>
      </div>
      <small className="exec-hint">
        规划只支持：数据集、方法、种子、显式重试、批次上限。自由 Shell、自由文本命令、自动安装依赖、自动连接远端、自动清理锁、自动扩大批次和自动联网均已关闭。
        {optionsPreview.error ? <span className="bad"> {optionsPreview.error}</span> : (
          <span> 当前选项：{optionsPreview.dataset || '全部数据集'} / {optionsPreview.method || '全部方法'} / {optionsPreview.seed ? 'seed ' + optionsPreview.seed : '全部种子'} / 上限 {optionsPreview.limit}{optionsPreview.retryFailed ? ' / 允许重试失败项' : ''}</span>
        )}
      </small>
      {planError && <p className="bad" role="alert">{planError}</p>}

      {plan && (
        <div className="exec-plan">
          <div className="exec-card exec-plan-head">
            <div className="between wrap">
              <div>
                <h3>执行计划 · {plan.studyTitle || activeStudy?.title || '实验方案'}</h3>
                <small>任务：{plan.taskTitle || '未提供'}（{plan.taskId || '未提供'}） · 项目：{plan.projectId || projectId}</small>
              </div>
              <div className="row wrap">
                <Badge status={plan.status} label={plan.statusLabel || plan.status} />
                {exportOnly && <span className="exec-badge warn">{plan.remote ? '远端仅导出' : '仅导出清单'}</span>}
                {expiry.expired ? <span className="exec-badge bad">已过期</span> : <span className="exec-badge unknown">{expiry.label}</span>}
              </div>
            </div>
            <dl className="exec-kv">
              <div><dt>计划编号</dt><dd className="mono" title={plan.planId}>{plan.planId || '未提供'}</dd></div>
              <div><dt>计划签名</dt><dd className="mono" title={plan.signature}>{hashShort(plan.signature)}</dd></div>
              <div><dt>定义签名</dt><dd className="mono" title={plan.definitionSignature}>{hashShort(plan.definitionSignature)}</dd></div>
              <div><dt>创建时间</dt><dd>{safeDate(plan.createdAt) || '未提供'}</dd></div>
              <div><dt>有效期至</dt><dd>{safeDate(plan.expiresAt) || '未提供'}</dd></div>
              <div><dt>规则版本</dt><dd className="mono" title={plan.rules?.version}>{hashShort(plan.rules?.version)}</dd></div>
              <div><dt>规则状态</dt><dd className={plan.rules?.blocked ? 'bad' : ''}>{plan.rules?.blocked ? '存在阻断续跑规则' : '未阻断'}（共 {plan.rules?.count ?? 0} 条）</dd></div>
              <div><dt>脚本绑定</dt><dd className={plan.script?.match ? 'good' : 'warn'}>
                {plan.script?.match ? '版本匹配' : '版本未匹配或未观测'}
                <span className="mono" title={plan.script?.bindingVersion}> · 绑定 {hashShort(plan.script?.bindingVersion)}</span>
                <span className="mono" title={plan.script?.actualVersion}> · 实际 {hashShort(plan.script?.actualVersion)}</span>
              </dd></div>
              <div className="wide"><dt>脚本路径</dt><dd className="mono">{plan.script?.path || '未绑定'}</dd></div>
              <div><dt>运行项</dt><dd>共 {planCounts.total} 项 · 本次选中 {planCounts.selected} 项 · 待核 {planCounts.review} 项 · 跳过 {planCounts.skipped} 项</dd></div>
              <div><dt>进度计数</dt><dd className="mono">{textValue(plan.progress?.counts || plan.counts, '未提供')}</dd></div>
            </dl>
          </div>

          {Array.isArray(plan.blockers) && plan.blockers.length > 0 && (
            <div className="exec-banner bad" role="alert">
              <div className="row"><AlertTriangle size={16} /><b>计划受阻，不能确认提交</b></div>
              <ul>
                {plan.blockers.map((blocker, index) => (
                  <li key={(blocker?.code || 'block') + index}>
                    <b>{blocker?.message || '计划受阻'}</b>
                    {blocker?.code ? <span className="mono"> ({blocker.code}{blocker?.source ? ' · ' + blocker.source : ''})</span> : null}
                  </li>
                ))}
              </ul>
              {Array.isArray(plan.reasons) && plan.reasons.length > 0 && <small>原因摘要：{plan.reasons.join('；')}</small>}
            </div>
          )}

          {preflight && (
            <div className="exec-card">
              <div className="between wrap">
                <div className="row wrap">
                  <h3>环境预检与能力记录</h3>
                  <Badge status={preflight.status} label={preflight.statusLabel || PREFLIGHT_LABELS[preflight.status]} />
                </div>
                <small>观测：{safeDate(preflight.checkedAt) || '未提供'} · 有效期至：{safeDate(preflight.expiresAt) || '未提供'}</small>
              </div>
              <div className="exec-counts">
                {Object.entries(PREFLIGHT_LABELS).map(([status, label]) => (
                  <span key={status} className={'exec-count ' + badgeTone(status)}>{label} <b>{preflight.counts?.[status] ?? 0}</b></span>
                ))}
              </div>
              {Array.isArray(preflight.blockers) && preflight.blockers.length > 0 && (
                <p className="bad">阻断/未知项：{preflight.blockers.join('、')}</p>
              )}
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr><th>检查项</th><th>状态</th><th>证据摘要</th><th>检查时间</th><th>有效期至</th><th>修复建议</th></tr>
                  </thead>
                  <tbody>
                    {(Array.isArray(preflight.checks) ? preflight.checks : []).map((check, index) => (
                      <tr key={(check?.name || 'check') + index}>
                        <td><b>{CHECK_LABELS[check?.name] || check?.name || '未命名检查'}</b><br /><small className="mono">{check?.name || ''}</small></td>
                        <td><Badge status={check?.status} label={check?.statusLabel || PREFLIGHT_LABELS[check?.status]} /></td>
                        <td className="exec-wrap">{check?.evidence || '未提供证据摘要'}</td>
                        <td>{safeDate(check?.checkedAt) || '未提供'}</td>
                        <td>{safeDate(check?.expiresAt) || '未提供'}</td>
                        <td className="exec-wrap">{check?.suggestion || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {(!preflight.checks || !preflight.checks.length) && <p className="muted">预检没有返回检查项。</p>}

              <h4>能力记录（可执行文件、凭据、工具支持、授权分别记录）</h4>
              {Array.isArray(preflight.capabilities) && preflight.capabilities.length > 0 ? (
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr><th>能力</th><th>状态</th><th>可执行文件</th><th>凭据可用</th><th>工具支持</th><th>已授权</th><th>最近成功</th><th>观测时间</th><th>有效期至</th><th>证据/建议</th></tr>
                    </thead>
                    <tbody>
                      {preflight.capabilities.map((cap, index) => (
                        <tr key={(cap?.name || 'cap') + index}>
                          <td><b>{cap?.name || '能力'}</b></td>
                          <td><Badge status={cap?.status} label={cap?.statusLabel || PREFLIGHT_LABELS[cap?.status]} /></td>
                          <td>{boolText(cap?.executableVisible)}</td>
                          <td>{boolText(cap?.credentialUsable)}</td>
                          <td>{boolText(cap?.toolSupported)}</td>
                          <td>{boolText(cap?.authorized)}</td>
                          <td>{safeDate(cap?.lastSuccessAt) || '未记录'}</td>
                          <td>{safeDate(cap?.observedAt) || '未提供'}</td>
                          <td>{safeDate(cap?.expiresAt) || '未提供'}</td>
                          <td className="exec-wrap">
                            {cap?.evidence || '未提供'}
                            {cap?.suggestion ? <><br /><small>建议：{cap.suggestion}</small></> : null}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : <p className="muted">未提供能力记录；安装成功不能推断登录、额度或授权成功。</p>}
              {preflight.envSummary && (
                <dl className="exec-kv exec-env">
                  <div><dt>平台</dt><dd>{preflight.envSummary.platform || '未知'} / {preflight.envSummary.arch || '未知'}</dd></div>
                  <div><dt>Node</dt><dd>{preflight.envSummary.node || '未知'}</dd></div>
                  <div><dt>远端任务</dt><dd>{preflight.envSummary.remote ? '是（仅导出清单与核查步骤）' : '否'}</dd></div>
                  <div><dt>需要 GPU</dt><dd>{preflight.envSummary.gpuRequired ? '是' : '否'}</dd></div>
                  <div><dt>解释器</dt><dd>{preflight.envSummary.interpreter ? [preflight.envSummary.interpreter.command, preflight.envSummary.interpreter.version].filter(Boolean).join(' ') : '未观测/未使用'}</dd></div>
                  <div className="wide"><dt>脚本观测</dt><dd className="mono">{preflight.envSummary.script ? (preflight.envSummary.script.path || '未绑定') + ' · 指纹 ' + hashShort(preflight.envSummary.script.version) : '未观测'}</dd></div>
                </dl>
              )}
            </div>
          )}

          <div className="exec-card">
            <h3>预算、验收条件与执行能力</h3>
            <dl className="exec-kv">
              <div><dt>预算设置</dt><dd>
                {plan.budget?.provided ? [
                  '上限 ' + (plan.budget.limit === null || plan.budget.limit === undefined ? '未知' : plan.budget.limit),
                  '预计费用 ' + (plan.budget.estimatedCost === null || plan.budget.estimatedCost === undefined ? '未知' : plan.budget.estimatedCost),
                  plan.budget.currency || '币种未知',
                  plan.budget.hard ? '严格上限' : '非严格上限',
                  plan.budget.priceVersion ? '价格版本 ' + plan.budget.priceVersion : '价格版本未知',
                ].join(' · ') : '未设置预算上限；未知费用不写成零'}
              </dd></div>
              <div><dt>必需指标</dt><dd>{Array.isArray(plan.acceptance?.requiredMetrics) && plan.acceptance.requiredMetrics.length ? plan.acceptance.requiredMetrics.join('、') : '未声明必需指标（仍核对有限数值与证据）'}</dd></div>
              <div><dt>验收条件</dt><dd>
                {Object.entries(ACCEPTANCE_LABELS).filter(([name]) => name !== 'requiredMetrics' && plan.acceptance && plan.acceptance[name] !== undefined)
                  .map(([name, label]) => label + (plan.acceptance[name] ? '：是' : '：否')).join('；') || '未提供验收条件'}
              </dd></div>
              <div className="wide"><dt>规划选项</dt><dd>
                {plan.options ? Object.entries(OPTION_LABELS).map(([name, label]) => {
                  if (!plan.options || plan.options[name] === undefined) return null
                  const value = plan.options[name]
                  const rendered = Array.isArray(value) ? (value.length ? value.join('、') : '全部') : typeof value === 'boolean' ? (value ? '是' : '否') : textValue(value, '未设置')
                  return <span key={name} className="exec-opt">{label}：{rendered}</span>
                }) : '未提供规划选项'}
              </dd></div>
            </dl>
            {capabilities && (
              <div className="exec-capabilities">
                <div>
                  <h4>能力与限制</h4>
                  {capabilities.queue && (
                    <p><b>现有队列：</b>串行（并发 {capabilities.queue.concurrency ?? 1}），单批最多 {capabilities.queue.maxBatch ?? 100} 项，隔离尝试目录：{capabilities.queue.isolatedAttempts ? '支持' : '未知'}；超时/输出目录/设备：{capabilities.queue.timeout || capabilities.queue.outputDir || capabilities.queue.devices ? '部分支持' : '不支持（已关闭）'}；重试失败项：{capabilities.queue.retryFailed ? '需显式勾选' : '已关闭'}；试跑：{capabilities.queue.pilot ? '支持' : '已关闭'}。</p>
                  )}
                  {capabilities.runner && (
                    <p><b>运行器清单：</b>并发 {Array.isArray(capabilities.runner.concurrency) ? capabilities.runner.concurrency.join('–') : (capabilities.runner.concurrency ?? '未知')}，单批最多 {capabilities.runner.maxBatch ?? 100} 项，超时/输出目录/设备：{capabilities.runner.timeout && capabilities.runner.outputDir && capabilities.runner.devices ? '支持' : '部分支持'}；仅导出清单与运行器，不直接提交现有队列。</p>
                  )}
                </div>
                <div>
                  <h4>明确关闭的选项</h4>
                  <div className="row wrap">
                    {Object.entries(capabilities.disabled || {}).map(([name, enabled]) => (
                      <span key={name} className={'exec-tag ' + (enabled ? 'warn' : 'off')}>{DISABLED_LABELS[name] || name}：{enabled ? '可用' : '已关闭'}</span>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="exec-card">
            <div className="between wrap">
              <h3>每项运行清单 · {planEntries.length}</h3>
              <div className="row wrap">
                <Select value={entryFilter} items={[
                  ['all', '全部运行项'],
                  ['selected', '本次选中'],
                  ['review', '待人工复核'],
                  ['skipped', '跳过项'],
                  ['blocked', '受阻/失败项'],
                ]} onChange={(event) => { setEntryFilter(event.target.value); setEntryLimit(50) }} />
              </div>
            </div>
            {planEntries.length ? (
              <>
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr><th>选中</th><th>数据集</th><th>方法</th><th>种子</th><th>参数摘要</th><th>脚本版本</th><th>输出位置</th><th>状态/理由</th><th>运行/作业</th></tr>
                    </thead>
                    <tbody>
                      {filteredEntries.slice(0, entryLimit).map((entry, index) => (
                        <tr key={JSON.stringify([entry.dataset, entry.method, entry.seed]) + ':' + index} className={entry.selected ? 'exec-selected-row' : ''}>
                          <td>{entry.selected ? <span className="exec-badge ok">本次执行</span> : <span className="muted">跳过</span>}</td>
                          <td>{entry.dataset}</td>
                          <td>{entry.method}</td>
                          <td>{entry.seed}</td>
                          <td className="exec-wrap mono">{entry.params ? stableStringify(entry.params) : '{}'}</td>
                          <td className="mono" title={entry.expectedVersion}>{hashShort(entry.expectedVersion)}</td>
                          <td className="exec-wrap">{entry.outputLocation || '队列默认隔离尝试目录'}</td>
                          <td>
                            <Badge status={entry.status === 'missing' && entry.reasonCode === 'plan-blocked' ? 'blocked' : entry.status}
                              label={STUDY_STATES[entry.status] || entry.statusLabel || entry.status || '未知'} />
                            <br /><small>{entry.reason || '未提供理由'}{entry.reasonCode ? '（' + entry.reasonCode + '）' : ''}</small>
                          </td>
                          <td>
                            {entry.resultId ? (
                              <button className="link" onClick={() => open?.('run', (p?.runs || []).find((run) => run.id === entry.resultId))}>{hashShort(entry.resultId)}</button>
                            ) : entry.jobId ? (
                              <button className="link" onClick={() => open?.('job', (projectJobs || []).find((job) => job.id === entry.jobId))}>{hashShort(entry.jobId)}</button>
                            ) : <span className="muted">—</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {filteredEntries.length > entryLimit && (
                  <Button onClick={() => setEntryLimit((value) => value + 50)}>继续显示（剩余 {filteredEntries.length - entryLimit}）</Button>
                )}
                {!filteredEntries.length && <p className="muted">当前筛选没有运行项。</p>}
              </>
            ) : <p className="muted">计划没有返回运行项。</p>}
            {Array.isArray(plan.review) && plan.review.length > 0 && (
              <div className="exec-review">
                <h4><CircleAlert size={14} /> 待人工复核项（recorded / review / conflict，不计入本次执行）</h4>
                <ul>
                  {plan.review.map((entry, index) => (
                    <li key={(entry?.dataset || '') + (entry?.method || '') + index}>
                      {entryLabel(entry)} · {STUDY_STATES[entry?.status] || entry?.statusLabel || entry?.status} · {entry?.reason || '请人工核对版本、参数与结果来源'}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {exportOnly && (
            <div className="exec-card exec-exportonly">
              <div className="between wrap">
                <div className="row wrap">
                  <Server size={16} />
                  <h3>{plan.remote ? '远端无可靠执行回执：仅导出清单与核查步骤' : '运行器清单模式：仅导出，不提交现有队列'}</h3>
                </div>
                <Badge status="block" label="仅导出" />
              </div>
              <p>{plan.execution?.reason || (plan.remote ? '远端无可靠执行回执，仅导出清单、运行器与核查步骤。' : '并发/超时/输出目录/设备选项需由运行器清单执行，现有队列不适用。')}</p>
              <p className="exec-warning">本面板不会将导出显示为已启动或已完成；请按核查步骤在受控环境手动执行并回收结果。</p>
              {runner && (
                <div className="exec-runner">
                  <h4>运行器命令预览</h4>
                  <pre className="exec-pre">{runner.command} {Array.isArray(runner.args) ? runner.args.join(' ') : ''}</pre>
                </div>
              )}
              {checklist.length > 0 && (
                <div>
                  <h4>核查步骤</h4>
                  <ol className="exec-steps">
                    {checklist.map((step, index) => <li key={index}>{step}</li>)}
                  </ol>
                </div>
              )}
              <div className="row wrap">
                <Button icon={Download} onClick={() => exportText(
                  'execution-manifest-' + (plan.planId || 'plan') + '.json',
                  JSON.stringify(plan.manifest || { schema: 1, planId: plan.planId, study: { id: plan.studyId, title: plan.studyTitle }, runs: plan.selected || plan.entries || [] }, null, 2),
                )}>导出运行清单</Button>
                <Button icon={FileText} onClick={() => exportText(
                  'execution-checklist-' + (plan.planId || 'plan') + '.md',
                  exportChecklistMarkdown(plan),
                )}>导出核查步骤</Button>
                <Button icon={Download} onClick={exportRunnerScript}>导出运行器脚本</Button>
              </div>
            </div>
          )}

          {!exportOnly && plan.status !== 'blocked' && (
            <div className="exec-card exec-confirm">
              <div className="between wrap">
                <div>
                  <h3>确认与提交</h3>
                  <small>确认绑定完整计划（planId 与签名），由后端在事务内重算并防重；不会自动扩大试跑范围。</small>
                </div>
                {!canConfirm && <Badge status={expiry.expired ? 'blocked' : planStale ? 'blocked' : 'empty'} label={expiry.expired ? '计划已过期' : planStale ? '需重新生成计划' : plan.status === 'empty' ? '无可执行项' : '不可提交'} />}
              </div>
              {applyResult ? (
                <div className="exec-banner ok">
                  <div className="row"><CheckCircle2 size={16} /><b>提交结果：{applyResult.submitted ? '已提交 ' + applyResult.submitted + ' 项' : '没有新增运行项'}</b></div>
                  <p>状态：{applyResult.status || '已返回'} · 计划编号：<span className="mono">{applyResult.planId || plan.planId}</span></p>
                  <p>作业编号：{applyResult.jobIds.length ? applyResult.jobIds.join('、') : '无新增作业'}</p>
                  {applyResult.duplicates.length > 0 && <p className="warn">重复项 {applyResult.duplicates.length} 项：{applyResult.duplicates.map((item) => item.key || item.jobId || item.runId || '').filter(Boolean).join('、')}</p>}
                  <p>本批次提交完成；如需继续，请重新预检并生成新的执行计划，试跑成功也不会自动扩成整批。</p>
                </div>
              ) : planStale && !applyError ? (
                <p className="warn">该计划已提交或已失效，请重新生成计划后再确认。</p>
              ) : !canConfirm && expiry.expired ? (
                <p className="bad">执行计划已过期，请重新生成后再确认。</p>
              ) : plan.status === 'empty' ? (
                <p className="muted">当前没有可提交的运行项；默认只补缺失项，失败项需显式勾选重试。</p>
              ) : !confirmStep ? (
                <div className="row wrap">
                  <Button icon={Eye} onClick={() => { setConfirmStep(true); setConfirmChecked(false) }} disabled={!canConfirm || applying}>
                    核对并准备确认（{planCounts.selected} 项）
                  </Button>
                  <small>先核对上方预检、脚本版本、预算、验收条件与每项运行清单，再进入确认步骤。</small>
                </div>
              ) : (
                <div className="exec-confirmbox">
                  <p><b>即将提交：</b>{planCounts.selected} 项（{plan.options?.transport || plan.request?.transport || 'queue'}） · 批次上限 {plan.options?.limit ?? plan.request?.limit ?? '未知'} · 计划签名 <span className="mono" title={plan.signature}>{hashShort(plan.signature)}</span></p>
                  <label className="exec-check">
                    <input type="checkbox" checked={confirmChecked} disabled={applying} onChange={(event) => setConfirmChecked(event.target.checked)} />
                    <span>我已核对运行范围、数据集/方法/种子、脚本版本、预算与输出位置，并确认只提交该具体计划（不会自动扩大范围）。</span>
                  </label>
                  <div className="row wrap">
                    <Button icon={Check} tone="primary" disabled={!confirmChecked || applying || !canConfirm} onClick={applyPlan}>
                      {applying ? '提交中…' : '确认并提交队列'}
                    </Button>
                    <Button disabled={applying} onClick={() => { setConfirmStep(false); setConfirmChecked(false) }}>返回修改</Button>
                  </div>
                </div>
              )}
              {applyError && (
                <div className="exec-banner bad" role="alert">
                  <div className="row"><AlertTriangle size={16} /><b>提交被拒绝或计划已失效</b></div>
                  <p>{applyError}</p>
                  {applyChanges.length > 0 && (
                    <ul>{applyChanges.map((change, index) => <li key={index}>{change.label || change.part || '变化'}：{change.detail || textValue(change)}</li>)}</ul>
                  )}
                  <Button icon={RotateCcw} onClick={resetPlanForRetry}>重新生成计划</Button>
                </div>
              )}
              {applyError && <Button icon={RotateCcw} onClick={() => runPlan()}>按当前选项重新预览</Button>}
            </div>
          )}

          {runner && !exportOnly && (
            <div className="exec-card">
              <h4>运行器命令预览</h4>
              <pre className="exec-pre">{runner.command} {Array.isArray(runner.args) ? runner.args.join(' ') : ''}</pre>
            </div>
          )}
        </div>
      )}

      <div className="exec-progress">
        <div className="between wrap execution-head">
          <div className="row wrap execution-title">
            <History size={17} />
            <h2>执行进度、恢复与验收</h2>
            <Badge status={stateStatus} label={stateLabel} />
            {activeJobs && <span className="exec-pill">在途 {counts.pending + counts.running} 项</span>}
          </div>
          <div className="row wrap">
            <small>{refreshedAt ? '最近刷新：' + safeDate(refreshedAt) : '尚未刷新'}</small>
            <Button icon={RefreshCw} disabled={showLoading} onClick={() => loadShow()}>{showLoading ? '查询中…' : '刷新状态'}</Button>
            <Button icon={watching ? Square : Play} tone={watching ? '' : 'primary'} onClick={() => setWatching((value) => !value)}>
              {watching ? '停止等待（仅暂停刷新）' : '恢复等待'}
            </Button>
          </div>
        </div>
        <p className="exec-note">
          重新进入页面会自动调用 show 恢复实际状态。停止等待只停止本页自动刷新，不取消排队或运行中的作业；取消尚未启动项与停止明确归属作业是不同操作。
        </p>
        {showError && <div className="exec-banner bad" role="alert"><p>状态查询失败：{showError}</p><Button icon={RefreshCw} onClick={() => loadShow()}>重试查询</Button></div>}
        {state && (
          <div className="exec-state">
            <div className="row wrap">
              <b>任务总状态：</b><Badge status={state.status} label={stateLabel} />
              <span>{state.reason || '未提供原因'}</span>
            </div>
            <p className="exec-hint">底层状态单独保留；模型回传、工具结果、复核结论与人工验收分开记录，模型 completed 不自动等于科研通过。</p>
            {state.underlying && (
              <dl className="exec-kv">
                <div><dt>计划底层状态</dt><dd>{state.underlying.plan || '未提供'}</dd></div>
                <div><dt>作业底层状态</dt><dd>{Array.isArray(state.underlying.jobs) && state.underlying.jobs.length ? state.underlying.jobs.map((job) => (job.id || '') + ':' + (JOB_LABELS[job.status] || job.status)).join('、') : '无'}</dd></div>
                <div><dt>模型回传</dt><dd>{reportSummary(state.underlying.modelReport) || '未记录'}</dd></div>
                <div><dt>工具结果</dt><dd>{reportSummary(state.underlying.toolResult) || '未记录'}</dd></div>
                <div><dt>复核结论</dt><dd>{reportSummary(state.underlying.review) || '未记录'}</dd></div>
                <div><dt>人工验收</dt><dd>{reportSummary(state.underlying.human) || '未验收'}</dd></div>
              </dl>
            )}
            {state.modelCompletedIsNotPassed && <small className="exec-hint">模型返回 completed 仅作为模型回传记录，不替代证据核验与人工验收。</small>}
          </div>
        )}

        <div className="exec-card">
          <div className="between wrap">
            <div className="row wrap">
              <h3>运行作业 · {jobs.length}</h3>
              <span className="exec-count warn">排队 <b>{counts.pending}</b></span>
              <span className="exec-count warn">运行 <b>{counts.running}</b></span>
              <span className="exec-count ok">完成 <b>{counts.done}</b></span>
              <span className="exec-count bad">失败/中断 <b>{counts.failed + counts.interrupted}</b></span>
              <span className="exec-count unknown">取消 <b>{counts.cancelled}</b></span>
            </div>
            <div className="row wrap">
              {pendingJobs.length > 0 && (
                <Button icon={StopCircle} disabled={Boolean(cancelling)}
                  onClick={() => cancelJob('', 'cancel-pending')}>
                  {cancelling?.action === 'cancel-pending' ? '正在取消…' : '取消尚未启动项（' + pendingJobs.length + '）'}
                </Button>
              )}
            </div>
          </div>
          {cancelError && <p className="bad" role="alert">{cancelError}</p>}
          {cancelMessage && (
            <div className={'exec-banner ' + (cancelMessage.result?.exportOnly || cancelMessage.result?.allowed === false ? 'warn' : 'ok')}>
              <div className="row">
                {cancelMessage.result?.exportOnly || cancelMessage.result?.allowed === false ? <AlertTriangle size={16} /> : <CheckCircle2 size={16} />}
                <b>{cancelMessage.result?.label || (cancelMessage.action === 'cancel-pending' ? '取消尚未启动项' : '停止明确归属的作业')}</b>
              </div>
              {cancelMessage.result?.note && <p>{cancelMessage.result.note}</p>}
              {Array.isArray(cancelMessage.result?.jobIds) && cancelMessage.result.jobIds.length > 0 && <p>涉及作业：{cancelMessage.result.jobIds.join('、')}</p>}
              {cancelMessage.result?.exportOnly && <p className="exec-warning">远端无可靠执行回执：未声称已停止，仅导出清单与人工核查步骤。</p>}
              {Array.isArray(cancelMessage.result?.checklist) && cancelMessage.result.checklist.length > 0 && (
                <ol className="exec-steps">{cancelMessage.result.checklist.map((step, index) => <li key={index}>{step}</li>)}</ol>
              )}
            </div>
          )}
          {jobs.length ? (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr><th>作业</th><th>状态</th><th>数据集</th><th>方法</th><th>种子</th><th>退出码</th><th>说明</th><th>操作</th></tr>
                </thead>
                <tbody>
                  {jobs.map((job, index) => (
                    <tr key={(job?.id || 'job') + index}>
                      <td className="mono" title={job?.id}>{hashShort(job?.id)}</td>
                      <td><Badge status={job?.status} label={JOB_LABELS[job?.status] || job?.status || '未知'} /></td>
                      <td>{job?.dataset || '—'}</td>
                      <td>{job?.method || '—'}</td>
                      <td>{job?.seed ?? '—'}</td>
                      <td>{job?.exitCode ?? '—'}</td>
                      <td className="exec-wrap">
                        {job?.error || job?.reportedStatus || (job?.remote ? '远端作业（无本地执行回执）' : '—')}
                      </td>
                      <td>
                        <div className="row wrap">
                          {job?.status === 'pending' && (
                            <Button icon={StopCircle} tone="bare" disabled={Boolean(cancelling)}
                              title="仅取消尚未启动的排队项" onClick={() => cancelJob(job.id, 'cancel-pending')}>
                              取消未启动
                            </Button>
                          )}
                          {['pending', 'running'].includes(job?.status) && (
                            <Button icon={Square} tone="bare" disabled={Boolean(cancelling)}
                              title="仅停止明确归属当前项目的作业" onClick={() => cancelJob(job.id, 'stop-owned')}>
                              停止此作业
                            </Button>
                          )}
                          {job?.id && (projectJobs || []).some((item) => item.id === job.id) && (
                            <Button icon={ChevronRight} tone="bare" onClick={() => open?.('job', (projectJobs || []).find((item) => item.id === job.id))}>详情</Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="muted">show 没有返回作业记录；尚未确认执行或作业记录已不存在。</p>}
        </div>

        {verification && (
          <div className="exec-card">
            <div className="between wrap">
              <div className="row wrap">
                <CheckCircle2 size={16} />
                <h3>结果核验 · {verification.statusLabel || VERIFICATION_LABELS[verification.status] || verification.status || '未知'}</h3>
                <Badge status={verification.status} label={verification.passed ? '核验通过' : (verification.statusLabel || '存在缺口')} />
              </div>
              <small>核验时间：{safeDate(verification.checkedAt) || '未提供'}</small>
            </div>
            <div className="exec-counts">
              <span className="exec-count ok">总计 <b>{verification.total ?? verificationList.length}</b></span>
              <span className="exec-count ok">通过 <b>{verification.passedCount ?? verificationCounts.passed ?? 0}</b></span>
              {Object.entries(verificationCounts).filter(([name]) => name !== 'passed').map(([name, value]) => (
                <span key={name} className={'exec-count ' + badgeTone(name)}>{VERIFICATION_LABELS[name] || name} <b>{value}</b></span>
              ))}
            </div>
            {verification.note && <p className="exec-hint">{verification.note}</p>}
            {Array.isArray(verification.gaps) && verification.gaps.length > 0 && (
              <div className="exec-banner warn">
                <div className="row"><AlertTriangle size={16} /><b>验收缺口 · {verification.gaps.length}</b></div>
                <ul>
                  {verification.gaps.slice(0, 30).map((gap, index) => (
                    <li key={index}>{[gap?.dataset, gap?.method, gap?.seed !== undefined ? 'seed ' + gap.seed : ''].filter(Boolean).join(' / ')}：{gap?.message || gap?.code || '未知缺口'}</li>
                  ))}
                </ul>
                {verification.gaps.length > 30 && <small>其余 {verification.gaps.length - 30} 条缺口见完整验收记录。</small>}
              </div>
            )}
            {verification.reports && (
              <dl className="exec-kv exec-reports">
                <div><dt>模型回传</dt><dd>{reportSummary(verification.reports.model) || '未记录'}</dd></div>
                <div><dt>工具结果</dt><dd>{reportSummary(verification.reports.tool) || '未记录'}</dd></div>
                <div><dt>复核结论</dt><dd>{reportSummary(verification.reports.review) || '未记录'}</dd></div>
                <div><dt>人工验收</dt><dd>{reportSummary(verification.reports.human) || '未验收'}</dd></div>
              </dl>
            )}
            {verificationList.length > 0 ? (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr><th>数据集</th><th>方法</th><th>种子</th><th>核验状态</th><th>缺口</th><th>版本</th><th>指标</th><th>证据来源</th><th>运行/作业</th></tr>
                  </thead>
                  <tbody>
                    {verificationList.map((row, index) => (
                      <tr key={row.key || index}>
                        <td>{row.dataset}</td>
                        <td>{row.method}</td>
                        <td>{row.seed}</td>
                        <td>
                          <Badge status={row.status} label={row.statusLabel || VERIFICATION_LABELS[row.status] || row.status} />
                          {row.modelReport && <><br /><small>模型回传：{textValue(row.modelReport)}（不替代通过）</small></>}
                        </td>
                        <td className="exec-wrap">
                          {Array.isArray(row.gaps) && row.gaps.length
                            ? <ul className="exec-gaplist">{row.gaps.map((gap, i) => <li key={i}>{gap?.message || gap?.code || textValue(gap)}</li>)}</ul>
                            : <span className="good">无缺口</span>}
                        </td>
                        <td className="mono" title={row.version || ''}>
                          {hashShort(row.version)}{row.expectedVersion ? <><br /><small title={row.expectedVersion}>期望 {hashShort(row.expectedVersion)}</small></> : null}
                        </td>
                        <td className="exec-wrap mono">{row.metrics ? stableStringify(row.metrics) : '未提供'}</td>
                        <td className="exec-wrap">
                          {row.evidence ? [
                            row.evidence.source ? '来源 ' + row.evidence.source : '',
                            row.evidence.command ? '命令 ' + row.evidence.command : '',
                            row.evidence.attemptPath ? '尝试目录 ' + row.evidence.attemptPath : '',
                            Array.isArray(row.evidence.artifacts) && row.evidence.artifacts.length ? '产物 ' + row.evidence.artifacts.map((item) => (typeof item === 'string' ? item : item?.name || item?.path || '')).filter(Boolean).join('、') : '',
                          ].filter(Boolean).join('；') || '未提供来源证据' : '未提供证据'}
                        </td>
                        <td>
                          {row.runId && (p?.runs || []).some((run) => run.id === row.runId) ? (
                            <button className="link" onClick={() => open?.('run', (p.runs || []).find((run) => run.id === row.runId))}>运行 {hashShort(row.runId)}</button>
                          ) : row.runId ? <span className="mono">运行 {hashShort(row.runId)}</span> : null}
                          {row.jobId && (projectJobs || []).some((job) => job.id === row.jobId) ? (
                            <><br /><button className="link" onClick={() => open?.('job', (projectJobs || []).find((job) => job.id === row.jobId))}>作业 {hashShort(row.jobId)}</button></>
                          ) : row.jobId ? <><br /><span className="mono">作业 {hashShort(row.jobId)}</span></> : null}
                          {!row.runId && !row.jobId && <span className="muted">—</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <p className="muted">验收结果没有逐项记录。</p>}
          </div>
        )}

        {(checkpoint || recovery) && (
          <div className="exec-card exec-recovery">
            <div className="between wrap">
              <div className="row wrap">
                <History size={16} />
                <h3>检查点与重载恢复比对</h3>
              </div>
              <small>{checkpoint?.at ? '检查点时间：' + safeDate(checkpoint.at) : recovery?.at ? '比对时间：' + safeDate(recovery.at) : ''}</small>
            </div>
            {checkpoint && (
              <dl className="exec-kv">
                {checkpoint.id && <div><dt>检查点编号</dt><dd className="mono">{checkpoint.id}</dd></div>}
                {checkpoint.goal && <div className="wide"><dt>目标</dt><dd>{checkpoint.goal}</dd></div>}
                {checkpoint.next && !Array.isArray(checkpoint.next) && <div className="wide"><dt>下一步</dt><dd>{textValue(checkpoint.next)}</dd></div>}
                {checkpoint.reason && <div className="wide"><dt>原因</dt><dd>{checkpoint.reason}</dd></div>}
                {checkpoint.status && <div><dt>快照状态</dt><dd>{VERIFICATION_LABELS[checkpoint.status] || checkpoint.status}</dd></div>}
                {checkpoint.counts && <div><dt>计数</dt><dd className="mono">{textValue(checkpoint.counts)}</dd></div>}
                {Array.isArray(checkpoint.unknown) && <div className="wide"><dt>仍未知</dt><dd>{checkpoint.unknown.length ? checkpoint.unknown.map((key) => entryLabelFromKey(key)).join('、') : '无'}</dd></div>}
                {Array.isArray(checkpoint.next) && checkpoint.next.length > 0 && (
                  <div className="wide"><dt>安全下一步</dt><dd><ul className="exec-gaplist">{checkpoint.next.map((step, index) => <li key={index}>{step}</li>)}</ul></dd></div>
                )}
              </dl>
            )}
            {recovery ? (
              <div className="exec-diff">
                <h4>与上次本地观察相比（精确证据，不用摘要代替）</h4>
                <div className="exec-diffgrid">
                  <div>
                    <b className="good">已完成 · {recovery.completed.length}</b>
                    {recovery.completed.length ? <ul>{recovery.completed.map((item) => <li key={item.key}>{entryLabel(item.evidence || item)}{item.previous ? '（' + (VERIFICATION_LABELS[item.previous] || item.previous) + ' → 通过）' : ''}</li>)}</ul> : <small>暂无新完成项</small>}
                  </div>
                  <div>
                    <b className={recovery.changed.length ? 'warn' : ''}>已变化 · {recovery.changed.length}</b>
                    {recovery.changed.length ? <ul>{recovery.changed.map((item) => <li key={item.key}>{entryLabel(item.current || item.evidence || item)}：{item.fields.join('、')} 变化</li>)}</ul> : <small>无变化</small>}
                  </div>
                  <div>
                    <b className={recovery.stillUnknown.length ? 'warn' : ''}>仍未知/未通过 · {recovery.stillUnknown.length}</b>
                    {recovery.stillUnknown.length ? <ul>{recovery.stillUnknown.map((item) => <li key={item.key}>{entryLabel(item.evidence || item)} · {VERIFICATION_LABELS[item.status] || item.status}</li>)}</ul> : <small>无</small>}
                  </div>
                  <div>
                    <b>安全下一步</b>
                    {recovery.safeNext.length ? <ul>{recovery.safeNext.map((step, index) => <li key={index}>{step}</li>)}</ul> : <small>等待状态更新或生成只读计划</small>}
                    {recovery.added.length > 0 && <small>新增 {recovery.added.length} 项，移除 {recovery.removed.length} 项；不会自动扩大执行或改稿。</small>}
                  </div>
                </div>
              </div>
            ) : <p className="exec-hint">尚无上次本地观察快照；当前精确证据快照已记录，下次重载或刷新将显示已完成、已变化、仍未知与安全下一步。</p>}
          </div>
        )}

        {!state && !verification && !checkpoint && !showError && (
          <p className="exec-hint">{showLoading ? '正在恢复执行状态…' : 'show 未返回执行状态；请生成只读计划，或确认没有历史执行记录。'}</p>
        )}
        {exportError && <p className="bad" role="alert">{exportError}</p>}
      </div>
    </section>
  )
}

function entryLabelFromKey(key) {
  try {
    const parsed = JSON.parse(String(key))
    if (Array.isArray(parsed)) {
      const parts = [parsed[1], parsed[2], parsed[3] !== undefined ? 'seed ' + parsed[3] : ''].filter(Boolean)
      if (parts.length) return parts.join(' · ')
    }
  } catch {
    // 非 JSON 键直接显示原文。
  }
  return String(key || '未知运行项')
}
