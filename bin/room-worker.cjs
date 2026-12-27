'use strict'

const path = require('node:path')
const { spawn } = require('node:child_process')
const { Store } = require('../desktop/store.cjs')
const { createRoom } = require('../desktop/model-room.cjs')
const { createProviders } = require('../desktop/room-providers.cjs')
const secrets = require('../desktop/agent/secrets.cjs')

function roomFor(store, dbPath, notify) {
  const userData = path.dirname(dbPath)
  return createRoom({
    db: store.db, userData, providers: createProviders({ userData }), notify, allowPaths: true,
  })
}

function detach(db, input) {
  return new Promise((resolve, reject) => {
    const worker = spawn(process.execPath, [__filename], {
      detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    const timer = setTimeout(() => {
      worker.kill()
      reject(Error('聊天室未能确认启动任务'))
    }, 15000)
    const failed = () => {
      clearTimeout(timer)
      reject(Error('无法启动聊天室任务'))
    }
    worker.once('error', failed)
    worker.once('exit', failed)
    worker.once('message', (result) => {
      clearTimeout(timer)
      worker.unref()
      if (result.jobId) resolve(result.jobId)
      else reject(Error(result.error || '聊天室未能接受任务'))
    })
    worker.send({ db, input }, (error) => { if (error) failed() })
  })
}

async function work({ db, input }) {
  let store
  try {
    store = new Store(db, { initialize: false, recoverJobs: false })
    if (input.id !== require('../desktop/chat-scope.json').id) store.get(input.id)
    const room = roomFor(store, db)
    const { jobId } = await room.handle(input)
    process.send({ jobId }, () => { if (process.connected) process.disconnect() })
    await room.wait(input.id, jobId)
  } catch (error) {
    if (process.connected) process.send({ error: secrets.redact(error.message) }, () => process.disconnect())
    process.exitCode = 1
  } finally {
    store?.close()
  }
}

if (require.main === module && process.send) process.once('message', work)

module.exports = { roomFor, detach }
