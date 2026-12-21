import { useState, useEffect, useCallback, useRef } from 'react'
import { createPortal } from 'react-dom'
import {
  FolderOpen,
  PanelBottom,
  FilePlus2,
  Play,
  ChevronDown,
  FolderTree,
  Search,
  Sparkles,
  Settings2,
  Ellipsis,
  Minus,
  ChevronsUpDown,
  Maximize,
  Minimize,
  ChevronLeft,
  Columns2,
} from 'lucide-react'
import { useApp, invoke, Logo } from './ui'
import { Files } from './Files'
import { Desk } from './Desk'
import { Runner } from './Runner'
import { Sync } from './Sync'

export default function IDE({ target, active }) {
  const {
    p: { id, name },
    open,
    go,
    toast,
  } = useApp()
  const [classic, view] = useState(false)
  const [focus, full] = useState(false)
  const [current, setCurrent] = useState(null)
  const [openRequest, setRequest] = useState(null)
  const [more, toggleMore] = useState(false)
  const [large, enlarge] = useState(false)
  const [footer, setFooter] = useState(null)
  const actions = useRef({})
  const [local, left] = useState(() => localStorage.getItem('dir' + id) || '')
  const [connection, link] = useState({})
  const remote = connection.name || ''
  const [folder, right] = useState('')
  const [refresh, tick] = useState(0)
  const [command, send] = useState(null)
  const [transfer, enqueue] = useState(null)
  const [hidden, hide] = useState(false)
  const [height, resize] = useState(() =>
    Math.max(174, Number(localStorage.getItem('ideHeight')) || 236),
  )
  const root = useRef()
  const live = active && !classic
  const openDocument = useCallback(async () => {
    try {
      const file = await invoke('localDocument')
      if (!file) return
      if (!local) roots({ local: file.slice(0, file.lastIndexOf('\\') + 1) })
      setRequest({ file, nonce: crypto.randomUUID() })
    } catch (e) {
      toast(e.message)
    }
  }, [local, remote, id])
  const reload = useCallback(() => tick((n) => n + 1), [])
  const connected = useCallback(
    (info) => {
      link(info || {})
      right(info?.name ? localStorage.getItem('remote:' + id + ':' + info.name) || info.home || '' : '')
    },
    [id],
  )
  const roots = useCallback(
    ({ local, folder }) => {
      if (typeof local === 'string') {
        left(local)
        localStorage.setItem('dir' + id, local)
      }
      if (typeof folder === 'string') {
        right(folder)
        if (remote) localStorage.setItem('remote:' + id + ':' + remote, folder)
      }
    },
    [id, remote],
  )
  const request = useCallback((c) => {
    hide(false)
    send({ ...c, nonce: crypto.randomUUID() })
  }, [])
  const submit = useCallback((t) => enqueue({ ...t, nonce: crypto.randomUUID() }), [])
  useEffect(() => {
    if (!target?.path) return
    if (!target.remote) roots({ local: target.path })
    else if (target.remote === remote) roots({ folder: target.path })
    else toast('请先连接 ' + target.remote)
  }, [target, remote])
  useEffect(() => {
    if (!live) return
    const hot = (e) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'o') {
        e.preventDefault()
        e.stopPropagation()
        openDocument()
      }
      if (e.altKey && e.key === '1') {
        e.preventDefault()
        actions.current.tree?.()
      }
      if (e.key === 'F12' && e.altKey) {
        e.preventDefault()
        hide((v) => !v)
      }
      if (e.key === 'F11') {
        e.preventDefault()
        full((v) => !v)
      }
      if (e.key === 'Escape') {
        full(false)
        enlarge(false)
      }
    }
    window.addEventListener('keydown', hot, true)
    return () => window.removeEventListener('keydown', hot, true)
  }, [live, openDocument])
  useEffect(() => {
    const shell = root.current?.closest('.shell')
    shell?.classList.toggle('ide-zen', focus && live)
    return () => shell?.classList.remove('ide-zen')
  }, [focus, live])
  const common = { id, local, remote, folder, active: live }
  const project = local.split(/[\\/]/).filter(Boolean).at(-1) || name
  const canRun = /\.py$/i.test(current?.name || '') && (!current.remote || current.remote === remote)
  const icon = (title, Icon, fn, selected = false) => (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={selected}
      className="ide-icon"
      onClick={fn}
    >
      <Icon size={16} />
    </button>
  )
  return (
    <div hidden={!active} className={classic ? 'ide-legacy' : 'ide-container'}>
      {classic && (
        <div className="inner">
          <button className="btn" onClick={() => view(false)}>
            <ChevronLeft size={16} /> 返回编辑工作区
          </button>
          <Files target={target} />
        </div>
      )}
      <div
        ref={root}
        className={'ide-frame' + (more ? ' ide-more' : '')}
        style={{
          display: classic ? 'none' : 'grid',
          gridTemplateRows:
            (hidden
              ? 'minmax(0,1fr) 0 0'
              : large
                ? '0 0 minmax(0,1fr)'
                : 'minmax(0,1fr) 6px min(' + height + 'px,66%)') + ' 25px',
        }}
      >
        {createPortal(
          <div className="ide-bar" hidden={!live}>
            <button title="返回科研工作台" className="ide-brand" onClick={() => go('home')}>
              <Logo />
            </button>
            <button className="ide-project" title={local || '切换项目'} onClick={() => open('projects')}>
              <span>{project}</span>
              <ChevronDown size={14} />
            </button>
            {icon('打开本地项目', FolderOpen, async () => {
              const local = await invoke('directory')
              if (local) {
                roots({ local })
                actions.current.local?.()
              }
            })}
            {icon('打开本地文件 (Ctrl+O)', FilePlus2, openDocument)}
            {icon('项目文件树 (Alt+1)', FolderTree, () => actions.current.tree?.())}
            <div className="ide-spacer" />
            <button
              className="ide-config"
              title="配置当前文件的运行方式"
              disabled={!current}
              onClick={() => actions.current.configure?.()}
            >
              <span>
                {current?.name || '当前文件'}
                {current && remote ? (current.remote ? ' · 远程' : ' · 本地') : ''}
              </span>
              <ChevronDown size={13} />
            </button>
            <button
              className="ide-play"
              title="运行当前 Python 文件（Shift+F10，运行前自动保存）"
              disabled={!canRun}
              onClick={() => actions.current.run?.()}
            >
              <Play size={17} />
            </button>
            <div className="ide-spacer" />
            {icon('双栏文件传输', Columns2, () => {
              full(false)
              view(true)
            })}
            <Sync
              {...common}
              onConnection={connected}
              onRoots={roots}
              onRefresh={reload}
              transfer={transfer}
            />
            {icon('全项目搜索 (Ctrl+Shift+F)', Search, () => actions.current.search?.())}
            {icon('切换终端  Alt + F12', PanelBottom, () => hide(!hidden), !hidden)}
            {icon('专注模式  F11', focus ? Minimize : Maximize, () => full(!focus), focus)}
            {icon('研究助手 (Ctrl+L)', Sparkles, () => open('assistant'))}
            {icon('项目设置', Settings2, () => open('settings'))}
            {icon('编辑工具栏', Ellipsis, () => toggleMore(!more), more)}
          </div>,
          document.getElementById('ide-header'),
        )}
        <div className="ide-section ide-editor">
          <Desk
            {...common}
            onRoots={roots}
            onCommand={request}
            onTransfer={submit}
            refresh={refresh}
            actions={actions}
            statusHost={footer}
            openDocument={openDocument}
            openRequest={openRequest}
            onCurrent={setCurrent}
          />
        </div>
        <div
          hidden={hidden || large}
          className="ide-resize"
          onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerMove={(e) => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
            const next = Math.max(
              174,
              Math.min(
                root.current.clientHeight * 0.66,
                root.current.getBoundingClientRect().bottom - e.clientY - 25,
              ),
            )
            resize(next)
            localStorage.setItem('ideHeight', next)
          }}
        />
        <div hidden={hidden} className="ide-section ide-terminal">
          <div className="ide-console-actions">
            {icon(large ? '还原终端' : '最大化终端', ChevronsUpDown, () => enlarge(!large))}
            {icon('收起终端', Minus, () => {
              hide(true)
              enlarge(false)
            })}
          </div>
          <Runner {...common} command={command} active={live && !hidden} />
        </div>
        <div className="ide-bottom" ref={setFooter} />
      </div>
    </div>
  )
}
