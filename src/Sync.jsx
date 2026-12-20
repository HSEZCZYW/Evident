import { useEffect, useRef, useState } from 'react'
import {
  Plug,
  Upload,
  Download,
  X,
  RefreshCw,
  Trash2,
  FolderOpen,
  Plus,
  Lock,
  Loader2,
  RotateCw,
  Square,
  Settings,
  Folder,
  ArrowUp,
  Check,
  AlertTriangle,
  ListTodo,
  Server,
  HardDrive,
} from 'lucide-react'
import { invoke } from './ui'
import './sync.css'

const seenTransfers = new Set()
const EMPTY_MAPPING = { configId: '', local: '', folder: '', autoUpload: false }

function blankForm(props, mapping = {}, profile = {}) {
  return {
    id: '',
    name: '',
    host: profile.host || '',
    port: profile.port || 22,
    username: profile.username || '',
    identity: profile.identity || '',
    authType: profile.identity ? 'key' : 'password',
    local: mapping.local || props.local || '',
    folder: mapping.folder || props.folder || '',
    remember: false,
    autoReconnect: true,
    hasSaved: false,
  }
}
function formFromConfig(cfg) {
  return {
    id: cfg.id || '',
    name: cfg.name || '',
    host: cfg.host || '',
    port: cfg.port || 22,
    username: cfg.username || '',
    identity: cfg.identity || '',
    authType: cfg.identity ? 'key' : 'password',
    local: cfg.local || '',
    folder: cfg.folder || '',
    remember: cfg.remember === true,
    autoReconnect: cfg.autoReconnect !== false,
    hasSaved: cfg.hasSaved === true,
  }
}
function baseName(p) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || String(p || '')
}
function formatBytes(n) {
  const v = Number(n) || 0
  if (v < 1024) return v + ' B'
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB'
  if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB'
  return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB'
}
function formatSpeed(n) {
  return formatBytes(Number(n) || 0) + '/s'
}
function remoteJoin(root, rel) {
  const a = String(root || '').replace(/\/+$/, '')
  const b = String(rel || '').replace(/^\/+|\/+$/g, '')
  return (a + '/' + b).replace(/\/+/g, '/') || '/'
}
function normalizeSlashes(s) {
  return String(s || '').replace(/\\/g, '/').replace(/\/+$/, '')
}
function relativeInside(root, file) {
  const r = normalizeSlashes(root)
  const f = normalizeSlashes(file)
  if (!r || !f) return null
  const win = /^[a-zA-Z]:\//.test(r) || r.startsWith('//')
  const cr = win ? r.toLowerCase() : r
  const cf = win ? f.toLowerCase() : f
  if (cf === cr) return ''
  if (!cf.startsWith(cr + '/')) return null
  return f.slice(r.length + 1)
}
function newJobId() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID()
  } catch {
    // 忽略并回退
  }
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
}
function errorText(e) {
  return e && e.message ? e.message : String(e || '操作失败')
}
function jobTitle(job) {
  const files = Array.isArray(job.files) ? job.files : []
  if (files.length === 1) return baseName(files[0])
  const first = files[0] ? baseName(files[0]) : ''
  return first ? first + ' 等 ' + files.length + ' 项' : files.length + ' 项'
}

export function Sync({ id, local, remote, folder, onConnection, onRoots, onRefresh, transfer, active }) {
  const [panel, setPanel] = useState('')
  const [configs, setConfigs] = useState([])
  const [mapping, setMapping] = useState(EMPTY_MAPPING)
  const [settings, setSettings] = useState({ hidden: true, large: true, keys: true, custom: '' })
  const [settingsDraft, setSettingsDraft] = useState({ hidden: true, large: true, keys: true, custom: '' })
  const [safeAvailable, setSafeAvailable] = useState(false)
  const [form, setForm] = useState(() => blankForm({ local, folder }))
  const [password, setPassword] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [command, setCommand] = useState('')
  const [parsing, setParsing] = useState(false)
  const [busy, setBusy] = useState('')
  const [connInfo, setConnInfo] = useState(null)
  const [reconnect, setReconnect] = useState(null)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [confirmDelete, setConfirmDelete] = useState('')
  const [picker, setPicker] = useState(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [jobs, setJobs] = useState([])
  const [tick, setTick] = useState(0)

  const callbacksRef = useRef({})
  callbacksRef.current = { onConnection, onRoots, onRefresh, local, folder }
  const configsRef = useRef(configs)
  configsRef.current = configs
  const mappingRef = useRef(mapping)
  mappingRef.current = mapping
  const connRef = useRef(connInfo)
  connRef.current = connInfo
  const propsRef = useRef({ local, folder })
  propsRef.current = { local, folder }
  const idRef = useRef(id)
  idRef.current = id
  const busyRef = useRef(busy)
  busyRef.current = busy
  const autoUploadRef = useRef(mapping.autoUpload)
  autoUploadRef.current = mapping.autoUpload
  const reconnectRef = useRef(reconnect)
  reconnectRef.current = reconnect
  const mountedRef = useRef(true)
  const reconnectToken = useRef(0)
  const reconnectingRef = useRef(false)
  const manualStopRef = useRef(false)
  const runningRef = useRef(null)
  const canceledJobsRef = useRef(new Set())
  const enqueueRef = useRef(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reconnectToken.current++
    }
  }, [])

  function applyRoots(m, force = false) {
    if (!m) return
    if (force || (m.local && m.folder)) {
      if (callbacksRef.current.onRoots) callbacksRef.current.onRoots({ local: m.local || '', folder: m.folder || '' })
    }
  }

  async function startReconnect(configId) {
    const token = ++reconnectToken.current
    reconnectingRef.current = true
    const delays = [1200, 3000, 6000]
    let finalError = ''
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (token !== reconnectToken.current || !mountedRef.current) return
        setReconnect({ attempt, max: 3, configId })
        await new Promise((resolve) => setTimeout(resolve, delays[attempt - 1]))
        if (token !== reconnectToken.current || !mountedRef.current) return
        try {
          const res = await invoke('sync', { id: idRef.current, op: 'connect', configId })
          if (token !== reconnectToken.current) {
            invoke('sync', { id: idRef.current, op: 'disconnect' }).catch(() => {})
            return
          }
          if (!mountedRef.current) return
          const info = res && res.info
          if (!info || !info.name) throw Error('SSH 连接未返回有效会话')
          reconnectToken.current++
          setReconnect(null)
          connRef.current = info
          setConnInfo(info)
          callbacksRef.current.onConnection && callbacksRef.current.onConnection(info)
          const m = res.mapping || mappingRef.current
          mappingRef.current = m
          setMapping(m)
          setForm((prev) => ({ ...prev, local: m.local || prev.local, folder: m.folder || prev.folder }))
          applyRoots(m)
          setError('')
          setNotice('已自动重新连接 ' + info.name)
          return
        } catch (e) {
          const msg = errorText(e)
          if (token !== reconnectToken.current) return
          finalError = msg
          if (/重新输入|无法解密|未保存|请输入密码|配置不存在/.test(msg)) break
        }
      }
      if (token === reconnectToken.current && mountedRef.current) {
        setReconnect(null)
        setError('自动重连失败：' + (finalError || '无法连接主机'))
      }
    } finally {
      if (token === reconnectToken.current) reconnectingRef.current = false
    }
  }

  function handleLost(autoReconnect = true) {
    const lost = connRef.current
    if (!lost) return
    connRef.current = null
    setConnInfo(null)
    callbacksRef.current.onConnection && callbacksRef.current.onConnection({})
    if (manualStopRef.current) {
      manualStopRef.current = false
      return
    }
    const profile = lost.profile || {}
    const configsNow = configsRef.current
    let cfg = configsNow.find((c) => c.id === mappingRef.current.configId)
    const matches = (c) =>
      c &&
      c.host === profile.host &&
      Number(c.port) === Number(profile.port) &&
      c.username === profile.username &&
      (c.identity || '') === (profile.identity || '')
    if (cfg && !matches(cfg)) cfg = null
    if (!cfg && profile.host)
      cfg = configsNow.find(
        (c) => matches(c) && c.remember === true && c.hasSaved === true && c.autoReconnect !== false,
      )
    if (autoReconnect && cfg && cfg.remember === true && cfg.hasSaved === true && cfg.autoReconnect !== false) {
      setNotice('检测到 SSH 断线，正在有限自动重连…')
      startReconnect(cfg.id)
    } else {
      setNotice('SSH 连接已断开。' + (cfg ? '未保存凭据或已关闭自动重连，请手动重新连接。' : ''))
    }
  }

  function cancelReconnect() {
    reconnectToken.current++
    reconnectingRef.current = false
    setReconnect(null)
    setError('')
    setNotice('已取消自动重连')
    invoke('workspace', { id: idRef.current, op: 'stop' }).catch(() => {})
  }

  // 初始化：读取配置、映射、排除规则，并调用 workspace status 回调父组件
  useEffect(() => {
    let alive = true
    reconnectToken.current++
    reconnectingRef.current = false
    manualStopRef.current = false
    connRef.current = null
    runningRef.current = null
    canceledJobsRef.current = new Set()
    setConnInfo(null)
    setReconnect(null)
    setJobs([])
    setBusy('')
    setError('')
    setNotice('')
    setPanel('')
    setPicker(null)
    setConfirmDelete('')
    setPassword('')
    setPassphrase('')
    setCommand('')
    setShowSecret(false)
    setSettingsOpen(false)
    async function init() {
      let boot = null
      try {
        boot = await invoke('sync', { id, op: 'bootstrap' })
      } catch (e) {
        if (alive) setError('初始化同步配置失败：' + errorText(e))
      }
      if (!alive) return
      let status = null
      try {
        status = await invoke('workspace', { id, op: 'status' })
      } catch {
        status = null
      }
      if (!alive) return
      let configs0 = configsRef.current
      let mapping0 = mappingRef.current
      if (boot) {
        configs0 = Array.isArray(boot.configs) ? boot.configs : []
        mapping0 = boot.mapping && typeof boot.mapping === 'object' ? { ...EMPTY_MAPPING, ...boot.mapping } : EMPTY_MAPPING
        const s = boot.settings || {}
        const normalized = {
          hidden: s.hidden !== false,
          large: s.large !== false,
          keys: s.keys !== false,
          custom: typeof s.custom === 'string' ? s.custom : '',
        }
        setConfigs(configs0)
        configsRef.current = configs0
        setMapping(mapping0)
        mappingRef.current = mapping0
        setSettings(normalized)
        setSettingsDraft(normalized)
        setSafeAvailable(Boolean(boot.safeAvailable))
      }
      const activeCfg = configs0.find((c) => c.id === mapping0.configId)
      let initialForm
      if (activeCfg) {
        initialForm = formFromConfig({
          ...activeCfg,
          local: activeCfg.local || mapping0.local || '',
          folder: activeCfg.folder || mapping0.folder || '',
        })
      } else if (status && status.name && status.profile) {
        const match = configs0.find(
          (c) =>
            c.host === status.profile.host &&
            Number(c.port) === Number(status.profile.port) &&
            c.username === status.profile.username &&
            (c.identity || '') === (status.profile.identity || ''),
        )
        initialForm = match ? formFromConfig(match) : blankForm(propsRef.current, mapping0, status.profile)
      } else {
        initialForm = blankForm(propsRef.current, mapping0, {})
      }
      setForm(initialForm)
      if (status && status.name) {
        connRef.current = status
        setConnInfo(status)
        callbacksRef.current.onConnection && callbacksRef.current.onConnection(status)
      } else {
        connRef.current = null
        setConnInfo(null)
        callbacksRef.current.onConnection && callbacksRef.current.onConnection({})
      }
    }
    init()
    return () => {
      alive = false
    }
  }, [id])

  // 监听工作区终端事件：传输进度与 SSH 断线；全部按 id 过滤
  useEffect(() => {
    const api = window.evident
    if (!api || typeof api.terminal !== 'function') return undefined
    const off = api.terminal((event) => {
      if (!event || event.id !== id) return
      if (event.sync && event.sync.kind === 'transfer') {
        const s = event.sync
        setJobs((prev) =>
          prev.map((job) => {
            if (job.jobId !== s.jobId) return job
            const nextStatus =
              s.status === 'scanning' || s.status === 'running'
                ? 'running'
                : s.status === 'done'
                  ? 'done'
                  : s.status === 'canceled'
                    ? 'canceled'
                    : s.status === 'failed'
                      ? 'error'
                      : job.status
            const keepBytes = s.status === 'failed' || s.status === 'canceled'
            return {
              ...job,
              status: nextStatus,
              phase: s.status,
              bytes: !keepBytes && typeof s.bytes === 'number' ? s.bytes : job.bytes,
              total: typeof s.total === 'number' && s.total > 0 ? s.total : job.total,
              filesDone: typeof s.filesDone === 'number' ? s.filesDone : job.filesDone,
              filesTotal: typeof s.filesTotal === 'number' && s.filesTotal > 0 ? s.filesTotal : job.filesTotal,
              speed: typeof s.speed === 'number' ? s.speed : job.speed,
              current: typeof s.current === 'string' ? s.current : job.current,
              error: s.error || (nextStatus === 'error' ? job.error : ''),
              skipped: typeof s.skipped === 'number' ? s.skipped : job.skipped,
            }
          }),
        )
      }
      if (event.closed) {
        if (!manualStopRef.current && connRef.current) handleLost(true)
      }
    })
    return () => {
      if (typeof off === 'function') off()
    }
  }, [id])

  // 页面可见时低频核对连接状态，捕捉外部（文件页）连接/断开
  useEffect(() => {
    let stopped = false
    const check = async () => {
      if (stopped || !mountedRef.current) return
      if (busyRef.current || reconnectRef.current || reconnectingRef.current) return
      try {
        const st = await invoke('workspace', { id, op: 'status' })
        if (stopped || !mountedRef.current) return
        if (busyRef.current || reconnectRef.current || reconnectingRef.current) return
        if (st && st.name) {
          if (!connRef.current || connRef.current.name !== st.name) {
            connRef.current = st
            setConnInfo(st)
            callbacksRef.current.onConnection && callbacksRef.current.onConnection(st)
          }
        } else if (connRef.current) {
          handleLost(false)
        }
      } catch {
        // 轮询失败不改变当前显示
      }
    }
    const timer = setInterval(check, active ? 4000 : 15000)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [id, active])

  // 父组件通过 remote 传入外部（如文件页）连接变化时，及时核对并回调
  const lastRemoteRef = useRef(remote)
  useEffect(() => {
    if (lastRemoteRef.current === remote) return
    lastRemoteRef.current = remote
    if (busyRef.current || reconnectRef.current || reconnectingRef.current) return
    if (remote && !connRef.current) {
      invoke('workspace', { id, op: 'status' })
        .then((st) => {
          if (!mountedRef.current || connRef.current || !st || !st.name) return
          connRef.current = st
          setConnInfo(st)
          callbacksRef.current.onConnection && callbacksRef.current.onConnection(st)
        })
        .catch(() => {})
    } else if (!remote && connRef.current) {
      invoke('workspace', { id, op: 'status' })
        .then((st) => {
          if (!mountedRef.current || !connRef.current || busyRef.current) return
          if (!st || !st.name) handleLost(false)
        })
        .catch(() => {})
    }
  }, [remote, id])

  // 本地保存后自动上传：默认关闭，可配置；只上传，不删除远程文件
  useEffect(() => {
    const handler = (event) => {
      const detail = event && event.detail
      if (!detail || detail.id !== id) return
      if (!autoUploadRef.current) return
      const info = connRef.current
      if (!info || !info.name) {
        setNotice('自动上传跳过：SSH 未连接')
        return
      }
      if (detail.remote) return
      const file = detail.file
      if (typeof file !== 'string' || !file.trim()) return
      const root = mappingRef.current.local || callbacksRef.current.local || ''
      const remoteRoot = mappingRef.current.folder || callbacksRef.current.folder || ''
      if (!root || !remoteRoot) {
        setNotice('自动上传跳过：尚未设置本地/远程映射目录')
        return
      }
      const rel = relativeInside(root, file)
      if (rel === null || rel === '') {
        setNotice('自动上传跳过：文件不在映射的本地目录内')
        return
      }
      const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
      const dest = dir ? remoteJoin(remoteRoot, dir) : remoteRoot
      enqueueRef.current &&
        enqueueRef.current({
          upload: true,
          files: [file],
          dest: dest || '/',
          overwrite: false,
          label: '自动上传',
        })
      setNotice('已加入自动上传队列：' + rel)
    }
    window.addEventListener('ide-saved', handler)
    return () => window.removeEventListener('ide-saved', handler)
  }, [id])

  // transfer 请求对象：nonce 去重，绝不重放
  useEffect(() => {
    if (!transfer || typeof transfer !== 'object') return
    const nonce = transfer.nonce
    const sig =
      nonce !== undefined && nonce !== null
        ? String(nonce)
        : JSON.stringify({ upload: transfer.upload, files: transfer.files, dest: transfer.dest })
    const key = idRef.current + '::' + sig
    if (seenTransfers.has(key)) return
    seenTransfers.add(key)
    if (seenTransfers.size > 500) {
      const first = seenTransfers.values().next().value
      seenTransfers.delete(first)
    }
    if (
      typeof transfer.upload !== 'boolean' ||
      !Array.isArray(transfer.files) ||
      !transfer.files.length ||
      transfer.files.some((f) => typeof f !== 'string' || !f.trim()) ||
      typeof transfer.dest !== 'string' ||
      !transfer.dest.trim()
    ) {
      setNotice('传输请求无效：缺少文件列表或目标目录')
      return
    }
    enqueueRef.current &&
      enqueueRef.current({
        upload: transfer.upload,
        files: [...transfer.files],
        dest: transfer.dest,
        overwrite: false,
        origin: 'external',
        label: '',
      })
  }, [transfer])

  // 传输队列：顺序执行，后端按 jobId 推送进度
  useEffect(() => {
    if (runningRef.current) return
    const next = jobs.find((j) => j.status === 'queued')
    if (!next) return
    const jobId = next.jobId
    runningRef.current = jobId
    const projectId = id
    setJobs((prev) =>
      prev.map((j) => (j.jobId === jobId ? { ...j, status: 'running', phase: 'scanning', startedAt: Date.now() } : j)),
    )
    ;(async () => {
      try {
        const res = await invoke('sync', {
          id: projectId,
          op: 'transfer',
          remote: next.remote,
          jobId,
          upload: next.upload,
          files: next.files,
          dest: next.dest,
          overwrite: next.overwrite === true,
        })
        if (!mountedRef.current) return
        setJobs((prev) =>
          prev.map((j) =>
            j.jobId === jobId
              ? {
                  ...j,
                  status: 'done',
                  phase: 'done',
                  bytes: typeof res?.bytes === 'number' ? res.bytes : j.bytes,
                  total: typeof res?.total === 'number' ? res.total : j.total,
                  filesDone: typeof res?.files === 'number' ? res.files : j.filesDone,
                  filesTotal: typeof res?.files === 'number' ? res.files : j.filesTotal,
                  speed: 0,
                  current: '',
                  skipped: typeof res?.skipped === 'number' ? res.skipped : j.skipped,
                  warnings: Array.isArray(res?.warnings) ? res.warnings : j.warnings || [],
                }
              : j,
          ),
        )
        callbacksRef.current.onRefresh && callbacksRef.current.onRefresh()
      } catch (e) {
        if (!mountedRef.current) return
        const msg = errorText(e)
        const wasCanceled = canceledJobsRef.current.has(jobId) || /取消/.test(msg)
        canceledJobsRef.current.delete(jobId)
        setJobs((prev) =>
          prev.map((j) =>
            j.jobId === jobId
              ? {
                  ...j,
                  status: wasCanceled ? 'canceled' : 'error',
                  phase: wasCanceled ? 'canceled' : 'failed',
                  error: msg,
                  speed: 0,
                  current: '',
                }
              : j,
          ),
        )
      } finally {
        if (runningRef.current === jobId) runningRef.current = null
        if (mountedRef.current) setTick((v) => v + 1)
      }
    })()
  }, [jobs, id, tick])

  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return
      if (picker) setPicker(null)
      else if (panel) setPanel('')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [panel, picker])

  function enqueue(req) {
    const files = Array.isArray(req.files) ? req.files.filter((f) => typeof f === 'string' && f.trim()) : []
    if (!files.length || typeof req.dest !== 'string' || !req.dest.trim()) {
      setNotice('传输请求无效：缺少文件列表或目标目录')
      return
    }
    const job = {
      jobId: newJobId(),
      remote: req.remote || connRef.current?.name || '',
      upload: req.upload === true,
      files,
      dest: req.dest,
      overwrite: req.overwrite === true,
      origin: req.origin || 'manual',
      label: req.label || '',
      status: 'queued',
      phase: 'queued',
      bytes: 0,
      total: 0,
      filesDone: 0,
      filesTotal: 0,
      speed: 0,
      current: '',
      error: '',
      skipped: 0,
      warnings: [],
      canceling: false,
      createdAt: Date.now(),
    }
    setJobs((prev) => {
      const next = [...prev, job]
      if (next.length <= 60) return next
      const idx = next.findIndex((j) => j.status !== 'running' && j.status !== 'queued')
      if (idx >= 0) next.splice(idx, 1)
      return next.slice(-60)
    })
  }
  enqueueRef.current = enqueue

  async function parseSsh(text) {
    const raw = String(text !== undefined ? text : command).trim()
    if (!raw) return
    setParsing(true)
    setError('')
    try {
      const r = await invoke('sync', { id, op: 'parseSsh', text: raw })
      if (!mountedRef.current) return
      setForm((prev) => ({
        ...prev,
        host: r.host || prev.host,
        port: r.port || prev.port,
        username: r.username || prev.username,
        identity: r.identity || prev.identity,
        authType: r.identity ? 'key' : prev.authType,
      }))
      setNotice('已从 SSH 命令解析连接信息，请核对后连接')
    } catch (e) {
      if (mountedRef.current) setError('解析失败：' + errorText(e))
    } finally {
      if (mountedRef.current) setParsing(false)
    }
  }

  function selectConfig(configId) {
    setError('')
    setNotice('')
    setConfirmDelete('')
    setPassword('')
    setPassphrase('')
    if (!configId) {
      setForm(blankForm({ local: propsRef.current.local, folder: propsRef.current.folder }, mappingRef.current, {}))
      return
    }
    const cfg = configsRef.current.find((c) => c.id === configId)
    if (cfg) setForm(formFromConfig(cfg))
  }

  function validateForm(f) {
    if (!String(f.host || '').trim()) return '请填写主机名或 IP 地址'
    if (!String(f.username || '').trim()) return '请填写用户名'
    const port = Number(f.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return '端口必须是 1-65535 的整数'
    if (f.authType === 'key') {
      if (!String(f.identity || '').trim()) return '请选择或填写私钥路径'
    } else if (!password && !f.hasSaved) {
      return '请输入密码，或先保存凭据后连接'
    }
    return ''
  }

  function savePayload(f) {
    return {
      ...f,
      host: String(f.host || '').trim(),
      username: String(f.username || '').trim(),
      port: Number(f.port),
      identity: f.authType === 'key' ? String(f.identity || '').trim() : '',
      remember: !!f.remember,
      autoReconnect: f.autoReconnect !== false,
      hasSaved: undefined,
      authType: undefined,
    }
  }

  async function handleSave() {
    if (busy) return
    setError('')
    setNotice('')
    // 仅保存时密码可以留空（不更新凭据）
    if (!String(form.host || '').trim() || !String(form.username || '').trim()) {
      setError('请填写主机名和用户名')
      return
    }
    const port = Number(form.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError('端口必须是 1-65535 的整数')
      return
    }
    if (form.authType === 'key' && !String(form.identity || '').trim()) {
      setError('使用私钥认证时请填写私钥路径')
      return
    }
    if (form.authType === 'password' && form.remember && !password && !form.hasSaved) {
      setError('勾选保存凭据时请输入密码')
      return
    }
    setBusy('saving')
    try {
      const save = await invoke('sync', {
        id,
        op: 'saveHost',
        config: savePayload(form),
        password: form.authType === 'password' ? password : '',
        passphrase: form.authType === 'key' ? passphrase : '',
      })
      if (!mountedRef.current) return
      const saved = save.config
      const nextConfigs = Array.isArray(save.configs) ? save.configs : configsRef.current
      configsRef.current = nextConfigs
      setConfigs(nextConfigs)
      setForm(formFromConfig(saved))
      if (saved.remember) {
        setPassword('')
        setPassphrase('')
      }
      setError('')
      setNotice(save.warning || '配置已保存')
    } catch (e) {
      if (mountedRef.current) setError(errorText(e))
    } finally {
      if (mountedRef.current) setBusy('')
    }
  }

  async function handleConnect() {
    if (busy || reconnect) return
    setError('')
    setNotice('')
    const msg = validateForm(form)
    if (msg) {
      setError(msg)
      return
    }
    const f = form
    const typedPassword = f.authType === 'password' ? password : ''
    const typedPassphrase = f.authType === 'key' ? passphrase : ''
    setBusy('connecting')
    try {
      const save = await invoke('sync', {
        id,
        op: 'saveHost',
        config: savePayload(f),
        password: typedPassword,
        passphrase: typedPassphrase,
      })
      if (!mountedRef.current) return
      const saved = save.config
      const nextConfigs = Array.isArray(save.configs) ? save.configs : configsRef.current
      configsRef.current = nextConfigs
      setConfigs(nextConfigs)
      setForm(formFromConfig(saved))
      if (save.warning) setNotice(save.warning)
      reconnectToken.current++
      manualStopRef.current = false
      let res
      try {
        res = await invoke('sync', {
          id,
          op: 'connect',
          configId: saved.id,
          password: typedPassword,
          passphrase: typedPassphrase,
        })
      } catch (e) {
        throw e
      }
      if (!mountedRef.current) return
      const info = res && res.info
      connRef.current = info
      setConnInfo(info)
      callbacksRef.current.onConnection && callbacksRef.current.onConnection(info)
      const m = res.mapping || mappingRef.current
      mappingRef.current = m
      setMapping(m)
      setForm((prev) => ({ ...prev, local: m.local || prev.local, folder: m.folder || prev.folder }))
      applyRoots(m)
      setPassword('')
      setPassphrase('')
      setError('')
      if (!save.warning) setNotice('已连接 ' + (info.name || ''))
    } catch (e) {
      if (mountedRef.current) {
        setError(errorText(e))
        if (connRef.current) {
          connRef.current = null
          setConnInfo(null)
          callbacksRef.current.onConnection && callbacksRef.current.onConnection({})
        }
      }
    } finally {
      if (mountedRef.current) setBusy('')
    }
  }

  async function handleDisconnect() {
    if (busy) return
    setError('')
    setNotice('')
    manualStopRef.current = true
    reconnectToken.current++
    reconnectingRef.current = false
    setReconnect(null)
    const had = connRef.current
    connRef.current = null
    setConnInfo(null)
    if (had) callbacksRef.current.onConnection && callbacksRef.current.onConnection({})
    setBusy('disconnecting')
    try {
      await invoke('sync', { id, op: 'disconnect' })
      if (mountedRef.current) setNotice('SSH 连接已断开')
    } catch (e) {
      if (mountedRef.current) setError('断开连接失败：' + errorText(e))
    } finally {
      manualStopRef.current = false
      if (mountedRef.current) setBusy('')
    }
  }

  async function handleDelete() {
    if (!confirmDelete || busy) return
    setBusy('deleting')
    setError('')
    try {
      const res = await invoke('sync', { id, op: 'deleteHost', configId: confirmDelete })
      if (!mountedRef.current) return
      const nextConfigs = Array.isArray(res.configs) ? res.configs : []
      configsRef.current = nextConfigs
      setConfigs(nextConfigs)
      const m = res.mapping || mappingRef.current
      mappingRef.current = { ...EMPTY_MAPPING, ...m }
      setMapping({ ...EMPTY_MAPPING, ...m })
      if (form.id === confirmDelete)
        setForm(blankForm({ local: propsRef.current.local, folder: propsRef.current.folder }, mappingRef.current, {}))
      setConfirmDelete('')
      setNotice('配置已删除')
    } catch (e) {
      if (mountedRef.current) setError(errorText(e))
    } finally {
      if (mountedRef.current) setBusy('')
    }
  }

  async function applyMapping() {
    if (busy) return
    setError('')
    setNotice('')
    setBusy('mapping')
    try {
      const res = await invoke('sync', {
        id,
        op: 'saveMapping',
        configId: form.id || '',
        local: form.local || '',
        folder: form.folder || '',
        autoUpload: mappingRef.current.autoUpload,
      })
      if (!mountedRef.current) return
      const m = { ...EMPTY_MAPPING, ...(res.mapping || {}) }
      mappingRef.current = m
      setMapping(m)
      if (Array.isArray(res.configs)) {
        configsRef.current = res.configs
        setConfigs(res.configs)
      }
      applyRoots(m, true)
      setNotice('映射目录已应用')
    } catch (e) {
      if (mountedRef.current) setError(errorText(e))
    } finally {
      if (mountedRef.current) setBusy('')
    }
  }

  async function toggleAutoUpload(enabled) {
    setError('')
    try {
      const res = await invoke('sync', { id, op: 'setAutoUpload', enabled })
      if (!mountedRef.current) return
      const m = { ...EMPTY_MAPPING, ...(res.mapping || {}) }
      mappingRef.current = m
      setMapping(m)
      setNotice(enabled ? '已开启：本地保存后自动上传到映射目录' : '已关闭保存后自动上传')
    } catch (e) {
      if (mountedRef.current) setError(errorText(e))
    }
  }

  async function pickLocal() {
    setError('')
    try {
      const res = await invoke('sync', { id, op: 'pickLocal', start: form.local || propsRef.current.local || '' })
      if (res && res.path) setForm((prev) => ({ ...prev, local: res.path }))
    } catch (e) {
      setError(errorText(e))
    }
  }

  async function pickIdentity() {
    setError('')
    try {
      const res = await invoke('sync', { id, op: 'pickIdentity', start: form.identity || '' })
      if (res && res.path) setForm((prev) => ({ ...prev, identity: res.path, authType: 'key' }))
    } catch (e) {
      setError(errorText(e))
    }
  }

  async function loadRemote(path, fallback) {
    setPicker((prev) => ({
      ...(prev || { path: path || '', parent: '', entries: [] }),
      path: path || '',
      loading: true,
      error: '',
    }))
    try {
      const res = await invoke('sync', { id, op: 'remoteList', path: path || '' })
      if (!mountedRef.current) return
      setPicker({
        path: res.path || path || '',
        parent: res.parent || '',
        entries: Array.isArray(res.entries) ? res.entries : [],
        loading: false,
        error: '',
      })
    } catch (e) {
      if (!mountedRef.current) return
      if (fallback && path && path !== fallback) {
        try {
          const res = await invoke('sync', { id, op: 'remoteList', path: fallback })
          if (!mountedRef.current) return
          setPicker({
            path: res.path || fallback,
            parent: res.parent || '',
            entries: Array.isArray(res.entries) ? res.entries : [],
            loading: false,
            error: '',
          })
          return
        } catch {
          // 继续显示原始错误
        }
      }
      setPicker((prev) => ({ ...(prev || { path: path || '', entries: [], parent: '' }), loading: false, error: errorText(e) }))
    }
  }

  function openRemotePicker() {
    if (!connRef.current) {
      setError('请先连接 SSH 后再浏览远程目录')
      return
    }
    setError('')
    const start = form.folder || mappingRef.current.folder || connRef.current.home || ''
    loadRemote(start, connRef.current.home || '')
  }

  async function saveSettings() {
    setError('')
    try {
      const res = await invoke('sync', { id, op: 'saveSettings', settings: settingsDraft })
      if (!mountedRef.current) return
      const s = res.settings || settingsDraft
      setSettings(s)
      setSettingsDraft(s)
      setNotice('排除规则已保存，将用于后续传输')
    } catch (e) {
      if (mountedRef.current) setError(errorText(e))
    }
  }

  function cancelJob(jobId) {
    const target = jobs.find((j) => j.jobId === jobId)
    if (!target || (target.status !== 'queued' && target.status !== 'running')) return
    if (target.status === 'queued') {
      setJobs((prev) =>
        prev.map((j) => (j.jobId === jobId ? { ...j, status: 'canceled', phase: 'canceled', error: '已取消' } : j)),
      )
      return
    }
    canceledJobsRef.current.add(jobId)
    setJobs((prev) => prev.map((j) => (j.jobId === jobId ? { ...j, canceling: true } : j)))
    invoke('sync', { id, op: 'cancel', jobId }).catch(() => {})
  }

  function retryJob(job, allowOverwrite) {
    if (job.status === 'running' || job.status === 'queued') return
    enqueue({
      remote: job.remote,
      upload: job.upload,
      files: job.files,
      dest: job.dest,
      overwrite: allowOverwrite === true,
      origin: job.origin,
      label: job.label,
    })
    setNotice(allowOverwrite ? '已加入覆盖重试任务：将覆盖同名目标文件' : '已重新加入传输队列')
    setError('')
  }

  function removeJob(jobId) {
    setJobs((prev) => prev.filter((j) => j.jobId !== jobId || j.status === 'running' || j.status === 'queued'))
  }

  function clearFinished() {
    setJobs((prev) => prev.filter((j) => j.status === 'running' || j.status === 'queued'))
  }

  const activeJobs = jobs.filter((j) => j.status === 'running' || j.status === 'queued')
  const runningJob = jobs.find((j) => j.status === 'running')
  const runningPct =
    runningJob && runningJob.total > 0
      ? Math.min(100, Math.round((runningJob.bytes / runningJob.total) * 100))
      : null
  const connected = Boolean(connInfo && connInfo.name)
  const connecting = busy === 'connecting'
  const statusText = reconnect
    ? '重连 ' + reconnect.attempt + '/' + reconnect.max
    : connecting
      ? '连接中…'
      : busy === 'disconnecting'
        ? '断开中…'
        : connected
          ? '已连接'
          : '未连接'
  const statusTitle = reconnect
    ? 'SSH 断线，正在第 ' + reconnect.attempt + ' 次自动重连（最多 ' + reconnect.max + ' 次）'
    : connected
      ? '已连接：' + connInfo.name + (connInfo.home ? ' · 主目录 ' + connInfo.home : '')
      : connecting
        ? '正在连接 SSH…'
        : 'SSH 未连接，点击管理连接与映射'
  const dotClass = reconnect || connecting ? 'evsync-wait' : connected ? 'evsync-ok' : 'evsync-off'
  const currentConfig = configs.find((c) => c.id === confirmDelete)

  return (
    <>
      <div className="evsync-bar">
        <button
          type="button"
          className={'evsync-btn evsync-ssh' + (connected ? ' evsync-ssh-on' : '')}
          title="SSH 连接与目录映射"
          onClick={() => {
            setPanel((p) => (p === 'ssh' ? '' : 'ssh'))
            setError('')
            setConfirmDelete('')
          }}
        >
          <Plug size={14} />
          <span>SSH</span>
          <i className={'evsync-dot ' + dotClass} />
        </button>
        <button type="button" className="evsync-status" title={statusTitle} onClick={() => setPanel('ssh')}>
          {statusText}
        </button>
        <button
          type="button"
          className="evsync-btn evsync-tbtn"
          title={activeJobs.length ? '传输队列（' + activeJobs.length + ' 个活动任务）' : '传输队列'}
          onClick={() => setPanel((p) => (p === 'transfer' ? '' : 'transfer'))}
        >
          <ListTodo size={14} />
          <span>传输</span>
          {activeJobs.length > 0 && (
            <b className="evsync-badge" title={activeJobs.length + ' 个活动任务'}>
              {runningPct !== null ? runningPct + '%' : activeJobs.length}
            </b>
          )}
        </button>
      </div>

      {panel === 'ssh' && (
        <div
          className="evsync-overlay"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setPanel('')
          }}
        >
          <section className="evsync-panel" onMouseDown={(e) => e.stopPropagation()}>
            <header className="evsync-head">
              <strong>
                <Server size={15} /> SSH 连接与目录映射
              </strong>
              <button type="button" className="evsync-icon" title="关闭" onClick={() => setPanel('')}>
                <X size={15} />
              </button>
            </header>
            <div className="evsync-body">
              {error && (
                <div className="evsync-error">
                  <AlertTriangle size={14} />
                  <span>{error}</span>
                </div>
              )}
              {notice && (
                <div className="evsync-note">
                  <Check size={14} />
                  <span>{notice}</span>
                </div>
              )}
              {reconnect && (
                <div className="evsync-reconnect">
                  <span className="evsync-row">
                    <Loader2 size={14} className="evsync-spin" /> 第 {reconnect.attempt}/{reconnect.max} 次自动重连…
                  </span>
                  <button type="button" className="evsync-btn" title="取消自动重连" onClick={cancelReconnect}>
                    <Square size={12} /> 取消重连
                  </button>
                </div>
              )}
              {connected && (
                <div className="evsync-conn">
                  <i className="evsync-dot evsync-ok" />
                  <span className="evsync-grow evsync-ellipsis" title={connInfo.name}>
                    {connInfo.name}
                  </span>
                  {connInfo.home && (
                    <small className="evsync-ellipsis" title={connInfo.home}>
                      {connInfo.home}
                    </small>
                  )}
                </div>
              )}

              <div className="evsync-row">
                <label className="evsync-field evsync-grow">
                  <span>主机配置</span>
                  <select
                    className="evsync-select"
                    value={form.id || ''}
                    title="选择已保存的主机配置"
                    onChange={(e) => selectConfig(e.target.value)}
                  >
                    <option value="">＋ 新建配置</option>
                    {configs.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name || c.username + '@' + c.host} · {c.username}@{c.host}:{c.port}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="evsync-btn"
                  title="新建空白主机配置"
                  onClick={() => selectConfig('')}
                >
                  <Plus size={13} /> 新建
                </button>
                {form.id && (
                  <button
                    type="button"
                    className="evsync-icon evsync-danger"
                    title="删除当前主机配置"
                    onClick={() => setConfirmDelete(form.id)}
                  >
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
              {confirmDelete && (
                <div className="evsync-confirm">
                  <span>确认删除配置“{currentConfig?.name || confirmDelete}”？已保存的凭据也会一并清除。</span>
                  <div className="evsync-row">
                    <button type="button" className="evsync-btn" title="取消删除" onClick={() => setConfirmDelete('')}>
                      取消
                    </button>
                    <button
                      type="button"
                      className="evsync-btn evsync-danger"
                      title="确认删除此主机配置"
                      disabled={busy === 'deleting'}
                      onClick={handleDelete}
                    >
                      <Trash2 size={12} /> 确认删除
                    </button>
                  </div>
                </div>
              )}

              <div className="evsync-field">
                <span>粘贴 SSH 命令自动解析（支持 -p、-i、-l、user@host）</span>
                <div className="evsync-row">
                  <input
                    className="evsync-input evsync-grow"
                    value={command}
                    placeholder="ssh -p 22 user@host"
                    title="粘贴 ssh 命令后自动解析主机、端口、用户名和私钥路径"
                    onChange={(e) => setCommand(e.target.value)}
                    onPaste={(e) => {
                      const txt = e.clipboardData && e.clipboardData.getData ? e.clipboardData.getData('text') : ''
                      if (/^\s*(ssh(\.exe)?)\s/i.test(txt)) {
                        e.preventDefault()
                        setCommand(txt.trim())
                        parseSsh(txt)
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        parseSsh()
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="evsync-btn"
                    title="解析上面粘贴的 SSH 命令"
                    disabled={parsing || !command.trim()}
                    onClick={() => parseSsh()}
                  >
                    {parsing ? '解析中…' : '解析'}
                  </button>
                </div>
              </div>

              <div className="evsync-grid">
                <label className="evsync-field evsync-span2">
                  <span>主机名或 IP 地址</span>
                  <input
                    className="evsync-input"
                    value={form.host || ''}
                    placeholder="example.org 或 192.168.1.10"
                    title="SSH 主机名或 IP 地址"
                    onChange={(e) => setForm({ ...form, host: e.target.value })}
                  />
                </label>
                <label className="evsync-field">
                  <span>端口</span>
                  <input
                    className="evsync-input"
                    type="number"
                    min="1"
                    max="65535"
                    value={form.port ?? 22}
                    title="SSH 端口（1-65535）"
                    onChange={(e) => setForm({ ...form, port: e.target.value })}
                  />
                </label>
                <label className="evsync-field evsync-span2">
                  <span>配置名称（可选）</span>
                  <input
                    className="evsync-input"
                    value={form.name || ''}
                    placeholder="例如：实验室服务器"
                    title="主机配置的显示名称"
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                  />
                </label>
                <label className="evsync-field">
                  <span>用户名</span>
                  <input
                    className="evsync-input"
                    value={form.username || ''}
                    placeholder="user"
                    title="SSH 登录用户名"
                    onChange={(e) => setForm({ ...form, username: e.target.value })}
                  />
                </label>
              </div>

              <div className="evsync-field">
                <span>认证方式</span>
                <div className="evsync-seg">
                  <button
                    type="button"
                    className={form.authType !== 'key' ? 'evsync-on' : ''}
                    title="使用密码登录 SSH"
                    onClick={() => setForm({ ...form, authType: 'password' })}
                  >
                    密码
                  </button>
                  <button
                    type="button"
                    className={form.authType === 'key' ? 'evsync-on' : ''}
                    title="使用私钥文件登录 SSH"
                    onClick={() => setForm({ ...form, authType: 'key' })}
                  >
                    私钥
                  </button>
                  <button
                    type="button"
                    className="evsync-seg-right"
                    title={showSecret ? '隐藏输入内容' : '显示输入内容'}
                    onClick={() => setShowSecret((v) => !v)}
                  >
                    {showSecret ? '隐藏输入' : '显示输入'}
                  </button>
                </div>
              </div>

              {form.authType === 'key' ? (
                <>
                  <label className="evsync-field">
                    <span>私钥文件</span>
                    <div className="evsync-row">
                      <input
                        className="evsync-input evsync-grow"
                        value={form.identity || ''}
                        placeholder="C:\Users\you\.ssh\id_ed25519"
                        title="SSH 私钥文件绝对路径"
                        onChange={(e) => setForm({ ...form, identity: e.target.value })}
                      />
                      <button
                        type="button"
                        className="evsync-btn"
                        title="选择 SSH 私钥文件"
                        onClick={pickIdentity}
                      >
                        <FolderOpen size={13} /> 选择
                      </button>
                    </div>
                  </label>
                  <label className="evsync-field">
                    <span>
                      私钥口令（如有）
                      {form.hasSaved && <em className="evsync-saved">已保存凭据</em>}
                    </span>
                    <input
                      className="evsync-input"
                      type={showSecret ? 'text' : 'password'}
                      value={passphrase}
                      autoComplete="off"
                      placeholder={form.hasSaved ? '留空使用已保存口令' : '未加密私钥可留空'}
                      title="私钥口令仅用于连接，不会回传到界面"
                      onChange={(e) => setPassphrase(e.target.value)}
                    />
                  </label>
                </>
              ) : (
                <label className="evsync-field">
                  <span>
                    密码
                    {form.hasSaved && <em className="evsync-saved">已保存凭据</em>}
                  </span>
                  <input
                    className="evsync-input"
                    type={showSecret ? 'text' : 'password'}
                    value={password}
                    autoComplete="off"
                    placeholder={form.hasSaved ? '留空使用已保存凭据' : '输入 SSH 密码'}
                    title="SSH 密码仅用于连接，不会由主进程回传"
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </label>
              )}

              <label
                className="evsync-check"
                title="通过 Electron safeStorage 加密保存凭据，并绑定到当前主机、端口、用户名与私钥"
              >
                <input
                  type="checkbox"
                  checked={!!form.remember}
                  disabled={!safeAvailable}
                  onChange={(e) => setForm({ ...form, remember: e.target.checked })}
                />
                <span className="evsync-row">
                  <Lock size={12} /> 使用系统安全存储记住凭据（绑定当前主机/端口/用户名/私钥）
                </span>
              </label>
              <label
                className="evsync-check"
                title="SSH 意外断线时使用已保存凭据最多自动重连 3 次，可在弹层或提示条中随时取消"
              >
                <input
                  type="checkbox"
                  checked={form.autoReconnect !== false}
                  onChange={(e) => setForm({ ...form, autoReconnect: e.target.checked })}
                />
                <span>断线后有限自动重连（最多 3 次，需已保存凭据）</span>
              </label>
              <small className="evsync-hint">
                {safeAvailable
                  ? '凭据经系统安全存储加密后仅保存在本机，界面与主进程返回中都不含明文密码；更换主机、端口、用户名或私钥后需重新保存。'
                  : '当前环境不支持 Electron safeStorage，不会保存任何密码或私钥口令。'}
              </small>

              <div className="evsync-section">
                <div className="evsync-sec-title">
                  <HardDrive size={13} /> 目录映射（向下按相对路径一一对应）
                </div>
                <label className="evsync-field">
                  <span>本地根目录</span>
                  <div className="evsync-row">
                    <input
                      className="evsync-input evsync-grow"
                      value={form.local || ''}
                      placeholder="例如 D:\research\project"
                      title="本地根目录绝对路径"
                      onChange={(e) => setForm({ ...form, local: e.target.value })}
                    />
                    <button
                      type="button"
                      className="evsync-btn"
                      title="选择本地根目录"
                      onClick={pickLocal}
                    >
                      <FolderOpen size={13} /> 选择
                    </button>
                  </div>
                </label>
                <label className="evsync-field">
                  <span>远程根目录</span>
                  <div className="evsync-row">
                    <input
                      className="evsync-input evsync-grow"
                      value={form.folder || ''}
                      placeholder="/home/user/project"
                      title="远程根目录绝对路径（以 / 开头）"
                      onChange={(e) => setForm({ ...form, folder: e.target.value })}
                    />
                    <button
                      type="button"
                      className="evsync-btn"
                      title={connected ? '浏览远程目录' : '连接 SSH 后可浏览远程目录'}
                      disabled={!connected}
                      onClick={openRemotePicker}
                    >
                      <Folder size={13} /> 选择
                    </button>
                  </div>
                </label>
                <div className="evsync-row evsync-wrap">
                  <button
                    type="button"
                    className="evsync-btn"
                    title="保存当前本地/远程目录映射并通知父组件"
                    disabled={busy === 'mapping'}
                    onClick={applyMapping}
                  >
                    <Check size={13} /> 应用映射
                  </button>
                  <label
                    className="evsync-check evsync-grow"
                    title="开启后，本地文件保存（ide-saved）会按相对路径自动上传到远程映射目录；默认关闭"
                  >
                    <input
                      type="checkbox"
                      checked={!!mapping.autoUpload}
                      onChange={(e) => toggleAutoUpload(e.target.checked)}
                    />
                    <span>本地保存后自动上传（默认关）</span>
                  </label>
                </div>
                <small className="evsync-hint">
                  仅上传/下载，不删除远程文件；已保存配置会绑定各自的本地与远程根目录。
                </small>
              </div>
            </div>
            <footer className="evsync-foot">
              <button
                type="button"
                className="evsync-btn"
                title="仅保存当前主机配置与目录（不连接）"
                disabled={!!busy || !!reconnect}
                onClick={handleSave}
              >
                {busy === 'saving' ? '保存中…' : '保存配置'}
              </button>
              {connected ? (
                <button
                  type="button"
                  className="evsync-btn evsync-danger"
                  title="断开当前 SSH 连接（不删除配置）"
                  disabled={!!busy}
                  onClick={handleDisconnect}
                >
                  {busy === 'disconnecting' ? '断开中…' : '断开连接'}
                </button>
              ) : (
                <button
                  type="button"
                  className="evsync-btn evsync-primary"
                  title="保存当前配置并连接 SSH，首次连接会核对主机指纹"
                  disabled={!!busy || !!reconnect}
                  onClick={handleConnect}
                >
                  {connecting ? (
                    <>
                      <Loader2 size={13} className="evsync-spin" /> 连接中…
                    </>
                  ) : (
                    <>
                      <Plug size={13} /> 保存并连接
                    </>
                  )}
                </button>
              )}
              {reconnect && (
                <button type="button" className="evsync-btn" title="取消自动重连" onClick={cancelReconnect}>
                  <Square size={12} /> 取消重连
                </button>
              )}
            </footer>
          </section>
        </div>
      )}

      {panel === 'transfer' && (
        <div
          className="evsync-overlay"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setPanel('')
          }}
        >
          <section className="evsync-panel evsync-panel-transfer" onMouseDown={(e) => e.stopPropagation()}>
            <header className="evsync-head">
              <strong>
                <ListTodo size={15} /> 传输队列
              </strong>
              <div className="evsync-row">
                <button
                  type="button"
                  className="evsync-btn"
                  title="展开/收起排除规则设置"
                  onClick={() => setSettingsOpen((v) => !v)}
                >
                  <Settings size={13} /> 排除规则
                </button>
                <button type="button" className="evsync-icon" title="关闭" onClick={() => setPanel('')}>
                  <X size={15} />
                </button>
              </div>
            </header>
            <div className="evsync-body">
              {error && (
                <div className="evsync-error">
                  <AlertTriangle size={14} />
                  <span>{error}</span>
                </div>
              )}
              {notice && (
                <div className="evsync-note">
                  <Check size={14} />
                  <span>{notice}</span>
                </div>
              )}
              {settingsOpen && (
                <div className="evsync-section">
                  <div className="evsync-sec-title">
                    <Settings size={13} /> 默认排除规则（上传与下载均生效）
                  </div>
                  <label className="evsync-check" title="排除任意以 . 开头的目录和文件">
                    <input
                      type="checkbox"
                      checked={!!settingsDraft.hidden}
                      onChange={(e) => setSettingsDraft({ ...settingsDraft, hidden: e.target.checked })}
                    />
                    <span>隐藏目录与文件（以 . 开头，如 .git、.env）</span>
                  </label>
                  <label className="evsync-check" title="排除常见大型数据与缓存目录">
                    <input
                      type="checkbox"
                      checked={!!settingsDraft.large}
                      onChange={(e) => setSettingsDraft({ ...settingsDraft, large: e.target.checked })}
                    />
                    <span>大型数据/缓存目录（node_modules、data、datasets、checkpoints、weights、.venv 等）</span>
                  </label>
                  <label className="evsync-check" title="排除私钥与凭据文件">
                    <input
                      type="checkbox"
                      checked={!!settingsDraft.keys}
                      onChange={(e) => setSettingsDraft({ ...settingsDraft, keys: e.target.checked })}
                    />
                    <span>密钥与凭据（id_rsa*、id_ed25519*、*.pem、*.key、*.ppk、.env*、.ssh）</span>
                  </label>
                  <label className="evsync-field">
                    <span>自定义排除（逗号或换行分隔，支持 * ? 通配符）</span>
                    <textarea
                      className="evsync-textarea"
                      value={settingsDraft.custom || ''}
                      placeholder="*.tmp, logs, raw/*.h5"
                      title="自定义排除的文件名、目录名或相对路径模式"
                      onChange={(e) => setSettingsDraft({ ...settingsDraft, custom: e.target.value })}
                    />
                  </label>
                  <div className="evsync-row">
                    <button type="button" className="evsync-btn evsync-primary" title="保存排除规则" onClick={saveSettings}>
                      <Check size={13} /> 保存规则
                    </button>
                    <small className="evsync-hint">
                      当前：
                      {settings.hidden ? '隐藏 ' : ''}
                      {settings.large ? '大型目录 ' : ''}
                      {settings.keys ? '密钥 ' : ''}
                      {settings.custom && settings.custom.trim() ? '自定义' : ''}
                      {!settings.hidden && !settings.large && !settings.keys && !(settings.custom && settings.custom.trim())
                        ? '不排除'
                        : ''}
                    </small>
                  </div>
                </div>
              )}
              <div className="evsync-row evsync-wrap">
                <span className="evsync-grow evsync-hint">
                  多文件/递归文件夹按队列顺序执行；支持取消、重试，默认拒绝覆盖同名目标，不删除远程文件。
                </span>
                <button
                  type="button"
                  className="evsync-btn"
                  title="清除已完成、失败或取消的任务记录"
                  disabled={!jobs.some((j) => j.status !== 'running' && j.status !== 'queued')}
                  onClick={clearFinished}
                >
                  清除已结束
                </button>
              </div>
              {jobs.length === 0 ? (
                <div className="evsync-empty">
                  暂无传输任务。在文件页点击上传/下载，或开启“本地保存后自动上传”。
                </div>
              ) : (
                <div className="evsync-jobs">
                  {[...jobs].reverse().map((job) => {
                    const pct =
                      job.status === 'done'
                        ? 100
                        : job.total > 0
                          ? Math.min(100, Math.round((job.bytes / job.total) * 100))
                          : job.filesTotal > 0
                            ? Math.min(100, Math.round((job.filesDone / job.filesTotal) * 100))
                            : 0
                    const stateText =
                      job.status === 'queued'
                        ? '排队中'
                        : job.status === 'running'
                          ? job.canceling
                            ? '取消中…'
                            : job.phase === 'scanning'
                              ? '扫描中…'
                              : '传输中'
                          : job.status === 'done'
                            ? '完成'
                            : job.status === 'canceled'
                              ? '已取消'
                              : '失败'
                    return (
                      <div className={'evsync-job evsync-job-' + job.status} key={job.jobId}>
                        <div className="evsync-row">
                          <span className="evsync-job-icon" title={job.upload ? '上传到远程' : '下载到本地'}>
                            {job.upload ? <Upload size={14} /> : <Download size={14} />}
                          </span>
                          <div className="evsync-grow evsync-job-main">
                            <div className="evsync-job-title" title={job.files.join('\n')}>
                              {job.label ? job.label + ' · ' : ''}
                              {jobTitle(job)}
                            </div>
                            <div className="evsync-job-dest" title={job.dest}>
                              → {job.dest}
                            </div>
                          </div>
                          <span className={'evsync-pill evsync-pill-' + job.status} title={stateText}>
                            {stateText}
                          </span>
                        </div>
                        <div className="evsync-progress" title={'进度 ' + pct + '%'}>
                          <i style={{ width: pct + '%' }} />
                        </div>
                        <div className="evsync-row evsync-job-meta">
                          <span className="evsync-grow evsync-ellipsis" title={job.error || job.current || ''}>
                            {job.status === 'error'
                              ? job.error || '传输失败'
                              : job.status === 'canceled'
                                ? '已取消'
                                : job.status === 'done'
                                  ? '完成 ' +
                                    formatBytes(job.total || job.bytes) +
                                    (job.skipped ? '，排除 ' + job.skipped + ' 项' : '')
                                  : job.status === 'queued'
                                    ? '等待中'
                                    : (job.current || '准备中') +
                                      ' · ' +
                                      formatBytes(job.bytes) +
                                      ' / ' +
                                      formatBytes(job.total) +
                                      (job.speed ? ' · ' + formatSpeed(job.speed) : '')}
                          </span>
                          {(job.status === 'running' || job.status === 'done') && <small>{pct}%</small>}
                        </div>
                        <div className="evsync-row evsync-job-actions">
                          {(job.status === 'running' || job.status === 'queued') && (
                            <button
                              type="button"
                              className="evsync-btn"
                              title="取消此传输任务"
                              disabled={!!job.canceling}
                              onClick={() => cancelJob(job.jobId)}
                            >
                              <Square size={12} /> {job.canceling ? '取消中…' : '取消'}
                            </button>
                          )}
                          {(job.status === 'error' || job.status === 'canceled') && (
                            <button
                              type="button"
                              className="evsync-btn"
                              title="重新加入队列重试（仍默认拒绝覆盖）"
                              onClick={() => retryJob(job, false)}
                            >
                              <RotateCw size={12} /> 重试
                            </button>
                          )}
                          {job.status === 'error' && !job.overwrite && /覆盖|同名/.test(job.error || '') && (
                            <button
                              type="button"
                              className="evsync-btn evsync-danger"
                              title="确认允许覆盖同名目标后重试"
                              onClick={() => retryJob(job, true)}
                            >
                              <AlertTriangle size={12} /> 允许覆盖并重试
                            </button>
                          )}
                          {job.status !== 'running' && job.status !== 'queued' && (
                            <button
                              type="button"
                              className="evsync-icon"
                              title="移除这条记录"
                              onClick={() => removeJob(job.jobId)}
                            >
                              <X size={13} />
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {picker && (
        <div
          className="evsync-overlay evsync-overlay-top"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setPicker(null)
          }}
        >
          <section className="evsync-panel evsync-picker" onMouseDown={(e) => e.stopPropagation()}>
            <header className="evsync-head">
              <strong>
                <Folder size={15} /> 选择远程根目录
              </strong>
              <button type="button" className="evsync-icon" title="关闭" onClick={() => setPicker(null)}>
                <X size={15} />
              </button>
            </header>
            <div className="evsync-body">
              <div className="evsync-row">
                <button
                  type="button"
                  className="evsync-icon"
                  title="上级目录"
                  disabled={!picker.parent || picker.parent === picker.path || picker.loading}
                  onClick={() => loadRemote(picker.parent)}
                >
                  <ArrowUp size={14} />
                </button>
                <input
                  className="evsync-input evsync-grow"
                  value={picker.path || ''}
                  title="远程目录路径，按回车打开"
                  onChange={(e) => setPicker({ ...picker, path: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') loadRemote(picker.path)
                  }}
                />
                <button
                  type="button"
                  className="evsync-icon"
                  title="刷新目录"
                  disabled={picker.loading}
                  onClick={() => loadRemote(picker.path)}
                >
                  <RefreshCw size={14} className={picker.loading ? 'evsync-spin' : ''} />
                </button>
              </div>
              {picker.error && (
                <div className="evsync-error">
                  <AlertTriangle size={14} />
                  <span>{picker.error}</span>
                </div>
              )}
              <div className="evsync-dirlist">
                {picker.loading ? (
                  <div className="evsync-empty">读取中…</div>
                ) : picker.entries.length === 0 ? (
                  <div className="evsync-empty">此目录下没有子目录</div>
                ) : (
                  picker.entries.map((ent) => (
                    <button
                      type="button"
                      key={ent.path}
                      className="evsync-diritem"
                      title={'进入 ' + ent.name}
                      onClick={() => loadRemote(ent.path)}
                    >
                      <Folder size={14} />
                      <span>{ent.name}</span>
                    </button>
                  ))
                )}
              </div>
            </div>
            <footer className="evsync-foot">
              <span className="evsync-grow evsync-ellipsis evsync-hint" title={picker.path}>
                {picker.path}
              </span>
              <button type="button" className="evsync-btn" title="取消选择远程目录" onClick={() => setPicker(null)}>
                取消
              </button>
              <button
                type="button"
                className="evsync-btn evsync-primary"
                title="将当前远程目录设为配置的远程根目录"
                disabled={picker.loading || !picker.path}
                onClick={() => {
                  setForm((prev) => ({ ...prev, folder: picker.path }))
                  setPicker(null)
                }}
              >
                <Check size={13} /> 选择当前目录
              </button>
            </footer>
          </section>
        </div>
      )}
    </>
  )
}
