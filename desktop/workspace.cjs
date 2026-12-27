const fs = require('node:fs/promises')
const path = require('node:path')
const { promisify } = require('node:util')
const { createHash, randomUUID } = require('node:crypto')
const { StringDecoder } = require('node:string_decoder')

const run = (obj, method, ...args) => promisify(obj[method]).call(obj, ...args)
const sessions = new Map()
const hash = (b) => createHash('sha256').update(b).digest('base64').replace(/=+$/, '')
const validName = (name) => name && !/[\\/\0\r\n]/.test(name) && !['.', '..'].includes(name)
const label = (s) => s.username + '@' + s.host + ':' + s.port
const isPlotConfig = (name) => /\.plot\.json$/i.test(String(name || ''))
const isResult = (name) =>
  /\.(csv|tsv|jsonl?|xlsx)$/i.test(String(name || '')) && !isPlotConfig(name)
const IMPORT_LIMIT = 12 * 1024 * 1024
const mirrorResultSource = (task, file) => {
  if (!task) return file
  const mirror = require('./mirror.cjs')
  if (typeof mirror.resultSource !== 'function') return file
  const mapped = mirror.resultSource(task, file)
  return typeof mapped === 'string' ? mapped : file
}
const inside = (root, file) => {
  if (typeof root !== 'string' || !root || typeof file !== 'string' || !file) return false
  const norm = (value) => {
    const resolved = path.resolve(value)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const back = path.relative(norm(root), norm(file))
  return Boolean(back) && !back.startsWith('..') && !path.isAbsolute(back)
}
const remoteRelative = (root, file) => {
  if (typeof root !== 'string' || !root.startsWith('/')) return ''
  if (typeof file !== 'string' || !file.startsWith('/')) return ''
  const rel = path.posix.relative(path.posix.normalize(root), path.posix.normalize(file))
  if (!rel || rel.startsWith('..') || path.posix.isAbsolute(rel)) return ''
  return rel
}
const mirrorStored = (task, relative) => {
  if (!task || !task.mirror || !relative) return ''
  if (Array.isArray(task.mirrorFiles)) {
    const entry = task.mirrorFiles.find((item) => item && item.relative === relative)
    if (entry) {
      if (typeof entry.stored !== 'string' || !entry.stored || entry.stored.includes('\0')) return ''
      const parts = entry.stored.split('/')
      if (!parts.every((part) => part && part !== '.' && part !== '..')) return ''
      return path.join(task.mirror, ...parts)
    }
  }
  const parts = relative.split('/')
  if (!parts.every((part) => part && part !== '.' && part !== '..')) return ''
  return path.join(task.mirror, ...parts)
}
function stop(id) {
  const old = sessions.get(id)
  if (old) {
    sessions.delete(id)
    old.client.end()
  }
}
async function connect(opts, store, verify, notify, { sftpOnly = false, fingerprint, signal } = {}) {
  signal?.throwIfAborted()
  const { Client } = require('ssh2')
  const { id, host, username, password, identity, passphrase } = opts
  const port = Number(opts.port)
  if (!host || !username || !Number.isInteger(port) || port < 1 || port > 65535)
    throw Error('请填写主机、用户名和有效端口')
  const client = new Client()
  const profile = { host, username, port, identity }
  const session = { client, profile, name: label(profile), buffer: '' }
  const pref = 'host:' + JSON.stringify([host, port])
  const auth = identity
    ? { privateKey: await fs.readFile(identity), passphrase: passphrase || undefined }
    : { password }
  stop(id)
  sessions.set(id, session)
  const current = () => sessions.get(id) === session
  const abort = () => { if (current()) stop(id) }
  const drop = () => {
    if (current()) {
      sessions.delete(id)
      notify({ id, closed: true })
    }
  }
  client.on('close', drop)
  try {
    signal?.addEventListener('abort', abort, { once: true })
    signal?.throwIfAborted()
    await new Promise((resolve, reject) => {
      client.on('error', (err) => {
        reject(err)
        if (current()) notify({ id, message: err.message })
      })
      client.once('close', () => reject(Error('SSH 连接已关闭')))
      client.once('ready', resolve)
      client.connect({
        host,
        port,
        username,
        ...auth,
        keepaliveInterval: 15000,
        readyTimeout: 45000,
        hostVerifier(key, cb) {
          const signature = 'SHA256:' + hash(key)
          const known = store.pref(pref)
          if (sftpOnly) return cb((known || fingerprint) === signature && (!fingerprint || fingerprint === signature))
          if (known) return cb(known === signature)
          verify(host + ':' + port, signature)
            .then((ok) => {
              if (ok && current()) store.pref(pref, signature)
              cb(ok && current())
            })
            .catch(() => cb(false))
        },
      })
    })
    session.sftp = await run(client, 'sftp')
    session.sftp.on('error', () => client.end())
    session.home = await run(session.sftp, 'realpath', '.')
    if (sftpOnly) {
      if (!current()) throw Error('已断开连接')
      return { name: session.name, home: session.home, profile }
    }
    const channel = await run(client, 'shell', { term: 'xterm-256color', rows: 18, cols: 100 })
    session.channel = channel
    const decoder = new StringDecoder('utf8')
    channel.on('data', (chunk) => {
      const output = decoder.write(chunk)
      session.buffer = (session.buffer + output).slice(-160000)
      if (current()) notify({ id, output })
    })
    channel.on('error', () => client.end())
    channel.on('close', () => client.end())
    if (!current()) throw Error('已断开连接')
    store.pref('ssh:' + id, JSON.stringify(profile))
    return { name: session.name, home: session.home, profile }
  } catch (e) {
    if (current()) stop(id)
    throw e
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}

function access(remote, id) {
  const session = sessions.get(id)
  if (remote && (!session?.sftp || session.name !== remote)) throw Error('请先连接 ' + remote)
  const io = remote ? session.sftp : null
  const call = (method, ...args) => (io ? run(io, method, ...args) : fs[method](...args))
  const paths = io ? path.posix : path
  async function list(folder) {
    const dir = await call('realpath', folder)
    const files = io ? await call('readdir', dir) : await fs.readdir(dir, { withFileTypes: true })
    const entries = []
    for (const f of files) {
      const name = io ? f.filename : f.name
      if (!validName(name)) continue
      const file = paths.join(dir, name)
      const attrs = io ? f.attrs : f
      if (!attrs.isFile() && !attrs.isDirectory()) continue
      entries.push({ name, path: file, dir: attrs.isDirectory(), size: io ? attrs.size : undefined })
    }
    return {
      path: dir,
      parent: paths.dirname(dir),
      entries: entries.sort(
        (a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, 'zh', { numeric: true }),
      ),
    }
  }
  async function read(file, limit = 12 * 1024 * 1024) {
    const stat = await call('stat', file)
    if (!stat.isFile() || stat.size > limit) throw Error('文件过大，请下载后打开')
    const buf = await call('readFile', file)
    return buf.toString('utf8').replace(/^\uFEFF/, '')
  }
  return { io, call, list, read, paths }
}

async function summarizeItems(items, read) {
  const list = Array.isArray(items) ? items : []
  const spec =
    list.find((f) => /^(task|plan|任务|任务说明)\.md$/i.test(f.name)) ||
    list.find((f) => /^readme\.md$/i.test(f.name))
  const task = spec ? await read(spec.path, 1024 * 1024) : ''
  const status = task.match(/^(?:status|状态)\s*[:：]\s*(.+)$/im)?.[1]?.trim()
  const checks = [...task.matchAll(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/gm)]
  const done = checks.filter((x) => x[1] !== ' ').length
  const finished = status
    ? /^(done|completed|已完成|完成)$/i.test(status)
    : checks.length > 0 && done === checks.length
  return {
    items: list,
    task,
    status,
    finished,
    done,
    total: checks.length,
    results: list.filter((f) => isResult(f.name)).length,
    scripts: list.filter((f) => /\.py$/i.test(f.name)).map((f) => f.path),
    logs: list.filter((f) => /\.(log|txt|out|err)$/i.test(f.name)).length,
    figures: list.filter((f) => /\.(png|pdf|svg)$/i.test(f.name)).length,
    reports: list.filter((f) => /\.md$/i.test(f.name) && !/^(task|plan|任务说明|readme)\.md$/i.test(f.name))
      .length,
  }
}
async function inspect(root, remote, id) {
  const { list, read } = access(remote, id)
  const items = []
  async function visit(dir, depth) {
    if (items.length >= 1000) return
    const { entries } = await list(dir)
    for (const f of entries) {
      if (items.length >= 1000) break
      if (f.dir) {
        if (depth < 2 && !/^(node_modules|__pycache__|\.|venv)/.test(f.name))
          await visit(f.path, depth + 1)
      } else if (/\.(md|csv|tsv|jsonl?|txt|log|png|pdf|svg|xlsx|py)$/i.test(f.name)) items.push(f)
    }
  }
  await visit(root, 0)
  return summarizeItems(items, read)
}

async function readResultRuns(file, remote, id, task, taskId = task?.id) {
  if (typeof file !== 'string' || !file.trim()) throw Error('文件路径无效')
  if (isPlotConfig(path.basename(file)) || isPlotConfig(path.posix.basename(file)))
    throw Error('绘图配置文件不是实验结果')
  const requested = typeof remote === 'string' ? remote : undefined
  const server = requested ?? (task?.remote || '')
  const session = sessions.get(id)
  let localFile = ''
  if (task?.mirror && !requested && inside(task.mirror, file)) localFile = file
  else if (task?.mirror && server && server === task.remote && (!session?.sftp || session.name !== server)) {
    const candidate = mirrorStored(task, remoteRelative(task.path, file))
    if (candidate && (await fs.stat(candidate).catch(() => null))?.isFile()) localFile = candidate
  }
  const actual = localFile || file
  const { call, paths } = access(localFile ? '' : server, id)
  const info = await call('stat', actual)
  if (!info.isFile()) throw Error('请选择结果文件')
  if (Number(info.size) > IMPORT_LIMIT) throw Error('文件过大，请下载后打开')
  const bytes = Buffer.from(await call('readFile', actual))
  const sourcePath = localFile ? mirrorResultSource(task, localFile) : file
  const sourceRemote = localFile ? (sourcePath === localFile ? '' : task.remote) : server
  const source = sourceRemote + sourcePath
  const sourceHash = createHash('sha256').update(bytes).digest('hex')
  const importedAt = new Date().toISOString()
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '')
  const { parseRuns } = require('./domain.mjs')
  return parseRuns(text, paths.basename(actual)).map((row) => ({
    ...row, source, sourcePath, sourceHash, importedAt, taskId: row.taskId ?? taskId,
  }))
}
async function workspace(data, { store, dialog, win, shell }) {
  const { id, op, remote, file } = data
  const session = sessions.get(id)
  const notify = (event) => {
    if (!win.isDestroyed()) win.webContents.send('terminal', event)
  }
  if (op === 'connect')
    return connect(
      data,
      store,
      async (address, fp) => {
        const { response } = await dialog.showMessageBox(win, {
          type: 'question',
          title: '首次连接',
          message: '核对 SSH 主机指纹',
          detail: address + '\n' + fp,
          buttons: ['取消', '信任并连接'],
          defaultId: 0,
        })
        return response === 1
      },
      notify,
    )
  if (op === 'status')
    return {
      name: session?.name,
      home: session?.home,
      output: session?.buffer,
      profile: JSON.parse(store.pref('ssh:' + id) || '{}'),
    }
  if (op === 'stop') return stop(id)
  if (op === 'input') {
    session?.channel?.write(data.text)
    return
  }
  if (op === 'resize') {
    session?.channel?.setWindow(data.rows, data.cols, 0, 0)
    return
  }
  if (op === 'results') {
    const task = data.taskId && (store.get(id).tasks || []).find((item) => item.id === data.taskId)
    return readResultRuns(file, remote, id, task, data.taskId)
  }
  const { list, read, call, paths, io } = access(remote, id)
  switch (op) {
    case 'list':
      return list(file)
    case 'discover': {
      if (!remote) {
        const { scanRoot } = require('./flow.cjs')
        return scanRoot(file, { depth: 2, limit: 400 })
      }
      const skip = /^(node_modules|__pycache__|\.|venv)/
      const dirs = (await list(file)).entries.filter((f) => f.dir && !skip.test(f.name))
      const found = []
      const seen = new Set()
      let skipped = 0
      let budget = 400
      const reasonOf = (entries) => {
        const task = entries.find((x) => /^(task|任务|任务说明|plan)\.md$/i.test(x.name))
        const script = entries.find((x) => /\.py$/i.test(x.name) && !x.dir)
        const artifacts = entries.filter(
          (x) =>
            (!isPlotConfig(x.name) && /\.(csv|tsv|jsonl|xlsx)$/i.test(x.name)) ||
            (x.dir && /^(results?|analysis|outputs?|figures?|logs?|实验结果)$/i.test(x.name)),
        )
        if (task || artifacts.length || script) return task?.name || artifacts[0]?.name || script.name
        return ''
      }
      const consider = async (dir) => {
        if (budget <= 0) {
          skipped++
          return null
        }
        budget--
        try {
          const { entries } = await list(dir.path)
          const reason = reasonOf(entries)
          if (reason) {
            if (!seen.has(dir.path)) {
              seen.add(dir.path)
              found.push({ ...dir, reason })
            }
            return true
          }
          return entries
        } catch {
          skipped++
          return null
        }
      }
      for (const dir of dirs.slice(0, 400)) {
        if (budget <= 0) break
        const result = await consider(dir)
        if (result === true || result == null) continue
        const children = result.filter((f) => f.dir && !skip.test(f.name)).slice(0, 400)
        for (const child of children) {
          if (budget <= 0) break
          await consider(child)
        }
      }
      return { found, skipped: skipped + Math.max(0, budget <= 0 ? 0 : dirs.length - 400) }
    }
    case 'picture': {
      const ext = paths.extname(file).slice(1).toLowerCase()
      if (!['png', 'jpg', 'jpeg', 'webp'].includes(ext)) throw Error('不支持的图片')
      if ((await call('stat', file)).size > 12 * 1024 * 1024) throw Error('图片大于 12 MB，请下载后查看')
      return (
        'data:image/' +
        (ext === 'jpg' ? 'jpeg' : ext) +
        ';base64,' +
        (await call('readFile', file)).toString('base64')
      )
    }
    case 'show': {
      if (!(await fs.stat(file)).isDirectory()) throw Error('目录不存在')
      return shell.openPath(file)
    }
    case 'inspect':
      return inspect(file, remote, id)
    case 'text': {
      if (
        !/\.(txt|csv|tsv|jsonl?|md|markdown|yml|yaml|ini|cfg|toml|log|py|sh|tex|bib|js|ts|r|out|err|xml)$/i.test(
          file,
        )
      )
        throw Error('该格式请使用传输箭头下载后查看')
      return read(file)
    }
    case 'create': {
      const name = data.title.trim()
      if (!validName(name) || /[<>:"|?*]/.test(name)) throw Error('请输入有效的任务目录名')
      const dir = paths.join(file, name)
      await call('mkdir', dir)
      await call(
        'writeFile',
        paths.join(dir, 'TASK.md'),
        Buffer.from('# ' + name + '\n\n' + data.text + '\n'),
      )
      for (const part of ['results', 'analysis', 'figures', 'logs'])
        await call('mkdir', paths.join(dir, part))
      return dir
    }
    case 'saveNote': {
      if (!validName(data.name) || !data.name.endsWith('.md')) throw Error('文件名无效')
      await call('writeFile', paths.join(file, data.name), Buffer.from(data.text), { flag: 'wx' })
      return
    }
    case 'transfer': {
      if (!io) throw Error('请连接 SSH')
      const up = data.upload
      const dest = up
        ? path.posix.join(data.dest, path.basename(file))
        : path.join(data.dest, path.posix.basename(file))
      if (!up && /[<>:"|?*\\]/.test(path.posix.basename(file))) throw Error('文件名不兼容 Windows')
      const target = up ? call : (method, ...args) => fs[method](...args)
      const tmp = dest + '.' + randomUUID() + '.partial'
      try {
        await target('stat', dest)
        throw Error('目标已存在，请选择其他目录')
      } catch (e) {
        if (![2, 'ENOENT'].includes(e.code)) throw e
      }
      try {
        await run(io, up ? 'fastPut' : 'fastGet', file, tmp, {
          step: (bytes, _, total) => notify({ id, bytes, total }),
        })
        if (up) await call('rename', tmp, dest)
        else {
          await fs.link(tmp, dest)
          await fs.unlink(tmp)
        }
      } catch (e) {
        await target('unlink', tmp).catch(() => {})
        throw e
      }
      return dest
    }
    default:
      throw Error('无效文件操作')
  }
}
module.exports = { workspace, connect, stop, access, inspect, readResultRuns, summarizeItems, sessions }
