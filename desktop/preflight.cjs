'use strict'

// A. 环境预检与能力记录（纯只读领域层，桌面与 CLI 共用）。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { activeRules, continuityState, canonicalJson, stableHash } = require('./continuity.mjs')

const PREFLIGHT_STATUS = { pass: '通过', warn: '警告', block: '阻塞', unknown: '未知' }
const SHA256 = /^[a-f0-9]{64}$/i
const DEFAULT_TTL_MS = 5 * 60 * 1000

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')

function timeMs(value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function iso(ms) {
  return new Date(ms).toISOString()
}

function resolveNow(context) {
  if (typeof context.now === 'function') {
    const value = context.now()
    return timeMs(value, Date.now())
  }
  return timeMs(context.now, Date.now())
}

function findCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return ''
  const name = command.trim()
  if (path.isAbsolute(name) || name.includes('/') || name.includes('\\')) {
    try {
      return fs.statSync(name).isFile() ? name : ''
    } catch {
      return ''
    }
  }
  const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean)
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : ['']
  const names = path.extname(name) && process.platform === 'win32' ? [name] : [name, ...exts.map((ext) => name + ext)]
  for (const dir of dirs) {
    for (const candidate of names) {
      const full = path.resolve(dir, candidate)
      try {
        if (fs.statSync(full).isFile()) return full
      } catch {
        // Not in this directory.
      }
    }
  }
  return ''
}

function versionAtLeast(actual, required) {
  if (typeof actual !== 'string' || typeof required !== 'string') return null
  const parse = (value) => (value.match(/\d+/g) || []).slice(0, 4).map(Number)
  const a = parse(actual)
  const b = parse(required)
  if (!a.length || !b.length) return null
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0
    const y = b[i] || 0
    if (x !== y) return x > y
  }
  return true
}

function makeCheck(name, status, evidence, suggestion, checkedAt, expiresAt) {
  if (!Object.hasOwn(PREFLIGHT_STATUS, status)) throw Error('预检状态无效')
  return {
    name,
    status,
    statusLabel: PREFLIGHT_STATUS[status],
    evidence: evidence || '',
    checkedAt: iso(checkedAt),
    expiresAt: iso(expiresAt),
    suggestion: suggestion || '',
  }
}

// 只保留最小字段；不读取、不记录完整环境变量或凭据。
function normalizeCapabilities(list, now, ttlMs, defaultExpiry) {
  if (list === undefined) return []
  if (!Array.isArray(list)) throw Error('能力记录必须是数组')
  return list.map((item, index) => {
    if (!item || typeof item !== 'object') throw Error('能力记录格式无效')
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 100) : 'capability-' + (index + 1)
    const observable = (value) => (typeof value === 'boolean' ? value : null)
    const executableVisible = observable(item.executableVisible)
    const credentialUsable = observable(item.credentialUsable)
    const toolSupported = observable(item.toolSupported)
    const authorized = observable(item.authorized)
    const observedAt = timeMs(item.observedAt, now)
    const expiresAt = item.expiresAt !== undefined ? timeMs(item.expiresAt, observedAt + ttlMs) : Math.max(defaultExpiry, observedAt + ttlMs)
    const lastSuccessAt = item.lastSuccessAt ? iso(timeMs(item.lastSuccessAt, 0)) : null
    const stale = expiresAt < now
    let status = 'pass'
    let reason = ''
    if (executableVisible === false) { status = 'block'; reason = '可执行文件不可见' }
    else if (credentialUsable === false) { status = 'block'; reason = '凭据不可用' }
    else if (toolSupported === false) { status = 'block'; reason = '工具不支持所需能力' }
    else if (authorized === false) { status = 'block'; reason = '用户未授权' }
    else if (stale) { status = 'unknown'; reason = '观测已过期' }
    else if ([executableVisible, credentialUsable, toolSupported, authorized].some((value) => value === null)) {
      status = 'unknown'
      reason = '部分能力未观测；安装成功不能推断登录、额度或授权'
    } else if (!lastSuccessAt) {
      status = 'warn'
      reason = '尚无最近成功请求记录'
    } else if (lastSuccessAt === iso(0)) {
      status = 'unknown'
      reason = '最近成功请求时间无效'
    }
    return {
      name,
      status,
      statusLabel: PREFLIGHT_STATUS[status],
      executableVisible,
      credentialUsable,
      toolSupported,
      authorized,
      lastSuccessAt,
      observedAt: iso(observedAt),
      expiresAt: iso(expiresAt),
      evidence: reason || '可执行、凭据、工具与授权均已记录',
      suggestion: status === 'pass' ? '' : (status === 'unknown' && stale ? '重新检测该能力后再执行' : '在对应服务中手动核对并完成后重试'),
    }
  })
}

function preflight(project, context = {}) {
  if (!project || typeof project !== 'object') throw Error('项目无效')
  if (!context || typeof context !== 'object') context = {}
  const now = resolveNow(context)
  const ttlMs = Number.isFinite(context.ttlMs) && context.ttlMs > 0 ? context.ttlMs : DEFAULT_TTL_MS
  const remoteTtlMs = Number.isFinite(context.remoteTtlMs) && context.remoteTtlMs > 0 ? context.remoteTtlMs : ttlMs
  const expiresAt = now + ttlMs
  const checks = []
  const add = (name, status, evidence, suggestion, customExpiry) =>
    checks.push(makeCheck(name, status, evidence, suggestion, now, customExpiry || expiresAt))

  const studies = Array.isArray(project.studies) ? project.studies : []
  const tasks = Array.isArray(project.tasks) ? project.tasks : []
  let study = context.study && typeof context.study === 'object'
    ? context.study
    : (context.studyId ? studies.find((item) => item && item.id === context.studyId) : null)
  if (!study && !context.studyId && context.taskId) {
    const candidates = studies.filter((item) => item && item.taskId === context.taskId)
    if (candidates.length === 1) study = candidates[0]
  }
  const studyId = study?.id || (typeof context.studyId === 'string' ? context.studyId : '')
  const taskId = typeof context.taskId === 'string' && context.taskId
    ? context.taskId
    : (study?.taskId || '')
  const task = tasks.find((item) => item && item.id === taskId) || null
  const jobs = Array.isArray(context.jobs) ? context.jobs : []

  // 1. 目标绑定。
  if (!task) {
    add('target', 'block', '找不到绑定的实验任务', '请选择项目内已有的任务')
  } else if (!study && studyId) {
    add('target', 'block', '找不到指定的实验方案', '请重新选择实验方案')
  } else if (study && study.taskId !== task.id) {
    add('target', 'block', '实验方案与实验任务不匹配', '请在原任务下选择方案')
  } else {
    add('target', 'pass', '已绑定项目、任务' + (study ? '与方案' : ''), '')
  }

  // 2. 记忆规则。
  const ruleList = study || task ? activeRules(project, taskId, 'resume') : []
  const blockRules = ruleList.filter((rule) => rule.kind === 'block')
  if (blockRules.length) {
    add('rules', 'block', '有 ' + blockRules.length + ' 条阻断续跑规则', '先到「记忆与续接」核对并解除限制')
  } else {
    add('rules', 'pass', '未发现阻断续跑规则', '')
  }

  // 3. 用户授权（确认前为警告，显式拒绝为阻塞）。
  const authorized = context.authorized ?? context.permission
  if (authorized === false) add('permission', 'block', '用户未授权本次执行', '请由用户明确确认执行范围')
  else if (authorized === true) add('permission', 'pass', '用户已授权本次执行范围', '')
  else add('permission', 'warn', '尚未确认本次执行授权', '提交前由用户确认具体计划')

  const remoteTask = Boolean(task && task.remote)
  const scriptInfo = study?.binding && typeof study.binding === 'object' ? study.binding : null
  const scriptOverride = typeof context.scriptPath === 'string' ? context.scriptPath : ''
  const scriptPath = scriptOverride || (scriptInfo?.script || '')

  // 4. 本地工作目录、路径与写权限。
  if (task && !remoteTask) {
    const taskPath = typeof task.path === 'string' ? task.path : ''
    if (!taskPath) add('task-path', 'block', '任务未设置本地工作目录', '请为任务选择本地目录')
    else {
      const expected = context.expectedTaskPath
      if (expected !== undefined && path.resolve(expected) !== path.resolve(taskPath)) {
        add('task-path', 'block', '任务工作目录与确认时不一致', '请核对任务目录变化后重新预检')
      } else {
        let stat = null
        try { stat = fs.statSync(taskPath) } catch { stat = null }
        if (!stat) add('task-path', 'block', '本地工作目录不存在', '请检查目录是否被移动或删除')
        else if (!stat.isDirectory()) add('task-path', 'block', '任务工作目录不是目录', '请重新选择目录')
        else {
          let writable = true
          try { fs.accessSync(taskPath, fs.constants.W_OK) } catch { writable = false }
          if (!writable) add('task-path', 'block', '本地工作目录不可写', '请调整目录权限或选择可写目录')
          else add('task-path', 'pass', '本地工作目录存在且可写', '')
        }
      }
    }
  }

  // 5. 脚本存在与指纹（本地读取，版本漂移阻断）。
  let scriptActual = ''
  if (remoteTask) {
    // 远端脚本版本由受信任远端观测核对，见 remote-script。
  } else if (!scriptPath) {
    add('script', 'block', '方案未绑定可执行脚本', '请先为方案绑定本地 Python 脚本')
  } else {
    const expectedPath = context.expectedScriptPath
    if (expectedPath !== undefined && path.resolve(expectedPath) !== path.resolve(scriptPath)) {
      add('script', 'block', '脚本路径与确认时不一致', '请核对脚本路径变化后重新规划')
    }
    if (typeof scriptPath !== 'string' || !path.isAbsolute(scriptPath)) {
      add('script', 'block', '脚本路径必须为本地绝对路径', '请通过脚本选择器绑定绝对路径')
    } else {
      let bytes = null
      try { bytes = fs.readFileSync(scriptPath) } catch { bytes = null }
      if (!bytes) add('script', 'block', '脚本文件不存在或不可读', '请确认脚本仍在原位置')
      else {
        scriptActual = sha256(bytes)
        const expectedVersion = scriptInfo?.version
        if (!expectedVersion || !SHA256.test(expectedVersion)) {
          add('script', 'block', '方案脚本版本无效', '请重新绑定脚本')
        } else if (scriptActual !== expectedVersion) {
          add('script', 'block', '脚本指纹与方案绑定版本不一致（版本漂移）', '请新建可区分的方案并重新绑定当前脚本')
        } else if (context.observedScriptVersion && context.observedScriptVersion !== scriptActual) {
          add('script', 'block', '最新观测脚本版本与方案不一致', '请重新核对方案与脚本')
        } else {
          add('script', 'pass', '脚本存在且指纹与方案绑定版本匹配', '')
        }
      }
    }
  }

  // 6. 本地解释器与依赖；远端只依据授权观测。
  let interpreter = null
  if (!remoteTask) {
    const command = context.interpreter && typeof context.interpreter === 'object'
      ? context.interpreter.command
      : (typeof context.interpreter === 'string' && context.interpreter.trim() ? context.interpreter : 'python')
    let found = ''
    let version = ''
    try {
      if (typeof context.probes?.interpreter === 'function') {
        const probed = context.probes.interpreter(command) || {}
        found = probed.visible === false ? '' : (probed.path || (probed.visible ? command : ''))
        version = typeof probed.version === 'string' ? probed.version : ''
      } else if (context.probes?.interpreter === false) {
        found = ''
      } else {
        found = findCommand(command)
      }
    } catch {
      found = ''
    }
    if (!found) add('interpreter', 'block', '未找到 Python 解释器：' + String(command).slice(0, 60), '请安装或配置可用的 Python 解释器')
    else {
      interpreter = { command: path.basename(found), path: found, version: version || null }
      add('interpreter', 'pass', '解释器可见' + (version ? '，版本 ' + version : ''), '')
    }
    const deps = Array.isArray(context.dependencies) ? context.dependencies : []
    if (!deps.length) add('dependencies', 'pass', '未声明额外 Python 依赖', '')
    else {
      const missing = []
      const drifted = []
      let unknown = 0
      for (const dep of deps) {
        const name = typeof dep === 'string' ? dep : dep?.name
        if (!name) continue
        let available
        let actual
        try {
          if (typeof context.probes?.dependency === 'function') {
            const probed = context.probes.dependency(name)
            if (probed && typeof probed === 'object') { available = probed.available ?? probed.version !== undefined; actual = probed.version }
            else if (typeof probed === 'string') { available = true; actual = probed }
            else available = probed === true
          } else if (typeof dep === 'object' && dep.available !== undefined) available = dep.available === true
          else available = undefined
        } catch { available = undefined }
        if (available === undefined) unknown++
        else if (!available) missing.push(name)
        else {
          actual = actual || dep?.version
          const min = dep?.minVersion
          if (min) {
            const ok = versionAtLeast(actual, min)
            if (ok === false) drifted.push(name)
            else if (ok === null) unknown++
          }
        }
      }
      if (missing.length) add('dependencies', 'block', '缺少依赖：' + missing.join('、'), '请手动在环境中安装依赖后重试')
      else if (drifted.length) add('dependencies', 'block', '依赖版本低于要求：' + drifted.join('、'), '请调整依赖版本后重试')
      else if (unknown) add('dependencies', 'unknown', '部分依赖无法确认', '运行依赖检查后重新预检')
      else add('dependencies', 'pass', '所需依赖均可用', '')
    }
  }

  // 7. 数据路径（存在且可读；缺失不补零）。
  const dataPaths = Array.isArray(context.dataPaths) ? context.dataPaths : []
  if (!dataPaths.length) add('data', 'pass', '未声明额外数据路径', '')
  else {
    const missing = []
    const unreadable = []
    for (const entry of dataPaths) {
      const target = typeof entry === 'string' ? entry : entry?.path
      if (!target || typeof target !== 'string') continue
      let stat = null
      try { stat = fs.statSync(target) } catch { stat = null }
      if (!stat) missing.push(typeof entry === 'string' ? path.basename(target) : (entry.label || path.basename(target)))
      else {
        try { fs.accessSync(target, fs.constants.R_OK) } catch { unreadable.push(path.basename(target)) }
      }
    }
    if (missing.length) add('data', 'block', '数据路径缺失：' + missing.join('、'), '请检查数据目录，缺失数据不会以零值补齐')
    else if (unreadable.length) add('data', 'block', '数据路径不可读：' + unreadable.join('、'), '请调整数据文件读取权限')
    else add('data', 'pass', '数据路径存在且可读', '')
  }

  // 8. 输出位置与冲突。
  if (typeof context.outputDir === 'string' && context.outputDir) {
    let stat = null
    try { stat = fs.statSync(context.outputDir) } catch { stat = null }
    if (stat && !stat.isDirectory()) add('output', 'block', '输出路径已被文件占用', '请选择新的输出目录')
    else {
      let probe = context.outputDir
      if (!stat) probe = path.dirname(context.outputDir)
      while (probe && !fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe)
      let writable = true
      try { fs.accessSync(probe, fs.constants.W_OK) } catch { writable = false }
      if (!writable) add('output', 'block', '输出目录不可写', '请选择可写输出目录或调整权限')
      else add('output', 'pass', '输出目录可用', '')
    }
  } else add('output', 'pass', '使用隔离尝试目录，未指定共享输出目录', '')
  const reserved = Array.isArray(context.reservedOutputs) ? context.reservedOutputs : []
  const conflicts = reserved.filter((item) => {
    const target = typeof item === 'string' ? item : item?.path
    if (!target) return false
    if (context.probes?.outputExists && context.probes.outputExists(target)) return true
    try { return fs.existsSync(target) } catch { return false }
  }).map((item) => (typeof item === 'string' ? item : (item.label || path.basename(item.path))))
  if (conflicts.length) add('output-conflict', 'block', '输出冲突：' + conflicts.join('、'), '请更换输出路径或归档已有产物')

  // 9. 磁盘空间。
  {
    let free = null
    let unknown = false
    try {
      if (typeof context.probes?.disk === 'function') {
        const probed = context.probes.disk(context.outputDir || task?.path || process.cwd())
        if (probed && typeof probed === 'object') {
          if (probed.available === false) unknown = true
          else free = Number.isFinite(probed.freeBytes) ? probed.freeBytes : null
        } else if (Number.isFinite(probed)) free = probed
      } else if (typeof context.probes?.disk === false) unknown = true
      else {
        const stat = fs.statfsSync(context.outputDir && fs.existsSync(context.outputDir) ? context.outputDir : (task?.path && fs.existsSync(task.path) ? task.path : process.cwd()))
        free = Number(stat.bavail) * Number(stat.bsize)
      }
    } catch { unknown = true }
    const required = Number.isFinite(context.requiredBytes) && context.requiredBytes > 0 ? context.requiredBytes : 0
    if (unknown || free === null || !Number.isFinite(free)) add('disk', 'unknown', '无法读取可用磁盘空间', '请手工确认磁盘余量后重新预检')
    else if (free < required) add('disk', 'block', '磁盘余量不足', '请清理或更换输出目录后重试')
    else add('disk', 'pass', '磁盘余量 ' + Math.floor(free / (1024 * 1024)) + ' MB', '')
  }

  // 10. 队列、运行锁与重复锁（只读，不清理未知锁）。
  const projectJobs = Array.isArray(context.jobs) ? jobs : []
  const pendingCount = projectJobs.filter((job) => job.status === 'pending').length
  const runningCount = projectJobs.filter((job) => job.status === 'running').length
  add('queue', 'pass', '队列等待 ' + pendingCount + ' 项 · 运行中 ' + runningCount + ' 项', '')
  const lockPaths = Array.isArray(context.lockPaths) ? context.lockPaths : []
  const foundLocks = lockPaths.filter((item) => {
    const target = typeof item === 'string' ? item : item?.path
    if (!target) return false
    if (context.probes?.lockExists && context.probes.lockExists(target)) return true
    try { return fs.existsSync(target) } catch { return false }
  })
  const runningByKey = new Map()
  for (const job of projectJobs) {
    if (job.status !== 'running' || !job.dataset || !job.method || job.seed === undefined) continue
    if (taskId && job.taskId && job.taskId !== taskId) continue
    const runKey = JSON.stringify([job.taskId || '', job.dataset, job.method, String(job.seed)])
    runningByKey.set(runKey, (runningByKey.get(runKey) || 0) + 1)
  }
  const duplicateLocks = [...runningByKey.values()].filter((count) => count > 1).length
  if (foundLocks.length) {
    add('locks', 'block', '发现运行锁文件（不自动清理）：' + foundLocks.map((item) => (typeof item === 'string' ? path.basename(item) : (item.label || path.basename(item.path)))).join('、'), '请确认锁归属进程后手动处理')
  } else if (duplicateLocks) {
    add('locks', 'block', '同一运行项存在重复运行锁', '请检查重复作业并只保留明确归属的进程')
  } else add('locks', 'pass', '未发现重复运行锁', '')

  // 11. GPU：仅 GPU 任务检查；CPU 任务不查询设备。
  const gpuRequired = Boolean(
    context.gpuRequired === true || (task && (task.gpu === true || task.requiresGpu === true)) ||
    context.device !== undefined || (Array.isArray(context.devices) && context.devices.length > 0),
  )
  if (!gpuRequired) {
    add('gpu', 'pass', 'CPU 任务，无需 GPU', '')
  } else {
    let observation = context.gpu && typeof context.gpu === 'object' ? context.gpu : null
    if (typeof context.probes?.gpu === 'function') {
      try {
        const probed = context.probes.gpu()
        if (probed && typeof probed === 'object') observation = probed
      } catch { observation = { available: false, checkedAt: iso(now) } }
    }
    const observedAt = observation ? timeMs(observation.checkedAt, 0) : 0
    const stale = !observation || !observedAt || now - observedAt > ttlMs
    if (!observation || observation.available === undefined && !Array.isArray(observation.devices)) {
      add('gpu', 'unknown', '尚未观测 GPU 设备，不能推断可用', '在目标主机上手工核对设备、显存和占用')
    } else if (observation.available === false) {
      add('gpu', 'block', 'GPU 任务但未发现可用设备', '请在 GPU 主机上运行，或把任务改为 CPU 任务')
    } else if (stale) {
      add('gpu', 'unknown', 'GPU 观测已过期', '重新检查设备、显存和占用')
    } else {
      const devices = Array.isArray(observation.devices) ? observation.devices : []
      if (!devices.length) add('gpu', 'block', '未发现 GPU 设备', '请核对驱动与设备可见性')
      else {
        const requestedDevice = context.device !== undefined ? String(context.device) : null
        const candidates = requestedDevice !== null ? devices.filter((item) => String(item.index ?? item.id) === requestedDevice) : devices
        const requiredMb = Number.isFinite(context.requiredVramMb) ? context.requiredVramMb : 0
        if (!candidates.length) add('gpu', 'block', '指定的 GPU 设备不可见', '请选择可见设备或重新核对设备编号')
        else {
          const freeOk = candidates.some((item) => {
            const freeMb = Number.isFinite(item.freeMemoryMb) ? item.freeMemoryMb
              : (Number.isFinite(item.totalMemoryMb) && Number.isFinite(item.usedMemoryMb) ? item.totalMemoryMb - item.usedMemoryMb : null)
            return freeMb === null ? false : freeMb >= requiredMb
          })
          const occupied = candidates.some((item) => item.occupied === true || (Array.isArray(item.processes) && item.processes.length > 0))
          const unknownMemory = candidates.every((item) => !Number.isFinite(item.freeMemoryMb) && !(Number.isFinite(item.totalMemoryMb) && Number.isFinite(item.usedMemoryMb)))
          if (unknownMemory && requiredMb > 0) add('gpu', 'unknown', '未观测到可用显存', '手工核对显存占用后重试')
          else if (!freeOk && requiredMb > 0) add('gpu', 'block', 'GPU 可用显存不足', '等待显存释放或降低需求；不自动终止占用进程')
          else if (occupied) add('gpu', 'warn', 'GPU 存在占用进程（不自动终止）', '确认占用进程归属或等待其结束；不自动终止进程')
          else add('gpu', 'pass', 'GPU 设备可用且满足显存需求', '')
        }
      }
    }
  }

  // 12. 远端：仅使用用户已授权的连接与可信观测；未连接/过期明确未知。
  if (remoteTask) {
    const observations = context.remote && typeof context.remote === 'object' ? context.remote : null
    const obs = observations && (observations[task.id] || (observations.connected !== undefined || observations.observedAt !== undefined ? observations : null))
    const remoteExpiry = now + remoteTtlMs
    const addR = (name, status, evidence, suggestion) => add('remote-' + name, status, evidence, suggestion, remoteExpiry)
    if (!obs) {
      addR('connection', 'unknown', '未连接远端或缺少观测', '取得用户授权的连接观测后再执行')
      addR('host', 'unknown', '未观测远端主机身份', '核对主机指纹后再继续')
      addR('directory', 'unknown', '远端目录未知', '先连接并核对远端目录')
      addR('runtime', 'unknown', '远端运行环境未知', '核对远端解释器与依赖')
      addR('script', 'unknown', '远端脚本版本未知', '核对远端脚本指纹')
      addR('process', 'unknown', '远端进程未知，不得当作缺失', '核对远端进程后再规划')
      addR('logs', 'unknown', '远端日志状态未知', '连接后核对日志')
      addR('artifacts', 'unknown', '远端产物状态未知', '连接后核对产物')
    } else {
      const observedAt = timeMs(obs.observedAt, 0)
      const stale = !observedAt || now - observedAt > remoteTtlMs
      if (obs.authorized !== true || obs.trusted === false) {
        addR('connection', 'block', '远端连接未获用户授权或主机不可信', '仅使用用户已授权的可信连接；不自动新建连接')
      } else if (obs.connected === false) {
        addR('connection', 'unknown', '远端未连接', '恢复已授权连接后重试')
      } else if (stale) {
        addR('connection', 'unknown', '远端观测已过期', '重新观测远端状态后再执行')
      } else addR('connection', 'pass', '已连接用户授权的可信主机', '')
      const expectedFp = context.trustedHostFingerprint || task.hostFingerprint || ''
      if (stale || obs.connected === false) addR('host', 'unknown', '未取得新鲜的远端主机身份', '连接后核对主机指纹')
      else if (!obs.hostFingerprint) addR('host', 'unknown', '缺少远端主机指纹观测', '核对并记录主机指纹')
      else if (expectedFp && obs.hostFingerprint !== expectedFp) addR('host', 'block', '远端主机指纹与信任记录不一致', '停止操作并核对主机身份')
      else addR('host', 'pass', '远端主机身份与信任记录一致', '')
      if (stale || obs.connected === false) addR('directory', 'unknown', '远端目录未观测', '连接后核对远端目录')
      else if (task.path && obs.directory && path.posix.resolve(String(obs.directory)) !== path.posix.resolve(String(task.path))) {
        addR('directory', 'block', '远端目录与任务绑定不一致', '核对路径变化后重新规划')
      } else if (obs.directoryExists === false) addR('directory', 'block', '远端目录不存在', '检查远端目录或挂载')
      else addR('directory', 'pass', '远端目录与任务一致', '')
      if (stale || obs.connected === false) addR('runtime', 'unknown', '远端运行环境未观测', '连接后核对解释器与依赖')
      else if (obs.runtimeAvailable === false || obs.interpreter === null) addR('runtime', 'block', '远端运行环境不可用', '请手动检查远端解释器；不自动安装软件')
      else if (obs.dependenciesMissing?.length) addR('runtime', 'block', '远端缺少依赖：' + obs.dependenciesMissing.join('、'), '请手动安装依赖；预检不自动安装')
      else addR('runtime', 'pass', '远端运行环境可用', '')
      if (stale || obs.connected === false) addR('script', 'unknown', '远端脚本版本未观测', '连接后核对远端脚本指纹')
      else if (!scriptInfo?.version) addR('script', 'block', '方案未绑定脚本版本', '先绑定脚本并核对')
      else if (!obs.scriptVersion) addR('script', 'unknown', '远端脚本指纹未知', '核对远端脚本后重试')
      else if (obs.scriptVersion !== scriptInfo.version) addR('script', 'block', '远端脚本版本与方案不一致', '核对远端脚本后重新规划')
      else addR('script', 'pass', '远端脚本指纹与方案版本一致', '')
      if (stale || obs.connected === false) addR('process', 'unknown', '远端进程状态未知', '连接后核对进程')
      else if (obs.processesKnown === false || obs.processes === undefined) addR('process', 'unknown', '远端进程未知，不得当作缺失', '核对远端运行进程后再规划')
      else if (obs.duplicateLock === true) addR('process', 'block', '远端存在重复锁或重复进程', '人工核对归属进程；不自动清理未知锁')
      else if (Array.isArray(obs.processes) && obs.processes.some((item) => item?.owned === true)) addR('process', 'warn', '远端存在已归属运行中的进程', '等待或停止明确归属的作业')
      else addR('process', 'pass', '远端进程状态已核对', '')
      if (stale || obs.connected === false) addR('logs', 'unknown', '远端日志未观测', '连接后核对日志')
      else if (obs.logsAvailable === false) addR('logs', 'warn', '远端日志暂不可用', '检查日志路径或权限')
      else addR('logs', 'pass', '远端日志可核对', '')
      if (stale || obs.connected === false) addR('artifacts', 'unknown', '远端产物未观测', '连接后核对产物')
      else if (obs.artifactConflict === true) addR('artifacts', 'block', '远端存在输出冲突', '更换输出目录或归档旧产物')
      else if (obs.artifactsMissing?.length) addR('artifacts', 'warn', '缺少预期产物：' + obs.artifactsMissing.join('、'), '核对产物是否已生成')
      else addR('artifacts', 'pass', '远端产物状态已核对', '')
    }
  }

  // 13. 能力记录：可执行、凭据、工具、授权、最近成功与过期分别记录。
  const capabilities = normalizeCapabilities(context.capabilities, now, ttlMs, expiresAt)

  const envSummary = {
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    remote: remoteTask,
    gpuRequired,
    interpreter: interpreter ? { command: interpreter.command, version: interpreter.version } : null,
    script: scriptPath ? { path: scriptPath, version: scriptActual || null } : null,
  }

  const counts = { pass: 0, warn: 0, block: 0, unknown: 0 }
  for (const item of checks) counts[item.status]++
  const status = counts.block ? 'block' : (counts.unknown ? 'unknown' : (counts.warn ? 'warn' : 'pass'))
  const relevant = {
    // 只把稳定的状态与能力纳入摘要；磁盘余量、队列计数等易变文本不参与，
    // 否则重复确认或短期波动会让同一计划的签名漂移。
    checks: checks.map((item) => ({ name: item.name, status: item.status })),
    capabilities: capabilities.map((item) => ({
      name: item.name, status: item.status, executableVisible: item.executableVisible,
      credentialUsable: item.credentialUsable, toolSupported: item.toolSupported, authorized: item.authorized,
      lastSuccessAt: item.lastSuccessAt,
    })),
    envSummary,
    rules: continuityState(project).rules.map((rule) => [rule.id, rule.action, rule.kind, rule.taskId]),
  }
  const signature = stableHash(canonicalJson(relevant))
  return {
    schema: 1,
    status,
    statusLabel: PREFLIGHT_STATUS[status],
    ok: status === 'pass' || status === 'warn',
    checkedAt: iso(now),
    expiresAt: iso(expiresAt),
    projectId: project.id || '',
    taskId,
    studyId,
    counts,
    checks,
    blockers: checks.filter((item) => item.status === 'block' || item.status === 'unknown').map((item) => item.name),
    capabilities,
    envSummary,
    signature,
  }
}

function preflightDigest(report) {
  if (!report || typeof report !== 'object') return ''
  return report.signature || ''
}

module.exports = { preflight, PREFLIGHT_STATUS, preflightDigest, DEFAULT_TTL_MS }
