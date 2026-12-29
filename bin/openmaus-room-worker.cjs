'use strict'

// Background worker for the default OpenMaus chat room backend. Mirrors the
// old room worker's handshake: send { jobId } to the parent, detach, wait for
// the runtime assignment to settle, then release the store and exit.

const path = require('node:path')
const fs = require('node:fs')
const secrets = require('../desktop/agent/secrets.cjs')

function studioFor(userData) {
  return {
    hasKey: () => fs.existsSync(path.join(userData, 'provider.bin')) || secrets.hasKey(userData, 'deepseek'),
    secret: () => secrets.desktopKey('legacy-read', userData),
    clearKey: () => secrets.desktopKey('legacy-clear', userData),
  }
}

async function work({ dbPath, projectId, text, target, timeoutMs }) {
  let room
  try {
    const [{ createOpenMausRoom, openMausStorePath }, { createEngine }] = await Promise.all([
      import('../desktop/openmaus-room.mjs'),
      import('../desktop/openmaus-engine.mjs'),
    ])
    const userData = path.dirname(dbPath)
    room = await createOpenMausRoom({
      storePath: openMausStorePath(dbPath),
      engine: createEngine({
        userData,
        studio: studioFor(userData),
        fetchImpl: (url, params) => fetch(url, { ...params, redirect: 'error' }),
      }),
      notify: () => {},
    })
    const sent = await room.handle({ id: projectId, op: 'send', text, target })
    process.send?.({ jobId: sent.turnId }, () => { if (process.connected) process.disconnect() })
    await room.handle({
      id: projectId,
      op: 'wait',
      turnId: sent.turnId,
      timeoutMs: Math.max(1000, Math.min(Number(timeoutMs) || 300000, 3_600_000)),
    }).catch(() => {})
  } catch (error) {
    if (process.connected) process.send?.({ error: secrets.redact(error?.message || String(error)) }, () => process.disconnect())
    process.exitCode = 1
  } finally {
    try { room?.dispose() } catch {}
  }
  process.exit(process.exitCode || 0)
}

if (require.main === module && process.send) {
  process.once('message', (message) => { void work(message) })
}

module.exports = { work }
