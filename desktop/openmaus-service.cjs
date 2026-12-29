'use strict'
const path = require('node:path')
const fs = require('node:fs')
const net = require('node:net')
const { fork } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')

const localBuild = path.resolve(__dirname, '../build/openmaus')
function resources() {
  if (path.basename(path.dirname(__dirname)) === 'app.asar') return path.resolve(__dirname, '../../openmaus')
  return localBuild
}

async function freePort() {
  const listener = net.createServer()
  await new Promise((resolve, reject) => listener.once('error', reject).listen(0,'127.0.0.1',resolve))
  const port = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  return port
}

function childEnv(base, dir, port) {
  const env = {}
  for (const key of ['Path','HOME','USERPROFILE','APPDATA','LOCALAPPDATA','SystemRoot','TEMP','TMP','ComSpec',
    'PATHEXT','ProgramFiles','ProgramFiles(x86)','LANG','LC_ALL','HOMEDRIVE','HOMEPATH','USERNAME','SHELL']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  if (process.platform !== 'win32') env.PATH = process.env.PATH
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return Object.assign(env, {
    OMB_PORT: String(port), OMB_WEBHOOK_PORT:'0', OMB_LAN:'0', OMB_LOOPBACK_TRUST:'service',
    OMB_CLI_OWNER_STDIN:'1', OMB_DATA_DIR:dir, OMB_STATIC_DIR:path.join(base,'ui'),
    OMB_RESOURCES_PATH:base, OMB_SKILLS_DIR:path.join(base,'skills'), OMB_APP_VERSION:'0.1.223',
    OMB_USAGE_DATA_OPTED_OUT:'1', OMB_DISABLE_ANNOUNCEMENTS:'1',
    OMB_DISABLE_MODEL_MANIFEST_FETCH:'1', OMB_DISABLE_MODEL_CATALOG_FETCH:'1',
  })
}

async function startService({ dir, base = resources(), onExit = () => {}, testHome }) {
  for (const file of ['server/index.js','ui/index.html']) {
    if (!fs.existsSync(path.join(base,file))) throw Error('缺少 OpenMaus 完整组件，请运行 npm run prepare:openmaus 或重新安装。')
  }
  fs.mkdirSync(dir, { recursive:true, mode:0o700 })
  const port = await freePort()
  const origin = 'http://127.0.0.1:' + port
  const secret = randomBytes(32).toString('base64url')
  const env = childEnv(base, dir, port)
  if (testHome) {
    for (const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP']) env[key] = testHome
    delete env.HOMEDRIVE
    delete env.HOMEPATH
    delete env.Path
    env.PATH = path.dirname(process.execPath)
  }
  const entry = path.join(base === localBuild ? __dirname : base,'openmaus-child.cjs')
  const child = fork(entry, [], {
    cwd:dir, env, windowsHide:true, execArgv:[],
    stdio:['pipe','pipe','pipe','ipc'],
  })
  let exited = false, stopping = false, listening = false, tail = ''
  const closed = new Promise(resolve => {
    child.once('error', () => { exited = true; resolve() })
    child.once('exit', code => { exited = true; resolve(code); if (!stopping) onExit(code) })
  })
  child.stdin.on('error', () => {})
  child.stdin.end(secret + '\n')
  child.stdout.on('data', chunk => {
    tail = (tail + chunk).slice(-4096)
    if (tail.includes('openmausbot server on ' + origin)) listening = true
  })
  child.stderr.resume()
  async function stop() {
    if (!stopping && !exited) {
      stopping = true
      if (child.connected) child.send('stop', () => {})
      const timer = setTimeout(() => child.kill(), 10000)
      await closed
      clearTimeout(timer)
    }
    return closed
  }
  const request = (url, opts = {}) => fetch(origin + url, {
    redirect:'error', signal:AbortSignal.timeout(5000), ...opts,
  })
  async function pairCode({ clientOnly = false } = {}) {
    if (exited || stopping) throw Error('OpenMaus 服务已停止')
    const response = await request('/api/auth/pairing', {
      method:'POST', headers:{ 'content-type':'application/json','x-openmausbot-cli-owner':secret },
      body:JSON.stringify({ label:'Evident', ttlMs:120000, ...(clientOnly ? { scopes:['client'] } : {}) }),
    })
    const data = await response.json()
    if (!response.ok || !data.code) throw Error('OpenMaus 无法生成本机配对码 (' + response.status + ')')
    return data.code
  }
  try {
    const end = Date.now() + 60000
    while (!exited && !listening && Date.now() < end) await delay(100)
    if (!listening || exited) throw Error('OpenMaus 启动失败。请检查是否已有实例在使用同一数据目录。')
    const health = await (await request('/api/health')).json()
    if (health.app !== 'openmausbot' || health.pid !== child.pid) throw Error('OpenMaus 本地服务校验失败')
    return { origin, pairCode, stop, closed, pid:child.pid }
  } catch (error) {
    await stop()
    throw error
  }
}
module.exports = { startService, resources }
