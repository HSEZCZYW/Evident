const { spawn } = require('node:child_process')
const path = require('node:path')

function renderPlot({ config, rows, format }, worker = path.join(__dirname, 'plot.py')) {
  if (!['png', 'svg', 'pdf'].includes(format)) throw Error('不支持此绘图格式')
  return new Promise((resolve, reject) => {
    const child = spawn('python', [worker], {
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1' },
    })
    const parts = []
    let message = ''
    const timeout = setTimeout(() => child.kill(), 180000)
    child.once('error', (error) => {
      clearTimeout(timeout)
      reject(error)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (text) => { message = (message + text).slice(-600) })
    child.stdout.on('data', (bytes) => parts.push(bytes))
    child.stdin.on('error', () => {})
    child.once('close', (code) => {
      clearTimeout(timeout)
      if (code !== 0) reject(Error(message || '绘图中断或超时'))
      else resolve(Buffer.concat(parts))
    })
    child.stdin.end(JSON.stringify({ config, rows, format }))
  })
}
module.exports = { renderPlot }
