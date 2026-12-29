'use strict'
// The upstream service owns its store. Let it flush on Windows, where
// child.kill('SIGTERM') would terminate the process immediately.
const { pathToFileURL } = require('node:url')
const path = require('node:path')
let stopping = false
function stop() {
  if (stopping) return
  stopping = true
  if (!process.emit('SIGTERM')) process.exit(0)
  setTimeout(() => process.exit(1), 8000).unref()
}
process.once('disconnect', stop)
process.on('message', msg => { if (msg === 'stop') stop() })
import(pathToFileURL(path.join(process.env.OMB_RESOURCES_PATH, 'server', 'index.js')).href)
  .catch(error => { console.error(error); process.exit(1) })
