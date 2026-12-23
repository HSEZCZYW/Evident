import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import '@xterm/xterm/css/xterm.css'
import {
  Play,
  Square,
  RotateCw,
  Settings,
  Plus,
  X,
  Search,
  History,
  Star,
  Cpu,
  Columns2,
  ZoomIn,
  ZoomOut,
  Trash2,
  Pencil,
  FolderOpen,
  Send,
  Terminal as TerminalIcon,
  ChevronDown,
  ArrowDownToLine,
  ChevronUp,
  RefreshCw,
  Monitor,
  Server,
  ScrollText,
  StopCircle,
} from 'lucide-react'
import { invoke, useApp } from './ui'
import './runner.css'

/* ------------------------------------------------------------------ */
/* 纯函数工具                                                          */
/* ------------------------------------------------------------------ */

const errText = (e) => (e && e.message ? e.message : String(e == null ? '操作失败' : e))
const rand = () =>
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
const clampNum = (v, min, max) => Math.max(min, Math.min(max, Number.isFinite(Number(v)) ? Number(v) : min))
const baseName = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ''
const dirOf = (file, remoteName) => {
  const s = String(file || '')
  if (!s) return ''
  if (remoteName || s.includes('/')) return s.replace(/\/[^/]*$/, '') || '/'
  return s.replace(/[\\/][^\\/]*$/, '')
}
const shortHost = (name) => String(name || '')
const targetText = (remoteName) => (remoteName ? 'SSH · ' + remoteName : '本地')
const targetLong = (remoteName) => (remoteName ? 'SSH · ' + remoteName + '（远端）' : '本地（本机）')
const fmtNum = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : String(Math.round(Number(v))))
const formatTime = (v) => {
  try {
    return new Date(v).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    return ''
  }
}

function fallbackCopy(text) {
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.left = '-9999px'
    ta.style.top = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    return false
  }
}

function copyText(text) {
  if (!text) return
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(() => fallbackCopy(text))
      return
    }
  } catch {}
  fallbackCopy(text)
}

async function readClipboard() {
  try {
    if (navigator.clipboard && navigator.clipboard.readText) return await navigator.clipboard.readText()
    return null
  } catch {
    return null
  }
}

const PLACEHOLDER = /\{([^{}\s]+)\}/g

function placeholderNames(template) {
  const out = []
  for (const m of String(template || '').matchAll(PLACEHOLDER)) if (!out.includes(m[1])) out.push(m[1])
  return out
}

function quotePs(v) {
  return "'" + String(v).replace(/'/g, "''") + "'"
}

function quotePosix(v) {
  return "'" + String(v).replace(/'/g, "'\\''") + "'"
}

function fillTemplate(template, values, remoteName) {
  const q = remoteName ? quotePosix : quotePs
  return String(template || '').replace(PLACEHOLDER, (_, key) => q(values && values[key] !== undefined ? values[key] : ''))
}

function normalizeTailText(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n')
}

/* ------------------------------------------------------------------ */
/* 小组件                                                              */
/* ------------------------------------------------------------------ */

function HostBadge({ remote: remoteName, small }) {
  const name = remoteName || ''
  const cls = 'evr-badge ' + (small ? 'evr-badge-small ' : '') + (name ? 'evr-badge-remote' : 'evr-badge-local')
  return name ? (
    <span className={cls} title={'SSH 目标主机：' + name}>
      <Server size={small ? 10 : 11} />
      <span className="evr-ellipsis">{name}</span>
    </span>
  ) : (
    <span className={cls} title="本地目标主机：本机">
      <Monitor size={small ? 10 : 11} />
      <span>本地</span>
    </span>
  )
}

function Modal({ title, onCancel, children, footer, wide }) {
  const boxRef = useRef(null)
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        if (onCancel) onCancel()
      }
    }
    window.addEventListener('keydown', onKey, true)
    const t = setTimeout(() => {
      try {
        const el = boxRef.current
        if (el) {
          const first = el.querySelector('input:not([type=checkbox]),select,textarea')
          if (first) first.focus()
          else el.querySelector('button')?.focus()
        }
      } catch {}
    }, 30)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      clearTimeout(t)
    }
  }, [])
  const content = (
    <div
      className="evr-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && onCancel) onCancel()
      }}
    >
      <section className={'evr-modal' + (wide ? ' evr-modal-wide' : '')} role="dialog" aria-modal="true" ref={boxRef}>
        <header className="evr-modalhead">
          <h2>{title}</h2>
          <button className="evr-iconbtn" title="关闭" onClick={onCancel}>
            <X size={16} />
          </button>
        </header>
        <div className="evr-modalbody">{children}</div>
        {footer ? <footer className="evr-modalfoot">{footer}</footer> : null}
      </section>
    </div>
  )
  return typeof document !== 'undefined' ? createPortal(content, document.body) : content
}

function ConfirmDialog({ title, message, detail, confirmLabel = '确定', danger, onCancel, onConfirm }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  async function go() {
    setBusy(true)
    setErr('')
    try {
      await onConfirm()
    } catch (e) {
      if (aliveRef.current) {
        setErr(errText(e))
        setBusy(false)
      }
    }
  }
  return (
    <Modal
      title={title || '请确认'}
      onCancel={onCancel}
      footer={
        <>
          <button className="evr-btn" title="取消" onClick={onCancel}>
            取消
          </button>
          <button
            className={'evr-btn ' + (danger ? 'evr-btn-danger-solid' : 'evr-primary')}
            disabled={busy}
            title={confirmLabel}
            onClick={go}
          >
            {busy ? '处理中…' : confirmLabel}
          </button>
        </>
      }
    >
      <div className="evr-form">
        <div className="evr-confirmtext">{message}</div>
        {detail ? <pre className="evr-pre">{detail}</pre> : null}
        {err ? <div className="evr-formerr">{err}</div> : null}
      </div>
    </Modal>
  )
}

/* ------------------------------------------------------------------ */
/* 运行配置弹窗                                                        */
/* ------------------------------------------------------------------ */

function ConfigDialog({ id, initial, connectedRemote, localRoot, folder, onCancel, onSave }) {
  const [form, setForm] = useState(initial)
  const [detected, setDetected] = useState({ loading: false, list: [], error: '' })
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState('')
  const [picking, setPicking] = useState('')
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  const targets = useMemo(() => {
    const names = []
    if (connectedRemote) names.push(connectedRemote)
    if (initial.remote && !names.includes(initial.remote)) names.push(initial.remote)
    const arr = [['', '本地（本机）']]
    for (const n of names) arr.push([n, 'SSH · ' + n])
    return arr
  }, [connectedRemote, initial.remote])
  const set = (k, v) => {
    setForm((f) => ({ ...f, [k]: v }))
    if (err) setErr('')
  }
  async function detect(remoteName, autoFill) {
    setDetected({ loading: true, list: [], error: '' })
    try {
      const res = await invoke('runner', {
        id,
        op: 'interpreters',
        remote: remoteName || '',
        folder: folder || '',
        local: localRoot || '',
      })
      if (!aliveRef.current) return
      const list = Array.isArray(res && res.interpreters) ? res.interpreters : []
      setDetected({ loading: false, list, error: '' })
      if (autoFill) {
        setForm((f) => (f.interpreter || !list.length ? f : { ...f, interpreter: list[0].path }))
      }
    } catch (e) {
      if (aliveRef.current) setDetected({ loading: false, list: [], error: errText(e) })
    }
  }
  useEffect(() => {
    detect(initial.remote || '', true)
  }, [])
  async function pick(kind, field) {
    if (form.remote) {
      setErr('远程路径请直接填写（远端无法使用本机文件选择器）')
      return
    }
    setPicking(field)
    try {
      const picked = await invoke('runner', {
        id,
        op: 'pick',
        kind,
        title: kind === 'dir' ? '选择工作目录' : '选择 Python 脚本',
      })
      if (picked) {
        setForm((f) => {
          const next = { ...f, [field]: picked }
          if (field === 'script') {
            const dir = dirOf(picked, '')
            if (!f.cwd && dir) next.cwd = dir
            if (!f.name) next.name = baseName(picked).replace(/\.py$/i, '')
          }
          return next
        })
        if (err) setErr('')
      }
    } catch (e) {
      setErr(errText(e))
    } finally {
      if (aliveRef.current) setPicking('')
    }
  }
  function validate() {
    const script = form.script.trim()
    if (!script) return '请填写脚本位置'
    if (/[\0\r\n]/.test(script)) return '脚本路径不能包含换行或控制字符'
    if (/[\0\r\n]/.test(form.cwd.trim())) return '工作目录不能包含换行或控制字符'
    if (/[\0\r\n]/.test(form.interpreter.trim())) return '解释器路径不能包含换行或控制字符'
    if (form.args && /[\0\r\n]/.test(form.args)) return '参数不能包含换行或控制字符'
    const gpu = form.gpu.trim()
    if (gpu && !/^\d+(,\d+)*$/.test(gpu)) return 'GPU 选择格式应为 0 或 0,1 等编号列表'
    for (const raw of String(form.env || '').split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      if (!/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) return '环境变量格式应为 KEY=VALUE（每行一个）：' + line.slice(0, 30)
    }
    return ''
  }
  async function submit(alsoRun) {
    const problem = validate()
    if (problem) {
      setErr(problem)
      return
    }
    setBusy(alsoRun ? 'run' : 'save')
    setErr('')
    const finalForm = {
      ...form,
      name: form.name.trim() || baseName(form.script).replace(/\.py$/i, '') || '运行配置',
      script: form.script.trim(),
      interpreter: form.interpreter.trim(),
      args: form.args || '',
      cwd: form.cwd.trim(),
      gpu: form.gpu.trim(),
      env: form.env || '',
      remote: form.remote || '',
      activate: form.activate !== false,
      openLog: !!form.openLog,
    }
    try {
      await onSave(finalForm, alsoRun)
    } catch (e) {
      if (aliveRef.current) {
        setErr(errText(e))
        setBusy('')
      }
    }
  }
  const remoteWarn = form.remote && form.remote !== (connectedRemote || '')
  return (
    <Modal
      title={form.configId ? '编辑运行配置' : '新建运行配置'}
      onCancel={onCancel}
      wide
      footer={
        <>
          <button className="evr-btn" title="取消并关闭" onClick={onCancel}>
            取消
          </button>
          <button className="evr-btn" disabled={!!busy} title="保存运行配置（不立即运行）" onClick={() => submit(false)}>
            {busy === 'save' ? '保存中…' : '保存'}
          </button>
          <button
            className="evr-btn evr-primary"
            disabled={!!busy}
            title={'保存并立即在 ' + targetText(form.remote) + ' 上运行'}
            onClick={() => submit(true)}
          >
            <Play size={13} />
            <span>{busy === 'run' ? '运行中…' : '保存并运行'}</span>
          </button>
        </>
      }
    >
      <div className="evr-form">
        <div className="evr-frow">
          <label className="evr-field">
            <span>配置名称</span>
            <input value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="例如：训练主脚本" maxLength={80} />
          </label>
          <label className="evr-field">
            <span>目标主机（运行前会再次确认）</span>
            <select
              value={form.remote || ''}
              onChange={(e) => {
                const v = e.target.value
                setForm((f) => ({ ...f, remote: v, interpreter: '' }))
                if (err) setErr('')
                detect(v, true)
              }}
            >
              {targets.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="evr-field">
          <span>脚本位置{form.remote ? '（远端路径）' : '（本机路径）'}</span>
          <div className="evr-inline">
            <input
              value={form.script}
              onChange={(e) => set('script', e.target.value)}
              placeholder={form.remote ? '/home/user/project/train.py（绝对路径或相对工作目录）' : 'C:\\project\\train.py（绝对路径或相对工作目录）'}
              spellCheck={false}
            />
            <button
              className="evr-btn"
              disabled={!!form.remote || picking === 'file'}
              title={form.remote ? '远端路径请直接填写' : '浏览本机 Python 脚本'}
              onClick={() => pick('file', 'script')}
            >
              <FolderOpen size={13} />
              <span>浏览</span>
            </button>
          </div>
        </label>
        <label className="evr-field">
          <span>Python 解释器（留空 = 运行时自动探测 {targetText(form.remote)}）</span>
          <div className="evr-inline">
            <input
              value={form.interpreter}
              onChange={(e) => set('interpreter', e.target.value)}
              placeholder="留空自动探测 Conda / venv / python；也可填写绝对路径或 python 命令名"
              spellCheck={false}
            />
            <button
              className="evr-btn"
              disabled={detected.loading}
              title={'重新探测 ' + targetText(form.remote) + ' 上的 Conda / venv / 系统 Python'}
              onClick={() => detect(form.remote || '', true)}
            >
              <RefreshCw size={13} />
              <span>{detected.loading ? '探测中…' : '自动探测'}</span>
            </button>
          </div>
        </label>
        <div className="evr-detect">
          {detected.loading ? <small className="evr-hint">正在探测解释器…</small> : null}
          {detected.error ? <small className="evr-warn">探测失败：{detected.error}</small> : null}
          {!detected.loading && !detected.error && detected.list.length === 0 ? (
            <small className="evr-hint">未探测到解释器，可手动填写路径；留空时会在运行时再次自动探测。</small>
          ) : null}
          {detected.list.length > 0 ? (
            <div className="evr-interps">
              {detected.list.map((p) => (
                <button
                  key={p.path}
                  className={'evr-chip' + (form.interpreter === p.path ? ' on' : '')}
                  title={p.path + (form.interpreter === p.path ? '（已选择）' : '（点击选择）')}
                  onClick={() => set('interpreter', p.path)}
                >
                  {p.label || p.path}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <div className="evr-frow">
          <label className="evr-field">
            <span>参数（按 shell 规则拆分为独立参数并逐个转义）</span>
            <input
              value={form.args}
              onChange={(e) => set('args', e.target.value)}
              placeholder="例如：--lr 0.001 --epochs 10 --name &quot;run 1&quot;"
              spellCheck={false}
            />
          </label>
          <label className="evr-field">
            <span>GPU 选择（CUDA_VISIBLE_DEVICES，留空不指定）</span>
            <input
              list="evr-gpulist"
              value={form.gpu}
              onChange={(e) => set('gpu', e.target.value)}
              placeholder="不指定，或 0、0,1"
              title="仅填写 GPU 编号列表，将设置 CUDA_VISIBLE_DEVICES"
              spellCheck={false}
            />
            <datalist id="evr-gpulist">
              <option value="0" />
              <option value="1" />
              <option value="0,1" />
              <option value="2" />
            </datalist>
          </label>
        </div>
        <label className="evr-field">
          <span>工作目录（留空 = 项目目录）</span>
          <div className="evr-inline">
            <input
              value={form.cwd}
              onChange={(e) => set('cwd', e.target.value)}
              placeholder={form.remote ? '远端工作目录，如 /home/user/project' : '本机工作目录，默认项目根目录'}
              spellCheck={false}
            />
            <button
              className="evr-btn"
              disabled={!!form.remote || picking === 'dir'}
              title={form.remote ? '远端路径请直接填写' : '浏览本机工作目录'}
              onClick={() => pick('dir', 'cwd')}
            >
              <FolderOpen size={13} />
              <span>浏览</span>
            </button>
          </div>
        </label>
        <label className="evr-field">
          <span>环境变量（KEY=VALUE，每行一个，# 开头为注释）</span>
          <textarea
            rows={2}
            value={form.env}
            onChange={(e) => set('env', e.target.value)}
            placeholder={'OMP_NUM_THREADS=4\nPYTHONHASHSEED=0'}
            spellCheck={false}
          />
        </label>
        <div className="evr-checks">
          <label className="evr-check" title="运行前自动识别解释器所属的 venv / Conda 并在终端中激活环境">
            <input type="checkbox" checked={form.activate !== false} onChange={(e) => set('activate', e.target.checked)} />
            <span>终端激活环境（自动识别 venv / Conda）</span>
          </label>
          <label className="evr-check" title="运行成功启动后额外打开一个实时跟踪日志文件的标签">
            <input type="checkbox" checked={!!form.openLog} onChange={(e) => set('openLog', e.target.checked)} />
            <span>运行后自动打开日志跟踪标签</span>
          </label>
        </div>
        <div className="evr-targetline">
          本次运行目标主机：<HostBadge remote={form.remote || ''} small />
          {remoteWarn ? <span className="evr-warn">该 SSH 当前未连接，运行时会被拒绝而不会回退到本地</span> : null}
        </div>
        {err ? (
          <div className="evr-formerr" role="alert">
            {err}
          </div>
        ) : null}
      </div>
    </Modal>
  )
}

/* ------------------------------------------------------------------ */
/* 收藏命令弹窗                                                        */
/* ------------------------------------------------------------------ */

function FavoriteDialog({ initial, connectedRemote, onCancel, onSave }) {
  const [form, setForm] = useState(initial)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  const targets = useMemo(() => {
    const names = []
    if (connectedRemote) names.push(connectedRemote)
    if (initial.remote && !names.includes(initial.remote)) names.push(initial.remote)
    const arr = [['', '本地（本机）']]
    for (const n of names) arr.push([n, 'SSH · ' + n])
    return arr
  }, [connectedRemote, initial.remote])
  async function submit() {
    const command = String(form.command || '').trim()
    if (!command) {
      setErr('请填写命令')
      return
    }
    if (/[\0\r\n]/.test(command)) {
      setErr('收藏命令请使用单行（多条可用 && 或 ; 连接）')
      return
    }
    setBusy(true)
    setErr('')
    try {
      await onSave({
        ...form,
        command,
        name: String(form.name || '').trim() || command.slice(0, 32),
        remote: form.remote || '',
      })
    } catch (e) {
      if (aliveRef.current) {
        setErr(errText(e))
        setBusy(false)
      }
    }
  }
  const remoteWarn = form.remote && form.remote !== (connectedRemote || '')
  return (
    <Modal
      title={form.favId ? '编辑收藏命令' : '新增收藏命令'}
      onCancel={onCancel}
      footer={
        <>
          <button className="evr-btn" title="取消" onClick={onCancel}>
            取消
          </button>
          <button className="evr-btn evr-primary" disabled={busy} title="保存到项目命令收藏夹" onClick={submit}>
            {busy ? '保存中…' : '保存收藏'}
          </button>
        </>
      }
    >
      <div className="evr-form">
        <div className="evr-frow">
          <label className="evr-field">
            <span>名称</span>
            <input value={form.name || ''} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="例如：启动训练" maxLength={80} />
          </label>
          <label className="evr-field">
            <span>目标主机</span>
            <select value={form.remote || ''} onChange={(e) => setForm({ ...form, remote: e.target.value })}>
              {targets.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="evr-field">
          <span>命令模板</span>
          <textarea
            rows={3}
            spellCheck={false}
            value={form.command || ''}
            onChange={(e) => {
              setForm({ ...form, command: e.target.value })
              if (err) setErr('')
            }}
            placeholder={'例如：python train.py --lr {lr} --data {data_dir}'}
          />
        </label>
        <small className="evr-hint">
          用 {'{参数名}'} 声明占位参数，点击收藏后填写。参数值会按目标终端（PowerShell / POSIX shell）规则自动加引号转义。收藏不会自动运行，需在确认弹窗中点击“发送到终端”。
        </small>
        {remoteWarn ? (
          <div className="evr-warn">SSH 当前未连接：{form.remote}。保存后需连接该主机才能发送（不会回退到本地）。</div>
        ) : null}
        {err ? (
          <div className="evr-formerr" role="alert">
            {err}
          </div>
        ) : null}
      </div>
    </Modal>
  )
}

function FavoriteRunDialog({ favorite, connectedRemote, onCancel, onSend }) {
  const params = useMemo(() => placeholderNames(favorite.command), [favorite.command])
  const [values, setValues] = useState(() => {
    const o = {}
    for (const p of params) o[p] = ''
    return o
  })
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  const remoteName = favorite.remote || ''
  const connected = !remoteName || remoteName === (connectedRemote || '')
  const preview = useMemo(() => {
    try {
      return fillTemplate(favorite.command, values, !!remoteName)
    } catch {
      return favorite.command
    }
  }, [favorite.command, values, remoteName])
  async function submit() {
    for (const p of params) {
      if (/[\0\r\n]/.test(values[p] || '')) {
        setErr('参数“' + p + '”不能包含换行或控制字符')
        return
      }
    }
    if (!connected) {
      setErr('SSH 未连接：' + remoteName + '，已取消（不会回退到本地）')
      return
    }
    setBusy(true)
    setErr('')
    try {
      await onSend(preview)
    } catch (e) {
      if (aliveRef.current) {
        setErr(errText(e))
        setBusy(false)
      }
    }
  }
  return (
    <Modal
      title={'运行收藏命令：' + (favorite.name || '未命名')}
      onCancel={onCancel}
      footer={
        <>
          <button className="evr-btn" title="取消" onClick={onCancel}>
            取消
          </button>
          <button
            className="evr-btn evr-primary"
            disabled={busy || !connected}
            title={connected ? '发送到 ' + targetText(remoteName) + ' 终端并执行' : 'SSH 未连接：' + remoteName}
            onClick={submit}
          >
            <Send size={13} />
            <span>{busy ? '发送中…' : '发送到终端'}</span>
          </button>
        </>
      }
    >
      <div className="evr-form">
        <div className="evr-targetline">
          目标主机：<HostBadge remote={remoteName} small />
          {!connected ? <span className="evr-warn">当前未连接，无法发送（不会回退到本地，请先连接 SSH）</span> : null}
        </div>
        {params.length > 0 ? (
          <div className="evr-params">
            {params.map((p) => (
              <label className="evr-field" key={p}>
                <span>{'{' + p + '}'}</span>
                <input
                  value={values[p] || ''}
                  onChange={(e) => {
                    const v = e.target.value
                    setValues((s) => ({ ...s, [p]: v }))
                    if (err) setErr('')
                  }}
                  placeholder={'填写 ' + p}
                  spellCheck={false}
                />
              </label>
            ))}
          </div>
        ) : null}
        <div className="evr-field">
          <span>将发送的命令（参数已按目标 shell 转义）</span>
          <pre className="evr-pre">{preview}</pre>
        </div>
        <small className="evr-hint">点击“发送到终端”后才会写入 {targetLong(remoteName)} 的终端并执行。</small>
        {err ? (
          <div className="evr-formerr" role="alert">
            {err}
          </div>
        ) : null}
      </div>
    </Modal>
  )
}

function HistoryRunDialog({ entry, connectedRemote, onCancel, onSend }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  const remoteName = entry.remote || ''
  const connected = !remoteName || remoteName === (connectedRemote || '')
  async function go() {
    if (!connected) {
      setErr('SSH 未连接：' + remoteName + '，已取消（不会回退到本地）')
      return
    }
    setBusy(true)
    setErr('')
    try {
      await onSend(entry)
    } catch (e) {
      if (aliveRef.current) {
        setErr(errText(e))
        setBusy(false)
      }
    }
  }
  return (
    <Modal
      title="发送历史命令"
      onCancel={onCancel}
      footer={
        <>
          <button className="evr-btn" title="取消" onClick={onCancel}>
            取消
          </button>
          <button
            className="evr-btn evr-primary"
            disabled={busy || !connected}
            title={connected ? '发送到 ' + targetText(remoteName) + ' 的终端并执行' : 'SSH 未连接：' + remoteName}
            onClick={go}
          >
            <Send size={13} />
            <span>{busy ? '发送中…' : '发送到终端'}</span>
          </button>
        </>
      }
    >
      <div className="evr-form">
        <div className="evr-targetline">
          目标主机：<HostBadge remote={remoteName} small />
          {!connected ? <span className="evr-warn">当前未连接，无法发送（不会回退到本地）</span> : null}
        </div>
        <div className="evr-field">
          <span>命令</span>
          <pre className="evr-pre">{entry.text}</pre>
        </div>
        <small className="evr-hint">点击“发送到终端”后才会写入 {targetLong(remoteName)} 的终端并执行。</small>
        {err ? (
          <div className="evr-formerr" role="alert">
            {err}
          </div>
        ) : null}
      </div>
    </Modal>
  )
}

/* ------------------------------------------------------------------ */
/* 面板                                                                */
/* ------------------------------------------------------------------ */

function RunPanel({ configs, activeConfig, tabs, connectedRemote, onSelect, onRun, onStop, onRerun, onEdit, onNew, onDelete, onTail, onClose }) {
  const list = Array.isArray(configs) ? configs : []
  const cfg = activeConfig
  const runs = tabs.filter((t) => t.kind === 'run')
  const latestOf = (cid) => [...runs].reverse().find((t) => t.configId === cid) || null
  const runningOf = (cid) => [...runs].reverse().find((t) => t.configId === cid && t.status === 'running') || null
  const runningTab = cfg ? runningOf(cfg.configId) : null
  const latestTab = cfg ? latestOf(cfg.configId) : null
  const disconnected = cfg && cfg.remote && cfg.remote !== (connectedRemote || '')
  return (
    <div className="evr-panel evr-runpanel" onMouseDown={(e) => e.stopPropagation()}>
      <div className="evr-panel-head">
        <strong>
          <Play size={13} /> 运行配置
        </strong>
        <HostBadge remote={cfg ? cfg.remote || '' : ''} small />
        <span className="evr-grow" />
        <button className="evr-btn" title="新建运行配置（可保存多组）" onClick={onNew}>
          <Plus size={13} />
          <span>新建</span>
        </button>
        <button className="evr-iconbtn" title="关闭面板" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      <div className="evr-runlist">
        {list.length === 0 ? (
          <div className="evr-hint">
            还没有运行配置。点击“新建”添加 Python 运行配置，可保存多组并持久化；之后可一键运行、停止或重跑。
          </div>
        ) : (
          list.map((c) => {
            const running = runningOf(c.configId)
            const latest = latestOf(c.configId)
            const on = cfg && c.configId === cfg.configId
            return (
              <div
                key={c.configId}
                className={'evr-runrow' + (on ? ' on' : '')}
                title={c.name + ' · ' + targetLong(c.remote) + ' · ' + c.script}
                onClick={() => onSelect(c.configId)}
              >
                <div className="evr-runmain">
                  <div className="evr-runname">
                    <span className="evr-ellipsis">{c.name || '未命名'}</span>
                    <HostBadge remote={c.remote || ''} small />
                    {running ? <span className="evr-dot evr-dot-run" title="运行中" /> : null}
                  </div>
                  <div className="evr-runsub evr-ellipsis">
                    {c.interpreter ? baseName(c.interpreter) : '自动探测'} · {c.script}
                  </div>
                </div>
                <div className="evr-runacts" onClick={(e) => e.stopPropagation()}>
                  {running ? (
                    <button className="evr-iconbtn evr-danger" title={'停止运行（' + targetText(c.remote) + '）'} onClick={() => onStop(running.tabId)}>
                      <Square size={13} />
                    </button>
                  ) : (
                    <button className="evr-iconbtn evr-accent" title={'运行（' + targetText(c.remote) + '）'} onClick={() => onRun(c)}>
                      <Play size={13} />
                    </button>
                  )}
                  {latest && !running ? (
                    <button className="evr-iconbtn" title="重跑" onClick={() => onRerun(c)}>
                      <RotateCw size={13} />
                    </button>
                  ) : null}
                  <button className="evr-iconbtn" title="编辑配置" onClick={() => onEdit(c)}>
                    <Pencil size={13} />
                  </button>
                  {latest && latest.logFile ? (
                    <button className="evr-iconbtn" title="跟踪最近一次运行的日志文件" onClick={() => onTail(latest.logFile)}>
                      <ScrollText size={13} />
                    </button>
                  ) : null}
                  <button className="evr-iconbtn evr-danger" title="删除配置" onClick={() => onDelete(c)}>
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            )
          })
        )}
      </div>
      {cfg ? (
        <div className="evr-runfoot">
          <div className="evr-targetline">
            目标主机：<HostBadge remote={cfg.remote || ''} small />
            {disconnected ? <span className="evr-warn">当前未连接，运行时将被拒绝（不会回退到本地）</span> : null}
          </div>
          <div className="evr-row">
            <button
              className="evr-btn evr-primary"
              disabled={!!runningTab}
              title={'运行“' + cfg.name + '”于 ' + targetText(cfg.remote) + '（Ctrl+F2）'}
              onClick={() => onRun(cfg)}
            >
              <Play size={13} />
              <span>运行于 {targetText(cfg.remote)}</span>
            </button>
            <button className="evr-btn" disabled={!runningTab} title="停止当前运行（先 Ctrl+C，再终止）" onClick={() => onStop(runningTab.tabId)}>
              <Square size={12} />
              <span>停止</span>
            </button>
            <button className="evr-btn" disabled={!latestTab || !!runningTab} title="在运行标签中重跑最近一次配置" onClick={() => onRerun(cfg)}>
              <RotateCw size={12} />
              <span>重跑</span>
            </button>
            <button className="evr-btn" title="编辑当前运行配置" onClick={() => onEdit(cfg)}>
              <Settings size={13} />
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function GpuPanel({ gpu, gpuTarget, remote: connectedRemote, onTarget, onRefresh, onClose }) {
  const data = gpu && gpu.data
  const options = [['', '本地（本机）']]
  if (connectedRemote) options.push([connectedRemote, 'SSH · ' + connectedRemote])
  if (gpuTarget && gpuTarget !== connectedRemote) options.push([gpuTarget, 'SSH · ' + gpuTarget + '（未连接）'])
  return (
    <div className="evr-panel evr-gpupanel" onMouseDown={(e) => e.stopPropagation()}>
      <div className="evr-panel-head">
        <strong>
          <Cpu size={13} /> GPU 状态
        </strong>
        <select className="evr-minisel" value={gpuTarget} onChange={(e) => onTarget(e.target.value)} title="选择要查询 GPU 的主机">
          {options.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
        <span className="evr-grow" />
        {gpu && gpu.loading ? <RefreshCw size={12} className="evr-spin" /> : null}
        {data && data.at ? <span className="evr-at">{formatTime(data.at)}</span> : null}
        <button className="evr-iconbtn" title="立即刷新 GPU 状态" onClick={onRefresh}>
          <RefreshCw size={13} />
        </button>
        <button className="evr-iconbtn" title="关闭面板" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      <div className="evr-gpubody">
        {!data ? (
          <div className="evr-hint">正在查询 {targetText(gpuTarget)} 的 GPU 状态…</div>
        ) : !data.available ? (
          <div className="evr-warnbox">
            <Cpu size={20} />
            <div>
              <strong>无法获取 GPU 信息</strong>
              <p>{data.reason || '未检测到 NVIDIA GPU'}</p>
              <small>目标：{targetLong(gpuTarget)} · 仅当本面板可见时每 3 秒刷新。</small>
            </div>
          </div>
        ) : (
          <div className="evr-gpulist">
            {data.gpus.map((g) => {
              const memPct = g.memTotal ? Math.min(100, Math.max(0, Math.round((g.memUsed / g.memTotal) * 100))) : 0
              const util = g.util === null || g.util === undefined ? 0 : Math.max(0, Math.min(100, g.util))
              return (
                <div className="evr-gpu" key={g.index}>
                  <div className="evr-gpuhd">
                    <strong>GPU {g.index}</strong>
                    <span className="evr-ellipsis" title={g.name}>
                      {g.name}
                    </span>
                    <span className="evr-grow" />
                    <span title="温度">{g.temp === null || g.temp === undefined ? '—' : g.temp + '°C'}</span>
                  </div>
                  <div className="evr-meter" title={'显存 ' + fmtNum(g.memUsed) + ' / ' + fmtNum(g.memTotal) + ' MiB'}>
                    <div className="evr-meterlabel">
                      <span>显存</span>
                      <span>
                        {fmtNum(g.memUsed)} / {fmtNum(g.memTotal)} MiB（{memPct}%）
                      </span>
                    </div>
                    <div className="evr-track">
                      <i style={{ width: memPct + '%' }} />
                    </div>
                  </div>
                  <div className="evr-meter" title={'GPU 利用率 ' + (g.util === null || g.util === undefined ? '—' : g.util + '%')}>
                    <div className="evr-meterlabel">
                      <span>利用率</span>
                      <span>{g.util === null || g.util === undefined ? '—' : g.util + '%'}</span>
                    </div>
                    <div className="evr-track evr-track-util">
                      <i style={{ width: util + '%' }} />
                    </div>
                  </div>
                  <div className="evr-procs">
                    {g.processes && g.processes.length > 0 ? (
                      g.processes.map((p, i) => (
                        <div className="evr-proc" key={i} title={p.name || p.command}>
                          <span className="evr-ellipsis">{p.name || p.command || '未知进程'}</span>
                          <small>
                            {p.user ? p.user + ' · ' : data.target ? '用户未知 · ' : ''}
                            PID {p.pid === null || p.pid === undefined ? '—' : p.pid} · {fmtNum(p.memUsed)} MiB
                            {p.elapsed ? ' · 已运行 ' + p.elapsed : ''}
                          </small>
                        </div>
                      ))
                    ) : (
                      <small className="evr-dim">无计算进程</small>
                    )}
                  </div>
                </div>
              )
            })}
            <div className="evr-hint">
              <small>
                目标：{data.targetLabel || targetLong(gpuTarget)} · 每 3 秒自动刷新（仅面板可见且窗口未隐藏时）
              </small>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function FavoritesPanel({ favorites, onRun, onEdit, onAdd, onDelete, onClose }) {
  const list = Array.isArray(favorites) ? favorites : []
  return (
    <div className="evr-panel evr-favpanel" onMouseDown={(e) => e.stopPropagation()}>
      <div className="evr-panel-head">
        <strong>
          <Star size={13} /> 命令收藏夹
        </strong>
        <span className="evr-grow" />
        <button className="evr-btn" title="新增收藏命令模板" onClick={onAdd}>
          <Plus size={13} />
          <span>新增</span>
        </button>
        <button className="evr-iconbtn" title="关闭面板" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      <div className="evr-list">
        {list.length === 0 ? (
          <div className="evr-hint">
            收藏常用命令模板。点击收藏项后填写 {'{参数名}'} 占位参数并确认目标主机，只有点击“发送到终端”才会执行。
          </div>
        ) : (
          list.map((f) => (
            <div className="evr-favrow" key={f.favId}>
              <button
                type="button"
                className="evr-favmain"
                title={'点击运行：' + f.command + '（目标：' + targetLong(f.remote) + '）'}
                onClick={() => onRun(f)}
              >
                <span className="evr-favname">
                  <span className="evr-ellipsis">{f.name || '未命名'}</span>
                  <HostBadge remote={f.remote || ''} small />
                </span>
                <span className="evr-favcmd evr-ellipsis">{f.command}</span>
              </button>
              <div className="evr-runacts">
                <button className="evr-iconbtn" title="编辑收藏" onClick={() => onEdit(f)}>
                  <Pencil size={13} />
                </button>
                <button className="evr-iconbtn evr-danger" title="删除收藏" onClick={() => onDelete(f)}>
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  )
}

function HistoryPanel({ history, onReplay, onFavorite, onClear, onClose }) {
  const list = Array.isArray(history) ? history : []
  return (
    <div className="evr-panel evr-histpanel" onMouseDown={(e) => e.stopPropagation()}>
      <div className="evr-panel-head">
        <strong>
          <History size={13} /> 命令历史
        </strong>
        <span className="evr-grow" />
        <button className="evr-btn" disabled={!list.length} title="清空本项目命令历史" onClick={onClear}>
          <Trash2 size={13} />
          <span>清空</span>
        </button>
        <button className="evr-iconbtn" title="关闭面板" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      <div className="evr-list">
        {list.length === 0 ? (
          <div className="evr-hint">暂无历史命令。通过收藏夹、cd 跳转等发送的命令会记录在这里，点击可确认后再次发送。</div>
        ) : (
          list.map((h, i) => (
            <div className="evr-histrow" key={(h.at || '') + '-' + i}>
              <button type="button" className="evr-histmain" title={'点击发送：' + h.text + '（目标：' + targetLong(h.remote) + '）'} onClick={() => onReplay(h)}>
                <span className="evr-histtop">
                  <HostBadge remote={h.remote || ''} small />
                  {h.source ? <small>{h.source}</small> : null}
                  <span className="evr-grow" />
                  <small>{h.at ? formatTime(h.at) : ''}</small>
                </span>
                <span className="evr-histcmd evr-ellipsis">{h.text}</span>
              </button>
              <div className="evr-runacts">
                <button className="evr-iconbtn" title="收藏此命令" onClick={() => onFavorite(h)}>
                  <Star size={13} />
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* 主组件                                                              */
/* ------------------------------------------------------------------ */

export function Runner({ id, local = '', remote = '', folder = '', command = null, active: visibleProp = true }) {
  const visible = visibleProp !== false
  const app = useApp() || {}
  const [tabs, setTabsState] = useState([])
  const [activeTabs, setActiveTabsState] = useState({ a: null, b: null })
  const [split, setSplitState] = useState(false)
  const [focusPane, setFocusPaneState] = useState('a')
  const [panel, setPanelState] = useState('')
  const [dialog, setDialog] = useState(null)
  const [configs, setConfigsState] = useState([])
  const [activeConfigId, setActiveConfigIdState] = useState('')
  const [favorites, setFavoritesState] = useState([])
  const [history, setHistoryState] = useState([])
  const [find, setFindState] = useState({ open: false, q: '', caseSensitive: false })
  const [gpu, setGpu] = useState({ loading: false, data: null })
  const [gpuTarget, setGpuTarget] = useState(remote || '')
  const [gpuNonce, setGpuNonce] = useState(0)
  const [fontSize, setFontSizeState] = useState(13)
  const [rename, setRenameState] = useState(null)
  const [error, setError] = useState('')

  const idRef = useRef(id)
  idRef.current = id
  const localRef = useRef(local || '')
  localRef.current = local || ''
  const remoteRef = useRef(remote || '')
  remoteRef.current = remote || ''
  const folderRef = useRef(folder || '')
  folderRef.current = folder || ''
  const visibleRef = useRef(visible)
  visibleRef.current = visible

  const termsRef = useRef(new Map())
  const tabsRef = useRef([])
  const activeRef = useRef({ a: null, b: null })
  const splitRef = useRef(false)
  const focusPaneRef = useRef('a')
  const panelRef = useRef('')
  const findRef = useRef({ open: false, q: '', caseSensitive: false })
  const fontSizeRef = useRef(13)
  const renameRef = useRef(null)
  const configsRef = useRef([])
  const activeConfigIdRef = useRef('')
  const favoritesRef = useRef([])
  const historyRef = useRef([])
  const autoSshRef = useRef(new Set())
  const pendingSshRef = useRef(new Set())
  const prevRemoteRef = useRef(remote || '')
  const seenNoncesRef = useRef(new Set())
  const seenObjectsRef = useRef(new WeakSet())
  const apiRef = useRef({})
  const rootRef = useRef(null)
  const paneAEl = useRef(null)
  const paneBEl = useRef(null)
  const searchInputRef = useRef(null)
  const fitRafRef = useRef(0)
  const errorTimerRef = useRef(null)
  const genRef = useRef(0)
  const readyRef = useRef(null)

  /* ---------------- 同步 ref 的 setter ---------------- */
  const applyTabs = (updater) => {
    const prev = tabsRef.current
    const next = typeof updater === 'function' ? updater(prev) : updater
    tabsRef.current = next
    setTabsState(next)
  }
  const applyActive = (updater) => {
    const prev = activeRef.current
    const next = typeof updater === 'function' ? updater(prev) : updater
    activeRef.current = next
    setActiveTabsState(next)
  }
  const applySplit = (v) => {
    splitRef.current = v
    setSplitState(v)
  }
  const applyFocusPane = (p) => {
    focusPaneRef.current = p
    setFocusPaneState(p)
  }
  const applyPanel = (p) => {
    panelRef.current = p
    setPanelState(p)
  }
  const applyFind = (updater) => {
    const prev = findRef.current
    const next = typeof updater === 'function' ? updater(prev) : updater
    findRef.current = next
    setFindState(next)
  }
  const applyFontSize = (updater) => {
    const prev = fontSizeRef.current
    const next = typeof updater === 'function' ? updater(prev) : updater
    const v = clampNum(next, 9, 22)
    fontSizeRef.current = v
    setFontSizeState(v)
  }
  const applyConfigs = (next) => {
    const list = Array.isArray(next) ? next : []
    configsRef.current = list
    setConfigsState(list)
  }
  const applyActiveConfig = (cid) => {
    const v = cid || ''
    activeConfigIdRef.current = v
    setActiveConfigIdState(v)
  }
  const applyFavorites = (next) => {
    const list = Array.isArray(next) ? next : []
    favoritesRef.current = list
    setFavoritesState(list)
  }
  const applyHistory = (next) => {
    const list = Array.isArray(next) ? next : []
    historyRef.current = list
    setHistoryState(list)
  }
  const applyRename = (r) => {
    renameRef.current = r
    setRenameState(r)
  }

  /* ---------------- 错误提示 ---------------- */
  function reportError(message) {
    const text = errText(message)
    if (!text) return
    setError(text)
    try {
      if (app.toast) app.toast(text)
    } catch {}
    if (errorTimerRef.current) clearTimeout(errorTimerRef.current)
    errorTimerRef.current = setTimeout(() => setError(''), 8000)
  }
  function clearError() {
    if (errorTimerRef.current) clearTimeout(errorTimerRef.current)
    setError('')
  }

  /* ---------------- xterm 实例管理 ---------------- */
  function ensureTerm(tabId, readOnly) {
    const existing = termsRef.current.get(tabId)
    if (existing) return existing
    const term = new Terminal({
      fontFamily: "'Cascadia Mono', 'JetBrains Mono', Consolas, 'Courier New', monospace",
      fontSize: fontSizeRef.current,
      lineHeight: 1.18,
      cursorBlink: !readOnly,
      cursorStyle: 'bar',
      scrollback: 8000,
      disableStdin: !!readOnly,
      allowTransparency: false,
      theme: {
        background: '#1e1f22',
        foreground: '#d7dce5',
        cursor: '#8ec5ff',
        cursorAccent: '#1e2025',
        selectionBackground: '#2f5d8a99',
        selectionForeground: '#ffffff',
        black: '#1e2025',
        red: '#f07178',
        green: '#a6d189',
        yellow: '#e5c07b',
        blue: '#82aaff',
        magenta: '#c792ea',
        cyan: '#7fdbca',
        white: '#d7dce5',
        brightBlack: '#6b7280',
        brightRed: '#ff8b92',
        brightGreen: '#b9e2a0',
        brightYellow: '#f0d197',
        brightBlue: '#9cc0ff',
        brightMagenta: '#d7aefb',
        brightCyan: '#9be9df',
        brightWhite: '#ffffff',
      },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    let search = null
    try {
      search = new SearchAddon()
      term.loadAddon(search)
    } catch {}
    const el = document.createElement('div')
    el.className = 'evr-term'
    term.open(el)
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true
      const ctrl = e.ctrlKey || e.metaKey
      if (ctrl && e.key === 'End') {
        e.preventDefault()
        term.scrollToBottom()
        return false
      }
      const key = String(e.key || '').toLowerCase()
      const code = e.code || ''
      if (ctrl && !e.altKey && (key === 'f2' || code === 'F2')) {
        e.preventDefault()
        e.stopPropagation()
        if (!e.repeat) {
          const fn = apiRef.current.shortcutRun
          if (fn) fn()
        }
        return false
      }
      if (ctrl && e.shiftKey && (code === 'KeyC' || key === 'c')) {
        const sel = term.getSelection()
        if (sel) copyText(sel)
        e.preventDefault()
        return false
      }
      if (ctrl && e.shiftKey && (code === 'KeyV' || key === 'v')) {
        e.preventDefault()
        const fn = apiRef.current.pasteInto
        if (fn) fn(tabId)
        return false
      }
      if (e.shiftKey && !ctrl && !e.altKey && e.key === 'Insert') {
        e.preventDefault()
        const fn = apiRef.current.pasteInto
        if (fn) fn(tabId)
        return false
      }
      if (readOnly && ctrl && !e.shiftKey && !e.altKey && (code === 'KeyC' || key === 'c')) {
        const sel = term.getSelection()
        if (sel) copyText(sel)
        return false
      }
      if (ctrl && !e.shiftKey && !e.altKey && (code === 'KeyF' || key === 'f')) {
        e.preventDefault()
        e.stopPropagation()
        const fn = apiRef.current.openSearch
        if (fn) fn()
        return false
      }
      return true
    })
    const inst = { term, fit, el, search, readOnly: !!readOnly, tabId, dead: false, copyTimer: null }
    if (!readOnly) {
      inst.dataDisp = term.onData((data) => {
        invoke('runner', { id: idRef.current, op: 'input', tabId, data }).catch(() => {})
      })
      inst.resizeDisp = term.onResize(({ cols, rows }) => {
        invoke('runner', { id: idRef.current, op: 'resize', tabId, cols, rows }).catch(() => {})
      })
    }
    inst.selDisp = term.onSelectionChange(() => {
      const sel = term.getSelection()
      if (!sel) return
      if (inst.copyTimer) clearTimeout(inst.copyTimer)
      inst.copyTimer = setTimeout(() => {
        inst.copyTimer = null
        if (!inst.dead && sel === term.getSelection()) copyText(sel)
      }, 140)
    })
    const onCtx = (ev) => {
      ev.preventDefault()
      const sel = term.getSelection()
      if (sel) {
        copyText(sel)
      } else if (!readOnly) {
        readClipboard().then((text) => {
          if (text) writeTab(tabId, text.replace(/\r\n/g, '\r').replace(/\n/g, '\r'))
        })
      }
    }
    el.addEventListener('contextmenu', onCtx)
    inst.cleanup = () => {
      if (inst.copyTimer) clearTimeout(inst.copyTimer)
      el.removeEventListener('contextmenu', onCtx)
      try {
        inst.selDisp && inst.selDisp.dispose()
      } catch {}
      try {
        inst.dataDisp && inst.dataDisp.dispose()
      } catch {}
      try {
        inst.resizeDisp && inst.resizeDisp.dispose()
      } catch {}
    }
    termsRef.current.set(tabId, inst)
    return inst
  }

  function disposeTerms() {
    for (const inst of termsRef.current.values()) {
      inst.dead = true
      try {
        inst.cleanup()
      } catch {}
      try {
        inst.term.dispose()
      } catch {}
      try {
        inst.el.remove()
      } catch {}
    }
    termsRef.current.clear()
  }

  function fitVisible() {
    const cur = activeRef.current
    const fitOne = (tabId) => {
      if (!tabId) return
      const inst = termsRef.current.get(tabId)
      if (!inst || inst.dead) return
      if (!inst.el.isConnected || !inst.el.clientWidth || !inst.el.clientHeight) return
      try {
        const buffer = inst.term.buffer.active
        const atEnd = buffer.viewportY === buffer.baseY
        inst.fit.fit()
        if (atEnd) inst.term.scrollToBottom()
      } catch {}
    }
    if (!visibleRef.current) return
    fitOne(cur.a)
    if (splitRef.current) fitOne(cur.b)
  }

  function focusTerm(tabId) {
    if (!tabId) return
    const inst = termsRef.current.get(tabId)
    if (!inst || inst.dead) return
    try {
      if (inst.el.isConnected && inst.el.clientWidth) inst.fit.fit()
    } catch {}
    try {
      inst.term.focus()
    } catch {}
  }

  /* ---------------- 标签管理 ---------------- */
  function addTab(meta) {
    applyTabs((prev) => [...prev, meta])
  }
  function findTab(tabId) {
    return tabsRef.current.find((t) => t.tabId === tabId) || null
  }
  function updateTab(tabId, patch) {
    applyTabs((prev) => prev.map((t) => (t.tabId === tabId ? { ...t, ...(typeof patch === 'function' ? patch(t) : patch) } : t)))
  }
  function removeTabMeta(tabId) {
    const nextTabs = tabsRef.current.filter((t) => t.tabId !== tabId)
    applyTabs(nextTabs)
    const cur = activeRef.current
    let a = cur.a === tabId ? null : cur.a
    let b = cur.b === tabId ? null : cur.b
    const pick = (ex) => (nextTabs.find((t) => t.tabId !== ex) || {}).tabId || null
    if (!a) a = pick(b)
    if (splitRef.current) {
      if (!b) b = pick(a)
      if (!b) {
        splitRef.current = false
        setSplitState(false)
      }
    }
    applyActive({ a, b })
  }
  function disposeTerm(tabId) {
    const inst = termsRef.current.get(tabId)
    if (!inst) return
    inst.dead = true
    try {
      inst.cleanup()
    } catch {}
    try {
      inst.term.dispose()
    } catch {}
    try {
      inst.el.remove()
    } catch {}
    termsRef.current.delete(tabId)
  }
  async function closeTab(tabId) {
    const tab = findTab(tabId)
    if (!tab) return
    const myId = idRef.current
    disposeTerm(tabId)
    removeTabMeta(tabId)
    try {
      if (tab.kind === 'pty') await invoke('runner', { id: myId, op: 'closeTab', tabId })
      else if (tab.kind === 'run') await invoke('runner', { id: myId, op: 'closeRun', tabId })
      else if (tab.kind === 'log') await invoke('runner', { id: myId, op: 'tailStop', tabId })
    } catch (e) {
      reportError(errText(e))
    }
    const next = activeRef.current.a || activeRef.current.b
    if (next) setTimeout(() => focusTerm(next), 10)
  }
  function selectTab(pane, tabId) {
    if (!findTab(tabId)) return
    const cur = activeRef.current
    if (pane === 'b' && splitRef.current) {
      if (cur.a === tabId) applyActive({ a: cur.b, b: tabId })
      else applyActive({ ...cur, b: tabId })
      applyFocusPane('b')
    } else {
      if (splitRef.current && cur.b === tabId) applyActive({ a: tabId, b: cur.a })
      else applyActive({ ...cur, a: tabId })
      applyFocusPane('a')
    }
    setTimeout(() => focusTerm(tabId), 20)
  }
  function revealTab(tabId) {
    if (!findTab(tabId)) return
    const cur = activeRef.current
    if (splitRef.current) {
      if (cur.a === tabId) {
        applyFocusPane('a')
        return
      }
      if (cur.b === tabId) {
        applyFocusPane('b')
        return
      }
      applyActive({ a: tabId, b: cur.a })
      applyFocusPane('a')
    } else {
      applyActive({ ...cur, a: tabId })
      applyFocusPane('a')
    }
    setTimeout(() => focusTerm(tabId), 20)
  }
  function toggleSplit() {
    if (splitRef.current) {
      applySplit(false)
      setTimeout(() => fitVisible(), 20)
      return
    }
    applySplit(true)
    const cur = activeRef.current
    let b = cur.b
    if (!b || b === cur.a) b = (tabsRef.current.find((t) => t.tabId !== cur.a) || {}).tabId || null
    applyActive({ ...cur, b })
    if (!b) openPty({ shell: 'powershell', remoteName: '', pane: 'b' }).catch(reportError)
    setTimeout(() => fitVisible(), 30)
  }
  function interruptTab(tabId) {
    writeTab(tabId, '\x03')
    focusTerm(tabId)
  }
  function clearTerm(tabId) {
    const inst = termsRef.current.get(tabId)
    if (inst && !inst.dead) {
      try {
        inst.term.clear()
      } catch {}
    }
  }

  /* ---------------- 搜索 ---------------- */
  function searchTabId() {
    const cur = activeRef.current
    const key = splitRef.current && focusPaneRef.current === 'b' ? 'b' : 'a'
    return cur[key] || cur.a || null
  }
  function openSearch() {
    applyFind((f) => ({ ...f, open: true }))
    setTimeout(() => {
      try {
        if (searchInputRef.current) {
          searchInputRef.current.focus()
          searchInputRef.current.select()
        }
      } catch {}
    }, 20)
  }
  function closeSearch() {
    applyFind((f) => ({ ...f, open: false }))
    const tabId = searchTabId()
    const inst = tabId ? termsRef.current.get(tabId) : null
    if (inst && inst.search) {
      try {
        inst.search.clearDecorations()
      } catch {}
    }
    if (tabId) focusTerm(tabId)
  }
  function doFind(q, backward, incremental, caseOverride) {
    const tabId = searchTabId()
    const inst = tabId ? termsRef.current.get(tabId) : null
    if (!inst || inst.dead || !inst.search) return
    if (!q) {
      try {
        inst.search.clearDecorations()
      } catch {}
      return
    }
    const opts = {
      caseSensitive: caseOverride === undefined ? !!findRef.current.caseSensitive : !!caseOverride,
      incremental: !!incremental,
      decorations: {
        matchBackground: '#3a4a5e',
        matchBorder: '#4b84c2',
        matchOverviewRuler: '#6cb6ff',
        activeMatchBackground: '#5b8fd0',
        activeMatchBorder: '#cfe6ff',
        activeMatchColorOverviewRuler: '#cfe6ff',
      },
    }
    try {
      if (backward) inst.search.findPrevious(q, opts)
      else inst.search.findNext(q, opts)
    } catch {}
  }

  /* ---------------- 重命名 ---------------- */
  function startRename(tab) {
    applyRename({ tabId: tab.tabId, value: tab.title || '' })
  }
  function cancelRename() {
    applyRename(null)
  }
  function commitRename() {
    const r = renameRef.current
    if (!r) return
    applyRename(null)
    const v = String(r.value || '').trim()
    if (v) updateTab(r.tabId, { title: v.slice(0, 60), custom: true })
    const tabId = searchTabId()
    if (tabId) setTimeout(() => focusTerm(tabId), 0)
  }

  /* ---------------- 终端创建 / 目标解析 ---------------- */
  async function openPty({ shell = 'powershell', remoteName = '', activate = true, pane = 'a' } = {}) {
    const myId = idRef.current
    const gen = genRef.current
    const isSsh = shell === 'ssh'
    if (isSsh && !remoteName) throw Error('SSH 未连接，无法新建远程终端')
    const tabId = rand()
    const inst = ensureTerm(tabId, false)
    const meta = {
      tabId,
      kind: 'pty',
      shell: isSsh ? 'ssh' : shell,
      title: isSsh ? 'SSH · ' + shortHost(remoteName) : shell === 'cmd' ? 'cmd' : 'PowerShell',
      remote: isSsh ? remoteName : '',
      alive: true,
      status: 'running',
      cwd: '',
      custom: false,
      createdAt: Date.now(),
    }
    addTab(meta)
    const cur = activeRef.current
    if (pane === 'b' && splitRef.current) {
      applyActive({ ...cur, b: tabId })
      applyFocusPane('b')
    } else if (activate) {
      if (splitRef.current && cur.b === tabId) applyActive({ a: tabId, b: cur.a })
      else applyActive({ ...cur, a: tabId })
      applyFocusPane('a')
    } else if (!cur.a) {
      applyActive({ ...cur, a: tabId })
    }
    try {
      const info = await invoke('runner', {
        id: myId,
        op: 'spawn',
        tabId,
        shell: isSsh ? 'ssh' : shell,
        remote: isSsh ? remoteName : '',
        cwd: isSsh ? folderRef.current || '' : localRef.current || '',
        cols: inst.term.cols || 80,
        rows: inst.term.rows || 24,
      })
      if (gen !== genRef.current || idRef.current !== myId || !findTab(tabId)) {
        invoke('runner', { id: myId, op: 'closeTab', tabId }).catch(() => {})
        return tabId
      }
      if (info && info.cwd && !isSsh) updateTab(tabId, { cwd: info.cwd })
      if (isSsh && info && info.title) {
        const t = findTab(tabId)
        if (t && !t.custom) updateTab(tabId, { title: info.title })
      }
      requestAnimationFrame(() => {
        fitVisible()
        if (activate) setTimeout(() => focusTerm(tabId), 10)
      })
      return tabId
    } catch (e) {
      disposeTerm(tabId)
      removeTabMeta(tabId)
      throw e instanceof Error ? e : Error(String(e))
    }
  }

  async function maybeAutoSsh(myId, remoteName) {
    if (!myId || !remoteName) return
    if (pendingSshRef.current.has(remoteName)) return
    if (tabsRef.current.some((t) => t.kind === 'pty' && t.shell === 'ssh' && t.remote === remoteName && t.alive)) return
    pendingSshRef.current.add(remoteName)
    try {
      await openPty({ shell: 'ssh', remoteName, activate: true })
    } finally {
      pendingSshRef.current.delete(remoteName)
    }
  }

  function markRemoteDisconnected(remoteName) {
    if (!remoteName) return
    const affected = tabsRef.current.filter((t) => t.kind === 'pty' && t.shell === 'ssh' && t.remote === remoteName && t.alive)
    if (!affected.length) return
    const ids = new Set(affected.map((t) => t.tabId))
    applyTabs((prev) => prev.map((t) => (ids.has(t.tabId) ? { ...t, alive: false, status: 'disconnected' } : t)))
    for (const t of affected) {
      const inst = termsRef.current.get(t.tabId)
      if (inst && !inst.dead) inst.term.write('\r\n\x1b[33m[SSH 连接已断开]\x1b[0m\r\n')
    }
  }

  function findLocalTab(psOnly) {
    const cur = activeRef.current
    const order = [cur.a, cur.b].filter(Boolean)
    for (const tid of order) {
      const t = findTab(tid)
      if (t && t.kind === 'pty' && t.shell !== 'ssh' && t.alive && (!psOnly || t.shell === 'powershell')) return t.tabId
    }
    const any = tabsRef.current.find((t) => t.kind === 'pty' && t.shell !== 'ssh' && t.alive && (!psOnly || t.shell === 'powershell'))
    return any ? any.tabId : null
  }

  async function ensureTargetTab(remoteName, opts = {}) {
    if (remoteName) {
      if (remoteRef.current !== remoteName) throw Error('SSH 未连接：' + remoteName + '，已取消（不会回退到本地）')
      let tab = tabsRef.current.find((t) => t.kind === 'pty' && t.shell === 'ssh' && t.remote === remoteName && t.alive)
      if (tab) return tab.tabId
      const tabId = await openPty({ shell: 'ssh', remoteName, activate: true })
      if (!tabId) throw Error('无法创建 SSH 终端：' + remoteName)
      return tabId
    }
    const found = findLocalTab(!!opts.ps)
    if (found) return found
    const tabId = await openPty({ shell: 'powershell', remoteName: '', activate: true })
    if (!tabId) throw Error('无法创建本地 PowerShell 终端')
    return tabId
  }

  function writeTab(tabId, text) {
    return invoke('runner', { id: idRef.current, op: 'input', tabId, data: String(text) }).catch(() => {})
  }

  async function sendLine(tabId, command) {
    const text = String(command || '').replace(/[\r\n]+/g, ' ').trim()
    if (!text) throw Error('命令为空')
    if (text.includes('\0')) throw Error('命令包含非法字符')
    await writeTab(tabId, text + '\r')
    revealTab(tabId)
  }

  async function pasteInto(tabId) {
    const inst = termsRef.current.get(tabId)
    if (!inst || inst.dead || inst.readOnly) return
    const text = await readClipboard()
    if (text === null) {
      reportError('无法读取剪贴板，请使用终端右键粘贴')
      return
    }
    if (!text) return
    await writeTab(tabId, text.replace(/\r\n/g, '\r').replace(/\n/g, '\r'))
    focusTerm(tabId)
  }

  /* ---------------- 历史 / 收藏 ---------------- */
  async function addHistory(entry) {
    const item = { text: entry.text, remote: entry.remote || '', source: entry.source || '', at: new Date().toISOString() }
    if (!item.text) return
    const prev = historyRef.current
    const first = prev[0]
    const next =
      first && first.text === item.text && (first.remote || '') === item.remote ? prev : [item, ...prev].slice(0, 100)
    applyHistory(next)
    try {
      await invoke('runner', { id: idRef.current, op: 'historyAdd', entry: item })
    } catch {}
  }

  async function saveFavoriteFromDialog(form) {
    const res = await invoke('runner', { id: idRef.current, op: 'saveFavorite', favorite: form })
    if (res && Array.isArray(res.favorites)) applyFavorites(res.favorites)
    else if (res && res.favorite) {
      const list = favoritesRef.current
      const i = list.findIndex((f) => f.favId === res.favorite.favId)
      applyFavorites(i >= 0 ? list.map((f) => (f.favId === res.favorite.favId ? res.favorite : f)) : [...list, res.favorite])
    }
    setDialog(null)
  }

  function deleteFavorite(fav) {
    setDialog({
      type: 'confirm',
      key: rand(),
      title: '删除收藏命令',
      message: '确定删除收藏“' + (fav.name || '未命名') + '”吗？',
      detail: fav.command,
      confirmLabel: '删除',
      danger: true,
      onConfirm: async () => {
        const res = await invoke('runner', { id: idRef.current, op: 'deleteFavorite', favId: fav.favId })
        applyFavorites(Array.isArray(res && res.favorites) ? res.favorites : favoritesRef.current.filter((f) => f.favId !== fav.favId))
        setDialog(null)
      },
    })
  }

  async function sendFavorite(favorite, preview) {
    const target = favorite.remote || ''
    if (target && remoteRef.current !== target) {
      throw Error('SSH 未连接：' + target + '，已取消发送（不会回退到本地）')
    }
    const tabId = await ensureTargetTab(target, { ps: true })
    await sendLine(tabId, preview)
    await addHistory({ text: preview, remote: target, source: '收藏' })
    setDialog(null)
    applyPanel('')
  }

  async function sendHistoryEntry(entry) {
    const target = entry.remote || ''
    if (target && remoteRef.current !== target) {
      throw Error('SSH 未连接：' + target + '，已取消发送（不会回退到本地）')
    }
    const tabId = await ensureTargetTab(target, { ps: true })
    await sendLine(tabId, entry.text)
    setDialog(null)
    applyPanel('')
  }

  /* ---------------- 运行 ---------------- */
  async function startRun(cfg, opts = {}) {
    if (!cfg) throw Error('没有可用的运行配置')
    const myId = idRef.current
    const gen = genRef.current
    let tabId = opts.tabId || ''
    let existing = tabId ? findTab(tabId) : null
    if (existing && existing.kind !== 'run') existing = null
    if (!existing) {
      tabId = rand()
      ensureTerm(tabId, false)
      const meta = {
        tabId,
        kind: 'run',
        title: '运行 · ' + (baseName(cfg.script) || cfg.name || 'Python'),
        remote: cfg.remote || '',
        targetLabel: targetText(cfg.remote || ''),
        configId: cfg.configId || '',
        alive: true,
        status: 'running',
        exitCode: null,
        logFile: null,
        error: '',
        custom: false,
        snapshot: { ...cfg },
        createdAt: Date.now(),
      }
      addTab(meta)
    } else {
      const inst = ensureTerm(tabId, false)
      try {
        inst.term.reset()
      } catch {}
      updateTab(tabId, {
        alive: true,
        status: 'running',
        exitCode: null,
        remote: cfg.remote || '',
        configId: cfg.configId || '',
        error: '',
        snapshot: { ...cfg },
      })
    }
    revealTab(tabId)
    applyPanel('')
    const inst = termsRef.current.get(tabId)
    setTimeout(() => focusTerm(tabId), 20)
    try {
      const info = await invoke('runner', {
        id: myId,
        op: 'run',
        tabId,
        config: cfg,
        remote: cfg.remote || '',
        folder: folderRef.current,
        local: localRef.current,
        cols: (inst && inst.term.cols) || 120,
        rows: (inst && inst.term.rows) || 30,
      })
      if (gen !== genRef.current || idRef.current !== myId) {
        invoke('runner', { id: myId, op: 'stopRun', tabId }).catch(() => {})
        return
      }
      const curTab = findTab(tabId)
      if (!curTab) {
        invoke('runner', { id: myId, op: 'stopRun', tabId }).catch(() => {})
        return
      }
      const patch = {
        logFile: info && info.logFile ? info.logFile : null,
        remote: info && info.target !== undefined ? info.target : cfg.remote || '',
        targetLabel: (info && info.targetLabel) || targetText(cfg.remote || ''),
      }
      if (curTab && !curTab.custom && info && info.title) patch.title = info.title
      updateTab(tabId, patch)
      if (cfg.openLog && info && info.logFile) {
        openLogTab(info.logFile, '', { title: '日志 · ' + (baseName(cfg.script) || '运行') }).catch(() => {})
      }
    } catch (e) {
      const msg = errText(e)
      const curInst = termsRef.current.get(tabId)
      if (curInst && !curInst.dead) curInst.term.write('\r\n\x1b[31m[无法运行] ' + msg + '\x1b[0m\r\n')
      updateTab(tabId, { status: 'failed', alive: false, error: msg })
      reportError(msg)
    }
  }

  function runConfig(cfg) {
    startRun(cfg).catch(reportError)
  }

  function rerunConfig(cfg) {
    if (!cfg) return
    const latest = [...tabsRef.current].reverse().find((t) => t.kind === 'run' && t.configId === cfg.configId)
    if (latest && latest.status === 'running') {
      reportError('该配置正在运行，请先停止')
      return
    }
    startRun(cfg, latest ? { tabId: latest.tabId } : {}).catch(reportError)
  }

  function rerunRunTab(tab) {
    if (!tab) return
    if (tab.status === 'running') return
    const cfg = configsRef.current.find((c) => c.configId === tab.configId) || tab.snapshot
    if (!cfg) {
      reportError('找不到对应的运行配置，无法重跑')
      return
    }
    startRun(cfg, { tabId: tab.tabId }).catch(reportError)
  }

  function stopRunTab(tabId) {
    if (!tabId) return
    invoke('runner', { id: idRef.current, op: 'stopRun', tabId }).catch((e) => reportError(errText(e)))
  }

  function deleteConfig(cfg) {
    setDialog({
      type: 'confirm',
      key: rand(),
      title: '删除运行配置',
      message: '确定删除运行配置“' + (cfg.name || '未命名') + '”吗？',
      detail: targetLong(cfg.remote) + '\n' + (cfg.interpreter || '自动探测解释器') + '\n' + cfg.script,
      confirmLabel: '删除',
      danger: true,
      onConfirm: async () => {
        const res = await invoke('runner', { id: idRef.current, op: 'deleteConfig', configId: cfg.configId })
        const list = Array.isArray(res && res.configs) ? res.configs : configsRef.current.filter((c) => c.configId !== cfg.configId)
        applyConfigs(list)
        if (activeConfigIdRef.current === cfg.configId) applyActiveConfig(list[0] ? list[0].configId : '')
        setDialog(null)
      },
    })
  }

  async function saveConfigFromDialog(finalForm, alsoRun) {
    const myId = idRef.current
    const res = await invoke('runner', { id: myId, op: 'saveConfig', config: finalForm })
    const list = Array.isArray(res && res.configs) ? res.configs : configsRef.current
    applyConfigs(list)
    const saved =
      (res && res.config) ||
      list.find((c) => c.configId === (finalForm.configId || '')) ||
      list[list.length - 1]
    if (saved) applyActiveConfig(saved.configId)
    setDialog(null)
    if (alsoRun && saved) {
      startRun(saved).catch(reportError)
    }
  }

  /* ---------------- 日志跟踪 ---------------- */
  async function openLogTab(file, remoteName, opts = {}) {
    const myId = idRef.current
    const gen = genRef.current
    const targetRemote = remoteName || ''
    const pathText = String(file || '')
    if (!pathText) throw Error('未指定日志文件')
    if (targetRemote && remoteRef.current !== targetRemote) {
      throw Error('SSH 未连接：' + targetRemote + '，无法跟踪日志（不会回退到本地）')
    }
    const existing = tabsRef.current.find((t) => t.kind === 'log' && t.file === pathText && (t.remote || '') === targetRemote)
    if (existing) {
      revealTab(existing.tabId)
      return existing.tabId
    }
    const tabId = rand()
    const inst = ensureTerm(tabId, true)
    const label = baseName(pathText) || pathText
    addTab({
      tabId,
      kind: 'log',
      title: opts.title || '日志 · ' + label,
      remote: targetRemote,
      file: pathText,
      alive: true,
      status: 'running',
      custom: false,
      createdAt: Date.now(),
    })
    revealTab(tabId)
    setTimeout(() => fitVisible(), 20)
    try {
      await invoke('runner', {
        id: myId,
        op: 'tailStart',
        tabId,
        remote: targetRemote,
        file: pathText,
        folder: targetRemote ? folderRef.current : '',
        local: localRef.current,
      })
      if (gen !== genRef.current || idRef.current !== myId || !findTab(tabId)) {
        invoke('runner', { id: myId, op: 'tailStop', tabId }).catch(() => {})
      }
    } catch (e) {
      const msg = errText(e)
      if (!inst.dead) inst.term.write('\x1b[31m[无法跟踪日志] ' + msg + '\x1b[0m\r\n')
      updateTab(tabId, { status: 'failed', alive: false })
      reportError(msg)
    }
    return tabId
  }

  /* ---------------- 外部命令 ---------------- */
  function commandRemote(cmd) {
    return cmd.remote !== undefined && cmd.remote !== null ? String(cmd.remote || '') : ''
  }

  async function doCd(cmd) {
    const remoteName = commandRemote(cmd)
    const file = String(cmd.file || '')
    if (!file) throw Error('未指定目录')
    if (/[\0\r\n]/.test(file)) throw Error('目录路径包含换行或控制字符')
    if (remoteName && remoteRef.current !== remoteName) {
      throw Error('SSH 未连接：' + remoteName + '，无法切换目录（不会回退到本地）')
    }
    const tabId = await ensureTargetTab(remoteName, { ps: true })
    const line = remoteName ? 'cd -- ' + quotePosix(file) : 'Set-Location -LiteralPath ' + quotePs(file)
    await writeTab(tabId, line + '\r')
    revealTab(tabId)
    await addHistory({ text: line, remote: remoteName, source: 'cd' })
  }

  async function doSend(cmd) {
    const remoteName = commandRemote(cmd)
    const raw = String(cmd.text === undefined || cmd.text === null ? '' : cmd.text)
    if (!raw.trim()) return
    if (/[\0]/.test(raw)) throw Error('选中内容包含非法字符')
    if (remoteName && remoteRef.current !== remoteName) {
      throw Error('SSH 未连接：' + remoteName + '，无法发送选区（不会回退到本地）')
    }
    const tabId = await ensureTargetTab(remoteName)
    const norm = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    const endsWithNewline = norm.endsWith('\n')
    let payload = norm.split('\n').join('\r')
    if (!payload.endsWith('\r')) payload += '\r'
    if (endsWithNewline) payload += '\r'
    payload = payload.slice(0, 120000)
    await writeTab(tabId, payload)
    revealTab(tabId)
  }

  async function doRunFile(cmd) {
    const myId = idRef.current
    const file = String(cmd.file || '').trim()
    if (!file) {
      reportError('未指定要运行的 Python 文件')
      return
    }
    const remoteName = commandRemote(cmd)
    if (remoteName && remoteRef.current !== remoteName) {
      reportError('SSH 未连接：' + remoteName + '，无法运行（不会回退到本地）')
      return
    }
    const existing = configsRef.current.find((c) => c.script === file && (c.remote || '') === remoteName)
    if (existing) {
      await startRun(existing)
      return
    }
    let list = []
    try {
      const res = await invoke('runner', {
        id: myId,
        op: 'interpreters',
        remote: remoteName,
        folder: folderRef.current,
        local: localRef.current,
      })
      list = Array.isArray(res && res.interpreters) ? res.interpreters : []
    } catch (e) {
      reportError(errText(e))
      return
    }
    if (idRef.current !== myId) return
    if (!list.length) {
      reportError('未在 ' + targetLong(remoteName) + ' 自动探测到 Python 解释器，请手动指定后运行')
      openConfigDialog(null, { remote: remoteName, script: file })
      return
    }
    const dir = dirOf(file, remoteName)
    const base = remoteName ? '' : localRef.current || ''
    const draft = {
      name: baseName(file).replace(/\.py$/i, '') || '运行配置',
      remote: remoteName,
      script: file,
      interpreter: list[0].path,
      args: '',
      cwd: dir || base,
      gpu: '',
      env: '',
      activate: true,
      openLog: false,
    }
    try {
      const res = await invoke('runner', { id: myId, op: 'saveConfig', config: draft })
      const nextList = Array.isArray(res && res.configs) ? res.configs : [...configsRef.current, res && res.config ? res.config : draft]
      applyConfigs(nextList)
      const saved = (res && res.config) || nextList[nextList.length - 1]
      if (saved) applyActiveConfig(saved.configId)
      if (saved) await startRun(saved)
    } catch (e) {
      reportError(errText(e))
    }
  }

  function doConfigure(cmd) {
    const remoteName = commandRemote(cmd)
    const file = String(cmd.file || '')
    const existing = file ? configsRef.current.find((c) => c.script === file && (c.remote || '') === remoteName) : null
    if (existing) openConfigDialog(existing)
    else openConfigDialog(null, { remote: remoteName, script: file })
  }

  async function doTail(cmd) {
    const remoteName = commandRemote(cmd)
    const file = String(cmd.file || '')
    if (!file) {
      reportError('未指定要跟踪的日志文件')
      return
    }
    await openLogTab(file, remoteName)
  }

  async function executeCommand(cmd) {
    switch (cmd.type) {
      case 'cd':
        return doCd(cmd)
      case 'send':
        return doSend(cmd)
      case 'run':
        return doRunFile(cmd)
      case 'configure':
        return doConfigure(cmd)
      case 'tail':
        return doTail(cmd)
      default:
        return undefined
    }
  }

  /* ---------------- 面板 / 弹窗 / 快捷键 ---------------- */
  function openConfigDialog(config, prefill = {}) {
    applyPanel('')
    const base = config
      ? { ...config }
      : {
          configId: '',
          name: '',
          remote: prefill.remote !== undefined && prefill.remote !== null ? String(prefill.remote || '') : remoteRef.current || '',
          script: prefill.script || '',
          interpreter: '',
          args: '',
          cwd: '',
          gpu: '',
          env: '',
          activate: true,
          openLog: false,
        }
    setDialog({ type: 'config', key: rand(), initial: base })
  }

  function togglePanel(name) {
    if (panelRef.current === name) {
      applyPanel('')
      return
    }
    applyPanel(name)
    if (name === 'gpu') {
      setGpu({ loading: true, data: null })
      setGpuNonce((n) => n + 1)
    }
    if (name === 'run' && configsRef.current.length && !configsRef.current.some((c) => c.configId === activeConfigIdRef.current)) {
      applyActiveConfig(configsRef.current[0].configId)
    }
  }

  function shortcutRun() {
    if (!visibleRef.current) return
    const cfgs = configsRef.current
    const cfg = cfgs.find((c) => c.configId === activeConfigIdRef.current) || cfgs[0]
    if (!cfg) {
      openConfigDialog(null, { remote: remoteRef.current || '' })
      return
    }
    startRun(cfg).catch(reportError)
  }

  function onRootKeyDown(e) {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'F2' || e.code === 'F2')) {
      e.preventDefault()
      e.stopPropagation()
      if (!e.repeat) shortcutRun()
      return
    }
    if (e.key === 'Escape') {
      const tag = (e.target && e.target.tagName) || ''
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if (panelRef.current) applyPanel('')
    }
  }

  apiRef.current = {
    shortcutRun: () => shortcutRun(),
    pasteInto: (tabId) => {
      pasteInto(tabId)
    },
    openSearch: () => openSearch(),
  }

  /* ---------------- Effects ---------------- */

  // 1) 订阅主进程终端事件（只处理 runner 专属且 id 匹配的消息）
  useEffect(() => {
    const off = window.evident && window.evident.terminal ? window.evident.terminal((ev) => handleEvent(ev)) : null
    return () => {
      if (typeof off === 'function') off()
    }
  }, [])

  function handleEvent(ev) {
    if (!ev || typeof ev !== 'object') return
    if (ev.kind !== 'runner') return
    if (ev.id !== idRef.current) return
    if (ev.type === 'pty' || ev.type === 'run') {
      const inst = termsRef.current.get(ev.tabId)
      if (inst && !inst.dead && ev.data) inst.term.write(String(ev.data))
      return
    }
    if (ev.type === 'exit') {
      const tab = findTab(ev.tabId)
      if (!tab || !tab.alive) return
      applyTabs((prev) =>
        prev.map((t) =>
          t.tabId === ev.tabId
            ? { ...t, alive: false, status: ev.reason === 'disconnected' ? 'disconnected' : 'exited', exitCode: ev.code === undefined ? null : ev.code }
            : t,
        ),
      )
      const inst = termsRef.current.get(ev.tabId)
      if (inst && !inst.dead) {
        if (ev.reason === 'disconnected') inst.term.write('\r\n\x1b[33m[SSH 连接已断开]\x1b[0m\r\n')
        else if (ev.code !== null && ev.code !== undefined) inst.term.write('\r\n\x1b[90m[终端已退出，代码 ' + ev.code + ']\x1b[0m\r\n')
        else inst.term.write('\r\n\x1b[90m[终端已关闭]\x1b[0m\r\n')
      }
      return
    }
    if (ev.type === 'runExit') {
      applyTabs((prev) =>
        prev.map((t) =>
          t.tabId === ev.tabId
            ? {
                ...t,
                alive: false,
                status: ev.reason === 'stopped' ? 'stopped' : ev.code === 0 ? 'exited' : 'failed',
                exitCode: ev.code === undefined ? null : ev.code,
                logFile: ev.logFile || t.logFile,
              }
            : t,
        ),
      )
      return
    }
    if (ev.type === 'tail') {
      const inst = termsRef.current.get(ev.tabId)
      if (ev.error) {
        if (inst && !inst.dead) inst.term.write('\x1b[33m[' + ev.error + ']\x1b[0m\r\n')
        const tab = findTab(ev.tabId)
        if (tab && tab.status === 'running') {
          applyTabs((prev) => prev.map((t) => (t.tabId === ev.tabId ? { ...t, status: 'waiting' } : t)))
        }
      }
      if (ev.text && inst && !inst.dead) {
        inst.term.write(normalizeTailText(ev.text))
        const tab = findTab(ev.tabId)
        if (tab && tab.status !== 'running') {
          applyTabs((prev) => prev.map((t) => (t.tabId === ev.tabId ? { ...t, status: 'running', alive: true } : t)))
        }
      }
      return
    }
  }

  // 2) 初始化 / 项目切换清理
  useEffect(() => {
    const myId = id
    const gen = ++genRef.current
    let alive = true
    disposeTerms()
    applyTabs([])
    applyActive({ a: null, b: null })
    applySplit(false)
    applyFocusPane('a')
    applyPanel('')
    applyFind({ open: false, q: '', caseSensitive: false })
    setDialog(null)
    setError('')
    applyRename(null)
    setGpu({ loading: false, data: null })
    applyConfigs([])
    applyActiveConfig('')
    applyFavorites([])
    applyHistory([])
    pendingSshRef.current = new Set()
    autoSshRef.current = new Set()
    prevRemoteRef.current = remoteRef.current

    const ready = invoke('runner', { id: myId, op: 'init' })
      .then(async (data) => {
        if (!alive || idRef.current !== myId) return
        const cfgs = data && Array.isArray(data.configs) ? data.configs : []
        applyConfigs(cfgs)
        if (cfgs[0]) applyActiveConfig(cfgs[0].configId)
        applyFavorites(data && Array.isArray(data.favorites) ? data.favorites : [])
        applyHistory(data && Array.isArray(data.history) ? data.history : [])
        if (!alive || idRef.current !== myId) return
        try {
          await openPty({ shell: 'powershell', remoteName: '', activate: !remoteRef.current })
        } catch (e) {
          if (alive && idRef.current === myId) reportError(errText(e))
        }
        if (!alive || idRef.current !== myId) return
        if (remoteRef.current) {
          try {
            await maybeAutoSsh(myId, remoteRef.current)
          } catch (e) {
            if (alive && idRef.current === myId) reportError(errText(e))
          }
        }
      })
      .catch((e) => {
        if (alive && idRef.current === myId) reportError(errText(e))
      })
    readyRef.current = { id: myId, promise: ready }

    return () => {
      alive = false
      if (genRef.current === gen) genRef.current++
      disposeTerms()
      if (errorTimerRef.current) clearTimeout(errorTimerRef.current)
      invoke('runner', { id: myId, op: 'cleanup' }).catch(() => {})
    }
  }, [id])

  // 3) SSH 连接变化：断线标记 / 新连接自动添加远程标签
  useEffect(() => {
    const prev = prevRemoteRef.current
    if (prev === remote) return
    prevRemoteRef.current = remote
    if (prev) markRemoteDisconnected(prev)
    if (remote) {
      maybeAutoSsh(id, remote).catch((e) => reportError(errText(e)))
    }
  }, [remote, id])

  // 4) GPU 目标随连接变化
  useEffect(() => {
    setGpuTarget(remote || '')
  }, [remote])

  useEffect(() => {
    setGpu({ loading: true, data: null })
  }, [gpuTarget])

  // 5) 隐藏时关闭浮层
  useEffect(() => {
    if (visible) {
      const t = setTimeout(() => fitVisible(), 40)
      return () => clearTimeout(t)
    }
    applyPanel('')
    setDialog(null)
    applyFind((f) => ({ ...f, open: false }))
    return undefined
  }, [visible])

  // 6) 将激活标签的 xterm 节点挂载到对应分屏并适配尺寸
  useEffect(() => {
    const attach = (slot, tabId) => {
      if (!slot) return
      const inst = tabId ? termsRef.current.get(tabId) : null
      if (inst && !inst.dead) {
        if (slot.firstElementChild !== inst.el) slot.replaceChildren(inst.el)
      } else if (slot.firstElementChild) {
        slot.replaceChildren()
      }
    }
    attach(paneAEl.current, activeTabs.a)
    attach(paneBEl.current, split ? activeTabs.b : null)
    const raf = requestAnimationFrame(() => fitVisible())
    return () => cancelAnimationFrame(raf)
  }, [tabs, activeTabs, split, visible, fontSize])

  // 7) 容器 / 窗口尺寸变化时适配
  useEffect(() => {
    const schedule = () => {
      if (fitRafRef.current) cancelAnimationFrame(fitRafRef.current)
      fitRafRef.current = requestAnimationFrame(() => {
        fitRafRef.current = 0
        fitVisible()
      })
    }
    let ro = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(schedule)
      if (rootRef.current) ro.observe(rootRef.current)
      if (paneAEl.current) ro.observe(paneAEl.current)
      if (paneBEl.current) ro.observe(paneBEl.current)
    }
    window.addEventListener('resize', schedule)
    return () => {
      if (ro) ro.disconnect()
      window.removeEventListener('resize', schedule)
      if (fitRafRef.current) {
        cancelAnimationFrame(fitRafRef.current)
        fitRafRef.current = 0
      }
    }
  }, [split, id])

  // 8) 字体缩放
  useEffect(() => {
    for (const inst of termsRef.current.values()) {
      try {
        inst.term.options.fontSize = fontSize
      } catch {}
    }
    const raf = requestAnimationFrame(() => fitVisible())
    return () => cancelAnimationFrame(raf)
  }, [fontSize])

  // 9) 搜索框自动聚焦
  useEffect(() => {
    if (!find.open) return undefined
    const t = setTimeout(() => {
      try {
        if (searchInputRef.current) {
          searchInputRef.current.focus()
          searchInputRef.current.select()
        }
      } catch {}
    }, 20)
    return () => clearTimeout(t)
  }, [find.open])

  // 10) GPU 定时刷新：仅当 Runner 可见且 GPU 面板打开时
  useEffect(() => {
    if (panel !== 'gpu' || !visible) return undefined
    let stopped = false
    let timer = null
    const tick = async () => {
      if (stopped) return
      if (typeof document !== 'undefined' && document.hidden) {
        timer = setTimeout(tick, 3000)
        return
      }
      setGpu((g) => ({ ...g, loading: true }))
      try {
        const data = await invoke('runner', { id: idRef.current, op: 'gpu', remote: gpuTarget })
        if (!stopped) setGpu({ loading: false, data: data && typeof data === 'object' ? data : { available: false, gpus: [], reason: 'GPU 信息为空' } })
      } catch (e) {
        if (!stopped) setGpu({ loading: false, data: { available: false, gpus: [], reason: errText(e), targetLabel: targetLong(gpuTarget) } })
      }
      if (!stopped) timer = setTimeout(tick, 3000)
    }
    tick()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  }, [panel, visible, gpuTarget, gpuNonce, id])

  // 11) 外部 command：仅当命令对象变化时执行一次；已处理过的 nonce/对象永不复用
  useEffect(() => {
    if (!command || typeof command !== 'object') return undefined
    const nonce = command.nonce
    const useNonce = nonce !== undefined && nonce !== null
    const seen = useNonce ? seenNoncesRef.current : seenObjectsRef.current
    if (seen.has(nonce !== undefined && nonce !== null ? nonce : command)) return undefined
    const targetId = id
    let cancelled = false
    const timer = setTimeout(() => {
      if (cancelled) return
      if (useNonce) {
        if (seenNoncesRef.current.has(nonce)) return
        seenNoncesRef.current.add(nonce)
      } else {
        if (seenObjectsRef.current.has(command)) return
        seenObjectsRef.current.add(command)
      }
      if (idRef.current !== targetId) return
      const gen = genRef.current
      const ready = readyRef.current
      const wait = ready && ready.id === targetId && ready.promise ? ready.promise : Promise.resolve()
      Promise.resolve(wait)
        .catch(() => {})
        .then(() => {
          if (genRef.current !== gen || idRef.current !== targetId) return undefined
          return executeCommand(command)
        })
        .catch((e) => reportError(errText(e)))
    }, 0)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [command, id])

  /* ---------------- 渲染辅助 ---------------- */

  function statusInfo(tab) {
    if (tab.kind === 'run') {
      if (tab.status === 'running') return { cls: 'run', text: '运行中' }
      if (tab.status === 'stopped') return { cls: 'stop', text: '已停止' }
      if (tab.status === 'failed') return { cls: 'err', text: '失败' }
      return { cls: 'ok', text: '完成' + (tab.exitCode !== null && tab.exitCode !== undefined ? ' ' + tab.exitCode : '') }
    }
    if (tab.kind === 'log') {
      if (tab.status === 'failed') return { cls: 'err', text: '跟踪失败' }
      if (tab.status === 'waiting') return { cls: 'wait', text: '等待日志' }
      return { cls: 'ok', text: '跟踪中' }
    }
    if (tab.status === 'disconnected') return { cls: 'err', text: '已断开' }
    if (tab.alive) return tab.shell === 'ssh' ? { cls: 'ssh', text: 'SSH' } : { cls: 'ok', text: '运行中' }
    return { cls: 'stop', text: tab.exitCode !== null && tab.exitCode !== undefined ? '退出 ' + tab.exitCode : '已退出' }
  }

  function renderTabChip(tab, paneKey, isActive) {
    const st = statusInfo(tab)
    const renaming = rename && rename.tabId === tab.tabId
    return (
      <div
        key={tab.tabId}
        role="tab"
        aria-selected={isActive}
        className={'evr-tab' + (isActive ? ' on' : '') + (tab.kind === 'log' ? ' evr-tab-log' : '')}
        title={tab.title + ' · ' + st.text + ' · ' + (tab.remote ? 'SSH ' + tab.remote : '本地')}
        onClick={() => selectTab(paneKey, tab.tabId)}
        onDoubleClick={() => startRename(tab)}
      >
        {renaming ? (
          <input
            className="evr-rename"
            autoFocus
            value={rename.value}
            maxLength={60}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              const r = { tabId: tab.tabId, value: e.target.value }
              applyRename(r)
            }}
            onBlur={() => commitRename()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                e.stopPropagation()
                commitRename()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                cancelRename()
              }
            }}
          />
        ) : (
          <>
            <i className={'evr-dot evr-dot-' + st.cls} title={st.text} />
            <span className="evr-tabtitle">{tab.title}</span>
            <button
              type="button"
              className="evr-tabx"
              title={'关闭标签：' + tab.title}
              onClick={(e) => {
                e.stopPropagation()
                closeTab(tab.tabId)
              }}
            >
              <X size={12} />
            </button>
          </>
        )}
      </div>
    )
  }

  function renderPane(paneKey, activeId, activeTab) {
    const st = activeTab ? statusInfo(activeTab) : null
    const canInterrupt =
      activeTab && ((activeTab.kind === 'pty' && activeTab.alive) || (activeTab.kind === 'run' && activeTab.status === 'running'))
    return (
      <section
        key={paneKey}
        className="evr-pane"
        data-pane={paneKey}
        onMouseDown={() => {
          if (focusPaneRef.current !== paneKey) applyFocusPane(paneKey)
        }}
      >
        <div className="evr-panehead">
          <div className="evr-tabs" role="tablist" aria-label={paneKey === 'a' ? '终端标签' : '分屏终端标签'}>
            {tabs.map((tab) => renderTabChip(tab, paneKey, tab.tabId === activeId))}
          </div>
          <div className="evr-paneacts">
            {activeTab && (
              <button className="evr-iconbtn" title="滚动到底部 (Ctrl+End)" onClick={() => {
                const term = termsRef.current.get(activeId)?.term
                term?.scrollToBottom()
                term?.focus()
              }}>
                <ArrowDownToLine size={15} />
              </button>
            )}
            {activeTab && st ? (
              <span className={'evr-status evr-status-' + st.cls} title={'状态：' + st.text}>
                {st.text}
              </span>
            ) : null}
            {activeTab && activeTab.remote && st?.cls !== 'ssh' ? (
              <span className="evr-status evr-status-ssh" title={'目标主机：SSH · ' + activeTab.remote}>
                SSH
              </span>
            ) : null}
            {canInterrupt ? (
              <button className="evr-iconbtn" title="发送 Ctrl+C 中断当前进程" onClick={() => interruptTab(activeTab.tabId)}>
                <StopCircle size={14} />
              </button>
            ) : null}
            {activeTab && activeTab.kind === 'run' && activeTab.status === 'running' ? (
              <button
                className="evr-iconbtn evr-danger"
                title={'停止运行（目标：' + (activeTab.targetLabel || targetLong(activeTab.remote)) + '）'}
                onClick={() => stopRunTab(activeTab.tabId)}
              >
                <Square size={13} />
              </button>
            ) : null}
            {activeTab && activeTab.kind === 'run' && activeTab.status !== 'running' ? (
              <button className="evr-iconbtn" title="重跑此运行配置" onClick={() => rerunRunTab(activeTab)}>
                <RotateCw size={14} />
              </button>
            ) : null}
            {activeTab && activeTab.kind === 'run' && activeTab.logFile ? (
              <button className="evr-iconbtn" title="跟踪此运行的日志文件" onClick={() => openLogTab(activeTab.logFile, '').catch(reportError)}>
                <ScrollText size={14} />
              </button>
            ) : null}
            {activeTab ? (
              <button className="evr-iconbtn" title="清屏" onClick={() => clearTerm(activeTab.tabId)}>
                <Trash2 size={14} />
              </button>
            ) : null}
            {activeTab ? (
              <button className="evr-iconbtn" title="重命名标签（也可双击标签）" onClick={() => startRename(activeTab)}>
                <Pencil size={13} />
              </button>
            ) : null}
            {activeTab ? (
              <button className="evr-iconbtn" title={'关闭当前标签：' + activeTab.title} onClick={() => closeTab(activeTab.tabId)}>
                <X size={14} />
              </button>
            ) : null}
          </div>
        </div>
        <div className="evr-panebody">
          <div className="evr-termhost" ref={paneKey === 'a' ? paneAEl : paneBEl} />
          {!activeTab ? (
            <div className="evr-paneempty">
              <TerminalIcon size={22} strokeWidth={1.5} />
              <p>{paneKey === 'b' ? '右侧分屏暂无终端' : '暂无终端会话'}</p>
              <div className="evr-emptybtns">
                <button className="evr-btn" title="新建本地 PowerShell 终端" onClick={() => openPty({ shell: 'powershell', remoteName: '', pane: paneKey }).catch(reportError)}>
                  <Plus size={13} />
                  <span>PowerShell</span>
                </button>
                <button className="evr-btn" title="新建本地 cmd 终端" onClick={() => openPty({ shell: 'cmd', remoteName: '', pane: paneKey }).catch(reportError)}>
                  <Plus size={13} />
                  <span>cmd</span>
                </button>
                {remote ? (
                  <button
                    className="evr-btn"
                    title={'新建 SSH 终端（' + remote + '）'}
                    onClick={() => openPty({ shell: 'ssh', remoteName: remote, pane: paneKey }).catch(reportError)}
                  >
                    <Plus size={13} />
                    <span>SSH</span>
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      </section>
    )
  }

  const tabA = tabs.find((t) => t.tabId === activeTabs.a) || null
  const tabB = split ? tabs.find((t) => t.tabId === activeTabs.b) || null : null
  const activeCfg = configs.find((c) => c.configId === activeConfigId) || configs[0] || null

  return (
    <div
      ref={rootRef}
      className="evr-root"
      style={{ display: visible ? 'flex' : 'none' }}
      onKeyDown={onRootKeyDown}
      data-evr-project={id}
    >
      <div className="evr-bar" role="toolbar" aria-label="终端工具条">
        <span className="evr-brand" title="Evident 终端与运行">
          <TerminalIcon size={15} />
          终端
        </span>
        <HostBadge remote="" small />
        {remote ? <HostBadge remote={remote} small /> : null}
        <span className="evr-sep" />
        <button
          className="evr-btn"
          title="新建本地 PowerShell 终端"
          onClick={() => openPty({ shell: 'powershell', remoteName: '' }).catch(reportError)}
        >
          <Plus size={14} />
          <span>PS</span>
        </button>
        <button
          className="evr-btn"
          title="新建本地 cmd 终端"
          onClick={() => openPty({ shell: 'cmd', remoteName: '' }).catch(reportError)}
        >
          <Plus size={14} />
          <span>CMD</span>
        </button>
        <button
          className="evr-btn"
          disabled={!remote}
          title={remote ? '新建 SSH 终端（' + remote + '）' : '请先连接 SSH 后再新建 SSH 终端'}
          onClick={() => {
            if (remoteRef.current) openPty({ shell: 'ssh', remoteName: remoteRef.current }).catch(reportError)
            else reportError('请先连接 SSH')
          }}
        >
          <Plus size={14} />
          <span>SSH</span>
        </button>
        <button
          className={'evr-btn' + (split ? ' on' : '')}
          title={split ? '取消终端分屏' : '终端分屏（左右两栏）'}
          onClick={toggleSplit}
        >
          <Columns2 size={14} />
          <span>{split ? '合并' : '分屏'}</span>
        </button>
        <button
          className={'evr-btn' + (find.open ? ' on' : '')}
          title="搜索当前终端内容 (Ctrl+F)"
          onClick={() => (find.open ? closeSearch() : openSearch())}
        >
          <Search size={14} />
        </button>
        <button className="evr-btn" title={'缩小终端字体（当前 ' + fontSize + 'px）'} onClick={() => applyFontSize((s) => s - 1)}>
          <ZoomOut size={14} />
        </button>
        <button className="evr-btn" title={'放大终端字体（当前 ' + fontSize + 'px）'} onClick={() => applyFontSize((s) => s + 1)}>
          <ZoomIn size={14} />
        </button>
        <button
          className="evr-btn"
          title={'重置字体并适配容器（当前 ' + fontSize + 'px）'}
          onClick={() => {
            applyFontSize(13)
            setTimeout(() => fitVisible(), 20)
          }}
        >
          <RefreshCw size={14} />
        </button>
        <span className="evr-grow" />
        <button
          className={'evr-btn evr-primary' + (panel === 'run' ? ' on' : '')}
          title={
            '运行配置：运行 / 停止 / 重跑（Ctrl+F2 运行当前配置：' + (activeCfg ? activeCfg.name : '未选择') + '）'
          }
          onClick={() => togglePanel('run')}
        >
          <Play size={14} />
          <span>运行</span>
        </button>
        <button
          className={'evr-btn' + (panel === 'fav' ? ' on' : '')}
          title="项目命令收藏夹（点击后填写参数并确认目标主机）"
          onClick={() => togglePanel('fav')}
        >
          <Star size={14} />
          <span>收藏</span>
        </button>
        <button
          className={'evr-btn' + (panel === 'history' ? ' on' : '')}
          title="命令历史（点击后确认再发送）"
          onClick={() => togglePanel('history')}
        >
          <History size={14} />
          <span>历史</span>
        </button>
        <button
          className={'evr-btn' + (panel === 'gpu' ? ' on' : '')}
          title="GPU 状态面板（nvidia-smi，仅可见时每 3 秒刷新）"
          onClick={() => togglePanel('gpu')}
        >
          <Cpu size={14} />
          <span>GPU</span>
        </button>
        <button
          className="evr-btn"
          title={activeCfg ? '编辑当前运行配置' : '新建运行配置'}
          onClick={() => openConfigDialog(activeCfg, { remote: remoteRef.current || '' })}
        >
          <Settings size={14} />
        </button>
      </div>

      {find.open ? (
        <div className="evr-find" onMouseDown={(e) => e.stopPropagation()}>
          <Search size={13} />
          <input
            ref={searchInputRef}
            value={find.q}
            placeholder="在当前终端中搜索"
            title="搜索当前聚焦的终端标签"
            onChange={(e) => {
              const q = e.target.value
              applyFind((f) => ({ ...f, q }))
              doFind(q, false, true)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                doFind(find.q, e.shiftKey, false)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                closeSearch()
              }
            }}
          />
          <button
            className={find.caseSensitive ? 'on' : ''}
            title="区分大小写"
            onClick={() => {
              const v = !find.caseSensitive
              applyFind((f) => ({ ...f, caseSensitive: v }))
              if (find.q) doFind(find.q, false, false, v)
            }}
          >
            Aa
          </button>
          <button title="上一个匹配 (Shift+Enter)" onClick={() => doFind(find.q, true, false)}>
            <ChevronUp size={14} />
          </button>
          <button title="下一个匹配 (Enter)" onClick={() => doFind(find.q, false, false)}>
            <ChevronDown size={14} />
          </button>
          <button title="关闭搜索 (Esc)" onClick={closeSearch}>
            <X size={14} />
          </button>
        </div>
      ) : null}

      {panel === 'run' ? (
        <RunPanel
          configs={configs}
          activeConfig={activeCfg}
          tabs={tabs}
          connectedRemote={remote || ''}
          onSelect={applyActiveConfig}
          onRun={(c) => runConfig(c)}
          onStop={stopRunTab}
          onRerun={(c) => rerunConfig(c)}
          onEdit={(c) => openConfigDialog(c)}
          onNew={() => openConfigDialog(null, { remote: remoteRef.current || '' })}
          onDelete={deleteConfig}
          onTail={(file) => openLogTab(file, '').catch(reportError)}
          onClose={() => applyPanel('')}
        />
      ) : null}
      {panel === 'gpu' ? (
        <GpuPanel
          gpu={gpu}
          gpuTarget={gpuTarget}
          remote={remote || ''}
          onTarget={(v) => setGpuTarget(v)}
          onRefresh={() => setGpuNonce((n) => n + 1)}
          onClose={() => applyPanel('')}
        />
      ) : null}
      {panel === 'fav' ? (
        <FavoritesPanel
          favorites={favorites}
          onRun={(f) => setDialog({ type: 'favRun', key: rand(), favorite: f })}
          onEdit={(f) => setDialog({ type: 'fav', key: rand(), initial: { ...f } })}
          onAdd={() =>
            setDialog({
              type: 'fav',
              key: rand(),
              initial: { favId: '', name: '', remote: remoteRef.current || '', command: '' },
            })
          }
          onDelete={deleteFavorite}
          onClose={() => applyPanel('')}
        />
      ) : null}
      {panel === 'history' ? (
        <HistoryPanel
          history={history}
          onReplay={(h) => setDialog({ type: 'histRun', key: rand(), entry: h })}
          onFavorite={(h) =>
            setDialog({
              type: 'fav',
              key: rand(),
              initial: {
                favId: '',
                name: String(h.text || '').slice(0, 28),
                remote: h.remote || '',
                command: h.text,
              },
            })
          }
          onClear={() =>
            setDialog({
              type: 'confirm',
              key: rand(),
              title: '清空命令历史',
              message: '确定清空本项目全部命令历史吗？此操作不可撤销。',
              confirmLabel: '清空',
              danger: true,
              onConfirm: async () => {
                const res = await invoke('runner', { id: idRef.current, op: 'historyClear' })
                applyHistory(res && Array.isArray(res.history) ? res.history : [])
                setDialog(null)
              },
            })
          }
          onClose={() => applyPanel('')}
        />
      ) : null}

      {error ? (
        <div className="evr-error" role="alert">
          <span>{error}</span>
          <button className="evr-iconbtn" title="关闭提示" onClick={clearError}>
            <X size={13} />
          </button>
        </div>
      ) : null}

      <div className="evr-panes">
        {renderPane('a', activeTabs.a, tabA)}
        {split ? renderPane('b', activeTabs.b, tabB) : null}
      </div>

      {visible && dialog && dialog.type === 'config' ? (
        <ConfigDialog
          key={dialog.key}
          id={id}
          initial={dialog.initial}
          connectedRemote={remote || ''}
          localRoot={localRef.current}
          folder={folderRef.current}
          onCancel={() => setDialog(null)}
          onSave={saveConfigFromDialog}
        />
      ) : null}
      {visible && dialog && dialog.type === 'fav' ? (
        <FavoriteDialog
          key={dialog.key}
          initial={dialog.initial}
          connectedRemote={remote || ''}
          onCancel={() => setDialog(null)}
          onSave={saveFavoriteFromDialog}
        />
      ) : null}
      {visible && dialog && dialog.type === 'favRun' ? (
        <FavoriteRunDialog
          key={dialog.key}
          favorite={dialog.favorite}
          connectedRemote={remote || ''}
          onCancel={() => setDialog(null)}
          onSend={(preview) => sendFavorite(dialog.favorite, preview)}
        />
      ) : null}
      {visible && dialog && dialog.type === 'histRun' ? (
        <HistoryRunDialog
          key={dialog.key}
          entry={dialog.entry}
          connectedRemote={remote || ''}
          onCancel={() => setDialog(null)}
          onSend={sendHistoryEntry}
        />
      ) : null}
      {visible && dialog && dialog.type === 'confirm' ? (
        <ConfirmDialog
          key={dialog.key}
          title={dialog.title}
          message={dialog.message}
          detail={dialog.detail}
          confirmLabel={dialog.confirmLabel}
          danger={dialog.danger}
          onCancel={() => setDialog(null)}
          onConfirm={dialog.onConfirm}
        />
      ) : null}
    </div>
  )
}
