'use strict'

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const SESSION_RE = /^session-[a-zA-Z0-9-]{1,128}$/
let busy = false

function workerPath() {
  const base = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
  return path.join(base, 'skills', 'dsh-collab', 'scripts', 'dsh.py')
}

function redact(text) {
  return String(text || '')
    .replace(/\bsk-[\w-]{8,}/gi, '[redacted]')
    .replace(/Bearer\s+\S+/gi, '[redacted]')
}

function chatDir(userData, projectId) {
  if (!userData || !path.isAbsolute(userData)) throw Error('聊天目录无效')
  if (!projectId || /[\\/]/.test(projectId)) throw Error('项目编号无效')
  const dir = path.join(userData, 'dsh-chat', projectId)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function writeContext(dir, context) {
  const text = redact(context || '当前没有附加实验摘要。')
  fs.writeFileSync(path.join(dir, 'CONTEXT.md'), text.slice(0, 20000), 'utf8')
}

function parseOutput(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  let session = ''
  let last = null
  for (const line of lines) {
    try {
      const row = JSON.parse(line)
      if (row.session) session = row.session
      last = row
    } catch {}
  }
  if (!last) throw Error('DSH 没有返回结果')
  if (last.runner_completed === false) throw Error(last.error || last.reason || 'DSH 调用失败')
  return {
    session: last.session || session,
    answer: redact(last.answer || ''),
    truncated: !!last.answer_truncated,
    reason: last.reason || '',
  }
}

function ask({ userData, projectId, message, context, session }) {
  if (busy) return Promise.reject(Error('研究助手正在回复，请稍候'))
  const text = String(message || '').trim()
  if (!text) return Promise.reject(Error('请输入问题'))
  if (text.length > 4000) return Promise.reject(Error('问题过长'))
  const worker = workerPath()
  if (!fs.existsSync(worker)) return Promise.reject(Error('未找到本机 DSH 脚本'))
  const dir = chatDir(userData, projectId)
  writeContext(dir, context)
  const taskFile = path.join(dir, 'TASK.md')
  const brief = [
    '# 研究助手对话',
    '',
    '你是 Evident 的研究助手。只根据 CONTEXT.md 和用户问题回答。',
    '不要读取密钥、SSH 凭据或其他目录。不要修改文件，不要安装软件，不要联网检索。',
    '用中文回答。区分均值、样本标准差和配对比较。不要编造未提供的实验数字。',
    '',
    '## 用户问题',
    '',
    redact(text),
  ].join('\n')
  fs.writeFileSync(taskFile, brief, 'utf8')
  const args = [worker, 'run', '--cwd', dir, '--task-file', taskFile]
  if (session) {
    if (!SESSION_RE.test(session)) return Promise.reject(Error('会话编号无效'))
    args.push('--resume', session)
  }
  busy = true
  return new Promise((resolve, reject) => {
    const child = spawn('python', args, {
      cwd: dir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    const timer = setTimeout(() => {
      child.kill()
      busy = false
      reject(Error('DSH 响应超时'))
    }, 180000)
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      busy = false
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      busy = false
      try {
        const result = parseOutput(stdout)
        if (code && !result.answer) throw Error(result.reason || 'DSH 调用失败')
        resolve(result)
      } catch (e) {
        reject(e)
      }
    })
  })
}

module.exports = { ask, workerPath, redact, parseOutput, chatDir }
