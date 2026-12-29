'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { setTimeout: delay, setImmediate } = require('node:timers/promises')
const { createRoom, DEFAULT_TIMEOUT_MS } = require('../desktop/model-room.cjs')
const budget = require('../desktop/usage-budget.cjs')

function fixture(t, providers, extra = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE prefs(key TEXT PRIMARY KEY, value TEXT)')
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-lead-timeout-'))
  const stub = {
    status: () => ({ dsh: true, codex: true, 'codex-design': true, grok: true }),
    async dispatch(job) {
      return { text: job.target + ' reply' }
    },
    async review() {
      return { verdict: 'pass', text: 'review ok' }
    },
    ...providers,
  }
  const room = createRoom({
    db, userData, providers: stub, notify: () => {}, allowPaths: extra.allowPaths === true,
  })
  t.after(() => {
    room.dispose()
    try {
      db.close()
    } catch {}
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 3 })
  })
  const open = (fields) => room.handle({ id: 'P1', ...fields })
  return { room, db, open }
}

function dispatchBlock(text, write = false) {
  return '计划\n```evident-dsh\n' + JSON.stringify({ text, write }) + '\n```'
}

function records(db) {
  return budget.listRecords(db, { projectId: 'P1' })
}

async function idleState(open) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const state = await open({ op: 'state' })
    if (!state.busyTargets.length) return state
    await setImmediate()
  }
  assert.fail('room did not release running locks')
}

async function within(promise, ms, message) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(message)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

test('Grok timeout ends after its own call while a longer DSH child keeps its independent deadline', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-lead-timeout-write-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const childStarted = Promise.withResolvers()
  const seen = []
  const { room, db, open } = fixture(t, {
    async dispatch(job) {
      seen.push({ target: job.target, write: job.write, directory: job.directory, timeoutMs: job.timeoutMs })
      if (job.target === 'grok') {
        await delay(15)
        return { text: dispatchBlock('long child work', true) }
      }
      childStarted.resolve()
      await delay(170)
      return { text: 'child done' }
    },
  }, { allowPaths: true })

  const parentTimeoutMs = 60
  const sent = await open({
    op: 'send', target: 'grok', text: 'lead', directory: root, commandDsh: true,
    dshWrite: true, reviewMode: 'off', timeoutMs: parentTimeoutMs,
  })
  await childStarted.promise
  await delay(15)
  const running = await open({ op: 'state' })
  const waitingParent = running.jobs.find((job) => job.id === sent.jobId)
  const child = running.jobs.find((job) => job.id === waitingParent.dispatchJobId)
  assert.equal(waitingParent.status, 'running')
  assert.equal(waitingParent.stage, 'subtask')
  assert.equal(waitingParent.progress.stage, 'subtask')
  assert.match(waitingParent.progress.label, /等待.*子任务/)
  assert.equal(waitingParent.dispatchStatus, 'running')
  assert.equal(waitingParent.taskState, 'executing')
  assert.equal(waitingParent.timeoutMs, parentTimeoutMs)
  assert.equal(child.timeoutMs, DEFAULT_TIMEOUT_MS.dsh)
  assert.equal(child.deadlineAt, waitingParent.deadlineAt)
  assert.equal(child.deadlineAt, waitingParent.subtaskDeadlineAt)
  assert.equal(child.deadlineAt, waitingParent.progress.deadlineAt)
  assert.equal(waitingParent.subtaskTimeoutMs, DEFAULT_TIMEOUT_MS.dsh)
  assert.match(waitingParent.recovery.unknown.join(' '), /DeepSeek 子任务/)

  // 子任务实际耗时超过父 Grok 的 60 秒/毫秒级超时，但父任务不应因此超时。
  const done = await room.wait('P1', sent.jobId)
  assert.equal(done.status, 'completed')
  assert.equal(done.dispatchStatus, 'completed')
  assert.equal(done.progress.percent, 100)
  assert.match(done.result.text, /evident-dsh/)

  const childDone = await room.wait('P1', done.dispatchJobId)
  assert.equal(childDone.status, 'completed')
  assert.equal(childDone.result.text, 'child done')
  assert.equal(childDone.write, true)
  assert.equal(childDone.activeWrite, true)
  assert.equal(childDone.directory, fs.realpathSync(root))
  const childCall = seen.find((item) => item.target === 'dsh')
  assert.equal(childCall.write, true)
  assert.equal(childCall.timeoutMs, DEFAULT_TIMEOUT_MS.dsh)

  const all = records(db)
  assert.equal(all.length, 2)
  assert.ok(all.every((record) => record.status === 'completed'))
  assert.ok(all.every((record) => record.status !== 'reserved'))
  const stages = all.map((record) => record.stage).sort()
  assert.deepEqual(stages, ['dispatch', 'subtask'])
  assert.equal((await open({ op: 'state' })).busyTargets.length, 0)
})

test('child uses its own finite timeout and failure propagates to the disarmed parent', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-lead-timeout-child-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const originalDshTimeout = DEFAULT_TIMEOUT_MS.dsh
  DEFAULT_TIMEOUT_MS.dsh = 60
  t.after(() => {
    DEFAULT_TIMEOUT_MS.dsh = originalDshTimeout
  })
  let childSignal
  const childStarted = Promise.withResolvers()
  const { room, db, open } = fixture(t, {
    async dispatch(job, context) {
      if (job.target === 'grok') return { text: dispatchBlock('child timeout', true) }
      childSignal = context.signal
      childStarted.resolve()
      return new Promise((_resolve, reject) => {
        context.signal.addEventListener('abort', () => reject(context.signal.reason), { once: true })
      })
    },
  }, { allowPaths: true })

  const sent = await open({
    op: 'send', target: 'grok', text: 'lead timeout', directory: root, commandDsh: true,
    reviewMode: 'off', timeoutMs: 5000,
  })
  await childStarted.promise
  const parent = await within(room.wait('P1', sent.jobId), 2000, 'parent waited past child finite timeout')
  assert.equal(childSignal.aborted, true)
  assert.equal(parent.status, 'failed')
  assert.equal(parent.errorKind, 'dispatch_failed')
  assert.equal(parent.taskState, 'blocked')
  assert.equal(parent.dispatchStatus, 'timeout')
  assert.match(parent.dispatchError, /超时/)
  assert.match(parent.error, /子任务/)
  assert.match(parent.acceptance.reasons.join(' '), /DSH 子任务未成功完成或未回执/)

  const child = await room.wait('P1', parent.dispatchJobId)
  assert.equal(child.status, 'timeout')
  assert.equal(child.errorKind, 'executor_timeout')
  assert.equal(child.timeoutMs, 60)
  assert.equal(child.write, false)
  assert.equal(child.activeWrite, false)
  const all = records(db)
  assert.equal(all.length, 2)
  const dispatchRecord = all.find((record) => record.stage === 'dispatch')
  const subtaskRecord = all.find((record) => record.stage === 'subtask')
  assert.equal(dispatchRecord.status, 'completed')
  assert.equal(subtaskRecord.status, 'failed')
  assert.equal(subtaskRecord.errorCode, 'timeout')
  assert.ok(all.every((record) => record.status !== 'reserved'))
  assert.equal((await open({ op: 'state' })).busyTargets.length, 0)
})

test('stopping the waiting parent still stops the child and releases parent/child budget and write locks', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-lead-timeout-stop-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const releaseChild = Promise.withResolvers()
  const childStarted = Promise.withResolvers()
  let childSignal
  const { room, db, open } = fixture(t, {
    async dispatch(job, context) {
      if (job.target === 'grok') return { text: dispatchBlock('write child', true) }
      childSignal = context.signal
      childStarted.resolve()
      return releaseChild.promise
    },
  }, { allowPaths: true })

  const sent = await open({
    op: 'send', target: 'grok', text: 'lead stop', directory: root, commandDsh: true,
    reviewMode: 'off', timeoutMs: 5000,
  })
  await childStarted.promise
  const running = await open({ op: 'state' })
  const parentRunning = running.jobs.find((job) => job.id === sent.jobId)
  assert.equal(parentRunning.stage, 'subtask')
  const childId = parentRunning.dispatchJobId
  assert.ok(childId)

  const stopped = await open({ op: 'stop', jobId: sent.jobId })
  assert.equal(stopped.stopped, true)
  assert.equal(childSignal.aborted, true)
  const parent = await room.wait('P1', sent.jobId)
  assert.equal(parent.status, 'interrupted')
  assert.equal(parent.errorKind, 'user_stopped')
  assert.equal(parent.dispatchStatus, 'interrupted')

  const child = await room.wait('P1', childId)
  assert.equal(child.status, 'interrupted')
  assert.equal(child.errorKind, 'user_stopped')
  assert.equal(child.write, false)
  assert.equal(child.activeWrite, false)

  // 真实写权限未获用户授权时不能由派工块提升；底层未退出前目录写锁仍保留。
  const busy = await open({ op: 'state' })
  assert.ok(busy.busyTargets.includes('dsh'))
  await assert.rejects(
    open({ op: 'send', target: 'dsh', text: 'other write', directory: root, write: true, timeoutMs: 5000 }),
    /读写冲突/,
  )
  const all = records(db)
  assert.equal(all.length, 2)
  const dispatchRecord = all.find((record) => record.stage === 'dispatch')
  const subtaskRecord = all.find((record) => record.stage === 'subtask')
  assert.equal(dispatchRecord.status, 'completed')
  assert.equal(subtaskRecord.status, 'cancelled')
  assert.ok(all.every((record) => record.status !== 'reserved'))

  releaseChild.resolve({ text: 'late child result' })
  const after = await room.wait('P1', childId)
  assert.equal(after.status, 'interrupted')
  assert.equal(after.result, undefined)
  const idle = await idleState(open)
  assert.equal(idle.busyTargets.length, 0)
  const next = await open({
    op: 'send', target: 'dsh', text: 'next', directory: root, write: true, reviewMode: 'off', timeoutMs: 5000,
  })
  const completed = await room.wait('P1', next.jobId)
  assert.equal(completed.status, 'completed')
})
