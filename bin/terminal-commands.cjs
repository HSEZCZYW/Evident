'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')
const { randomUUID } = require('node:crypto')
const workspace = require('../desktop/workspace.cjs')
const { runner, powershellExe, cmdExe, posixQuote, killTree } = require('../desktop/runner.cjs')
const { foreground } = require('./foreground.cjs')
const { sshDetails, openSsh } = require('./ssh.cjs')
const { redact } = require('../desktop/agent/secrets.cjs')

const WIN = process.platform === 'win32'
const MAX_OUTPUT = 512000
const targetFlags = { task: 'ID', cwd: '目录', remote: '用户@主机:端口', fingerprint: 'SHA256:指纹', identity: '密钥文件', shell: 'powershell|cmd|sh' }

function terminalEnv() {
  const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' }
  for (const name of ['EVIDENT_SSH_PASSWORD', 'EVIDENT_SSH_PASSPHRASE', 'EVIDENT_MODEL_API_KEY']) delete env[name]
  return env
}

function localProcess(command, { shell, cwd }) {
  const [file, args] = shell === 'powershell'
    ? [powershellExe(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from('[Console]::OutputEncoding = [Text.UTF8Encoding]::new();\n' + command, 'utf16le').toString('base64')]]
    : shell === 'cmd' ? [cmdExe(), ['/D', '/S', '/C', '"' + command + '"']]
      : [process.env.SHELL || '/bin/sh', ['-c', command]]
  return spawn(file, args, { cwd, env: terminalEnv(), windowsVerbatimArguments: shell === 'cmd', windowsHide: true,
    detached: !WIN, stdio: ['ignore', 'pipe', 'pipe'] })
}

function remoteCommand(session, command) {
  return new Promise((resolve, reject) => {
    session.client.exec(command, (error, channel) => {
      if (error) reject(error)
      else resolve(channel)
    })
  })
}

function collect(child, { signal, emit, stop, remote }) {
  return new Promise((resolve, reject) => {
    const output = { stdout: '', stderr: '', truncated: false }
    function data(channel, text) {
      emit?.(channel, { text })
      output[channel] += text
      if (output[channel].length > MAX_OUTPUT) {
        output[channel] = output[channel].slice(-MAX_OUTPUT)
        output.truncated = true
      }
    }
    ;(remote ? child : child.stdout).setEncoding('utf8').on('data', (chunk) => data('stdout', chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk) => data('stderr', chunk))
    const abort = () => stop(child)
    const cleanup = () => signal.removeEventListener('abort', abort)
    signal.addEventListener('abort', abort, { once: true })
    child.once('error', (error) => { cleanup(); reject(error) })
    child.once('close', (code, reason) => {
      cleanup()
      resolve({ ...output, code: code ?? null, signal: reason || null })
    })
    if (remote) child.end()
    if (signal.aborted) abort()
  })
}

module.exports = ({ add, write, CliError, required, usageError, taskOf, fileText, ref, output, preview, applied }) => {
  function terminalTarget(ctx) {
    const { opts, project, store } = ctx
    const task = opts.task ? taskOf(project, opts.task) : null
    if (task && opts.remote && opts.remote !== task.remote) throw usageError('SSH 目标与任务记录不一致')
    const remote = opts.remote || task?.remote || ''
    const raw = opts.cwd || task?.path
    if (remote) {
      if (opts.shell) throw usageError('SSH 使用服务器配置的 Shell')
      if (raw && (!path.posix.isAbsolute(raw) || /[\0\r\n]/.test(raw))) throw usageError('远程目录需要 POSIX 绝对路径')
      return { shell: 'ssh', cwd: raw || '', ssh: sshDetails(store, remote, opts) }
    }
    if (opts.fingerprint || opts.identity) throw usageError('SSH 凭据参数需要远程目标')
    const shell = opts.shell || (WIN ? 'powershell' : 'sh')
    if (!(WIN ? ['powershell', 'cmd'] : ['sh']).includes(shell)) throw usageError('请选择当前系统支持的 Shell')
    const cwd = fs.realpathSync(raw || process.cwd())
    if (!fs.statSync(cwd).isDirectory()) throw usageError('工作目录无效')
    return { shell, cwd, ssh: null }
  }

  write('terminal exec', { ...targetFlags, command: '命令', file: '命令文件', timeout: '秒', events: true },
    '在本机或 SSH 目标上运行一条前台命令并返回输出及退出状态。', async (ctx) => {
      const { opts } = ctx
      if (Boolean(opts.command) === Boolean(opts.file)) throw usageError('请使用 --command 或 --file')
      if (opts.events && !ctx.json) throw usageError('--events 需同时使用 --json')
      const command = opts.file ? fileText(opts.file, 1) : opts.command
      if (!command.trim() || command.includes('\0')) throw usageError('命令为空或无效')
      const timeout = Number(opts.timeout ?? 60)
      if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 3600) throw usageError('--timeout 需要 1 至 3600 秒')
      const target = terminalTarget(ctx)
      const data = { project: ref(ctx.project), ...target, command, timeout }
      if (!opts.apply) return preview(data)
      await ctx.update((store, project) => runner({
        id: project.id, op: 'historyAdd', entry: { text: redact(command), remote: target.ssh?.remote, source: 'cli' },
      }, { store }))
      return foreground(async (interrupted) => {
        const deadline = AbortSignal.timeout(timeout * 1000)
        const signal = AbortSignal.any([interrupted, deadline])
        const id = ctx.project.id
        const emit = opts.events ? ctx.emit : null
        const disconnect = () => workspace.stop(id)
        let result
        try {
          if (target.ssh) {
            const session = await openSsh(ctx.store, id, target.ssh, signal)
            signal.addEventListener('abort', disconnect, { once: true })
            signal.throwIfAborted()
            const prefix = target.cwd ? 'cd ' + posixQuote(target.cwd) + ' && ' : ''
            const channel = await remoteCommand(session, prefix + command)
            result = await collect(channel, { signal, emit, remote: true, stop: () => workspace.stop(id) })
          } else {
            const child = localProcess(command, target)
            result = await collect(child, { signal, emit, stop: () => killTree(child.pid, child) })
          }
        } catch (error) {
          if (!signal.aborted) throw error
        } finally {
          signal.removeEventListener('abort', disconnect)
          if (target.ssh) workspace.stop(id)
        }
        if (interrupted.aborted) throw new CliError('TERMINAL_INTERRUPTED', '命令已停止', result, 130)
        if (deadline.aborted) throw new CliError('TERMINAL_TIMEOUT', '命令运行超时', result)
        if (!ctx.json && result.stderr) process.stderr.write(result.stderr)
        if (!ctx.json && result.code !== 0 && result.stdout) process.stdout.write(result.stdout)
        if (result.code !== 0) throw new CliError('TERMINAL_EXIT', '终端退出码 ' + (result.code ?? '未知'), result)
        return output({ applied: true, ...result }, result.stdout)
      })
    })

  write('terminal open', targetFlags, '打开持久的交互式 PTY。--json 使用逐行 JSON 收发事件。', async (ctx) => {
    const target = terminalTarget(ctx)
    const data = { project: ref(ctx.project), ...target, protocol: ctx.json ? 'jsonl' : 'tty' }
    if (!ctx.opts.apply) return preview(data)
    if (!ctx.json && (!process.stdin.isTTY || !process.stdout.isTTY)) throw usageError('非交互终端请使用 --json 或 terminal exec')
    return foreground(async (signal) => {
      const id = ctx.project.id
      const tabId = randomUUID()
      const { promise, resolve } = Promise.withResolvers()
      const early = []
      let ready = false
      const print = (text) => {
        if (ctx.json) ctx.emit('output', { tabId, text })
        else process.stdout.write(text)
      }
      const win = {
        isDestroyed: () => false,
        webContents: { send: (_channel, event) => {
          if (event.tabId !== tabId) return
          if (event.type === 'exit') resolve({ exitCode: event.code, reason: event.reason })
          if (event.type === 'pty') {
            if (ready) print(event.data)
            else early.push(event.data)
          }
        } },
      }
      const runtime = { store: ctx.store, win, sessions: workspace.sessions, access: workspace.access, terminalEnv: terminalEnv() }
      const request = (op, fields) => runner({ id, tabId, op, ...fields }, runtime)
      const size = () => ({ cols: process.stdout.columns, rows: process.stdout.rows })
      const resize = () => request('resize', size())
      const close = () => { resolve({ exitCode: null, reason: 'closed' }) }
      const wasRaw = process.stdin.isRaw
      const send = (chunk) => request('input', { data: String(chunk) })
      let input
      try {
        if (target.ssh) await openSsh(ctx.store, id, target.ssh, signal)
        const opened = await request('spawn', { ...target, ...size(), remote: target.ssh?.remote })
        if (target.ssh && target.cwd) await send('cd ' + posixQuote(target.cwd) + '\r')
        signal.addEventListener('abort', close, { once: true })
        if (signal.aborted) close()
        if (ctx.json) {
          ctx.emit('opened', { ...opened, cwd: target.cwd || opened.cwd, tabId })
          input = createInterface({ input: process.stdin, crlfDelay: Infinity })
          input.on('line', async (line) => {
            try {
              if (line.length > 220000) throw Error('输入过长')
              const message = JSON.parse(line)
              if (message?.op === 'input' && typeof message.data === 'string' && message.data.length <= 200000) {
                if (!await send(message.data)) throw Error('终端已关闭')
              } else if (message?.op === 'resize' && Number.isInteger(message.cols) && Number.isInteger(message.rows)) {
                await request('resize', { cols: message.cols, rows: message.rows })
              } else if (message?.op === 'close') close()
              else throw Error('需要 input、resize 或 close 指令')
            } catch (error) {
              ctx.emit('input-error', { message: error.message })
            }
          })
          input.once('close', close)
        } else {
          process.stdin.setRawMode(true)
          process.stdin.on('data', send).once('end', close).resume()
          process.stdout.on('resize', resize)
        }
        ready = true
        for (const text of early) print(text)
        const result = await promise
        if (signal.aborted) throw new CliError('TERMINAL_INTERRUPTED', '终端已停止', result, 130)
        return { data: { applied: true, tabId, ...result } }
      } finally {
        input?.close()
        process.stdin.off('data', send).off('end', close).pause()
        if (ctx.json && !process.stdin.isTTY) process.stdin.destroy()
        process.stdout.off('resize', resize)
        if (!ctx.json && process.stdin.isTTY && process.stdin.isRaw !== wasRaw) process.stdin.setRawMode(Boolean(wasRaw))
        signal.removeEventListener('abort', close)
        await request('cleanup')
        if (target.ssh) workspace.stop(id)
      }
    })
  })

  add('terminal settings', {}, '查看终端的运行配置、收藏和历史。', async (ctx) =>
    output(await runner({ id: ctx.project.id, op: 'init' }, { store: ctx.store })))
  for (const [name, op, field] of [['favorite', 'Favorite', 'favorite'], ['config', 'Config', 'config']]) {
    write('terminal ' + name + '-save', { file: '!JSON' }, '保存一条终端' + (name === 'favorite' ? '收藏' : '运行配置') + '。', async (ctx) => {
      const value = JSON.parse(fileText(required(ctx.opts, 'file')))
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw usageError('需要包含 JSON 对象的文件')
      if (!ctx.opts.apply) return preview({ [field]: value })
      return applied(await ctx.update((store, project) =>
        runner({ id: project.id, op: 'save' + op, [field]: value }, { store })))
    })
    write('terminal ' + name + '-remove', { id: '!ID' }, '移除一条终端' + (name === 'favorite' ? '收藏' : '运行配置') + '。', async (ctx) => {
      const id = required(ctx.opts, 'id')
      if (!ctx.opts.apply) return preview({ id })
      return applied(await ctx.update((store, project) =>
        runner({ id: project.id, op: 'delete' + op, [name === 'favorite' ? 'favId' : 'configId']: id }, { store })))
    })
  }
  write('terminal history-clear', {}, '清空当前项目的终端历史。', async (ctx) => {
    if (!ctx.opts.apply) return preview({ project: ref(ctx.project) })
    return applied(await ctx.update((store, project) => runner({ id: project.id, op: 'historyClear' }, { store })))
  })
}
