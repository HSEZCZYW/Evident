import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import Papa from 'papaparse'
import { createPortal } from 'react-dom'
import {
  Folder,
  FolderOpen,
  File,
  FileCode2,
  FileText,
  FileImage,
  ChevronRight,
  ChevronDown,
  RefreshCw,
  Search,
  Save,
  SaveAll,
  X,
  Pin,
  PinOff,
  Columns2,
  Rows2,
  Square,
  PanelLeft,
  PanelLeftClose,
  Upload,
  Download,
  FolderPlus,
  FilePlus2,
  Trash2,
  Copy,
  Scissors,
  ClipboardPaste,
  Pencil,
  Terminal,
  Play,
  Settings2,
  ScrollText,
  Send,
  Eye,
  Code2,
  Table2,
  Image as ImageIcon,
  MapPin,
  HardDrive,
  Server,
  Monitor,
  Check,
  AlertTriangle,
  RotateCcw,
  ZoomIn,
  ZoomOut,
  ExternalLink,
  Loader2,
  FileSearch,
  LocateFixed,
  CircleAlert,
  CheckCircle2,
  FolderInput,
  Info,
} from 'lucide-react'
import { invoke, useApp } from './ui'
import { monaco } from './monaco'
import { Markdown } from './Notes'
import './desk.css'

/* ------------------------------ 通用工具 ------------------------------ */

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg)$/i
const MD_EXT = /\.(md|markdown)$/i
const CSV_EXT = /\.(csv|tsv)$/i
const PY_EXT = /\.py$/i
const TEXT_EXT =
  /\.(txt|md|markdown|csv|tsv|json|jsonl|py|js|jsx|mjs|cjs|ts|tsx|css|scss|less|html|htm|xml|yml|yaml|toml|ini|cfg|conf|sh|bash|zsh|ps1|bat|cmd|r|jl|m|c|h|cpp|hpp|java|go|rs|rb|php|sql|tex|bib|log|out|err|dat|tab|gitignore|env)$/i

const errText = (e) => {
  let s = e?.message || String(e || '未知错误')
  s = s.replace(/^Error invoking remote method '[^']+':\s*/i, '').replace(/^Error:\s*/i, '')
  return s
}
const baseName = (p) => {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean)
  return parts.pop() || String(p || '')
}
const dirOf = (p, isRemote) => {
  const s = String(p || '')
  const idx = isRemote ? s.lastIndexOf('/') : Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  if (idx < 0) return s
  if (idx === 0) return isRemote ? '/' : s[0]
  if (idx === 2 && /^[A-Za-z]:/.test(s)) return s.slice(0, 3)
  return s.slice(0, idx)
}
const joinPath = (dir, name, isRemote) => {
  const sep = isRemote ? '/' : dir.includes('\\') ? '\\' : '/'
  if (!dir) return name
  return dir.endsWith('/') || dir.endsWith('\\') ? dir + name : dir + sep + name
}
const extOf = (name) => {
  const m = String(name || '').match(/\.([^.]+)$/)
  return m ? m[1].toLowerCase() : ''
}
const fileKind = (name) => {
  if (/\.pdf$/i.test(name)) return 'pdf'
  if (IMAGE_EXT.test(name)) return 'image'
  return 'text'
}
const langOf = (name) => {
  const x = extOf(name)
  const map = {
    py: 'python',
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    ts: 'typescript',
    tsx: 'typescript',
    json: 'json',
    jsonl: 'json',
    md: 'markdown',
    markdown: 'markdown',
    css: 'css',
    scss: 'scss',
    less: 'less',
    html: 'html',
    htm: 'html',
    xml: 'xml',
    svg: 'xml',
    yml: 'yaml',
    yaml: 'yaml',
    sh: 'shell',
    bash: 'shell',
    zsh: 'shell',
    ps1: 'powershell',
    bat: 'bat',
    cmd: 'bat',
    c: 'c',
    h: 'c',
    cpp: 'cpp',
    hpp: 'cpp',
    java: 'java',
    go: 'go',
    rs: 'rust',
    r: 'r',
    jl: 'julia',
    sql: 'sql',
    tex: 'latex',
    bib: 'latex',
    csv: 'plaintext',
    tsv: 'plaintext',
    txt: 'plaintext',
    log: 'plaintext',
    ini: 'ini',
    toml: 'ini',
    cfg: 'ini',
    conf: 'ini',
  }
  return map[x] || 'plaintext'
}
const samePathClient = (a, b, isRemote) => {
  if (isRemote) return a === b
  return String(a).toLowerCase() === String(b).toLowerCase()
}
const deskScopeFor = (id, remoteName) => `${id}::${remoteName || ''}`
const deskTabKey = (id, remoteName, file) =>
  `${remoteName ? 'remote' : 'local'}::${id}::${remoteName || ''}::${file}`
const hasDeskDrag = (e) => {
  const types = e.dataTransfer?.types
  if (!types) return false
  try {
    return Array.from(types).includes('application/x-evident-desk')
  } catch {
    return false
  }
}

let deskThemeReady = false
function ensureDeskTheme() {
  if (deskThemeReady) return
  deskThemeReady = true
  try {
    monaco.editor.defineTheme('desk-dark', {
      base: 'vs-dark',
      inherit: true,
      rules: [
          { token: 'comment', foreground: '868a91' },
          { token: 'keyword', foreground: 'cf8e6d' },
          { token: 'string', foreground: '6aab73' },
          { token: 'number', foreground: '2aacb8' },
          { token: 'type', foreground: 'bcbec4' },
      ],
      colors: {
          'editor.background': '#1e1f22',
          'editor.foreground': '#bcbec4',
        'editorLineNumber.foreground': '#5b6372',
        'editorLineNumber.activeForeground': '#aab4c5',
        'editor.selectionBackground': '#2f5d8a99',
        'editor.inactiveSelectionBackground': '#2f5d8a55',
        'editor.lineHighlightBackground': '#252930',
        'editorCursor.foreground': '#7cc4ff',
        'editorIndentGuide.background1': '#343842',
        'editorIndentGuide.activeBackground1': '#4a5260',
        'editorWhitespace.foreground': '#3c4250',
        'editorBracketMatch.background': '#2f5d8a55',
        'editorBracketMatch.border': '#6cb6ff',
        'editorWidget.background': '#252930',
        'editorWidget.border': '#3b404b',
        'editorSuggestWidget.background': '#252930',
        'editorSuggestWidget.border': '#3b404b',
        'editorHoverWidget.background': '#252930',
        'editorHoverWidget.border': '#3b404b',
        'scrollbarSlider.background': '#4a526088',
        'scrollbarSlider.hoverBackground': '#5c667a',
        'scrollbarSlider.activeBackground': '#6cb6ff88',
        'editorGutter.background': '#1e2025',
      },
    })
  } catch {
    /* 主题不可用时使用内置深色 */
  }
}

/* ------------------------------ 弹窗 ------------------------------ */

function DeskModal({ title, children, footer, onClose, width = 420, className = '' }) {
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose?.()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])
  return (
    <div
      className="desk-modal-mask"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose?.()
      }}
    >
      <div
        className={'desk-modal ' + className}
        style={{ width: `min(${width}px, calc(100vw - 24px))` }}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="desk-modal-head">
          <span className="desk-modal-title" title={title}>
            {title}
          </span>
          <button type="button" className="desk-icon-btn" title="关闭" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
        <div className="desk-modal-body">{children}</div>
        {footer && <div className="desk-modal-foot">{footer}</div>}
      </div>
    </div>
  )
}

/* ------------------------------ 编辑器 ------------------------------ */

function EditorPane({ tab, model, onFocus, onSelection, onCursor }) {
  const hostRef = useRef(null)
  const editorRef = useRef(null)
  const viewRef = useRef(new Map())
  const lastKeyRef = useRef(null)
  const cbRef = useRef({})
  cbRef.current = { tab, onFocus, onSelection, onCursor }

  ensureDeskTheme()

  useEffect(() => {
    if (!hostRef.current) return
    let editor
    try {
      editor = monaco.editor.create(hostRef.current, {
        theme: 'desk-dark',
        automaticLayout: true,
        fontSize: 14,
        lineHeight: 22,
        fontFamily: 'Consolas, "Cascadia Code", "Microsoft YaHei", monospace',
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        smoothScrolling: true,
        cursorBlinking: 'smooth',
        renderLineHighlight: 'all',
        tabSize: 2,
        insertSpaces: true,
        wordWrap: 'off',
        padding: { top: 6, bottom: 18 },
        scrollbar: { verticalScrollbarSize: 9, horizontalScrollbarSize: 9 },
        overviewRulerLanes: 0,
        hideCursorInOverviewRuler: true,
        bracketPairColorization: { enabled: true },
        guides: { bracketPairs: true, indentation: true },
        stickyScroll: { enabled: false },
        fixedOverflowWidgets: true,
      })
    } catch {
      return
    }
    editorRef.current = editor
    const focusSub = editor.onDidFocusEditorWidget(() => cbRef.current.onFocus?.())
    const selSub = editor.onDidChangeCursorSelection(() => {
      const key = cbRef.current.tab?.key
      if (!key) return
      const m = editor.getModel()
      const sel = editor.getSelection()
      const text = sel && !sel.isEmpty() && m ? m.getValueInRange(sel) : ''
      cbRef.current.onSelection?.(key, text)
      const pos = editor.getPosition()
      if (pos) cbRef.current.onCursor?.(key, pos)
    })
    return () => {
      try {
        if (lastKeyRef.current) viewRef.current.set(lastKeyRef.current, editor.saveViewState())
      } catch {
        /* 忽略 */
      }
      focusSub.dispose()
      selSub.dispose()
      editor.dispose()
      editorRef.current = null
    }
  }, [])

  useEffect(() => {
    const editor = editorRef.current
    if (!editor) return
    const prev = lastKeyRef.current
    const nextKey = tab?.key || null
    if (prev && prev !== nextKey && editor.getModel()) {
      try {
        viewRef.current.set(prev, editor.saveViewState())
      } catch {
        /* 忽略 */
      }
    }
    try {
      if (editor.getModel() !== (model || null)) editor.setModel(model || null)
    } catch {
      /* 忽略 */
    }
    lastKeyRef.current = nextKey
    if (model && nextKey) {
      const vs = viewRef.current.get(nextKey)
      if (vs) {
        try {
          editor.restoreViewState(vs)
        } catch {
          /* 忽略 */
        }
      }
      const pos = editor.getPosition()
      if (pos) cbRef.current.onCursor?.(nextKey, pos)
    }
  }, [tab?.key, model])

  return (
    <div
      className="desk-editor-host"
      ref={hostRef}
      onMouseDown={() => onFocus?.()}
      onFocus={() => onFocus?.()}
    />
  )
}

/* ------------------------------ 预览 ------------------------------ */

function ImagePreview({ tab }) {
  const [zoom, setZoom] = useState(1)
  if (tab.loading) {
    return (
      <div className="desk-preview-state">
        <Loader2 size={18} className="desk-spin" />
        <span>正在读取图片…</span>
      </div>
    )
  }
  if (tab.error) {
    return (
      <div className="desk-preview-state desk-error" title={tab.error}>
        <CircleAlert size={18} />
        <span>{tab.error}</span>
      </div>
    )
  }
  if (!tab.dataUrl) return <div className="desk-preview-state">暂无图片数据</div>
  return (
    <div className="desk-image-preview">
      <div className="desk-preview-tools">
        <button
          type="button"
          className="desk-icon-btn"
          title="缩小图片"
          onClick={() => setZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
        >
          <ZoomOut size={14} />
        </button>
        <span className="desk-zoom-label" title="当前缩放">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          className="desk-icon-btn"
          title="放大图片"
          onClick={() => setZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
        >
          <ZoomIn size={14} />
        </button>
        <button
          type="button"
          className="desk-small-btn"
          title="恢复 100% 缩放"
          onClick={() => setZoom(1)}
        >
          1:1
        </button>
      </div>
      <div className="desk-image-scroll">
        <img
          className="desk-preview-img"
          src={tab.dataUrl}
          alt={tab.name}
          title={tab.name}
          draggable={false}
          style={{ width: `${zoom * 100}%` }}
        />
      </div>
    </div>
  )
}

function pdfToUrl(data) {
  if (!data) return { url: '', revoke: null }
  if (typeof data === 'string') {
    if (/^(data:|blob:|file:)/i.test(data)) return { url: data, revoke: null }
    if (data.trimStart().startsWith('%PDF')) {
      const url = URL.createObjectURL(new Blob([data], { type: 'application/pdf' }))
      return { url, revoke: url }
    }
    if (/^[A-Za-z0-9+/=\s]+$/.test(data) && data.length > 80) {
      return { url: 'data:application/pdf;base64,' + data.replace(/\s+/g, ''), revoke: null }
    }
    return { url: data, revoke: null }
  }
  if (data instanceof Uint8Array) {
    const url = URL.createObjectURL(new Blob([data], { type: 'application/pdf' }))
    return { url, revoke: url }
  }
  if (data instanceof ArrayBuffer) {
    const url = URL.createObjectURL(new Blob([data], { type: 'application/pdf' }))
    return { url, revoke: url }
  }
  if (typeof data === 'object') {
    if (typeof data.url === 'string') return pdfToUrl(data.url)
    if (typeof data.dataUrl === 'string') return pdfToUrl(data.dataUrl)
    if (typeof data.base64 === 'string') return pdfToUrl('data:application/pdf;base64,' + data.base64)
    if (data.data) return pdfToUrl(data.data)
  }
  return { url: '', revoke: null }
}

function PdfPreview({ tab }) {
  const [url, setUrl] = useState('')
  const [err, setErr] = useState('')
  useEffect(() => {
    let revoke = null
    try {
      const r = pdfToUrl(tab.pdfData)
      setUrl(r.url)
      revoke = r.revoke
      setErr('')
    } catch (e) {
      setErr(errText(e))
    }
    return () => {
      if (revoke) URL.revokeObjectURL(revoke)
    }
  }, [tab.pdfData])
  if (tab.loading) {
    return (
      <div className="desk-preview-state">
        <Loader2 size={18} className="desk-spin" />
        <span>正在加载 PDF…</span>
      </div>
    )
  }
  if (tab.error || err) {
    return (
      <div className="desk-preview-state desk-error" title={tab.error || err}>
        <CircleAlert size={18} />
        <span>{tab.error || err}</span>
      </div>
    )
  }
  if (!url) {
    return (
      <div className="desk-preview-state">
        <FileText size={18} />
        <span>{tab.pdfData?.opened ? '已在独立窗口打开 PDF' : 'PDF 预览不可用，请下载后查看'}</span>
      </div>
    )
  }
  return (
    <div className="desk-pdf-preview">
      <iframe className="desk-pdf-frame" src={url} title={tab.name} />
    </div>
  )
}

function CsvPreview({ tab, onPlot, onNotify }) {
  const parsed = useMemo(() => {
    const text = (tab.text || '').slice(0, 2_000_000)
    try {
      return { ...Papa.parse(text, { preview: 201, skipEmptyLines: 'greedy' }), parseError: '' }
    } catch (e) {
      return { data: [], errors: [], parseError: errText(e) }
    }
  }, [tab.text])
  const rows = Array.isArray(parsed.data) ? parsed.data : []
  const firstError = parsed.parseError || parsed.errors?.[0]?.message || ''
  return (
    <div className="desk-table-preview">
      <div className="desk-preview-tools">
        <button
          type="button"
          className="desk-small-btn desk-accent-btn"
          title="将当前 CSV/TSV 文本送到绘图平台"
          onClick={() => {
            if (typeof onPlot === 'function') onPlot({ name: tab.name, text: tab.text })
            else onNotify?.('绘图接口不可用')
          }}
        >
          <Table2 size={13} />
          <span>送到绘图平台</span>
        </button>
        <span className="desk-preview-note" title="仅预览前 200 行">
          预览前 200 行 · {rows.length} 行{firstError ? ' · ' + firstError : ''}
        </span>
      </div>
      {rows.length === 0 ? (
        <div className="desk-preview-state">没有可显示的表格数据</div>
      ) : (
        <div className="desk-table-scroll">
          <table className="desk-table">
            <tbody>
              {rows.map((r, i) => (
                <tr key={i} className={i === 0 ? 'desk-table-head' : ''}>
                  <td className="desk-table-index" title={'第 ' + (i + 1) + ' 行'}>
                    {i === 0 ? '#' : i}
                  </td>
                  {(Array.isArray(r) ? r : [r]).map((v, j) => {
                    const s = v === null || v === undefined ? '' : String(v)
                    return i === 0 ? (
                      <th key={j} title={s}>
                        {s}
                      </th>
                    ) : (
                      <td key={j} title={s}>
                        {s}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function MarkdownPreview({ tab }) {
  return (
    <div className="desk-md-preview">
      <Markdown text={tab.text || ''} />
    </div>
  )
}

/* ------------------------------ 快速定位 ------------------------------ */

function QuickPalette({ id, remote, localRoot, folder, defaultSide, onPick, onClose }) {
  const [side, setSide] = useState(defaultSide)
  const [q, setQ] = useState('')
  const [index, setIndex] = useState(0)
  const [state, setState] = useState({ files: [], loading: false, error: '', truncated: false, total: 0 })
  const inputRef = useRef(null)
  const root = side === 'remote' ? folder : localRoot
  const targetRemote = side === 'remote' ? remote : ''
  const canRemote = !!remote && !!folder

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  useEffect(() => {
    let cancelled = false
    const timer = setTimeout(
      async () => {
        if (!root) {
          setState({ files: [], loading: false, error: '请先选择项目根目录', truncated: false, total: 0 })
          return
        }
        setState((s) => ({ ...s, loading: true, error: '' }))
        try {
          const res = await invoke('desk', { id, op: 'find', remote: targetRemote, root, query: q })
          if (cancelled) return
          setState({
            files: Array.isArray(res.files) ? res.files : [],
            loading: false,
            error: '',
            truncated: !!res.truncated,
            total: Number(res.total) || 0,
          })
          setIndex(0)
        } catch (e) {
          if (cancelled) return
          setState({ files: [], loading: false, error: errText(e), truncated: false, total: 0 })
        }
      },
      q ? 160 : 20,
    )
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [q, id, targetRemote, root])

  const pick = (f) => {
    if (!f) return
    onPick({ ...f, side, remote: targetRemote })
  }
  const switchSide = (next) => {
    if (next === side) return
    setSide(next)
    setQ('')
    setIndex(0)
    setState({ files: [], loading: true, error: '', truncated: false, total: 0 })
  }

  return (
    <DeskModal title="快速定位文件" width={560} onClose={onClose}>
      <div className="desk-palette">
        {canRemote && (
          <div className="desk-seg">
            <button
              type="button"
              title="在本地根目录中定位"
              className={side === 'local' ? 'desk-on' : ''}
              onClick={() => switchSide('local')}
            >
              <Monitor size={12} /> 本地
            </button>
            <button
              type="button"
              title="在远程根目录中定位"
              className={side === 'remote' ? 'desk-on' : ''}
              onClick={() => switchSide('remote')}
            >
              <Server size={12} /> 远程
            </button>
          </div>
        )}
        <div className="desk-palette-input">
          <Search size={14} />
          <input
            ref={inputRef}
            title="输入文件名或路径片段"
            placeholder={root ? `在 ${root} 中搜索文件…` : '请先选择根目录'}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setIndex((i) => Math.min(state.files.length - 1, i + 1))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setIndex((i) => Math.max(0, i - 1))
              } else if (e.key === 'Enter') {
                e.preventDefault()
                if (state.files[index] || state.files[0]) pick(state.files[index] || state.files[0])
              }
            }}
          />
          {state.loading && <Loader2 size={14} className="desk-spin" />}
        </div>
        <div className="desk-palette-list">
          {state.error ? (
            <div className="desk-palette-empty desk-error" title={state.error}>
              {state.error}
            </div>
          ) : state.files.length === 0 && !state.loading ? (
            <div className="desk-palette-empty">没有匹配的文件</div>
          ) : (
            state.files.map((f, i) => (
              <button
                type="button"
                key={f.file}
                title={f.file}
                className={'desk-palette-row' + (i === index ? ' desk-on' : '')}
                onMouseEnter={() => setIndex(i)}
                onClick={() => pick(f)}
              >
                {IMAGE_EXT.test(f.name) || /\.pdf$/i.test(f.name) ? (
                  <ImageIcon size={13} />
                ) : /\.(py|js|jsx|ts|tsx|c|cpp|java|go|rs|r|jl|sh)$/i.test(f.name) ? (
                  <FileCode2 size={13} />
                ) : (
                  <FileText size={13} />
                )}
                <span className="desk-palette-name">{f.name}</span>
                <span className="desk-palette-rel" title={f.rel}>
                  {f.rel}
                </span>
              </button>
            ))
          )}
        </div>
        <div className="desk-palette-foot" title="索引限制：最多扫描 5000 个文件，跳过依赖和版本控制目录">
          {state.loading
            ? '正在扫描…'
            : state.error
              ? state.error
              : `显示 ${state.files.length} / ${state.total || state.files.length} 个文件${state.truncated ? '（已达扫描上限）' : ''}`}
        </div>
      </div>
    </DeskModal>
  )
}

/* ------------------------------ 全项目搜索 / 批量替换 ------------------------------ */

function SearchPanel({ id, remote, localRoot, folder, defaultSide, onPick, onChanged, onClose }) {
  const [side, setSide] = useState(defaultSide)
  const [query, setQuery] = useState('')
  const [replacement, setReplacement] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [regex, setRegex] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [result, setResult] = useState(null)
  const [selected, setSelected] = useState(new Set())
  const [loading, setLoading] = useState(false)
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [notice, setNotice] = useState('')
  const inputRef = useRef(null)
  const root = side === 'remote' ? folder : localRoot
  const targetRemote = side === 'remote' ? remote : ''
  const canRemote = !!remote && !!folder

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  async function runSearch(keepNotice = false) {
    if (!query) {
      setError('请输入搜索内容')
      setResult(null)
      setSelected(new Set())
      return
    }
    if (!root) {
      setError('请先选择项目根目录')
      return
    }
    setLoading(true)
    setError('')
    setConfirming(false)
    if (!keepNotice) setNotice('')
    try {
      const params = {
        id,
        op: 'search',
        remote: targetRemote,
        root,
        query,
        replacement,
        caseSensitive,
        regex,
        wholeWord,
      }
      const res = await invoke('desk', params)
      setResult(res)
      setSelected(new Set((res.files || []).map((f) => f.file)))
    } catch (e) {
      setError(errText(e))
      setResult(null)
      setSelected(new Set())
    } finally {
      setLoading(false)
    }
  }

  async function applyReplace() {
    const files = (result?.files || []).filter((f) => selected.has(f.file))
    if (!files.length) {
      setError('请至少勾选一个文件')
      return
    }
    setApplying(true)
    setError('')
    try {
      const res = await invoke('desk', {
        id,
        op: 'replace',
        remote: targetRemote,
        root,
        query,
        replacement,
        caseSensitive,
        regex,
        wholeWord,
        files: files.map((f) => ({ file: f.file, hash: f.hash })),
      })
      setConfirming(false)
      setNotice(`已在 ${res.files?.length || 0} 个文件中完成 ${res.total || 0} 处替换`)
      onChanged?.(side)
      await runSearch(true)
    } catch (e) {
      setConfirming(false)
      setError(errText(e))
    } finally {
      setApplying(false)
    }
  }

  const files = result?.files || []
  const matches = result?.matches || []
  const allChecked = files.length > 0 && files.every((f) => selected.has(f.file))
  const checkedCount = files.filter((f) => selected.has(f.file)).length
  const toggleFile = (file) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(file)) next.delete(file)
      else next.add(file)
      return next
    })

  return (
    <DeskModal
      title="全项目搜索与批量替换"
      width={780}
      className="desk-search-modal"
      onClose={onClose}
      footer={
        <>
          <div className="desk-search-foot-info" title="跳过依赖、版本控制和数据目录，限制文件规模">
            {result
              ? `扫描 ${result.scanned} 个文件${result.skipped ? `，跳过 ${result.skipped} 个` : ''}${result.truncated ? '（结果已截断）' : ''}`
              : '跳过 node_modules、.git 与 data/results 等数据目录'}
          </div>
          <div className="desk-row">
            {confirming ? (
              <>
                <span className="desk-confirm-text" title="确认后将写入磁盘">
                  确认替换 {checkedCount} 个文件？
                </span>
                <button
                  type="button"
                  className="desk-btn"
                  title="取消替换"
                  disabled={applying}
                  onClick={() => setConfirming(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="desk-btn desk-btn-danger"
                  title="确认写入替换结果"
                  disabled={applying}
                  onClick={applyReplace}
                >
                  {applying ? '替换中…' : '确认替换'}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="desk-btn"
                  title="关闭搜索面板"
                  onClick={onClose}
                >
                  关闭
                </button>
                <button
                  type="button"
                  className="desk-btn desk-btn-primary"
                  title="先预览，再确认写入替换"
                  disabled={!result || !files.length || checkedCount === 0 || loading || applying}
                  onClick={() => setConfirming(true)}
                >
                  <Check size={13} /> 应用替换 ({checkedCount})
                </button>
              </>
            )}
          </div>
        </>
      }
    >
      <div className="desk-search">
        {canRemote && (
          <div className="desk-seg">
            <button
              type="button"
              title="搜索本地项目"
              className={side === 'local' ? 'desk-on' : ''}
              onClick={() => {
                setSide('local')
                setResult(null)
                setNotice('')
              }}
            >
              <Monitor size={12} /> 本地
            </button>
            <button
              type="button"
              title="搜索远程项目"
              className={side === 'remote' ? 'desk-on' : ''}
              onClick={() => {
                setSide('remote')
                setResult(null)
                setNotice('')
              }}
            >
              <Server size={12} /> 远程
            </button>
          </div>
        )}
        <form
          className="desk-search-form"
          onSubmit={(e) => {
            e.preventDefault()
            runSearch()
          }}
        >
          <div className="desk-search-line">
            <span className="desk-search-label">查找</span>
            <input
              ref={inputRef}
              title="搜索内容"
              placeholder="输入关键词或正则表达式"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button
              type="submit"
              className="desk-btn desk-btn-primary"
              title="执行搜索 (Enter)"
              disabled={loading}
            >
              {loading ? <Loader2 size={13} className="desk-spin" /> : <Search size={13} />} 搜索
            </button>
          </div>
          <div className="desk-search-line">
            <span className="desk-search-label">替换</span>
            <input
              title="替换为（可留空表示删除匹配内容）"
              placeholder="替换为…（支持 $1 等正则分组）"
              value={replacement}
              onChange={(e) => setReplacement(e.target.value)}
            />
          </div>
          <div className="desk-search-opts">
            <label title="区分大小写">
              <input
                type="checkbox"
                checked={caseSensitive}
                onChange={(e) => setCaseSensitive(e.target.checked)}
              />
              区分大小写
            </label>
            <label title="将查找内容作为正则表达式">
              <input type="checkbox" checked={regex} onChange={(e) => setRegex(e.target.checked)} />
              正则
            </label>
            <label title="仅匹配完整单词">
              <input
                type="checkbox"
                checked={wholeWord}
                onChange={(e) => setWholeWord(e.target.checked)}
              />
              全词匹配
            </label>
            <span className="desk-search-root" title={root || '未设置根目录'}>
              {root || '未设置根目录'}
            </span>
          </div>
        </form>
        {error && (
          <div className="desk-error desk-search-error" title={error}>
            <CircleAlert size={13} /> {error}
          </div>
        )}
        {notice && (
          <div className="desk-search-notice" title={notice}>
            <CheckCircle2 size={13} /> {notice}
          </div>
        )}
        {result && (
          <div className="desk-search-result">
            <div className="desk-search-summary">
              <span title="匹配总数">
                找到 {result.total} 处匹配，涉及 {files.length} 个文件
              </span>
              {files.length > 1 && (
                <label title="全选或取消全选文件">
                  <input
                    type="checkbox"
                    checked={allChecked}
                    onChange={() =>
                      setSelected(allChecked ? new Set() : new Set(files.map((f) => f.file)))
                    }
                  />
                  全选
                </label>
              )}
            </div>
            <div className="desk-search-files">
              {files.map((f) => (
                <label key={f.file} className="desk-search-file" title={f.file}>
                  <input
                    type="checkbox"
                    checked={selected.has(f.file)}
                    onChange={() => toggleFile(f.file)}
                  />
                  <span className="desk-search-file-name">{f.rel}</span>
                  <span className="desk-search-file-count">{f.count}</span>
                </label>
              ))}
            </div>
            <div className="desk-search-matches">
              {matches.length === 0 ? (
                <div className="desk-palette-empty">没有匹配结果</div>
              ) : (
                matches.map((m, i) => (
                  <button
                    type="button"
                    key={m.file + ':' + m.line + ':' + m.column + ':' + i}
                    className={
                      'desk-match' + (selected.has(m.file) ? '' : ' desk-match-off')
                    }
                    title={`打开 ${m.rel}:${m.line}`}
                    onClick={() => onPick?.(m, side, targetRemote)}
                  >
                    <div className="desk-match-head">
                      <span className="desk-match-loc">
                        {m.rel}:{m.line}:{m.column}
                      </span>
                      <span className="desk-match-word">{m.match}</span>
                    </div>
                    <pre className="desk-match-line desk-match-before">{m.before}</pre>
                    {m.after !== undefined && m.after !== m.before && (
                      <pre className="desk-match-line desk-match-after">{m.after}</pre>
                    )}
                  </button>
                ))
              )}
              {result.truncated && (
                <div className="desk-search-truncated" title="结果已达到规模上限">
                  结果较多，仅显示前 {matches.length} 处匹配，请补充关键词缩小范围。
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </DeskModal>
  )
}

/* ------------------------------ 右键菜单 ------------------------------ */

function DeskContextMenu({ x, y, items, onClose }) {
  const ref = useRef(null)
  useEffect(() => {
    const down = (e) => {
      if (ref.current && ref.current.contains(e.target)) return
      onClose?.()
    }
    const key = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose?.()
      }
    }
    window.addEventListener('mousedown', down, true)
    window.addEventListener('keydown', key, true)
    window.addEventListener('blur', onClose)
    return () => {
      window.removeEventListener('mousedown', down, true)
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose])
  return (
    <div
      className="desk-ctx"
      ref={ref}
      style={{ left: x, top: y }}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((it, i) =>
        it === 'sep' ? (
          <div key={'sep-' + i} className="desk-ctx-sep" />
        ) : (
          <button
            type="button"
            key={it.label + '-' + i}
            title={it.title || it.label}
            disabled={!!it.disabled}
            className={'desk-ctx-item' + (it.danger ? ' desk-danger' : '')}
            onClick={() => {
              onClose?.()
              it.onClick?.()
            }}
          >
            {it.icon && <it.icon size={13} />}
            <span>{it.label}</span>
          </button>
        ),
      )}
    </div>
  )
}

/* ------------------------------ 文件树面板 ------------------------------ */

function TreePanel({
  id,
  side,
  root,
  remoteName,
  remoteHost = '',
  refreshKey,
  reveal,
  onOpenFile,
  onSelectDir,
  onTransfer,
  onRoots,
  onCommand,
  onPathsRenamed,
  onPathsDeleted,
  bumpTree,
  toast,
  transferDest,
  onBeforeRename,
}) {
  const isRemote = side === 'remote'
  const [dirs, setDirs] = useState({})
  const dirsRef = useRef({})
  const [expanded, setExpanded] = useState(() => new Set(root ? [root] : []))
  const expandedRef = useRef(expanded)
  const [selected, setSelected] = useState(new Set())
  const selectedRef = useRef(selected)
  const [clip, setClip] = useState(null)
  const [ctxMenu, setCtxMenu] = useState(null)
  const [modal, setModal] = useState(null)
  const [dropPath, setDropPath] = useState(null)
  const [busy, setBusy] = useState(false)
  const panelRef = useRef(null)
  const genRef = useRef(0)
  const scopeRef = useRef('')
  const inflightRef = useRef(new Map())
  const anchorRef = useRef(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const changeExpanded = (fn) => {
    const next = fn(new Set(expandedRef.current))
    expandedRef.current = next
    setExpanded(next)
  }
  const changeSelected = (value) => {
    const next = value instanceof Set ? value : new Set(value)
    selectedRef.current = next
    setSelected(next)
  }
  const updateDirs = (fn) => {
    const next = fn(dirsRef.current)
    dirsRef.current = next
    setDirs(next)
  }

  function loadDir(dir, opts = {}) {
    if (!dir) return Promise.resolve()
    const gen = opts.gen ?? genRef.current
    if (!opts.force) {
      if (dirsRef.current[dir]?.loaded) return Promise.resolve()
      const running = inflightRef.current.get(dir)
      if (running) return running
    }
    updateDirs((prev) => ({ ...prev, [dir]: { ...(prev[dir] || {}), loading: true, error: '' } }))
    let promise
    promise = (async () => {
      try {
        const res = await invoke('desk', { id, op: 'list', remote: remoteName, path: dir })
        if (gen !== genRef.current) return
        updateDirs((prev) => ({
          ...prev,
          [dir]: {
            entries: Array.isArray(res.entries) ? res.entries : [],
            loaded: true,
            loading: false,
            error: '',
            path: res.path || dir,
          },
        }))
      } catch (e) {
        if (gen !== genRef.current) return
        updateDirs((prev) => ({
          ...prev,
          [dir]: { ...(prev[dir] || {}), loading: false, loaded: false, error: errText(e) },
        }))
      }
    })()
    inflightRef.current.set(dir, promise)
    promise.then(
      () => {
        if (inflightRef.current.get(dir) === promise) inflightRef.current.delete(dir)
      },
      () => {
        if (inflightRef.current.get(dir) === promise) inflightRef.current.delete(dir)
      },
    )
    return promise
  }

  useEffect(() => {
    const key = `${side}|${remoteName}|${root || ''}`
    const gen = ++genRef.current
    const rootChanged = scopeRef.current !== key
    scopeRef.current = key
    inflightRef.current.clear()
    setCtxMenu(null)
    setDropPath(null)
    if (rootChanged) {
      dirsRef.current = {}
      setDirs({})
      const init = root ? new Set([root]) : new Set()
      expandedRef.current = init
      setExpanded(init)
      const empty = new Set()
      selectedRef.current = empty
      setSelected(empty)
      anchorRef.current = null
      setClip(null)
      setModal(null)
    }
    if (!root) return
    if (isRemote && !remoteName) return
    if (!rootChanged) {
      for (const p of [...expandedRef.current]) {
        if (p !== root && dirsRef.current[p]?.loaded) loadDir(p, { force: true, gen })
      }
    }
    loadDir(root, { force: true, gen })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [side, remoteName, root, refreshKey])

  useEffect(() => {
    if (!reveal || reveal.side !== side || !reveal.token || !root) return
    if (isRemote && (!remoteName || reveal.remote !== remoteName)) return
    let cancelled = false
    const gen = genRef.current
    const target = reveal.path
    const local = !isRemote
    const parentOf = (p) => {
      const s = String(p || '')
      const i = Math.max(s.lastIndexOf('/'), local ? s.lastIndexOf('\\') : -1)
      if (i < 0) return s
      if (i === 0) return local ? s[0] : '/'
      if (i === 2 && /^[A-Za-z]:/.test(s)) return s.slice(0, 3)
      return s.slice(0, i)
    }
    const norm = (p) => (local ? String(p).replace(/\\/g, '/').toLowerCase() : String(p))
    ;(async () => {
      const rootN = norm(root)
      const targetN = norm(target)
      const prefix = rootN.endsWith('/') ? rootN : rootN + '/'
      if (!(targetN === rootN || targetN.startsWith(prefix))) {
        onSelectDir?.(side, root)
        return
      }
      const chain = []
      let cur = parentOf(target)
      let guard = 0
      while (cur && guard++ < 100) {
        const cn = norm(cur)
        if (cn === rootN) {
          chain.unshift(root)
          break
        }
        if (!cn.startsWith(prefix)) break
        chain.unshift(cur)
        const next = parentOf(cur)
        if (next === cur) break
        cur = next
      }
      if (!chain.length || norm(chain[0]) !== rootN) chain.unshift(root)
      await loadDir(root, { gen })
      if (cancelled || gen !== genRef.current) return
      let ok = true
      for (const dir of chain) {
        if (cancelled || gen !== genRef.current) return
        changeExpanded((s) => {
          s.add(dir)
          return s
        })
        if (norm(dir) !== rootN) await loadDir(dir, { gen })
        if (!dirsRef.current[dir]?.loaded) ok = false
      }
      if (cancelled || gen !== genRef.current) return
      if (ok) {
        changeSelected(new Set([target]))
        anchorRef.current = target
        onSelectDir?.(side, parentOf(target) || root)
      }
      requestAnimationFrame(() => {
        if (cancelled) return
        const nodes = panelRef.current?.querySelectorAll('[data-desk-path]')
        if (!nodes) return
        for (const el of nodes) {
          if (el.getAttribute('data-desk-path') === target) {
            el.scrollIntoView({ block: 'nearest' })
            break
          }
        }
      })
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal?.token, side, root, remoteName])

  const rows = []
  const flatEntries = []
  function walkDir(dir, depth) {
    const cell = dirs[dir]
    if (!cell) {
      rows.push({ kind: 'msg', key: dir + '|wait', depth, text: '加载中…' })
      return
    }
    if (cell.error) rows.push({ kind: 'msg', key: dir + '|err', depth, text: cell.error, error: true })
    if (!cell.entries && cell.loading) {
      rows.push({ kind: 'msg', key: dir + '|load', depth, text: '加载中…' })
    }
    if (cell.entries) {
      if (!cell.entries.length && depth > 0) {
        rows.push({ kind: 'msg', key: dir + '|empty', depth, text: '（空目录）' })
      }
      for (const entry of cell.entries) {
        const row = { kind: 'entry', entry, depth, index: flatEntries.length, key: entry.path }
        rows.push(row)
        flatEntries.push(row)
        if (entry.dir && expanded.has(entry.path)) walkDir(entry.path, depth + 1)
      }
    }
  }
  if (root) walkDir(root, 0)

  function toggleExpand(path) {
    if (expandedRef.current.has(path)) {
      changeExpanded((s) => {
        s.delete(path)
        return s
      })
    } else {
      changeExpanded((s) => {
        s.add(path)
        return s
      })
      loadDir(path)
    }
  }

  function toggleSelect(path) {
    changeSelected((() => {
      const next = new Set(selectedRef.current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      anchorRef.current = path
      return next
    })())
  }

  function handleRowClick(e, entry) {
    if (e.shiftKey && anchorRef.current) {
      const a = flatEntries.findIndex((r) => r.entry.path === anchorRef.current)
      const b = flatEntries.findIndex((r) => r.entry.path === entry.path)
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a]
        changeSelected(new Set(flatEntries.slice(lo, hi + 1).map((r) => r.entry.path)))
        return
      }
    }
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(selectedRef.current)
      if (next.has(entry.path)) next.delete(entry.path)
      else next.add(entry.path)
      changeSelected(next)
      anchorRef.current = entry.path
      return
    }
    changeSelected(new Set([entry.path]))
    anchorRef.current = entry.path
    if (entry.dir) {
      onSelectDir?.(side, entry.path)
      toggleExpand(entry.path)
    } else {
      onOpenFile?.(entry.path, entry.name)
    }
  }

  function openMenu(e, entry) {
    e.preventDefault()
    e.stopPropagation()
    let targets
    if (entry) {
      if (!selectedRef.current.has(entry.path)) {
        changeSelected(new Set([entry.path]))
        anchorRef.current = entry.path
        targets = [entry.path]
      } else {
        targets = [...selectedRef.current]
      }
    } else {
      targets = []
    }
    const dir = entry ? (entry.dir ? entry.path : dirOf(entry.path, isRemote)) : root
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - 244))
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - 440))
    setCtxMenu({ x, y, entry, targets, dir })
  }

  async function copyPaths(paths) {
    const text = paths.join('\n')
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        document.execCommand('copy')
        ta.remove()
      } catch {
        /* 忽略 */
      }
    }
    toast?.('已复制路径')
  }

  async function doReveal(file) {
    try {
      await invoke('desk', { id, op: 'reveal', remote: '', file })
    } catch (e) {
      toast?.(errText(e))
    }
  }

  function locateEntry(entry, dir) {
    if (dir) {
      changeExpanded((s) => {
        s.add(dir)
        return s
      })
      loadDir(dir)
    }
    changeSelected(new Set([entry.path]))
    anchorRef.current = entry.path
    onSelectDir?.(side, dir || root)
    requestAnimationFrame(() => {
      const nodes = panelRef.current?.querySelectorAll('[data-desk-path]')
      if (!nodes) return
      for (const el of nodes) {
        if (el.getAttribute('data-desk-path') === entry.path) {
          el.scrollIntoView({ block: 'nearest' })
          break
        }
      }
    })
  }

  async function pickRoot() {
    try {
      const dir = await invoke('desk', {
        id,
        op: 'pickFolder',
        remote: '',
        defaultPath: root || undefined,
      })
      if (dir) onRoots?.({ local: dir })
    } catch (e) {
      toast?.(errText(e))
    }
  }

  function openNew(kind, dir) {
    setModal({
      kind,
      title: kind === 'newFile' ? '新建文件' : '新建文件夹',
      label: '名称',
      value: '',
      placeholder: kind === 'newFile' ? '例如 analysis.py' : '新文件夹',
      dir,
      error: '',
    })
  }
  function openRename(target) {
    setModal({
      kind: 'rename',
      title: '重命名',
      label: '新名称',
      value: baseName(target),
      placeholder: '新名称',
      from: target,
      error: '',
    })
  }
  function openDest(kind, sources) {
    setModal({
      kind,
      title: kind === 'move' ? '移动到目录' : '复制到目录',
      label: '目标目录（绝对路径）',
      value: root,
      placeholder: root,
      sources,
      error: '',
    })
  }

  async function pasteInto(destDir) {
    if (!clip || !destDir) return
    const sameHost = clip.side === side && (side === 'local' || clip.remoteName === remoteName)
    if (!sameHost) {
      if (clip.side === 'local' && side === 'remote') {
        if (!remoteName || !remoteHost) {
          toast?.('请先连接远程主机')
          return
        }
        onTransfer?.({ upload: true, files: clip.paths, dest: destDir })
        toast?.(`已提交上传 ${clip.paths.length} 项`)
      } else if (clip.side === 'remote' && side === 'local') {
        if (!remoteHost) {
          toast?.('请先连接远程主机')
          return
        }
        if (clip.remoteName && clip.remoteName !== remoteHost) {
          toast?.('主机已切换，已取消粘贴')
          return
        }
        onTransfer?.({ upload: false, files: clip.paths, dest: destDir })
        toast?.(`已提交下载 ${clip.paths.length} 项`)
      } else {
        toast?.('无法粘贴：来源与目标主机不同')
      }
      return
    }
    setBusy(true)
    try {
      const res = await invoke('desk', {
        id,
        op: clip.cut ? 'move' : 'copy',
        remote: remoteName,
        root,
        sources: clip.paths,
        dest: destDir,
      })
      if (clip.cut) {
        for (const src of clip.paths) {
          const to = joinPath(destDir, baseName(src), isRemote)
          onPathsRenamed?.(src, to, { side, remote: isRemote ? remoteName : '' })
        }
        setClip(null)
      }
      bumpTree?.(side)
      toast?.(clip.cut ? '已移动' : '已复制')
      return res
    } catch (e) {
      toast?.(errText(e))
    } finally {
      setBusy(false)
    }
  }

  async function doDelete(paths) {
    if (!paths.length) return
    setBusy(true)
    try {
      await invoke('desk', { id, op: 'delete', remote: remoteName, root, paths })
      changeSelected(new Set())
      anchorRef.current = null
      setClip((c) => {
        if (!c) return c
        const rest = c.paths.filter((p) => !paths.some((d) => samePathClient(p, d, isRemote) || p.startsWith(d + (isRemote ? '/' : '\\'))))
        return rest.length ? { ...c, paths: rest } : null
      })
      onPathsDeleted?.(paths, { side, remote: isRemote ? remoteName : '' })
      bumpTree?.(side)
      toast?.(`已移入回收站（${paths.length} 项）`)
    } catch (e) {
      if (errText(e) !== '已取消删除') toast?.(errText(e))
    } finally {
      setBusy(false)
    }
  }

  async function submitModal() {
    if (!modal || busy) return
    const m = modal
    const value = String(m.value || '').trim()
    if (m.kind === 'root') {
      if (!value.startsWith('/')) {
        setModal({ ...m, error: '请输入以 / 开头的远程绝对路径' })
        return
      }
      setModal(null)
      onRoots?.({ folder: value })
      return
    }
    if (!value) {
      setModal({ ...m, error: '请输入内容' })
      return
    }
    if (m.kind !== 'move' && m.kind !== 'copy') {
      if (/[\\/:*?"<>|]/.test(value) || value === '.' || value === '..' || /[. ]$/.test(value)) {
        setModal({ ...m, error: '名称无效：不能包含 / \\ : * ? " < > |，且不能以点或空格结尾' })
        return
      }
    } else if (!value.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(value)) {
      setModal({ ...m, error: '请输入绝对路径' })
      return
    }
    setBusy(true)
    try {
      if (m.kind === 'newFile') {
        const res = await invoke('desk', {
          id,
          op: 'createFile',
          remote: remoteName,
          parent: m.dir,
          name: value,
        })
        setModal(null)
        changeExpanded((s) => {
          s.add(m.dir)
          return s
        })
        bumpTree?.(side)
        loadDir(m.dir, { force: true })
        if (res?.path) onOpenFile?.(res.path, value)
        toast?.('已创建文件')
      } else if (m.kind === 'newFolder') {
        await invoke('desk', { id, op: 'mkdir', remote: remoteName, parent: m.dir, name: value })
        setModal(null)
        changeExpanded((s) => {
          s.add(m.dir)
          return s
        })
        bumpTree?.(side)
        loadDir(m.dir, { force: true })
        toast?.('已创建文件夹')
      } else if (m.kind === 'rename') {
        const res = await invoke('desk', {
          id,
          op: 'rename',
          remote: remoteName,
          root,
          from: m.from,
          name: value,
        })
        setModal(null)
        bumpTree?.(side)
        if (res?.path) {
          onPathsRenamed?.(m.from, res.path, { side, remote: isRemote ? remoteName : '' })
          changeSelected(new Set([res.path]))
          anchorRef.current = res.path
        }
        toast?.('已重命名')
      } else if (m.kind === 'move' || m.kind === 'copy') {
        const res = await invoke('desk', {
          id,
          op: m.kind,
          remote: remoteName,
          root,
          sources: m.sources,
          dest: value,
        })
        setModal(null)
        bumpTree?.(side)
        if (m.kind === 'move') {
          for (const src of m.sources) {
            const to = joinPath(value, baseName(src), isRemote)
            onPathsRenamed?.(src, to, { side, remote: isRemote ? remoteName : '' })
          }
          setClip((c) => (c && c.side === side ? null : c))
        }
        toast?.(m.kind === 'move' ? '已移动' : '已复制')
        return res
      }
    } catch (e) {
      setModal({ ...m, error: errText(e) })
    } finally {
      setBusy(false)
    }
  }

  async function handleDrop(e, destDir) {
    if (!hasDeskDrag(e)) return
    e.preventDefault()
    e.stopPropagation()
    setDropPath(null)
    let data
    try {
      data = JSON.parse(e.dataTransfer.getData('application/x-evident-desk') || '{}')
    } catch {
      return
    }
    if (!data || data.source === side || !Array.isArray(data.files) || !data.files.length) return
    if (!destDir) return
    if (data.source === 'local') {
      if (side !== 'remote' || !remoteName || !remoteHost) {
        toast?.('请先连接远程主机')
        return
      }
    } else if (data.source === 'remote') {
      if (side !== 'local' || !remoteHost) {
        toast?.('请先连接远程主机')
        return
      }
      if (data.remoteName && data.remoteName !== remoteHost) {
        toast?.('主机已切换，已取消传输')
        return
      }
    } else {
      return
    }
    try {
      const r = onTransfer?.({
        upload: data.source === 'local',
        files: data.files,
        dest: destDir,
      })
      if (r && typeof r.then === 'function') await r
      toast?.(
        data.source === 'local'
          ? `已提交上传 ${data.files.length} 项到 ${destDir}`
          : `已提交下载 ${data.files.length} 项到 ${destDir}`,
      )
    } catch (err) {
      toast?.('传输失败：' + errText(err))
    }
  }

  const ctxItems = []
  if (ctxMenu) {
    const { entry, targets, dir } = ctxMenu
    const delTargets = targets.filter((p) => !samePathClient(p, root, isRemote))
    const canPaste = !!clip && !!dir
    if (entry && !entry.dir) {
      ctxItems.push({
        label: '打开',
        icon: FileCode2,
        title: '在编辑器中打开 ' + entry.name,
        onClick: () => onOpenFile?.(entry.path, entry.name),
      })
    }
    if (entry && entry.dir) {
      ctxItems.push({
        label: '在此新建文件',
        icon: FilePlus2,
        title: '在 ' + entry.path + ' 中新建文件',
        onClick: () => openNew('newFile', entry.path),
      })
      ctxItems.push({
        label: '在此新建文件夹',
        icon: FolderPlus,
        title: '在 ' + entry.path + ' 中新建文件夹',
        onClick: () => openNew('newFolder', entry.path),
      })
    } else if (!entry) {
      ctxItems.push({
        label: '新建文件',
        icon: FilePlus2,
        title: '在根目录新建文件',
        onClick: () => openNew('newFile', root),
      })
      ctxItems.push({
        label: '新建文件夹',
        icon: FolderPlus,
        title: '在根目录新建文件夹',
        onClick: () => openNew('newFolder', root),
      })
    }
    ctxItems.push({
      label: '粘贴',
      icon: ClipboardPaste,
      title: clip ? `粘贴到 ${dir}` : '剪贴板为空',
      disabled: !canPaste,
      onClick: () => pasteInto(dir),
    })
    ctxItems.push('sep')
    ctxItems.push({
      label: '重命名',
      icon: Pencil,
      title: targets.length === 1 ? '重命名所选项目' : '请选择单个项目',
      disabled: targets.length !== 1 || samePathClient(targets[0], root, isRemote),
      onClick: () => openRename(targets[0]),
    })
    ctxItems.push({
      label: '复制',
      icon: Copy,
      title: '复制所选项目（可粘贴到当前或另一侧树）',
      disabled: !targets.length,
      onClick: () => {
        setClip({ side, remoteName, root, paths: targets, cut: false })
        toast?.(`已复制 ${targets.length} 项到内部剪贴板`)
      },
    })
    ctxItems.push({
      label: '剪切',
      icon: Scissors,
      title: '剪切所选项目',
      disabled: !targets.length,
      onClick: () => {
        setClip({ side, remoteName, root, paths: targets, cut: true })
        toast?.(`已剪切 ${targets.length} 项`)
      },
    })
    ctxItems.push({
      label: '移动到…',
      icon: FolderInput,
      title: '移动所选项目到指定目录',
      disabled: !targets.length,
      onClick: () => openDest('move', targets.filter((p) => !samePathClient(p, root, isRemote))),
    })
    ctxItems.push({
      label: '复制到…',
      icon: Copy,
      title: '复制所选项目到指定目录',
      disabled: !targets.some((p) => !samePathClient(p, root, isRemote)),
      onClick: () => openDest('copy', targets.filter((p) => !samePathClient(p, root, isRemote))),
    })
    ctxItems.push({
      label: '删除',
      icon: Trash2,
      danger: true,
      title: isRemote ? '移入远程隐藏回收站（需二次确认）' : '移入系统回收站（需二次确认）',
      disabled: !delTargets.length,
      onClick: () => doDelete(delTargets),
    })
    ctxItems.push('sep')
    ctxItems.push({
      label: '复制路径',
      icon: MapPin,
      title: '复制所选项目的绝对路径',
      disabled: !targets.length,
      onClick: () => copyPaths(targets),
    })
    if (entry && entry.dir) {
      ctxItems.push({
        label: '设为根目录',
        icon: FolderOpen,
        title: '将此目录设为文件树根目录',
        onClick: () => onRoots?.(side === 'local' ? { local: entry.path } : { folder: entry.path }),
      })
    }
    if (entry) {
      ctxItems.push({
        label: '定位文件',
        icon: LocateFixed,
        title: '在文件树中展开并选中',
        onClick: () => locateEntry(entry, dir),
      })
      if (!isRemote) {
        ctxItems.push({
          label: '在文件管理器中显示',
          icon: ExternalLink,
          title: '在系统文件管理器中显示',
          onClick: () => doReveal(entry.path),
        })
      }
    }
    ctxItems.push({
      label: '在此开终端',
      icon: Terminal,
      title: '在终端中进入 ' + (dir || root),
      onClick: () => onCommand?.({ type: 'cd', remote: remoteName, file: dir || root, text: '' }),
    })
    if (transferDest && remoteHost) {
      ctxItems.push({
        label: isRemote ? '下载到本地目录' : '上传到远程目录',
        icon: isRemote ? Download : Upload,
        title: (isRemote ? '下载到 ' : '上传到 ') + transferDest,
        disabled: !targets.length,
        onClick: () => {
          onTransfer?.({ upload: !isRemote, files: targets, dest: transferDest })
          toast?.(`已提交${isRemote ? '下载' : '上传'} ${targets.length} 项`)
        },
      })
    }
  }

  const rootLabel = root || (isRemote ? '（未设置远程根目录）' : '（未选择本地根目录）')
  return (
    <section className="desk-tree-panel" ref={panelRef}>
      <div className="desk-tree-head">
        <span className="desk-tree-title" title={isRemote ? `远程文件树 ${remoteName || '未连接'}` : '本地文件树'}>
          {isRemote ? <Server size={13} /> : <Monitor size={13} />}
          <span>{isRemote ? '远程' : '本地'}</span>
          {isRemote && remoteName && (
            <em className="desk-tree-host" title={remoteName}>
              {remoteName}
            </em>
          )}
        </span>
        <div className="desk-tree-actions">
          {isRemote ? (
            <button
              type="button"
              className="desk-icon-btn"
              title="编辑远程根目录"
              disabled={!remoteName}
              onClick={() =>
                setModal({
                  kind: 'root',
                  title: '远程根目录',
                  label: '远程绝对路径',
                  value: root || '',
                  placeholder: '/home/user/project',
                  error: '',
                })
              }
            >
              <Pencil size={13} />
            </button>
          ) : (
            <button
              type="button"
              className="desk-icon-btn"
              title="选择本地根目录"
              onClick={pickRoot}
            >
              <FolderOpen size={13} />
            </button>
          )}
          <button
            type="button"
            className="desk-icon-btn"
            title="刷新文件树"
            disabled={!root || (isRemote && !remoteName)}
            onClick={() => bumpTree?.(side)}
          >
            <RefreshCw size={13} />
          </button>
        </div>
      </div>
      <div
        className={
          'desk-tree-root' +
          (selected.has(root) ? ' desk-selected' : '') +
          (dropPath === root ? ' desk-drop' : '')
        }
        title={rootLabel}
        onClick={() => {
          if (!root) return
          changeSelected(new Set([root]))
          anchorRef.current = root
          onSelectDir?.(side, root)
        }}
        onContextMenu={(e) => (root ? openMenu(e, null) : e.preventDefault())}
        onDragOver={(e) => {
          if (!root || !hasDeskDrag(e)) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          setDropPath(root)
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) setDropPath((p) => (p === root ? null : p))
        }}
        onDrop={(e) => handleDrop(e, root)}
      >
        <HardDrive size={12} className="desk-root-icon" />
        <span className="desk-root-path">{root ? <><b>{baseName(root) || root}</b>　{root}</> : rootLabel}</span>
        {isRemote && !remoteName && <span className="desk-root-warn">未连接</span>}
        <span className="desk-drop-hint">拖入传输</span>
      </div>
      {(!root || (isRemote && !remoteName)) && (
        <div className="desk-tree-empty" title={isRemote ? '请先连接 SSH 或设置远程根目录' : '请选择本地根目录'}>
          {isRemote ? (
            <>
              <Server size={16} />
              <span>{remoteName ? '请设置远程根目录' : '请先连接 SSH 主机'}</span>
            </>
          ) : (
            <>
              <Folder size={16} />
              <span>请选择本地根目录</span>
            </>
          )}
        </div>
      )}
      <div
        className="desk-tree-list"
        role="tree"
        aria-label={isRemote ? '远程文件树' : '本地文件树'}
        onContextMenu={(e) => {
          if (e.target === e.currentTarget && root) openMenu(e, null)
        }}
      >
        {root &&
          remoteName !== undefined &&
          (isRemote ? remoteName : true) &&
          rows.map((row) => {
            if (row.kind === 'msg') {
              return (
                <div
                  key={row.key}
                  className={'desk-tree-msg' + (row.error ? ' desk-error' : '')}
                  style={{ paddingLeft: 12 + row.depth * 12 }}
                  title={row.text}
                >
                  {row.text}
                </div>
              )
            }
            const e = row.entry
            const sel = selected.has(e.path)
            const act = expanded.has(e.path)
            const isDrop = dropPath === e.path && e.dir
            return (
              <div
                key={e.path}
                data-desk-path={e.path}
                role="treeitem"
                aria-expanded={e.dir ? act : undefined}
                aria-selected={sel}
                title={e.path}
                draggable
                onDragStart={(ev) => {
                  const targets = (selectedRef.current.has(e.path)
                    ? [...selectedRef.current]
                    : [e.path]
                  ).filter((p) => !samePathClient(p, root, isRemote))
                  if (!targets.length) {
                    ev.preventDefault()
                    return
                  }
                  try {
                    ev.dataTransfer.effectAllowed = 'copy'
                    ev.dataTransfer.setData(
                      'application/x-evident-desk',
                      JSON.stringify({ source: side, remoteName, root, files: targets }),
                    )
                    ev.dataTransfer.setData('text/plain', targets.join('\n'))
                  } catch {
                    /* 忽略 */
                  }
                }}
                onDragEnd={() => setDropPath(null)}
                onDragOver={(ev) => {
                  if (!e.dir || !hasDeskDrag(ev)) return
                  ev.preventDefault()
                  ev.stopPropagation()
                  ev.dataTransfer.dropEffect = 'copy'
                  setDropPath(e.path)
                }}
                onDragLeave={(ev) => {
                  if (!e.dir) return
                  if (!ev.currentTarget.contains(ev.relatedTarget))
                    setDropPath((p) => (p === e.path ? null : p))
                }}
                onDrop={(ev) => {
                  if (e.dir) handleDrop(ev, e.path)
                }}
                onClick={(ev) => handleRowClick(ev, e)}
                onContextMenu={(ev) => openMenu(ev, e)}
                className={
                  'desk-tree-row' +
                  (sel ? ' desk-selected' : '') +
                  (isDrop ? ' desk-drop' : '')
                }
                style={{ paddingLeft: 4 + row.depth * 12 }}
              >
                <input
                  type="checkbox"
                  className="desk-tree-check"
                  title={'选择 ' + e.name}
                  checked={sel}
                  onClick={(ev) => ev.stopPropagation()}
                  onChange={() => toggleSelect(e.path)}
                />
                <button
                  type="button"
                  className="desk-tree-caret"
                  tabIndex={-1}
                  title={e.dir ? (act ? '折叠目录' : '展开目录') : e.name}
                  onClick={(ev) => {
                    ev.stopPropagation()
                    if (e.dir) toggleExpand(e.path)
                  }}
                >
                  {e.dir ? (
                    act ? (
                      <ChevronDown size={12} />
                    ) : (
                      <ChevronRight size={12} />
                    )
                  ) : (
                    <span className="desk-caret-dot" />
                  )}
                </button>
                {e.dir ? (
                  act ? (
                    <FolderOpen size={14} className="desk-ico-folder" />
                  ) : (
                    <Folder size={14} className="desk-ico-folder" />
                  )
                ) : IMAGE_EXT.test(e.name) || /\.pdf$/i.test(e.name) ? (
                  <ImageIcon size={14} className="desk-ico-image" />
                ) : /\.(py|js|jsx|ts|tsx|mjs|cjs|c|h|cpp|hpp|java|go|rs|r|jl|sh|bash|sql)$/i.test(
                    e.name,
                  ) ? (
                  <FileCode2 size={14} className="desk-ico-code" />
                ) : (
                  <FileText size={14} className="desk-ico-file" />
                )}
                <span className="desk-tree-name">{e.name}</span>
              </div>
            )
          })}
      </div>
      <div className="desk-tree-foot" title="单击打开文件或选择目录；Ctrl/Shift 多选；右键更多操作；可拖拽到另一侧目录传输">
        <span>
          已选 {selected.size} 项
          {clip ? ` · 剪贴板 ${clip.paths.length} 项` : ''}
        </span>
        {busy && <Loader2 size={12} className="desk-spin" />}
      </div>
      {ctxMenu && ctxItems.length > 0 && (
        <DeskContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          items={ctxItems}
          onClose={() => setCtxMenu(null)}
        />
      )}
      {modal && (
        <DeskModal
          title={modal.title}
          width={410}
          onClose={() => !busy && setModal(null)}
          footer={
            <>
              <button
                type="button"
                className="desk-btn"
                title="取消"
                disabled={busy}
                onClick={() => setModal(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="desk-btn desk-btn-primary"
                title="确认"
                disabled={busy}
                onClick={submitModal}
              >
                {busy ? '处理中…' : modal.kind === 'rename' ? '重命名' : modal.kind === 'move' ? '移动' : modal.kind === 'copy' ? '复制' : modal.kind === 'root' ? '应用' : '创建'}
              </button>
            </>
          }
        >
          <form
            className="desk-form"
            onSubmit={(e) => {
              e.preventDefault()
              submitModal()
            }}
          >
            <label className="desk-field">
              <span>{modal.label}</span>
              <input
                autoFocus
                title={modal.title}
                value={modal.value}
                placeholder={modal.placeholder || ''}
                onChange={(e) => setModal((m) => (m ? { ...m, value: e.target.value, error: '' } : m))}
              />
            </label>
            {modal.error && (
              <div className="desk-error desk-form-error" title={modal.error}>
                <AlertTriangle size={13} /> {modal.error}
              </div>
            )}
            {modal.kind !== 'root' && (
              <div className="desk-form-hint" title="按 Enter 确认，Esc 取消">
                按 Enter 确认，Esc 取消
              </div>
            )}
          </form>
        </DeskModal>
      )}
    </section>
  )
}

/* ------------------------------ 主组件 ------------------------------ */

export function Desk({
  id,
  local = '',
  remote = '',
  folder = '',
  onRoots,
  onCommand,
  onTransfer,
  openRequest,
  onCurrent,
  actions,
  statusHost,
  openDocument,
  refresh = 0,
  active = true,
}) {
  const app = useApp() || {}
  const plot = app.plot
  const scope = String(id)
  const connScope = `${id}::${remote || ''}`

  const [tabs, setTabs] = useState([])
  const tabsRef = useRef([])
  const [activeKey, setActiveKey] = useState(null)
  const activeKeyRef = useRef(null)
  const [splitKey, setSplitKey] = useState(null)
  const splitKeyRef = useRef(null)
  const [activePane, setActivePane] = useState(0)
  const activePaneRef = useRef(0)
  const [split, setSplit] = useState('none')
  const splitRef = useRef('none')
  const [autoSave, setAutoSave] = useState(true)
  const autoSaveRef = useRef(true)
  const [treeMode, setTreeMode] = useState(remote ? 'dual' : 'local')
  const treeModeRef = useRef(treeMode)
  const [sidebarWidth, setSidebarWidth] = useState(256)
  const sidebarWidthRef = useRef(256)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [selectedDirs, setSelectedDirs] = useState({ local: local || '', remote: folder || '' })
  const [treeRefresh, setTreeRefresh] = useState({ local: 0, remote: 0 })
  const [reveal, setReveal] = useState(null)
  const [cursorInfo, setCursorInfo] = useState({ line: 1, column: 1, key: null })
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [closeAsk, setCloseAsk] = useState(null)
  const [confirmState, setConfirmState] = useState(null)
  const [toastState, setToastState] = useState(null)
  const [restoring, setRestoring] = useState(false)

  const modelsRef = useRef(new Map())
  const suppressRef = useRef(new Set())
  const draftTimersRef = useRef(new Map())
  const autoTimersRef = useRef(new Map())
  const savingRef = useRef(new Set())
  const queuedSaveRef = useRef(new Set())
  const selectionRef = useRef(new Map())
  const scopeRef = useRef('')
  const metaRef = useRef(null)
  const uiReadyRef = useRef(false)
  const uiSaveTimer = useRef(null)
  const toastTimer = useRef(null)
  const mountedRef = useRef(true)
  const saveTabRef = useRef(() => Promise.resolve(false))
  const openFileRef = useRef(() => Promise.resolve(null))
  const onModelChangeRef = useRef(() => {})
  const localRef = useRef(local)
  const folderRef = useRef(folder)
  const remoteRef = useRef(remote)
  const knownRemotesRef = useRef(new Set())
  const prevRemoteRef = useRef(remote || '')
  const connTokenRef = useRef(0)
  const openReqSeenRef = useRef({ nonce: null, file: '' })
  const revealSeqRef = useRef(0)
  const onCurrentRef = useRef(null)

  localRef.current = local
  folderRef.current = folder
  remoteRef.current = remote
  onCurrentRef.current = onCurrent
  autoSaveRef.current = autoSave
  treeModeRef.current = treeMode
  splitRef.current = split
  sidebarWidthRef.current = sidebarWidth

  const toast = useCallback((text) => {
    if (!text) return
    setToastState({ text: String(text), at: Date.now() })
    clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToastState(null), 3200)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearTimeout(toastTimer.current)
      clearTimeout(uiSaveTimer.current)
    }
  }, [])

  const applyTabs = useCallback((next) => {
    tabsRef.current = next
    setTabs(next)
  }, [])

  const applyPatch = useCallback((key, patch) => {
    let changed = false
    const next = tabsRef.current.map((t) => {
      if (t.key !== key) return t
      const p = typeof patch === 'function' ? patch(t) : patch
      if (!p) return t
      changed = true
      return { ...t, ...p }
    })
    if (changed) {
      tabsRef.current = next
      setTabs(next)
    }
  }, [])

  function setActive(key) {
    activeKeyRef.current = key
    setActiveKey(key)
  }
  function setSplitTab(key) {
    splitKeyRef.current = key
    setSplitKey(key)
  }
  function setPane(pane) {
    activePaneRef.current = pane
    setActivePane(pane)
  }

  function cancelTabTimers(key) {
    const d = draftTimersRef.current.get(key)
    if (d) clearTimeout(d)
    draftTimersRef.current.delete(key)
    const a = autoTimersRef.current.get(key)
    if (a) clearTimeout(a)
    autoTimersRef.current.delete(key)
  }
  function clearAllTimers() {
    for (const t of draftTimersRef.current.values()) clearTimeout(t)
    draftTimersRef.current.clear()
    for (const t of autoTimersRef.current.values()) clearTimeout(t)
    autoTimersRef.current.clear()
  }

  function disposeModels() {
    for (const entry of modelsRef.current.values()) {
      try {
        entry.model.dispose()
      } catch {
        /* 忽略 */
      }
    }
    modelsRef.current.clear()
  }

  function getEntry(key) {
    return modelsRef.current.get(key) || null
  }
  function getModelText(tab) {
    const entry = getEntry(tab.key)
    return entry ? entry.model.getValue() : tab.text
  }

  function ensureModel(tab) {
    let entry = modelsRef.current.get(tab.key)
    if (entry) return entry
    ensureDeskTheme()
    let model
    try {
      const uri = monaco.Uri.parse(
        'inmemory://desk/' +
          encodeURIComponent(tab.scope) +
          '/' +
          encodeURIComponent(tab.key) +
          '/' +
          Math.random().toString(36).slice(2),
      )
      model = monaco.editor.createModel(tab.text || '', langOf(tab.name), uri)
    } catch {
      model = monaco.editor.createModel(tab.text || '', langOf(tab.name))
    }
    entry = { model, key: tab.key }
    modelsRef.current.set(tab.key, entry)
    model.onDidChangeContent(() => {
      onModelChangeRef.current(entry.key, model.getValue())
    })
    return entry
  }

  function applyTextToModel(key, text) {
    const entry = getEntry(key)
    if (!entry) return
    if (entry.model.getValue() === text) return
    suppressRef.current.add(key)
    try {
      entry.model.setValue(text)
    } catch {
      /* 忽略 */
    }
    queueMicrotask(() => suppressRef.current.delete(key))
  }

  function scheduleDraft(key) {
    const old = draftTimersRef.current.get(key)
    if (old) clearTimeout(old)
    const tab = tabsRef.current.find((t) => t.key === key)
    if (!tab || tab.kind !== 'text') return
    const meta = metaRef.current
    if (!meta || meta.id !== tab.id || scopeRef.current !== meta.scope) return
    const timer = setTimeout(async () => {
      draftTimersRef.current.delete(key)
      const cur = tabsRef.current.find((t) => t.key === key)
      const curMeta = metaRef.current
      if (!cur || !curMeta || cur.id !== curMeta.id || scopeRef.current !== curMeta.scope) return
      const curRemote = cur.remote || ''
      try {
        if (!cur.dirty) {
          await invoke('desk', {
            id: curMeta.id,
            op: 'draftDel',
            remote: curRemote,
            file: cur.file,
          })
          return
        }
        const text = getModelText(cur)
        if (text.length > 6 * 1024 * 1024) return
        await invoke('desk', {
          id: curMeta.id,
          op: 'draftSet',
          remote: curRemote,
          file: cur.file,
          text,
          bom: !!cur.bom,
          eol: cur.eol || '\n',
          hash: cur.hash || null,
          updatedAt: Date.now(),
        })
      } catch {
        /* 草稿保存失败不阻塞编辑 */
      }
    }, 350)
    draftTimersRef.current.set(key, timer)
  }

  function scheduleAutoSave(key) {
    const old = autoTimersRef.current.get(key)
    if (old) clearTimeout(old)
    autoTimersRef.current.delete(key)
    if (!autoSaveRef.current) return
    const timer = setTimeout(async () => {
      autoTimersRef.current.delete(key)
      if (!autoSaveRef.current) return
      const tab = tabsRef.current.find((t) => t.key === key)
      const meta = metaRef.current
      if (!tab || !meta || tab.id !== meta.id || metaRef.current !== meta || scopeRef.current !== meta.scope)
        return
      if (!tab.dirty || tab.external || tab.kind !== 'text') return
      if (tab.remote && tab.remote !== (remoteRef.current || '')) return
      if (savingRef.current.has(key)) {
        queuedSaveRef.current.add(key)
        return
      }
      await saveTabRef.current?.(key, { auto: true, silent: true })
    }, 1400)
    autoTimersRef.current.set(key, timer)
  }

  const handleModelChange = (key, value) => {
    if (suppressRef.current.has(key)) return
    const cur = tabsRef.current.find((t) => t.key === key)
    if (!cur || cur.kind !== 'text') return
    const meta = metaRef.current
    if (!meta || cur.id !== meta.id || scopeRef.current !== meta.scope) return
    const dirty = value !== cur.savedText
    applyPatch(key, { text: value, dirty, rev: (cur.rev || 0) + 1 })
    if (dirty) scheduleDraft(key)
    else {
      const old = draftTimersRef.current.get(key)
      if (old) clearTimeout(old)
      draftTimersRef.current.delete(key)
      invoke('desk', {
        id: meta.id,
        op: 'draftDel',
        remote: cur.remote || '',
        file: cur.file,
      }).catch(() => {})
    }
    if (dirty) scheduleAutoSave(key)
  }
  onModelChangeRef.current = handleModelChange

  function saveUiNow() {
    const meta = metaRef.current
    if (!meta || typeof meta !== 'object' || !meta.scope) return
    const all = tabsRef.current.filter((t) => t.id === meta.id && t.scope === deskScopeFor(meta.id, t.remote))
    const groups = new Map()
    const addGroup = (r) => {
      const name = r || ''
      if (!groups.has(name)) groups.set(name, [])
    }
    addGroup(remoteRef.current || '')
    for (const r of knownRemotesRef.current) addGroup(r)
    for (const t of all) addGroup(t.remote || '')
    for (const t of all) groups.get(t.remote || '')?.push(t)
    const active = all.find((t) => t.key === activeKeyRef.current) || null
    const splitT = all.find((t) => t.key === splitKeyRef.current) || null
    for (const [r, list] of groups) {
      const activeInGroup = active && (active.remote || '') === r ? active : null
      const splitInGroup = splitT && (splitT.remote || '') === r ? splitT : null
      const state = {
        tabs: list.map((t) => ({
          file: t.file,
          name: t.name,
          pinned: !!t.pinned,
        })),
        activeKey: activeInGroup ? activeInGroup.file : null,
        splitKey: splitInGroup ? splitInGroup.file : null,
        split: splitRef.current,
        autoSave: autoSaveRef.current,
        treeMode: treeModeRef.current,
        sidebarWidth: sidebarWidthRef.current,
      }
      invoke('desk', { id: meta.id, op: 'uiSet', remote: r, state }).catch(() => {})
    }
  }

  async function loadPreview(key) {
    const tab = tabsRef.current.find((t) => t.key === key)
    const meta = metaRef.current
    if (!tab || !meta || tab.id !== meta.id) return
    const tabScope = tab.scope
    const tabRemote = tab.remote || ''
    const stillThere = () =>
      metaRef.current === meta && tabsRef.current.some((t) => t.key === key && t.scope === tabScope)
    applyPatch(key, { loading: true, error: '' })
    try {
      if (tab.kind === 'image') {
        const res = await invoke('desk', {
          id: meta.id,
          op: 'image',
          remote: tabRemote,
          file: tab.file,
        })
        if (!stillThere()) return
        const cur = tabsRef.current.find((t) => t.key === key)
        if (!cur) return
        applyPatch(key, {
          loading: false,
          dataUrl: res.dataUrl,
          mime: res.mime,
          size: res.size,
          mtimeMs: res.mtimeMs,
        })
      } else if (tab.kind === 'pdf') {
        const res = await invoke('idePdf', {
          id: meta.id,
          file: tab.file,
          remote: tabRemote,
        })
        if (!stillThere()) return
        const cur = tabsRef.current.find((t) => t.key === key)
        if (!cur) return
        applyPatch(key, { loading: false, pdfData: res })
      }
    } catch (e) {
      if (!stillThere()) return
      applyPatch(key, { loading: false, error: errText(e) })
    }
  }

  function focusTab(key, opts = {}) {
    const exists = tabsRef.current.some((t) => t.key === key)
    if (!exists) return
    const main = !!opts.main
    if (
      !main &&
      splitRef.current !== 'none' &&
      activePaneRef.current === 1 &&
      key !== activeKeyRef.current
    ) {
      setSplitTab(key)
      setPane(1)
      return
    }
    if (splitRef.current !== 'none' && key === splitKeyRef.current && key !== activeKeyRef.current) {
      const prev = activeKeyRef.current
      setActive(key)
      setSplitTab(prev && prev !== key ? prev : null)
      setPane(0)
      return
    }
    setPane(0)
    setActive(key)
  }

  async function openFile(file, name, opts = {}) {
    if (!file || typeof file !== 'string') return null
    const meta = metaRef.current
    if (!meta || scopeRef.current !== meta.scope || meta.id !== id) return null
    const { pinned = false, restore = false, quiet = false, main = false, reveal = false } = opts
    let targetRemote = ''
    if (opts.side === 'remote') {
      targetRemote = typeof opts.remote === 'string' ? opts.remote : remoteRef.current || ''
      if (!targetRemote) {
        if (!quiet) toast('请先连接远程主机')
        return null
      }
    } else if (opts.side === 'local') {
      targetRemote = ''
    } else if (typeof opts.remote === 'string') {
      targetRemote = opts.remote
    }
    if (targetRemote) knownRemotesRef.current.add(targetRemote)
    const tabScope = deskScopeFor(meta.id, targetRemote)
    const key = deskTabKey(meta.id, targetRemote, file)
    const tabName = name || baseName(file)
    const revealNow = () => {
      if (!reveal) return
      revealSeqRef.current += 1
      setReveal({
        side: targetRemote ? 'remote' : 'local',
        path: file,
        token: `${Date.now()}:${revealSeqRef.current}`,
        remote: targetRemote,
      })
    }
    const activate = () => {
      if (restore) return
      focusTab(key, { main })
      revealNow()
    }
    const existing = tabsRef.current.find((t) => t.key === key)
    if (existing) {
      activate()
      return key
    }
    const kind = fileKind(tabName)
    const baseTab = {
      key,
      scope: tabScope,
      id: meta.id,
      remote: targetRemote,
      side: targetRemote ? 'remote' : 'local',
      file,
      name: tabName,
    }
    if (kind === 'image' || kind === 'pdf') {
      const tab = {
        ...baseTab,
        kind,
        pinned: !!pinned,
        dirty: false,
        loading: true,
        error: '',
      }
      applyTabs([...tabsRef.current, tab])
      activate()
      loadPreview(key)
      return key
    }
    let res
    try {
      res = await invoke('desk', { id: meta.id, op: 'read', remote: targetRemote, file })
    } catch (e) {
      if (!quiet) toast(errText(e))
      return null
    }
    if (metaRef.current !== meta || scopeRef.current !== meta.scope || meta.id !== id) return null
    if (!res || res.ok === false) {
      if (!quiet) toast(res?.message || '无法打开该文件')
      return null
    }
    let draft = null
    try {
      draft = await invoke('desk', { id: meta.id, op: 'draftGet', remote: targetRemote, file })
    } catch {
      draft = null
    }
    if (metaRef.current !== meta || scopeRef.current !== meta.scope || meta.id !== id) return null
    const again = tabsRef.current.find((t) => t.key === key)
    if (again) {
      activate()
      return key
    }
    let text = res.text
    let dirty = false
    let restored = false
    let bom = !!res.bom
    let eol = res.eol === '\r\n' ? '\r\n' : '\n'
    let external = null
    if (draft && typeof draft.text === 'string' && draft.text !== res.text) {
      text = draft.text
      dirty = true
      restored = true
      bom = !!draft.bom
      eol = draft.eol === '\r\n' ? '\r\n' : '\n'
      if (draft.hash !== res.hash) {
        external = { ...res, ok: true }
      }
    } else if (draft && typeof draft.text === 'string' && draft.text === res.text) {
      invoke('desk', { id: meta.id, op: 'draftDel', remote: targetRemote, file }).catch(() => {})
    }
    const tab = {
      ...baseTab,
      kind: 'text',
      text,
      savedText: res.text,
      dirty,
      restored,
      pinned: !!pinned,
      hash: res.hash,
      bom,
      eol,
      mixedEol: !!res.mixedEol,
      size: res.size,
      mtimeMs: res.mtimeMs,
      external,
      rev: 0,
      saving: false,
      lang: langOf(tabName),
      view: 'source',
    }
    ensureModel(tab)
    applyTabs([...tabsRef.current, tab])
    if (!restore) {
      activate()
      if (restored) toast('已恢复未保存的草稿：' + tabName)
    }
    return key
  }
  openFileRef.current = openFile

  function finalizeClose(key) {
    const tab = tabsRef.current.find((t) => t.key === key)
    if (!tab) return
    cancelTabTimers(key)
    savingRef.current.delete(key)
    queuedSaveRef.current.delete(key)
    const entry = getEntry(key)
    if (entry) {
      try {
        entry.model.dispose()
      } catch {
        /* 忽略 */
      }
      modelsRef.current.delete(key)
    }
    selectionRef.current.delete(key)
    const meta = metaRef.current
    if (meta && tab.kind === 'text') {
      invoke('desk', {
        id: meta.id,
        op: 'draftDel',
        remote: tab.remote || '',
        file: tab.file,
      }).catch(() => {})
    }
    const prev = tabsRef.current
    const idx = prev.findIndex((t) => t.key === key)
    const next = prev.filter((t) => t.key !== key)
    applyTabs(next)
    if (activeKeyRef.current === key) {
      const nextActive = next[Math.min(idx, next.length - 1)]?.key || next[0]?.key || null
      if (nextActive && nextActive === splitKeyRef.current) {
        setSplitTab(null)
      }
      setActive(nextActive)
    }
    if (splitKeyRef.current === key) {
      const nextSecond = next.find((t) => t.key !== activeKeyRef.current)?.key || null
      setSplitTab(nextSecond)
    }
  }

  function requestClose(key) {
    const tab = tabsRef.current.find((t) => t.key === key)
    if (!tab) return
    if (tab.kind === 'text' && (tab.dirty || getModelText(tab) !== tab.savedText)) {
      setCloseAsk({ key, name: tab.name })
    } else finalizeClose(key)
  }

  function registerFailure(key, hasExternal) {
    applyPatch(key, { saving: false })
  }

  async function saveTab(key, opts = {}) {
    const tab = tabsRef.current.find((t) => t.key === key)
    if (!tab || tab.kind !== 'text') return true
    const meta = metaRef.current
    if (!meta || scopeRef.current !== meta.scope || tab.id !== meta.id || metaRef.current !== meta) {
      toast('主机或项目已切换，已取消保存')
      return false
    }
    const tabRemote = tab.remote || ''
    if (tabRemote && tabRemote !== (remoteRef.current || '')) {
      toast('远程主机未连接，已取消保存：' + tabRemote)
      return false
    }
    if (savingRef.current.has(key)) {
      queuedSaveRef.current.add(key)
      return false
    }
    const entry = getEntry(key)
    const text = entry ? entry.model.getValue() : tab.text
    if (text.includes('\0')) {
      if (!opts.silent) toast('文本包含空字符，无法保存')
      return false
    }
    if (text.length > 6 * 1024 * 1024) {
      if (!opts.silent) toast('文件超过 6 MB 编辑上限')
      return false
    }
    const force = !!opts.force
    const external = tab.external
    let expectedHash
    if (force) {
      if (external && external.reason === 'missing') expectedHash = null
      else if (external && typeof external.hash === 'string') expectedHash = external.hash
      else expectedHash = tab.hash
    }
    savingRef.current.add(key)
    applyPatch(key, { saving: true })
    let res = null
    let failed = false
    try {
      const payload = {
        id: meta.id,
        op: 'save',
        remote: tabRemote,
        file: tab.file,
        text,
        hash: tab.hash,
        bom: !!tab.bom,
        eol: tab.eol === '\r\n' ? '\r\n' : '\n',
        force,
      }
      if (force) payload.expectedHash = expectedHash === undefined ? null : expectedHash
      res = await invoke('desk', payload)
    } catch (e) {
      failed = true
      savingRef.current.delete(key)
      if (metaRef.current === meta && scopeRef.current === meta.scope) {
        applyPatch(key, { saving: false })
      }
      if (!opts.silent) toast('保存失败：' + errText(e))
      return false
    }
    savingRef.current.delete(key)
    const stillCurrent =
      metaRef.current === meta &&
      scopeRef.current === meta.scope &&
      mountedRef.current &&
      tabsRef.current.some((t) => t.key === key && t.scope === tab.scope)
    if (!stillCurrent) return false
    if (res && res.ok) {
      const cur = tabsRef.current.find((t) => t.key === key)
      const latestText = entry ? entry.model.getValue() : cur?.text ?? text
      const stillDirty = latestText !== text
      applyPatch(key, {
        saving: false,
        hash: res.hash,
        mtimeMs: res.mtimeMs ?? cur?.mtimeMs,
        size: res.size ?? cur?.size,
        savedText: text,
        dirty: stillDirty,
        restored: false,
        external: null,
      })
      if (stillDirty) {
        scheduleDraft(key)
        if (queuedSaveRef.current.has(key)) {
          queuedSaveRef.current.delete(key)
          setTimeout(() => saveTab(key, { silent: opts.silent }), 0)
        } else if (autoSaveRef.current) scheduleAutoSave(key)
      } else {
        cancelTabTimers(key)
        invoke('desk', {
          id: meta.id,
          op: 'draftDel',
          remote: tabRemote,
          file: tab.file,
        }).catch(() => {})
        if (queuedSaveRef.current.has(key)) {
          queuedSaveRef.current.delete(key)
          setTimeout(() => saveTab(key, { silent: opts.silent }), 0)
        }
      }
      try {
        window.dispatchEvent(
          new CustomEvent('ide-saved', {
            detail: { id: meta.id, file: tab.file, remote: tabRemote },
          }),
        )
      } catch {
        /* 忽略 */
      }
      return true
    }
    if (res && res.conflict) {
      applyPatch(key, {
        saving: false,
        external: res.current || { ok: false, reason: 'missing', message: '文件已被外部修改或删除', file: tab.file },
      })
      if (!opts.silent) toast('保存已拦截：磁盘文件已被外部修改，请先处理冲突')
      return false
    }
    applyPatch(key, { saving: false })
    if (!opts.silent) toast('保存失败：未知响应')
    return false
  }
  saveTabRef.current = saveTab

  async function saveAll() {
    const list = tabsRef.current.filter(
      (t) => t.id === id && t.kind === 'text' && t.scope === deskScopeFor(t.id, t.remote),
    )
    let okCount = 0
    for (const t of list) {
      const cur = tabsRef.current.find((x) => x.key === t.key)
      if (!cur) continue
      if (!cur.dirty && !cur.external) continue
      if (cur.external && !cur.dirty) continue
      const ok = await saveTab(cur.key)
      if (ok) okCount++
    }
    if (okCount) toast(`已保存 ${okCount} 个文件`)
  }

  async function reloadTab(key, external) {
    const tab = tabsRef.current.find((t) => t.key === key)
    const meta = metaRef.current
    if (!tab || !meta || tab.id !== meta.id || tab.kind !== 'text') return
    const tabRemote = tab.remote || ''
    if (!(external && external.ok) && tabRemote && tabRemote !== (remoteRef.current || '')) {
      toast('远程主机未连接，无法重新载入：' + tabRemote)
      return
    }
    let snap = external && external.ok ? external : null
    if (!snap) {
      try {
        snap = await invoke('desk', {
          id: meta.id,
          op: 'read',
          remote: tabRemote,
          file: tab.file,
        })
      } catch (e) {
        toast('重新载入失败：' + errText(e))
        return
      }
    }
    if (metaRef.current !== meta || scopeRef.current !== meta.scope) return
    if (!tabsRef.current.some((t) => t.key === key && t.scope === tab.scope)) return
    if (!snap || !snap.ok) {
      if (snap) applyPatch(key, { external: snap })
      toast(snap?.message || '无法从磁盘重新载入')
      return
    }
    cancelTabTimers(key)
    const cur = tabsRef.current.find((t) => t.key === key)
    if (!cur) return
    applyTextToModel(key, snap.text)
    applyPatch(key, {
      text: snap.text,
      savedText: snap.text,
      dirty: false,
      restored: false,
      hash: snap.hash,
      bom: !!snap.bom,
      eol: snap.eol === '\r\n' ? '\r\n' : '\n',
      mixedEol: !!snap.mixedEol,
      size: snap.size,
      mtimeMs: snap.mtimeMs,
      external: null,
      saving: false,
      rev: (cur.rev || 0) + 1,
    })
    invoke('desk', {
      id: meta.id,
      op: 'draftDel',
      remote: tabRemote,
      file: tab.file,
    }).catch(() => {})
    toast('已重新载入磁盘版本：' + cur.name)
  }

  function dismissExternal(key) {
    applyPatch(key, (t) => {
      const ext = t.external
      if (!ext) return { external: null }
      return {
        external: null,
        mtimeMs: ext.reason === 'missing' ? 0 : ext.mtimeMs ?? t.mtimeMs,
        size: ext.reason === 'missing' ? 0 : ext.size ?? t.size,
      }
    })
  }

  function requestReload(tab) {
    if (!tab) return
    if (tab.kind !== 'text') {
      applyPatch(tab.key, { loading: true, error: '' })
      loadPreview(tab.key)
      return
    }
    const doIt = () => reloadTab(tab.key, null)
    if (tab.dirty || getModelText(tab) !== tab.savedText) {
      setConfirmState({
        title: '重新载入文件',
        message: `放弃对 ${tab.name} 的未保存修改，并从磁盘重新载入？`,
        confirmLabel: '重新载入',
        onConfirm: doIt,
      })
    } else doIt()
  }

  function togglePin(key) {
    const next = tabsRef.current.map((t) => (t.key === key ? { ...t, pinned: !t.pinned } : t))
    const sorted = [...next.filter((t) => t.pinned), ...next.filter((t) => !t.pinned)]
    applyTabs(sorted)
  }

  function moveTab(sourceKey, targetKey) {
    if (!sourceKey || !targetKey || sourceKey === targetKey) return
    const list = [...tabsRef.current]
    const from = list.findIndex((t) => t.key === sourceKey)
    const to = list.findIndex((t) => t.key === targetKey)
    if (from < 0 || to < 0) return
    const [moved] = list.splice(from, 1)
    list.splice(to, 0, moved)
    applyTabs([...list.filter((t) => t.pinned), ...list.filter((t) => !t.pinned)])
  }

  function setSplitMode(mode) {
    if (mode === 'none') {
      splitRef.current = 'none'
      setSplit('none')
      setPane(0)
      setSplitTab(null)
      return
    }
    const second =
      splitKeyRef.current && splitKeyRef.current !== activeKeyRef.current
        ? splitKeyRef.current
        : tabsRef.current.find((t) => t.key !== activeKeyRef.current)?.key || null
    splitRef.current = mode
    setSplit(mode)
    setSplitTab(second)
    setPane(0)
  }

  function onSelectSplit(key) {
    if (!key) {
      setSplitTab(null)
      return
    }
    if (key === activeKeyRef.current) {
      const old = splitKeyRef.current
      if (old && old !== key) {
        setActive(old)
        setSplitTab(key)
      } else {
        setPane(0)
      }
      return
    }
    setSplitTab(key)
  }

  function togglePreview(key) {
    applyPatch(key, (t) => ({ view: t.view === 'preview' ? 'source' : 'preview' }))
  }

  function sourceRemoteOf(src) {
    if (src && typeof src === 'object') return src.side === 'remote' ? src.remote || '' : ''
    return remoteRef.current || ''
  }

  function handlePathsRenamed(from, to, src) {
    if (!from || !to || from === to) return
    const meta = metaRef.current
    if (!meta || scopeRef.current !== meta.scope || meta.id !== id) return
    const srcRemote = sourceRemoteOf(src)
    const isRem = !!srcRemote
    const prefix = from + (isRem ? '/' : from.includes('\\') ? '\\' : '/')
    const keyMap = new Map()
    const affected = tabsRef.current.filter((t) => {
      if (t.id !== meta.id || (t.remote || '') !== srcRemote) return false
      const hit = t.file === from || t.file.startsWith(prefix)
      if (hit) {
        const newFile = to + t.file.slice(from.length)
        keyMap.set(t.key, { key: deskTabKey(meta.id, srcRemote, newFile), file: newFile })
      }
      return hit
    })
    if (!affected.length) return
    for (const tab of affected) {
      const newKey = keyMap.get(tab.key).key
      const entry = modelsRef.current.get(tab.key)
      if (entry) {
        modelsRef.current.delete(tab.key)
        entry.key = newKey
        modelsRef.current.set(newKey, entry)
        try {
          monaco.editor.setModelLanguage(entry.model, langOf(baseName(newKey)))
        } catch {
          /* 忽略 */
        }
      }
      if (selectionRef.current.has(tab.key)) {
        const sel = selectionRef.current.get(tab.key)
        selectionRef.current.delete(tab.key)
        selectionRef.current.set(newKey, sel)
      }
      cancelTabTimers(tab.key)
      savingRef.current.delete(tab.key)
      queuedSaveRef.current.delete(tab.key)
      if (tab.kind === 'text') {
        invoke('desk', {
          id: meta.id,
          op: 'draftDel',
          remote: tab.remote || '',
          file: tab.file,
        }).catch(() => {})
      }
    }
    const next = tabsRef.current.map((t) => {
      if (!keyMap.has(t.key)) return t
      const moved = keyMap.get(t.key)
      return { ...t, key: moved.key, file: moved.file, name: baseName(moved.file) }
    })
    applyTabs(next)
    if (keyMap.has(activeKeyRef.current)) setActive(keyMap.get(activeKeyRef.current).key)
    if (splitKeyRef.current && keyMap.has(splitKeyRef.current))
      setSplitTab(keyMap.get(splitKeyRef.current).key)
    for (const tab of affected) {
      const moved = keyMap.get(tab.key)
      const cur = next.find((t) => t.key === moved.key)
      if (cur && cur.dirty) scheduleDraft(cur.key)
    }
  }

  function handlePathsDeleted(paths, src) {
    if (!Array.isArray(paths) || !paths.length) return
    const meta = metaRef.current
    if (!meta || scopeRef.current !== meta.scope || meta.id !== id) return
    const srcRemote = sourceRemoteOf(src)
    const isRem = !!srcRemote
    const affected = tabsRef.current.filter(
      (t) =>
        t.id === meta.id &&
        (t.remote || '') === srcRemote &&
        paths.some(
          (p) =>
            t.file === p ||
            t.file.startsWith(p + (isRem ? '/' : p.includes('\\') ? '\\' : '/')),
        ),
    )
    for (const tab of affected) {
      if (tab.kind === 'text' && tab.dirty) {
        applyPatch(tab.key, {
          external: { ok: false, reason: 'missing', message: '文件已被外部删除', file: tab.file },
          mtimeMs: 0,
          size: 0,
        })
      } else {
        finalizeClose(tab.key)
      }
    }
  }

  function bumpTree(side) {
    setTreeRefresh((prev) => ({ ...prev, [side]: (prev[side] || 0) + 1 }))
  }

  function handleTransferRequest(obj) {
    if (!obj || !Array.isArray(obj.files) || !obj.files.length || !obj.dest) return
    if (!remote) {
      toast('请先连接远程主机后再传输')
      return
    }
    try {
      const r = onTransfer?.(obj)
      if (r && typeof r.then === 'function') {
        r.catch((e) => toast('传输失败：' + errText(e)))
      }
    } catch (e) {
      toast('传输失败：' + errText(e))
    }
  }

  async function sendSelection(which = 'send') {
    const tab = primaryTab
    if (!tab || tab.kind !== 'text') {
      toast('请先打开文本文件')
      return
    }
    const tabRemote = tab.remote || ''
    if (tabRemote && tabRemote !== (remoteRef.current || '')) {
      toast('远程主机未连接，请重新连接 ' + tabRemote)
      return
    }
    if (which === 'send') {
      const text = selectionRef.current.get(tab.key) || ''
      if (!text) {
        toast('请先在编辑器中选中要发送的代码')
        return
      }
      onCommand?.({ type: 'send', remote: tabRemote, file: tab.file, text })
    } else if (which === 'configure') {
      onCommand?.({ type: 'configure', remote: tabRemote, file: tab.file, text: '' })
    } else if (which === 'tail') {
      onCommand?.({ type: 'tail', remote: tabRemote, file: tab.file, text: '' })
    }
  }

  async function runActive() {
    const tab = primaryTab
    if (!tab || tab.kind !== 'text' || !PY_EXT.test(tab.name)) {
      toast('请先打开要运行的 .py 文件')
      return
    }
    const tabRemote = tab.remote || ''
    if (tabRemote && tabRemote !== (remoteRef.current || '')) {
      toast('远程主机未连接，已取消运行：' + tabRemote)
      return
    }
    if (tab.dirty || getModelText(tab) !== tab.savedText) {
      const ok = await saveTab(tab.key)
      if (!ok) {
        toast('保存未完成，已取消运行')
        return
      }
    }
    const cur = tabsRef.current.find((t) => t.key === tab.key)
    if (!cur || cur.id !== id || (cur.remote || '') !== tabRemote) {
      toast('主机已切换，已取消运行')
      return
    }
    if (tabRemote && tabRemote !== (remoteRef.current || '')) {
      toast('远程主机未连接，已取消运行：' + tabRemote)
      return
    }
    onCommand?.({ type: 'run', remote: tabRemote, file: cur.file, text: '' })
  }

  function openTerminalHere() {
    if (primaryTab) {
      const tabRemote = primaryTab.remote || ''
      if (tabRemote && tabRemote !== (remoteRef.current || '')) {
        toast('远程主机未连接，无法打开终端：' + tabRemote)
        return
      }
      onCommand?.({
        type: 'cd',
        remote: tabRemote,
        file: dirOf(primaryTab.file, !!tabRemote),
        text: '',
      })
      return
    }
    if (remote && (treeMode === 'remote' || treeMode === 'dual')) {
      const dir = selectedDirs.remote || folder
      if (dir) onCommand?.({ type: 'cd', remote, file: dir, text: '' })
      else toast('尚未设置远程根目录')
      return
    }
    const dir = selectedDirs.local || local
    if (dir) onCommand?.({ type: 'cd', remote: '', file: dir, text: '' })
    else toast('尚未选择本地根目录')
  }

  function pickQuick(data) {
    setPaletteOpen(false)
    if (!data || !data.file) return
    if (data.side === 'remote' && (!remote || data.remote !== remote)) {
      toast('主机已切换，已取消打开')
      return
    }
    if (data.side === 'remote') openFile(data.file, data.name, { side: 'remote', remote: data.remote || '' })
    else openFile(data.file, data.name, { side: 'local', remote: '' })
    if (sidebarCollapsed) setSidebarCollapsed(false)
    if (data.side === 'remote' && treeMode === 'local') setTreeMode('dual')
    if (data.side !== 'remote' && treeMode === 'remote') setTreeMode('dual')
    setReveal({ side: data.side, path: data.file, token: Date.now(), remote: data.remote || '' })
  }

  function pickSearch(m, side, targetRemote) {
    if (!m || !m.file) return
    if (side === 'remote' && (!remote || targetRemote !== remote)) {
      toast('主机已切换，已取消打开')
      return
    }
    setSearchOpen(false)
    if (side === 'remote') openFile(m.file, m.name, { side: 'remote', remote: targetRemote || '' })
    else openFile(m.file, m.name, { side: 'local', remote: '' })
    if (sidebarCollapsed) setSidebarCollapsed(false)
    if (side === 'remote' && treeMode === 'local') setTreeMode('dual')
    if (side !== 'remote' && treeMode === 'remote') setTreeMode('dual')
    setReveal({ side, path: m.file, token: Date.now(), remote: targetRemote || '' })
  }

  // 同步主机的界面状态（本地/远程/双树）
  useEffect(() => {
    if (!remote && treeMode !== 'local') {
      treeModeRef.current = 'local'
      setTreeMode('local')
    }
  }, [remote, treeMode])

  useEffect(() => {
    setSelectedDirs({ local: local || '', remote: folder || '' })
  }, [local, folder, remote])

  // 项目会话切换：彻底清理旧模型并恢复本地与当前远程各自保存的标签
  useEffect(() => {
    let cancelled = false
    clearAllTimers()
    disposeModels()
    suppressRef.current.clear()
    selectionRef.current.clear()
    savingRef.current.clear()
    queuedSaveRef.current.clear()
    for (const t of [...draftTimersRef.current.values()]) clearTimeout(t)
    draftTimersRef.current.clear()
    for (const t of [...autoTimersRef.current.values()]) clearTimeout(t)
    autoTimersRef.current.clear()
    uiReadyRef.current = false
    scopeRef.current = scope
    metaRef.current = { id, scope }
    prevRemoteRef.current = remoteRef.current || ''
    knownRemotesRef.current = new Set([remoteRef.current || ''])
    connTokenRef.current += 1
    openReqSeenRef.current = { nonce: null, file: '' }
    tabsRef.current = []
    setTabs([])
    activeKeyRef.current = null
    setActiveKey(null)
    splitKeyRef.current = null
    setSplitKey(null)
    activePaneRef.current = 0
    setActivePane(0)
    splitRef.current = 'none'
    setSplit('none')
    setCursorInfo({ line: 1, column: 1, key: null })
    setCloseAsk(null)
    setConfirmState(null)
    setPaletteOpen(false)
    setSearchOpen(false)
    setReveal(null)
    setRestoring(true)

    ;(async () => {
      const curRemote = remoteRef.current || ''
      const remotes = []
      if (!curRemote || localRef.current) remotes.push('')
      if (curRemote) remotes.push(curRemote)
      const fetched = await Promise.all(
        remotes.map(async (r) => {
          let value = null
          try {
            value = await invoke('desk', { id, op: 'uiGet', remote: r })
          } catch {
            value = null
          }
          return { r, value: value && typeof value === 'object' && !Array.isArray(value) ? value : null }
        }),
      )
      if (cancelled) return
      const localState = fetched.find((x) => x.r === '')?.value || null
      const curState = curRemote ? fetched.find((x) => x.r === curRemote)?.value || null : null
      const settingsSrc =
        curState && Object.keys(curState).length ? curState : localState && Object.keys(localState).length ? localState : {}
      const nextAuto = settingsSrc.autoSave !== false
      autoSaveRef.current = nextAuto
      setAutoSave(nextAuto)
      let mode = 'local'
      if (curRemote) {
        mode = ['local', 'remote', 'dual'].includes(settingsSrc.treeMode) ? settingsSrc.treeMode : 'dual'
      } else {
        mode = ['local', 'remote', 'dual'].includes(settingsSrc.treeMode) ? settingsSrc.treeMode : 'local'
        if (mode !== 'local') mode = 'local'
      }
      treeModeRef.current = mode
      setTreeMode(mode)
      if (settingsSrc.sidebarWidth !== undefined) {
        const width = Math.min(420, Math.max(190, Number(settingsSrc.sidebarWidth) || 256))
        sidebarWidthRef.current = width
        setSidebarWidth(width)
      }
      const sp = ['none', 'vertical', 'horizontal'].includes(settingsSrc.split) ? settingsSrc.split : 'none'
      splitRef.current = sp
      setSplit(sp)

      const groupInfos = new Map()
      const restoreGroup = async (r, state) => {
        if (!state) return
        const wanted = Array.isArray(state.tabs) ? state.tabs.slice(0, 12) : []
        for (const item of wanted) {
          if (cancelled) return
          if (!item || typeof item.file !== 'string' || !item.file) continue
          const itemRemote = typeof item.remote === 'string' ? item.remote : r
          try {
            await openFileRef.current(
              item.file,
              typeof item.name === 'string' && item.name ? item.name : baseName(item.file),
              {
                side: itemRemote ? 'remote' : 'local',
                remote: itemRemote,
                restore: true,
                pinned: !!item.pinned,
                quiet: true,
              },
            )
          } catch {
            /* 无法恢复的文件跳过 */
          }
        }
        if (cancelled) return
        const groupTabs = tabsRef.current.filter(
          (t) => t.id === id && (t.remote || '') === r && t.scope === deskScopeFor(id, t.remote),
        )
        let hint = null
        if (typeof state.activeKey === 'string') {
          const found = groupTabs.find((t) => t.key === state.activeKey || t.file === state.activeKey)
          if (found) hint = found.key
        }
        groupInfos.set(r, { activeKey: hint, state })
      }
      await restoreGroup('', localState)
      if (curRemote) await restoreGroup(curRemote, curState)
      if (cancelled) return

      const currentActive = activeKeyRef.current
      if (!(currentActive && tabsRef.current.some((t) => t.key === currentActive))) {
        const order = curRemote ? [curRemote, ''] : ['']
        let act = null
        for (const r of order) {
          const info = groupInfos.get(r)
          if (info?.activeKey && tabsRef.current.some((t) => t.key === info.activeKey)) {
            act = info.activeKey
            break
          }
        }
        if (!act) act = tabsRef.current[0]?.key || null
        activeKeyRef.current = act
        setActiveKey(act)
      }
      const actKey = activeKeyRef.current
      let second = null
      if (sp !== 'none') {
        const curSplit = splitKeyRef.current
        if (curSplit && tabsRef.current.some((t) => t.key === curSplit) && curSplit !== actKey) {
          second = curSplit
        } else {
          const order = curRemote ? [curRemote, ''] : ['']
          for (const r of order) {
            const state = groupInfos.get(r)?.state
            if (typeof state?.splitKey !== 'string') continue
            const found = tabsRef.current.find(
              (t) =>
                t.key === state.splitKey ||
                (t.file === state.splitKey && (t.remote || '') === r),
            )
            if (found && found.key !== actKey) {
              second = found.key
              break
            }
          }
          if (!second) second = tabsRef.current.find((t) => t.key !== actKey)?.key || null
        }
      }
      splitKeyRef.current = second
      setSplitKey(second)
      activePaneRef.current = 0
      setActivePane(0)
      uiReadyRef.current = true
      setRestoring(false)
    })()

    return () => {
      cancelled = true
      connTokenRef.current += 1
      const oldMeta = metaRef.current
      if (uiReadyRef.current) {
        saveUiNow()
        // 卸载/切换项目前立即落盘所有未保存草稿，避免丢失 350ms 防抖窗口内的输入
        if (oldMeta) {
          for (const t of tabsRef.current) {
            if (t.id !== oldMeta.id || t.kind !== 'text' || !t.dirty) continue
            const text = getModelText(t)
            if (text.length > 6 * 1024 * 1024) continue
            invoke('desk', {
              id: oldMeta.id,
              op: 'draftSet',
              remote: t.remote || '',
              file: t.file,
              text,
              bom: !!t.bom,
              eol: t.eol || '\n',
              hash: t.hash || null,
              updatedAt: Date.now(),
            }).catch(() => {})
          }
        }
      }
      uiReadyRef.current = false
      clearAllTimers()
      disposeModels()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, id])

  // 父组件请求：直接打开单个本地文件（优先于 restore，并确保成为活动标签）
  useEffect(() => {
    const req = openRequest
    if (!req || typeof req !== 'object') return
    const file = typeof req.file === 'string' ? req.file : ''
    if (!file) return
    const nonce = req.nonce
    const seen = openReqSeenRef.current
    if (seen && seen.nonce === nonce && seen.file === file) return
    openReqSeenRef.current = { nonce, file }
    Promise.resolve(
      openFileRef.current(file, baseName(file), {
        side: 'local',
        remote: '',
        main: true,
        reveal: true,
        quiet: false,
      }),
    ).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest?.nonce, openRequest?.file, id])

  // SSH 连接切换：保留所有已有标签（含本地未保存编辑），仅追加恢复新连接上次打开的文件
  useEffect(() => {
    const nextRemote = remote || ''
    const prevRemote = prevRemoteRef.current
    if (nextRemote === prevRemote) return
    prevRemoteRef.current = nextRemote
    const meta = metaRef.current
    if (!meta || scopeRef.current !== meta.scope || meta.id !== id) return
    if (!nextRemote) {
      connTokenRef.current += 1
      return
    }
    knownRemotesRef.current.add(nextRemote)
    const token = ++connTokenRef.current
    ;(async () => {
      let saved = null
      try {
        saved = await invoke('desk', { id, op: 'uiGet', remote: nextRemote })
      } catch {
        saved = null
      }
      if (
        token !== connTokenRef.current ||
        metaRef.current !== meta ||
        scopeRef.current !== meta.scope ||
        !mountedRef.current
      )
        return
      const want = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
      if (typeof want.autoSave === 'boolean') {
        autoSaveRef.current = want.autoSave
        setAutoSave(want.autoSave)
      }
      if (['local', 'remote', 'dual'].includes(want.treeMode)) {
        treeModeRef.current = want.treeMode
        setTreeMode(want.treeMode)
      } else if (treeModeRef.current === 'local') {
        treeModeRef.current = 'dual'
        setTreeMode('dual')
      }
      if (want.sidebarWidth !== undefined) {
        const width = Math.min(420, Math.max(190, Number(want.sidebarWidth) || 256))
        sidebarWidthRef.current = width
        setSidebarWidth(width)
      }
      if (['none', 'vertical', 'horizontal'].includes(want.split)) {
        splitRef.current = want.split
        setSplit(want.split)
      }
      const wanted = Array.isArray(want.tabs) ? want.tabs.slice(0, 12) : []
      for (const item of wanted) {
        if (
          token !== connTokenRef.current ||
          metaRef.current !== meta ||
          !mountedRef.current
        )
          return
        if (!item || typeof item.file !== 'string' || !item.file) continue
        const itemRemote = typeof item.remote === 'string' ? item.remote : nextRemote
        try {
          await openFileRef.current(
            item.file,
            typeof item.name === 'string' && item.name ? item.name : baseName(item.file),
            {
              side: itemRemote ? 'remote' : 'local',
              remote: itemRemote,
              restore: true,
              pinned: !!item.pinned,
              quiet: true,
            },
          )
        } catch {
          /* 无法恢复的文件跳过 */
        }
      }
      if (
        token !== connTokenRef.current ||
        metaRef.current !== meta ||
        !mountedRef.current
      )
        return
      let hintKey = null
      if (typeof want.activeKey === 'string') {
        const found = tabsRef.current.find(
          (t) =>
            (t.remote || '') === nextRemote &&
            (t.key === want.activeKey || t.file === want.activeKey),
        )
        if (found) hintKey = found.key
      }
      const curAct = tabsRef.current.find((t) => t.key === activeKeyRef.current) || null
      const keepActive = !!curAct && (!curAct.remote || curAct.remote === nextRemote || !nextRemote)
      if (!keepActive) {
        if (hintKey) {
          setPane(0)
          setActive(hintKey)
        } else if (!curAct) {
          const first =
            tabsRef.current.find((t) => (t.remote || '') === nextRemote)?.key ||
            tabsRef.current[0]?.key ||
            null
          if (first) {
            setPane(0)
            setActive(first)
          }
        }
      }
      if (splitRef.current !== 'none') {
        const curSplit = splitKeyRef.current
        if (
          !curSplit ||
          !tabsRef.current.some((t) => t.key === curSplit) ||
          curSplit === activeKeyRef.current
        ) {
          let sec = null
          if (typeof want.splitKey === 'string') {
            const found = tabsRef.current.find(
              (t) =>
                (t.remote || '') === nextRemote &&
                (t.key === want.splitKey || t.file === want.splitKey),
            )
            if (found && found.key !== activeKeyRef.current) sec = found.key
          }
          if (!sec) sec = tabsRef.current.find((t) => t.key !== activeKeyRef.current)?.key || null
          splitKeyRef.current = sec
          setSplitKey(sec)
        }
      } else if (splitKeyRef.current) {
        setSplitTab(null)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remote, id])

  // 界面状态延时保存
  useEffect(() => {
    if (!uiReadyRef.current) return
    const timer = setTimeout(() => {
      if (uiReadyRef.current) saveUiNow()
    }, 280)
    return () => clearTimeout(timer)
  }, [tabs, activeKey, splitKey, split, autoSave, treeMode, sidebarWidth, remote, id])

  // 外部修改监听（按文件所属源分组轮询：本地用 ''，已连接远程用其连接名）
  useEffect(() => {
    if (!active) return
    let cancelled = false
    let busy = false
    const run = async () => {
      if (cancelled || busy) return
      const meta = metaRef.current
      if (!meta || scopeRef.current !== meta.scope) return
      const groups = new Map()
      const curRemote = remoteRef.current || ''
      for (const t of tabsRef.current) {
        if (t.id !== meta.id || t.kind !== 'text' || t.saving) continue
        const tr = t.remote || ''
        if (tr && tr !== curRemote) continue
        if (!groups.has(tr)) groups.set(tr, [])
        groups.get(tr).push(t)
      }
      if (!groups.size) return
      busy = true
      try {
        for (const [srcRemote, groupTabs] of groups) {
          if (cancelled || metaRef.current !== meta) break
          if (srcRemote && srcRemote !== (remoteRef.current || '')) continue
          let stamps
          try {
            stamps = await invoke('desk', {
              id: meta.id,
              op: 'stamps',
              remote: srcRemote,
              files: groupTabs.map((t) => t.file),
            })
          } catch {
            continue
          }
          if (cancelled || metaRef.current !== meta || !Array.isArray(stamps)) break
          for (const st of stamps) {
            if (cancelled || metaRef.current !== meta) break
            if (srcRemote && srcRemote !== (remoteRef.current || '')) break
            const tab = tabsRef.current.find(
              (t) =>
                t.id === meta.id &&
                (t.remote || '') === srcRemote &&
                t.file === st.file &&
                t.kind === 'text',
            )
            if (!tab || tab.saving) continue
            const known = tab.external
              ? tab.external.reason === 'missing'
                ? { exists: false, size: 0, mtimeMs: 0 }
                : { exists: true, size: tab.external.size ?? 0, mtimeMs: tab.external.mtimeMs ?? 0 }
              : { exists: true, size: tab.size ?? 0, mtimeMs: tab.mtimeMs ?? 0 }
            const now = {
              exists: !!st.exists,
              size: st.exists ? st.size || 0 : 0,
              mtimeMs: st.exists ? st.mtimeMs || 0 : 0,
            }
            if (
              now.exists === known.exists &&
              now.size === known.size &&
              Math.abs(now.mtimeMs - known.mtimeMs) < 1
            )
              continue
            let snap
            try {
              snap = await invoke('desk', {
                id: meta.id,
                op: 'read',
                remote: srcRemote,
                file: tab.file,
              })
            } catch {
              continue
            }
            if (cancelled || metaRef.current !== meta) break
            const cur = tabsRef.current.find((t) => t.key === tab.key)
            if (!cur) continue
            if (snap && snap.ok && snap.hash === cur.hash) {
              applyPatch(cur.key, { size: snap.size, mtimeMs: snap.mtimeMs })
              continue
            }
            if (snap && !snap.ok && snap.reason === 'missing') {
              applyPatch(cur.key, {
                external: {
                  ok: false,
                  reason: 'missing',
                  message: '文件已被外部删除',
                  file: cur.file,
                },
                mtimeMs: 0,
                size: 0,
              })
              continue
            }
            if (!snap || !snap.ok) {
              applyPatch(cur.key, {
                external: snap || { ok: false, reason: 'binary', message: '文件已不可读' },
              })
              continue
            }
            if (cur.dirty) {
              applyPatch(cur.key, { external: snap })
            } else {
              cancelTabTimers(cur.key)
              applyTextToModel(cur.key, snap.text)
              applyPatch(cur.key, {
                text: snap.text,
                savedText: snap.text,
                dirty: false,
                restored: false,
                hash: snap.hash,
                bom: !!snap.bom,
                eol: snap.eol === '\r\n' ? '\r\n' : '\n',
                mixedEol: !!snap.mixedEol,
                size: snap.size,
                mtimeMs: snap.mtimeMs,
                external: null,
                rev: (cur.rev || 0) + 1,
              })
              invoke('desk', {
                id: meta.id,
                op: 'draftDel',
                remote: srcRemote,
                file: cur.file,
              }).catch(() => {})
              toast('检测到外部修改，已重新载入 ' + cur.name)
            }
          }
        }
      } catch {
        /* 轮询失败不打扰编辑 */
      } finally {
        busy = false
      }
    }
    const timer = setInterval(run, 2500)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, id, scope, toast])

  // 全局快捷键
  useEffect(() => {
    if (!active) return
    const onKey = (e) => {
      if (e.key === 'Escape') {
        if (closeAsk) {
          e.preventDefault()
          setCloseAsk(null)
          return
        }
        if (confirmState) {
          e.preventDefault()
          setConfirmState(null)
          return
        }
        if (paletteOpen) {
          e.preventDefault()
          setPaletteOpen(false)
          return
        }
        if (searchOpen) {
          e.preventDefault()
          setSearchOpen(false)
        }
        return
      }
      if (paletteOpen || searchOpen || closeAsk || confirmState) return
      const mod = e.ctrlKey || e.metaKey
      const k = String(e.key || '').toLowerCase()
      const target = e.target
      const tag = target?.tagName ? String(target.tagName).toLowerCase() : ''
      const editing = tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable
      if (mod && !e.altKey && k === 's') {
        e.preventDefault()
        e.stopPropagation()
        if (e.shiftKey) saveAll()
        else {
          const key =
            splitRef.current !== 'none' && activePaneRef.current === 1 && splitKeyRef.current
              ? splitKeyRef.current
              : activeKeyRef.current
          if (key) saveTab(key)
        }
        return
      }
      if (mod && !e.shiftKey && !e.altKey && k === 'p') {
        e.preventDefault()
        e.stopPropagation()
        setPaletteOpen(true)
        return
      }
      if (mod && e.shiftKey && !e.altKey && k === 'f') {
        e.preventDefault()
        e.stopPropagation()
        setSearchOpen(true)
        return
      }
      if (e.shiftKey && e.key === 'F10') {
        e.preventDefault()
        e.stopPropagation()
        if (!editing) runActive()
        return
      }
      if (mod && !e.altKey && k === 'b' && !editing) {
        e.preventDefault()
        setSidebarCollapsed((v) => !v)
        return
      }
      if (mod && !e.altKey && e.key === 'F10') {
        e.preventDefault()
        setSearchOpen(true)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, paletteOpen, searchOpen, closeAsk, confirmState])

  // 侧栏宽度拖动
  function startResize(e) {
    e.preventDefault()
    const startX = e.clientX
    const startW = sidebarWidthRef.current
    const move = (ev) => {
      const max = Math.min(420, Math.max(220, window.innerWidth - 430))
      const next = Math.min(max, Math.max(190, startW + ev.clientX - startX))
      sidebarWidthRef.current = next
      setSidebarWidth(next)
    }
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  const safeTabs = tabs.filter(
    (t) => t.id === id && t.scope === deskScopeFor(id, t.remote),
  )
  const activeTab = safeTabs.find((t) => t.key === activeKey) || null
  const splitTab = split !== 'none' ? safeTabs.find((t) => t.key === splitKey) || null : null
  const primaryTab =
    split !== 'none' && activePane === 1 && splitTab
      ? splitTab
      : activeTab || (split !== 'none' ? splitTab : null)
  const pane0Tab = activeTab || (safeTabs.length === 1 && split !== 'none' ? safeTabs[0] : null)
  const pane1Tab = splitTab
  const cursor = primaryTab && cursorInfo.key === primaryTab.key ? cursorInfo : { line: 1, column: 1 }
  const activeDirtyText = primaryTab && primaryTab.kind === 'text' ? primaryTab.dirty : false
  const runConnected = !primaryTab?.remote || primaryTab.remote === (remote || '')
  const canRun = !!primaryTab && primaryTab.kind === 'text' && PY_EXT.test(primaryTab.name) && runConnected
  const bothTrees = treeMode === 'dual' && !!remote
  const localVisible = treeMode === 'local' || treeMode === 'dual'
  const remoteVisible = (treeMode === 'remote' || treeMode === 'dual') && !!remote
  const defaultSearchSide = remote && treeMode !== 'local' ? 'remote' : 'local'
  const maxTreeHint = '双树模式：将文件或文件夹拖到另一侧目录即可上传/下载'
  const currentFile = primaryTab?.file || ''
  const currentRemote = primaryTab?.remote || ''
  const currentName = primaryTab?.name || ''
  const currentDirty = !!(primaryTab && primaryTab.dirty)
  useEffect(() => {
    if (!actions) return
    actions.current = {
      tree: () => setSidebarCollapsed(v => !v),
      local: () => {setSidebarCollapsed(false); setTreeMode('local')},
      run: () => canRun && runActive(),
      configure: () => sendSelection('configure'),
      search: () => setSearchOpen(true),
    }
  })

  // 活动文件变化通知父组件（仅依赖原始值，避免渲染循环）
  useEffect(() => {
    const cb = onCurrentRef.current
    if (typeof cb !== 'function') return
    cb(
      currentFile
        ? { file: currentFile, remote: currentRemote, name: currentName, dirty: currentDirty }
        : null,
    )
  }, [currentFile, currentRemote, currentName, currentDirty])

  function renderTabStrip() {
    return (
      <div className="desk-tabs" role="tablist" aria-label="打开的文件">
          {safeTabs.map((t) => {
          const isActive = split !== 'none' ? t.key === activeKey || t.key === splitKey : t.key === activeKey
          return (
            <div
              key={t.key}
              role="tab"
              aria-selected={isActive}
              tabIndex={0}
              title={t.remote ? `远程 ${t.remote} · ${t.file}` : `本地 · ${t.file}`}
              data-source={t.remote ? 'remote' : 'local'}
              draggable
              className={
                'desk-tab' +
                (isActive ? ' desk-tab-on' : '') +
                (t.pinned ? ' desk-tab-pinned' : '') +
                (t.key === primaryTab?.key ? ' desk-tab-primary' : '')
              }
              onClick={() => focusTab(t.key)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  focusTab(t.key)
                }
              }}
              onDoubleClick={() => togglePin(t.key)}
              onDragStart={(e) => {
                try {
                  e.dataTransfer.effectAllowed = 'move'
                  e.dataTransfer.setData('application/x-evident-tab', t.key)
                  e.dataTransfer.setData('text/plain', t.key)
                } catch {
                  /* 忽略 */
                }
              }}
              onDragOver={(e) => {
                if (Array.from(e.dataTransfer.types || []).includes('application/x-evident-tab')) {
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                }
              }}
              onDrop={(e) => {
                e.preventDefault()
                const src = e.dataTransfer.getData('application/x-evident-tab')
                if (src) moveTab(src, t.key)
              }}
            >
              <span className="desk-tab-ico">
                {t.kind === 'image' ? (
                  <ImageIcon size={13} />
                ) : t.kind === 'pdf' ? (
                  <FileText size={13} />
                ) : MD_EXT.test(t.name) ? (
                  <FileText size={13} />
                ) : CSV_EXT.test(t.name) ? (
                  <Table2 size={13} />
                ) : PY_EXT.test(t.name) ? (
                  <FileCode2 size={13} />
                ) : (
                  <File size={13} />
                )}
              </span>
              <span
                className="desk-tab-ico desk-tab-source"
                data-source={t.remote ? 'remote' : 'local'}
                title={t.remote ? `远程文件 · ${t.remote}` : '本地文件'}
              >
                {t.remote ? <Server size={12} /> : <Monitor size={12} />}
                {!!remote && <span>{t.remote ? '远程' : '本地'}</span>}
              </span>
              <span className="desk-tab-name">{t.name}</span>
              {t.dirty && <span className="desk-dirty-dot" title="有未保存修改" />}
              {t.saving && <Loader2 size={11} className="desk-spin desk-tab-saving" />}
              <button
                type="button"
                className="desk-tab-btn"
                title={t.pinned ? '取消固定' : '固定标签页'}
                onClick={(e) => {
                  e.stopPropagation()
                  togglePin(t.key)
                }}
              >
                {t.pinned ? <Pin size={11} /> : <PinOff size={11} />}
              </button>
              <button
                type="button"
                className="desk-tab-btn"
                title={'关闭 ' + t.name}
                onClick={(e) => {
                  e.stopPropagation()
                  requestClose(t.key)
                }}
              >
                <X size={12} />
              </button>
            </div>
          )
        })}
        {safeTabs.length === 0 && <span className="desk-tabs-empty">没有打开的文件</span>}
      </div>
    )
  }

  function renderBanner(tab) {
    if (!tab.external) return null
    const ext = tab.external
    const missing = ext.reason === 'missing'
    const binary = ext.reason === 'binary' || ext.reason === 'too-large' || ext.reason === 'directory'
    return (
      <div className="desk-banner desk-banner-warn" role="alert">
        <AlertTriangle size={14} />
        <span className="desk-banner-text" title={ext.message || ''}>
          {missing
            ? '磁盘文件已被外部删除'
            : binary
              ? ext.message || '磁盘文件已变为二进制或过大，无法在编辑器中合并'
              : '磁盘文件已被外部修改'}
          {tab.dirty ? '，当前编辑内容尚未保存' : ''}
        </span>
        <button
          type="button"
          className="desk-small-btn"
          title={missing || binary ? '磁盘没有可载入的文本版本' : '放弃当前编辑内容并载入磁盘版本'}
          disabled={missing || binary}
          onClick={() => reloadTab(tab.key, ext)}
        >
          <RotateCcw size={12} /> 重新载入
        </button>
        <button
          type="button"
          className="desk-small-btn desk-accent-btn"
          title={
            binary
              ? '磁盘文件已变为二进制或过大，为避免破坏文件已禁止覆盖'
              : missing
                ? '用当前编辑器内容重新创建文件'
                : '用当前编辑器内容覆盖磁盘文件（写入前再次校验磁盘版本）'
          }
          disabled={binary}
          onClick={() => saveTab(tab.key, { force: true })}
        >
          覆盖磁盘
        </button>
        <button
          type="button"
          className="desk-small-btn"
          title="关闭提示并保留当前编辑内容（保存时仍会校验冲突）"
          onClick={() => dismissExternal(tab.key)}
        >
          忽略
        </button>
      </div>
    )
  }

  function renderRestoredBanner(tab) {
    if (!tab.restored) return null
    return (
      <div className="desk-banner desk-banner-info" role="status">
        <RotateCcw size={14} />
        <span className="desk-banner-text" title="上次编辑的未保存草稿已自动恢复">
          已恢复上次未保存的草稿，请确认内容后保存（Ctrl+S）。
        </span>
        <button
          type="button"
          className="desk-small-btn"
          title="放弃草稿，恢复为磁盘版本"
          onClick={() => reloadTab(tab.key, null)}
        >
          还原磁盘版本
        </button>
      </div>
    )
  }

  function renderPane(paneIndex, tab) {
    const isActivePane = split === 'none' ? paneIndex === 0 : activePane === paneIndex
    const isSecond = paneIndex === 1
    const previewable = tab && tab.kind === 'text' && (MD_EXT.test(tab.name) || CSV_EXT.test(tab.name))
    return (
      <div
        key={paneIndex}
        className={
          'desk-pane' + (split !== 'none' ? ' desk-pane-split' : '') + (isActivePane ? ' desk-pane-active' : '')
        }
        onMouseDown={() => {
          if (split !== 'none' && activePaneRef.current !== paneIndex) setPane(paneIndex)
        }}
      >
        {split !== 'none' && (
          <div className="desk-pane-head">
            {isSecond ? (
              <>
                <span className="desk-pane-label" title="右侧/下方对照窗格">
                  对照
                </span>
                <select
                  className="desk-pane-select"
                  title="选择对照文件"
                  value={splitKey || ''}
                  onChange={(e) => onSelectSplit(e.target.value)}
                >
                  <option value="">选择文件…</option>
                  {safeTabs.map((t) => (
                    <option key={t.key} value={t.key}>
                      {t.remote ? `${t.name}（远程 ${t.remote}）` : `${t.name}（本地）`}
                    </option>
                  ))}
                </select>
              </>
            ) : (
              <span className="desk-pane-label" title="主编辑窗格">
                主编辑
              </span>
            )}
            <span
              className="desk-pane-host"
              title={tab ? (tab.remote ? `SSH ${tab.remote}` : '本地') : remote ? `SSH ${remote}` : '本地'}
            >
              {tab ? tab.remote || '本地' : remote ? remote : '本地'}
            </span>
            <span className="desk-pane-flex" />
            {isSecond && (
              <button
                type="button"
                className="desk-icon-btn"
                title="关闭对照分屏"
                onClick={() => setSplitMode('none')}
              >
                <X size={13} />
              </button>
            )}
          </div>
        )}
        {tab ? (
          <>
            {tab.kind === 'text' && (
              <div className="desk-pane-subhead">
                <span className="desk-pane-path" title={tab.file}>
                  {tab.file}
                </span>
                <span className="desk-pane-flex" />
                {tab.mixedEol && (
                  <span className="desk-badge desk-badge-warn" title="检测到混合换行，保存时将统一为当前换行格式">
                    混合换行
                  </span>
                )}
                <span className="desk-badge" title="换行符">
                  {tab.eol === '\r\n' ? 'CRLF' : 'LF'}
                </span>
                {tab.bom && (
                  <span className="desk-badge" title="UTF-8 BOM">
                    BOM
                  </span>
                )}
                {previewable && (
                  <button
                    type="button"
                    className="desk-small-btn"
                    title={tab.view === 'preview' ? '切换回源码编辑' : '预览 Markdown / 表格'}
                    onClick={() => togglePreview(tab.key)}
                  >
                    {tab.view === 'preview' ? <Code2 size={12} /> : <Eye size={12} />}
                    {tab.view === 'preview' ? '源码' : '预览'}
                  </button>
                )}
                {MD_EXT.test(tab.name) && (
                  <button
                    type="button"
                    className="desk-small-btn"
                    title="切换 Markdown 预览"
                    onClick={() => togglePreview(tab.key)}
                  >
                    <FileText size={12} /> MD
                  </button>
                )}
              </div>
            )}
            {renderBanner(tab)}
            {renderRestoredBanner(tab)}
            <div className="desk-pane-body">
              {tab.kind === 'image' ? (
                <ImagePreview tab={tab} />
              ) : tab.kind === 'pdf' ? (
                <PdfPreview tab={tab} />
              ) : tab.view === 'preview' && MD_EXT.test(tab.name) ? (
                <MarkdownPreview tab={tab} />
              ) : tab.view === 'preview' && CSV_EXT.test(tab.name) ? (
                <CsvPreview tab={tab} onPlot={plot} onNotify={toast} />
              ) : (
                <EditorPane
                  tab={tab}
                  model={getEntry(tab.key)?.model || null}
                  onFocus={() => {
                    if (split !== 'none' && activePaneRef.current !== paneIndex) setPane(paneIndex)
                  }}
                  onSelection={(key, text) => selectionRef.current.set(key, text)}
                  onCursor={(key, pos) => {
                    if (!mountedRef.current) return
                    if (key === primaryTab?.key) {
                      setCursorInfo({ line: pos.lineNumber || 1, column: pos.column || 1, key })
                    }
                  }}
                />
              )}
            </div>
          </>
        ) : split !== 'none' && isSecond ? (
          <div className="desk-split-empty">
            <Columns2 size={22} strokeWidth={1.4} />
            <p>选择另一个文件在此对照</p>
            <span>在上方下拉框中选择，或点击此窗格后从文件树打开文件。</span>
          </div>
        ) : (
          <div className="desk-welcome">
            <div className="desk-welcome-logo">
              <Code2 size={28} strokeWidth={1.5} />
            </div>
            <h2>打开文件开始编辑</h2>
            <p title={remote ? remote : '本地'}>
              {remote ? (
                <>
                  <Server size={13} /> 已连接 {remote} · 远程目录 {folder || '未设置'}
                </>
              ) : (
                <>
                  <Monitor size={13} /> 本地项目编辑、搜索与安全保存
                </>
              )}
            </p>
            {restoring && <div className="desk-welcome-tip">正在恢复上次打开的文件…</div>}
            <div className="desk-welcome-actions">
              <button type="button" onClick={openDocument} title="从电脑选择单个文件">
                <FolderOpen size={15}/><span>打开本地文件</span><kbd>Ctrl+O</kbd>
              </button>
              <button
                type="button"
                title="快速定位文件 (Ctrl+P)"
                onClick={() => setPaletteOpen(true)}
              >
                <FileSearch size={15} />
                <span>快速定位</span>
                <kbd>Ctrl+P</kbd>
              </button>
              <button
                type="button"
                title="全项目搜索与批量替换 (Ctrl+Shift+F)"
                onClick={() => setSearchOpen(true)}
              >
                <Search size={15} />
                <span>全项目搜索</span>
                <kbd>Ctrl+Shift+F</kbd>
              </button>
              {!remote && (
                <button
                  type="button"
                  title="选择本地根目录"
                  onClick={async () => {
                    try {
                      const dir = await invoke('desk', {
                        id,
                        op: 'pickFolder',
                        remote: '',
                        defaultPath: local || undefined,
                      })
                      if (dir) onRoots?.({ local: dir })
                    } catch (e) {
                      toast(errText(e))
                    }
                  }}
                >
                  <FolderOpen size={15} />
                  <span>选择本地根目录</span>
                </button>
              )}
            </div>
            <div className="desk-welcome-tip" title="快捷键">
              左侧文件树单击打开文件 · Ctrl+S 保存 · Ctrl+Shift+S 全部保存 · Shift+F10 运行 Python · 右键文件树更多操作
            </div>
            <div className="desk-welcome-hint" title={maxTreeHint}>
              草稿自动恢复 · 外部修改冲突保护 · 支持图片 / SVG / PDF / Markdown / CSV 预览
            </div>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="desk-root" data-desk-scope={connScope}>
      <div
        className="desk-side"
        style={{ width: sidebarCollapsed ? 0 : sidebarWidth }}
        aria-hidden={sidebarCollapsed}
      >
        <div className="desk-tree-tabs">
          <button
            type="button"
            title="仅显示本地文件树"
            className={treeMode === 'local' ? 'desk-on' : ''}
            onClick={() => setTreeMode('local')}
          >
            <Monitor size={12} /> 本地
          </button>
          <button
            type="button"
            title={remote ? '仅显示远程文件树' : '请先连接 SSH 主机'}
            className={treeMode === 'remote' ? 'desk-on' : ''}
            disabled={!remote}
            onClick={() => setTreeMode('remote')}
          >
            <Server size={12} /> 远程
          </button>
          <button
            type="button"
            title={remote ? '双树模式：拖拽传输文件' : '连接 SSH 后可使用双树传输'}
            className={treeMode === 'dual' ? 'desk-on' : ''}
            disabled={!remote}
            onClick={() => setTreeMode('dual')}
          >
            <Columns2 size={12} /> 双树
          </button>
        </div>
        <div className={'desk-tree-stack' + (bothTrees ? ' desk-tree-dual' : '')}>
          {localVisible && (
            <TreePanel
              key={'local-' + id}
              id={id}
              side="local"
              root={local || ''}
              remoteName=""
              remoteHost={remote || ''}
              refreshKey={refresh + (treeRefresh.local || 0)}
              reveal={reveal}
              onOpenFile={(file, name) => openFile(file, name, { side: 'local', remote: '' })}
              onSelectDir={(s, dir) => setSelectedDirs((prev) => ({ ...prev, [s]: dir }))}
              onTransfer={handleTransferRequest}
              onRoots={onRoots}
              onCommand={onCommand}
              onPathsRenamed={handlePathsRenamed}
              onPathsDeleted={handlePathsDeleted}
              bumpTree={bumpTree}
              toast={toast}
              transferDest={remote ? selectedDirs.remote || folder : ''}
              onBeforeRename={() => {}}
            />
          )}
          {remoteVisible && (
            <TreePanel
              key={'remote-' + id + '-' + remote}
              id={id}
              side="remote"
              root={folder || ''}
              remoteName={remote}
              remoteHost={remote || ''}
              refreshKey={refresh + (treeRefresh.remote || 0)}
              reveal={reveal}
              onOpenFile={(file, name) =>
                openFile(file, name, { side: 'remote', remote: remote || '' })
              }
              onSelectDir={(s, dir) => setSelectedDirs((prev) => ({ ...prev, [s]: dir }))}
              onTransfer={handleTransferRequest}
              onRoots={onRoots}
              onCommand={onCommand}
              onPathsRenamed={handlePathsRenamed}
              onPathsDeleted={handlePathsDeleted}
              bumpTree={bumpTree}
              toast={toast}
              transferDest={selectedDirs.local || local || ''}
              onBeforeRename={() => {}}
            />
          )}
        </div>
      </div>
      {!sidebarCollapsed && (
        <div
          className="desk-resizer"
          title="拖动调整文件树宽度"
          onMouseDown={startResize}
          role="separator"
          aria-orientation="vertical"
        />
      )}
      <div className="desk-main">
        <div className="desk-toolbar" role="toolbar" aria-label="文件与编辑工具栏">
          <button
            type="button"
            className="desk-tool desk-tool-icon"
            title={sidebarCollapsed ? '显示文件树 (Ctrl+B)' : '隐藏文件树 (Ctrl+B)'}
            onClick={() => setSidebarCollapsed((v) => !v)}
          >
            {sidebarCollapsed ? <PanelLeft size={15} /> : <PanelLeftClose size={15} />}
          </button>
          <span
            className={'desk-host-badge' + (remote ? ' desk-host-remote' : '')}
            title={remote ? `当前主机：SSH ${remote}` : '当前主机：本地'}
          >
            {remote ? <Server size={12} /> : <Monitor size={12} />}
            <span className="desk-host-text">{remote || '本地'}</span>
          </span>
          <span className="desk-tool-sep" />
          <button
            type="button"
            className="desk-tool"
            title="保存当前文件 (Ctrl+S)"
            disabled={!primaryTab || primaryTab.kind !== 'text'}
            onClick={() => primaryTab && saveTab(primaryTab.key)}
          >
            <Save size={14} />
            <span>保存</span>
          </button>
          <button
            type="button"
            className="desk-tool"
            title="保存全部已修改文件 (Ctrl+Shift+S)"
            disabled={!safeTabs.some((t) => t.kind === 'text' && (t.dirty || t.external))}
            onClick={saveAll}
          >
            <SaveAll size={14} />
            <span>全部保存</span>
          </button>
          <button
            type="button"
            className="desk-tool"
            title={
              primaryTab
                ? primaryTab.kind === 'text'
                  ? '从磁盘重新载入当前文件'
                  : '重新读取预览数据'
                : '请先打开文件'
            }
            disabled={!primaryTab}
            onClick={() => requestReload(primaryTab)}
          >
            <RotateCcw size={14} />
            <span>重载</span>
          </button>
          <span className="desk-tool-sep" />
          <button
            type="button"
            className="desk-tool"
            title="将编辑器中选中的代码发送到终端 / 控制台"
            disabled={!primaryTab || primaryTab.kind !== 'text'}
            onClick={() => sendSelection('send')}
          >
            <Send size={14} />
            <span>发送选中</span>
          </button>
          <button
            type="button"
            className="desk-tool desk-tool-run"
            title={
              canRun
                ? '运行当前 Python 文件'
                : '请先打开 .py 文件（Shift+F10）'
            }
            disabled={!canRun}
            onClick={runActive}
          >
            <Play size={14} />
            <span>运行</span>
          </button>
          <button
            type="button"
            className="desk-tool"
            title="配置当前文件的运行方式"
            disabled={!primaryTab || primaryTab.kind !== 'text'}
            onClick={() => sendSelection('configure')}
          >
            <Settings2 size={14} />
            <span>配置运行</span>
          </button>
          <button
            type="button"
            className="desk-tool"
            title="在终端中跟踪当前文件对应的日志输出"
            disabled={!primaryTab || primaryTab.kind !== 'text'}
            onClick={() => sendSelection('tail')}
          >
            <ScrollText size={14} />
            <span>跟踪日志</span>
          </button>
          <button
            type="button"
            className="desk-tool"
            title="在终端中进入当前文件所在目录"
            onClick={openTerminalHere}
          >
            <Terminal size={14} />
            <span>终端</span>
          </button>
          <span className="desk-tool-sep" />
          <button
            type="button"
            className="desk-tool"
            title="快速定位文件 (Ctrl+P)"
            onClick={() => setPaletteOpen(true)}
          >
            <FileSearch size={14} />
            <span>定位</span>
          </button>
          <button
            type="button"
            className="desk-tool"
            title="全项目搜索与批量替换 (Ctrl+Shift+F)"
            onClick={() => setSearchOpen(true)}
          >
            <Search size={14} />
            <span>搜索</span>
          </button>
          <span className="desk-tool-sep" />
          <button
            type="button"
            className={'desk-tool desk-tool-icon' + (split === 'vertical' ? ' desk-tool-on' : '')}
            title="左右分屏对照"
            disabled={!safeTabs.length}
            onClick={() => setSplitMode(split === 'vertical' ? 'none' : 'vertical')}
          >
            <Columns2 size={14} />
          </button>
          <button
            type="button"
            className={'desk-tool desk-tool-icon' + (split === 'horizontal' ? ' desk-tool-on' : '')}
            title="上下分屏对照"
            disabled={!safeTabs.length}
            onClick={() => setSplitMode(split === 'horizontal' ? 'none' : 'horizontal')}
          >
            <Rows2 size={14} />
          </button>
          {split !== 'none' && (
            <button
              type="button"
              className="desk-tool desk-tool-icon"
              title="取消分屏"
              onClick={() => setSplitMode('none')}
            >
              <Square size={14} />
            </button>
          )}
          <span className="desk-tool-flex" />
          <button
            type="button"
            className={'desk-tool desk-autosave' + (autoSave ? ' desk-tool-on' : '')}
            title={autoSave ? '自动保存已开启，点击关闭' : '自动保存已关闭，点击开启'}
            onClick={() => {
              const next = !autoSaveRef.current
              autoSaveRef.current = next
              setAutoSave(next)
              if (next) {
                for (const t of tabsRef.current) {
                  if (
                    t.kind === 'text' &&
                    t.dirty &&
                    !t.external &&
                    (!t.remote || t.remote === (remoteRef.current || ''))
                  )
                    scheduleAutoSave(t.key)
                }
              } else {
                for (const tm of autoTimersRef.current.values()) clearTimeout(tm)
                autoTimersRef.current.clear()
              }
            }}
          >
            {autoSave ? <Check size={13} /> : <Square size={12} />}
            <span>自动保存</span>
          </button>
        </div>
        {renderTabStrip()}
        <div
          className={
            'desk-editors' +
            (split === 'vertical' ? ' desk-split-vertical' : '') +
            (split === 'horizontal' ? ' desk-split-horizontal' : '')
          }
        >
          {split === 'none'
            ? renderPane(0, activeTab)
            : (
                <>
                  {renderPane(0, pane0Tab || activeTab)}
                  {renderPane(1, pane1Tab)}
                </>
              )}
        </div>
        {statusHost && createPortal(<div className="desk-statusbar" title="状态栏">
          <span
            className="desk-status-item desk-status-host"
            title={
              primaryTab
                ? primaryTab.remote
                  ? 'SSH ' + primaryTab.remote
                  : '本地'
                : remote
                  ? 'SSH ' + remote
                  : '本地'
            }
          >
            {primaryTab?.remote ? (
              <Server size={11} />
            ) : primaryTab ? (
              <Monitor size={11} />
            ) : remote ? (
              <Server size={11} />
            ) : (
              <Monitor size={11} />
            )}
            {primaryTab ? primaryTab.remote || '本地' : remote || '本地'}
          </span>
          {primaryTab ? (
            <>
              <span className="desk-status-item desk-status-path" title={primaryTab.file}>
                {primaryTab.file}
              </span>
              <span className="desk-status-flex" />
              {primaryTab.kind === 'text' && (
                <>
                  <span className="desk-status-item" title="光标位置">
                    {cursor.line}:{cursor.column}
                  </span>
                  <span className="desk-status-item" title="语言模式">
                    {langOf(primaryTab.name)}
                  </span>
                  <span className="desk-status-item" title="编码">
                    UTF-8{primaryTab.bom ? ' BOM' : ''}
                  </span>
                  <span className="desk-status-item" title="换行符">
                    {primaryTab.eol === '\r\n' ? 'CRLF' : 'LF'}
                  </span>
                  <span
                    className={
                      'desk-status-item ' +
                      (primaryTab.saving
                        ? 'desk-status-saving'
                        : activeDirtyText
                          ? 'desk-status-dirty'
                          : 'desk-status-ok')
                    }
                    title={primaryTab.saving ? '保存中' : activeDirtyText ? '有未保存修改' : '已保存'}
                  >
                    {primaryTab.saving ? (
                      <>
                        <Loader2 size={11} className="desk-spin" /> 保存中…
                      </>
                    ) : activeDirtyText ? (
                      '未保存'
                    ) : (
                      '已保存'
                    )}
                  </span>
                </>
              )}
            </>
          ) : (
            <>
              <span className="desk-status-flex" />
              <span className="desk-status-item" title="当前模式">
                {restoring ? '恢复中…' : '就绪'}
              </span>
            </>
          )}
        </div>,statusHost)}
      </div>

      {paletteOpen && (
        <QuickPalette
          id={id}
          remote={remote || ''}
          localRoot={local || ''}
          folder={folder || ''}
          defaultSide={defaultSearchSide}
          onPick={pickQuick}
          onClose={() => setPaletteOpen(false)}
        />
      )}
      {searchOpen && (
        <SearchPanel
          id={id}
          remote={remote || ''}
          localRoot={local || ''}
          folder={folder || ''}
          defaultSide={defaultSearchSide}
          onPick={pickSearch}
          onChanged={(side) => bumpTree(side === 'remote' ? 'remote' : 'local')}
          onClose={() => setSearchOpen(false)}
        />
      )}
      {closeAsk && (
        <DeskModal
          title="未保存的修改"
          width={430}
          onClose={() => setCloseAsk(null)}
          footer={
            <>
              <button
                type="button"
                className="desk-btn"
                title="取消关闭"
                onClick={() => setCloseAsk(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="desk-btn desk-btn-danger"
                title="丢弃未保存的修改并关闭标签"
                onClick={() => {
                  const k = closeAsk.key
                  setCloseAsk(null)
                  finalizeClose(k)
                }}
              >
                不保存
              </button>
              <button
                type="button"
                className="desk-btn desk-btn-primary"
                title="保存后关闭标签"
                onClick={async () => {
                  const k = closeAsk.key
                  const ok = await saveTab(k)
                  if (ok) finalizeClose(k)
                  setCloseAsk(null)
                }}
              >
                保存并关闭
              </button>
            </>
          }
        >
          <p className="desk-modal-text" title={closeAsk.name}>
            “{closeAsk.name}” 有尚未保存的修改。关闭前要保存吗？
          </p>
        </DeskModal>
      )}
      {confirmState && (
        <DeskModal
          title={confirmState.title}
          width={430}
          onClose={() => setConfirmState(null)}
          footer={
            <>
              <button
                type="button"
                className="desk-btn"
                title="取消"
                onClick={() => setConfirmState(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="desk-btn desk-btn-primary"
                title={confirmState.confirmLabel}
                onClick={async () => {
                  const action = confirmState
                  setConfirmState(null)
                  await action.onConfirm?.()
                }}
              >
                {confirmState.confirmLabel}
              </button>
            </>
          }
        >
          <p className="desk-modal-text" title={confirmState.message}>
            {confirmState.message}
          </p>
        </DeskModal>
      )}
      {toastState && (
        <div className="desk-toast" role="status" title={toastState.text}>
          <Info size={13} />
          <span>{toastState.text}</span>
        </div>
      )}
    </div>
  )
}
