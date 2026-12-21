const { app, safeStorage, net, dialog } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const keyFile = () => path.join(app.getPath('userData'), 'provider.bin')
function agentSecrets() {
  return require('./agent/secrets.cjs')
}
async function saveKey(key) {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) throw Error('系统加密服务不可用')
  if (!/^sk-[a-z0-9_-]{24,}$/i.test(key)) throw Error('请检查 API Key')
  fs.writeFileSync(keyFile(), await safeStorage.encryptStringAsync(key))
  await agentSecrets().saveKey(app.getPath('userData'), 'deepseek', key)
}
async function secret() {
  if (fs.existsSync(keyFile())) return (await safeStorage.decryptStringAsync(fs.readFileSync(keyFile()))).result
  const key = await agentSecrets().readKey(app.getPath('userData'), 'deepseek')
  if (key) return key
  throw Error('请先在项目设置或研究助手中配置 API Key')
}
function hasKey() {
  return fs.existsSync(keyFile()) || agentSecrets().hasKey(app.getPath('userData'), 'deepseek')
}
async function clearKey() {
  if (fs.existsSync(keyFile())) fs.unlinkSync(keyFile())
  await agentSecrets().clearKey(app.getPath('userData'), 'deepseek')
  return { cleared: true }
}
async function advise({ config, columns, instruction, image }) {
  const prompt =
    '你负责科研图表。仅返回修改字段组成的 JSON 对象，不返回代码。现有配置 ' +
    JSON.stringify(config) +
    '。可选列名 ' +
    JSON.stringify(columns) +
    '。kind 只能 line bar scatter robust tsne。x 和 group 为列名，group 可空，ys 是数值列名数组。colors 是空格分隔的十六进制颜色字符串，markers 是空格分隔的 Matplotlib 符号，例如 o s ^ D。line 是线宽，size 是字大小，markerSize 是点大小，bold 控制标题轴名字重，tickBold 控制刻度数字字重。参考图只用于提取设计风格。用户要求：' +
    instruction
  const content = image
    ? [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: image } },
      ]
    : prompt
  const res = await net.fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + (await secret()), 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(45000),
    body: JSON.stringify({
      model: 'deepseek-flash',
      thinking: { type: 'disabled' },
      response_format: { type: 'json_object' },
      max_tokens: 900,
      messages: [{ role: 'user', content }],
    }),
  })
  if (!res.ok) throw Error('DeepSeek 请求失败 ' + res.status + (image ? '，可移除参考图后重试' : ''))
  const changes = JSON.parse((await res.json()).choices[0].message.content)
  const next = { ...config }
  for (const [k, v] of Object.entries(changes)) {
    if (!Object.hasOwn(config, k)) continue
    if (k === 'ys') {
      if (Array.isArray(v) && v.length && v.every((s) => columns.includes(s))) next.ys = v
      continue
    }
    if (k === 'kind' && !['line', 'bar', 'scatter', 'robust', 'tsne'].includes(v)) continue
    if ((k === 'x' || (k === 'group' && v)) && !columns.includes(v)) continue
    if (typeof v === typeof config[k] && ['boolean', 'number', 'string'].includes(typeof v)) next[k] = v
  }
  return next
}
async function render({ config, rows, format, raw }, win) {
  const preview = format === 'preview'
  if (!['preview', 'png', 'svg', 'pdf'].includes(format)) throw Error('不支持此格式')
  const worker = app.isPackaged
    ? path.join(process.resourcesPath, 'plot.py')
    : path.join(__dirname, 'plot.py')
  const bytes = await new Promise((resolve, reject) => {
    const child = spawn('python', [worker], {
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1' },
    })
    const parts = []
    let message = ''
    const timeout = setTimeout(() => child.kill(), 180000)
    child.once('error', reject)
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (s) => (message = (message + s).slice(-600)))
    child.stdout.on('data', (b) => parts.push(b))
    child.stdin.on('error', () => {})
    child.once('close', (code) => {
      clearTimeout(timeout)
      if (code !== 0) reject(Error(message || '绘图中断或超时'))
      else resolve(Buffer.concat(parts))
    })
    child.stdin.end(JSON.stringify({ config, rows, format: preview ? 'png' : format }))
  })
  if (preview) return 'data:image/png;base64,' + bytes.toString('base64')
  if (raw) return bytes.toString('base64')
  const { filePath } = await dialog.showSaveDialog(win, { defaultPath: 'figure.' + format })
  if (filePath) fs.writeFileSync(filePath, bytes)
  return Boolean(filePath)
}
module.exports = { advise, render, secret, saveKey, hasKey, clearKey }
