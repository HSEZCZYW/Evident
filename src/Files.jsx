import { useState, useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import {
  Folder,
  File,
  RefreshCw,
  ArrowUp,
  ArrowLeft,
  ArrowRight,
  FolderOpen,
  Monitor,
  Server,
  Plug,
  TerminalSquare,
  ChartColumn,
} from 'lucide-react'
import { useApp, invoke, Modal, Button, Head, Field, Code, Submit } from './ui'
import { Markdown } from './Notes'
import Papa from 'papaparse'
export const io = (id, op, data = {}) => invoke('workspace', { id, op, ...data })

export function FileView({ data }) {
  const { open, p, plot } = useApp()
  const [text, set] = useState(null)
  const [error, fail] = useState('')
  const { name, path: file, remote, taskId, sourcePath, source: origin } = data
  const source = String(sourcePath ?? origin ?? file ?? '')
  const picture = /\.(png|jpe?g|webp)$/i.test(name)
  useEffect(() => {
    io(p.id, picture ? 'picture' : 'text', { file, remote })
      .then(set)
      .catch((e) => fail(e.message))
  }, [])
  const tabular = /\.(csv|tsv)$/i.test(name)
  const rows = tabular && text ? Papa.parse(text, { preview: 101, skipEmptyLines: true }).data : []
  return (
    <Modal wide title={name}>
      <div className="stack">
        <small>
          {remote}
          {file}
        </small>
        {error ? (
          <div className="error">{error}</div>
        ) : text === null ? (
          <p>读取中…</p>
        ) : picture ? (
          <img className="preview" src={text} />
        ) : (
          <>
            <div className="row wrap">
              {tabular && (
                <Button
                  icon={ChartColumn}
                  tone="primary"
                  onClick={() => plot({ name, text, taskId, source })}
                >
                  送到绘图平台
                </Button>
              )}
              {/\.(csv|tsv|jsonl?)$/i.test(name) && (
                <Button
                  onClick={async () =>
                    open('import', await io(p.id, 'results', { file, remote, taskId }))
                  }
                >
                  导入结果
                </Button>
              )}
              <Button onClick={() => invoke('export', { name, text })}>另存为</Button>
            </div>
            {tabular ? (
              <>
                <small>预览前 100 行</small>
                <div className="scroll">
                  <table>
                    <tbody>
                      {rows.map((r, i) => (
                        <tr key={i}>
                          {r.map((v, j) => (i ? <td key={j}>{v}</td> : <th key={j}>{v}</th>))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ) : /\.md$/i.test(name) ? (
              <Markdown text={text} />
            ) : (
              <Code>{text.slice(0, 120000)}</Code>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
export function Login({ data }) {
  const [form, set] = useState({ host: '', port: 22, username: '', ...data.profile })
  const { close } = useApp()
  const input = (k, label, type = 'text') => (
    <Field label={label}>
      <input
        type={type}
        value={form[k] || ''}
        autoComplete="off"
        onChange={(e) => set({ ...form, [k]: e.target.value })}
      />
    </Field>
  )
  return (
    <Modal title="连接 SSH">
      <div className="stack">
        {input('host', '主机名或 IP 地址')}
        <div className="cols">
          {input('port', '端口', 'number')}
          {input('username', '用户名')}
        </div>
        <Button
          icon={FolderOpen}
          onClick={async () => {
            const identity = await invoke('identity')
            if (identity) set({ ...form, identity })
          }}
        >
          {form.identity || '选择 SSH 私钥（可选）'}
        </Button>
        {form.identity ? (
          <>
            {input('passphrase', '私钥口令（如有）', 'password')}
            <Button onClick={() => set({ ...form, identity: '' })}>改用密码</Button>
          </>
        ) : (
          input('password', '密码', 'password')
        )}
        <small>仅保存连接地址、用户名和私钥路径。首次连接请核对服务器指纹。</small>
      </div>
      <Submit
        label="连接"
        onClick={async () => {
          await data.connect(form)
          close()
        }}
      />
    </Modal>
  )
}
function Pane({ side, pane, load, transfer, connected, working }) {
  const { open, p, go, change } = useApp()
  const [address, set] = useState('')
  const [q, filter] = useState('')
  const remote = side ? connected : ''
  useEffect(() => {
    set(pane?.path || '')
    filter('')
  }, [pane?.path])
  async function pick() {
    const file = await invoke('directory')
    if (file) load(file)
  }
  async function bind() {
    const task = {
      id: crypto.randomUUID(),
      at: new Date().toISOString(),
      title: pane.path.split(/[\\/]/).pop() || pane.path,
      remote,
      path: pane.path,
    }
    if (!p.tasks?.some((x) => x.path === task.path && x.remote === remote))
      await change('tasks', [task, ...(p.tasks || [])])
    go('tasks')
  }
  return (
    <section className="box pane">
      <div className="between">
        <h3 className="row">
          {side ? <Server size={16} /> : <Monitor size={16} />}
          {side ? '远程文件' : '本地文件'}
        </h3>
        <div className="row">
          {!side && (
            <Button icon={FolderOpen} tone="bare" onClick={pick}>
              选择目录
            </Button>
          )}
          {pane && (
            <Button tone="bare" onClick={bind}>
              关联为任务
            </Button>
          )}
        </div>
      </div>
      <div className="row">
        <Button
          tone="bare"
          title="上级"
          disabled={!pane}
          icon={ArrowUp}
          onClick={() => load(pane.parent)}
        />
        <input
          placeholder={side ? '远程路径' : '本机路径'}
          disabled={!!side && !connected}
          value={address}
          onChange={(e) => set(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && address) load(address)
          }}
        />
        <Button
          icon={RefreshCw}
          tone="bare"
          title="刷新"
          onClick={() => load(address || pane?.path)}
          disabled={!pane}
        />
      </div>
      {pane ? (
        <>
          <input
            value={q}
            onChange={(e) => filter(e.target.value)}
            placeholder={'筛选 ' + pane.entries.length + ' 项'}
          />
          <div className="filelist">
            {pane.entries
              .filter((f) => f.name.toLowerCase().includes(q.toLowerCase()))
              .map((f) => (
                <div className="fileline" key={f.path}>
                  <button
                    title={f.name}
                    onClick={() => (f.dir ? load(f.path) : open('file', { ...f, remote }))}
                  >
                    {f.dir ? <Folder size={16} /> : <File size={15} />}
                    <span>{f.name}</span>
                  </button>
                  {side && f.size !== undefined && !f.dir && (
                    <small>{(f.size / 1024).toFixed(1)} KB</small>
                  )}
                  {!f.dir && (
                    <Button
                      title={side ? '下载到左侧目录' : '上传到右侧目录'}
                      icon={side ? ArrowLeft : ArrowRight}
                      disabled={!connected || working}
                      tone="bare"
                      onClick={() => transfer(f.path)}
                    />
                  )}
                </div>
              ))}
          </div>
        </>
      ) : (
        <div className="zero">{side ? '请先连接 SSH' : '选择本地目录'}</div>
      )}
    </section>
  )
}

export function Files({ target }) {
  const { p, open, toast } = useApp()
  const [status, update] = useState({})
  const [local, left] = useState(null)
  const [remote, right] = useState(null)
  const [progress, report] = useState('')
  const term = useRef(),
    box = useRef()
  const id = p.id
  async function browse(file, name = '') {
    const pane = await io(id, 'list', { file, remote: name })
    if (name) {
      right(pane)
      localStorage.setItem('remote:' + id + ':' + name, pane.path)
    } else {
      left(pane)
      localStorage.setItem('dir' + id, pane.path)
    }
  }
  function write(text) {
    return io(id, 'input', { text })
  }
  async function connected(info) {
    update(info)
    if (info.name) {
      const dir =
        target?.remote === info.name
          ? target.path
          : localStorage.getItem('remote:' + id + ':' + info.name) || info.home
      try {
        await browse(dir, info.name)
      } catch (err) {
        if (dir === info.home) throw err
        toast('上次目录不可访问，已回到主目录')
        await browse(info.home, info.name)
      }
    }
  }
  useEffect(() => {
    const terminal = new Terminal({
      fontFamily: 'Consolas, monospace',
      fontSize: 14,
      cursorBlink: true,
      scrollback: 5000,
      theme: { background: '#1e1f22', foreground: '#dfe1e5' },
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(box.current)
    term.current = terminal
    terminal.onData(write)
    terminal.onResize(({ cols, rows }) => io(id, 'resize', { cols, rows }))
    const listener = new ResizeObserver(() => {
      if (box.current?.clientWidth) fit.fit()
    })
    listener.observe(box.current)
    const stop = window.evident.terminal((event) => {
      if (event.id !== id) return
      if (event.closed) {
        right(null)
        update((s) => ({ profile: s.profile }))
        terminal.writeln('\r\n[已断开]')
      }
      if (event.output) terminal.write(event.output)
      if (event.message) toast(event.message)
      if (event.total) report('传输 ' + Math.floor((event.bytes / event.total) * 100) + '%')
    })
    io(id, 'status').then((info) => {
      if (info.output) terminal.write(info.output)
      return connected(info)
    })
    const here = target && !target.remote ? target.path : localStorage.getItem('dir' + id)
    if (here) browse(here)
    return () => {
      listener.disconnect()
      stop()
      terminal.dispose()
    }
  }, [target])
  async function login(form) {
    term.current.clear()
    const info = await io(id, 'connect', form)
    await connected(info)
    await io(id, 'resize', { cols: term.current.cols, rows: term.current.rows })
    term.current.focus()
  }
  async function transfer(file, upload) {
    if (!remote || !local) return toast('请先在两侧选择目录')
    report('传输中…')
    try {
      await io(id, 'transfer', {
        remote: status.name,
        upload,
        file,
        dest: upload ? remote.path : local.path,
      })
      await browse(upload ? remote.path : local.path, upload ? status.name : '')
      toast('传输完成')
    } finally {
      report('')
    }
  }
  return (
    <>
      <Head title="文件与终端" subtitle={status.name || 'SSH · SFTP'}>
        {progress && <small>{progress}</small>}
        {status.name ? (
          <Button
            onClick={async () => {
              await io(id, 'stop')
              right(null)
              update({ profile: status.profile })
              term.current.reset()
            }}
          >
            断开连接
          </Button>
        ) : (
          <Button
            tone="primary"
            icon={Plug}
            onClick={() => open('login', { profile: status.profile, connect: login })}
          >
            连接 SSH
          </Button>
        )}
      </Head>
      <div className="cols explorers">
        {[false, true].map((side) => (
          <Pane
            key={String(side)}
            side={side}
            pane={side ? remote : local}
            load={(file) => browse(file, side ? status.name : '')}
            connected={status.name}
            working={!!progress}
            transfer={(file) => transfer(file, !side)}
          />
        ))}
      </div>
      <section className="legacy-terminal">
        <div className="between">
          <span className="row">
            <TerminalSquare size={16} />
            {status.name || 'SSH 终端 · 未连接'}
          </span>
          <div className="row">
            <button
              disabled={!remote}
              onClick={() => {
                if (!/[\r\n]/.test(remote.path))
                  write("cd -- '" + remote.path.replaceAll("'", "'\\''") + "'\r")
                term.current.focus()
              }}
            >
              进入右侧目录
            </button>
            <button onClick={() => term.current.clear()}>清屏</button>
          </div>
        </div>
        <div className="tty" ref={box} />
      </section>
    </>
  )
}
