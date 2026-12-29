'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { createRoom } = require('../desktop/model-room.cjs')
const { setImmediate } = require('node:timers/promises')
const budget = require('../desktop/usage-budget.cjs')
const secrets = require('../desktop/agent/secrets.cjs')

function fixture(t, providers, extra = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE prefs(key TEXT PRIMARY KEY, value TEXT)')
  const calls = []
  const stub = {
    status: () => ({ dsh: true, codex: true, 'codex-design': true, grok: true }),
    async dispatch(job) {
      calls.push(job)
      return { text: job.target + ' reply' }
    },
    async review() {
      calls.push({ target: 'review' })
      return { verdict: 'pass', text: 'review ok' }
    },
    ...providers,
  }
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-route-budget-'))
  const originalHas = secrets.hasKey
  const originalRead = secrets.readKey
  secrets.hasKey = () => true
  secrets.readKey = async () => 'synthetic-key'
  const room = createRoom({
    db, userData, providers: stub, notify: () => {}, allowPaths: extra.allowPaths === true,
  })
  t.after(() => {
    room.dispose()
    secrets.hasKey = originalHas
    secrets.readKey = originalRead
    try {
      db.close()
    } catch {}
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 3 })
  })
  const open = (fields) => room.handle({ id: 'P1', ...fields })
  return { room, db, calls, open, userData }
}

function addConnection(db, project, id, model = 'demo') {
  db.prepare('INSERT INTO model_room_connections VALUES (?,?,?)')
    .run(id, project, JSON.stringify({ id, name: 'Local API', baseUrl: 'http://127.0.0.1:1/v1', model }))
}

async function settled(room, id = 'P1') {
  for (let attempt = 0; attempt < 200; attempt++) {
    const state = await room.handle({ id, op: 'state' })
    if (!state.busyTargets.length) return state
    await setImmediate()
  }
  assert.fail('room did not settle')
}

test('createRoom injects usage-budget by default and settles custom API reservation with task attribution', async (t) => {
  const hash = 'synthetic-secret-prompt-text'
  const reply = 'synthetic-custom-reply'
  const { room, db, calls, open } = fixture(t, {
    async dispatch(job) {
      calls.push(job)
      if (job.text === hash) {
        return {
          text: reply,
          usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, estimated: false },
          reportedModel: 'demo-actual',
        }
      }
      return { text: 'ok' }
    },
  })
  addConnection(db, 'P1', 'api-1', 'demo')
  budget.setPrice(db, { provider: 'custom', model: 'demo', inputPerMillion: 2, outputPerMillion: 4, version: 'p1' })
  budget.setPrice(db, { provider: 'custom', model: 'demo-actual', inputPerMillion: 2, outputPerMillion: 4, version: 'p1' })
  budget.setLimits(db, { scope: 'project', scopeId: 'P1', amountMicros: 1_000_000, strict: true })

  const sent = await open({ op: 'send', target: 'api-1', text: hash, reviewMode: 'off' })
  const initial = sent.jobs.find((job) => job.id === sent.jobId)
  assert.equal(sent.budget.configured, true)
  assert.equal(initial.budgetReservation.status, 'reserved')
  assert.equal(initial.budgetReservation.provider, 'custom')
  assert.equal(initial.budgetReservation.model, 'demo')
  assert.equal(initial.budgetReservation.billing, 'api')
  assert.equal(initial.budgetReservation.stage, 'dispatch')
  assert.equal(initial.budgetReservation.taskId, sent.jobId)
  assert.equal(sent.budget.summary.api.reservedRequests, 1)

  const done = await room.wait('P1', sent.jobId)
  assert.equal(done.status, 'completed')
  assert.equal(done.result.text, reply)
  assert.equal(done.budgetReservation.status, 'completed')
  assert.equal(done.budgetReservation.costMicros, 400) // 100*2 + 50*4
  assert.equal(done.budgetReservation.reportedModel, 'demo-actual')
  assert.equal(done.budgetStages.dispatch.status, 'completed')
  assert.equal(done.usageRecords.length, 1)

  const state = await open({ op: 'state' })
  assert.equal(state.budget.configured, true)
  assert.equal(state.budget.summary.api.requests, 1)
  assert.equal(state.budget.summary.api.knownCostMicros, 400)
  assert.equal(state.budget.summary.byStage.dispatch.api.costMicros, 400)
  assert.match(state.budget.label, /API 已用/)
  assert.match(state.budget.label, /订阅额度仅记录用量/)
  const records = budget.listRecords(db, { projectId: 'P1', taskId: sent.jobId })
  assert.equal(records.length, 1)
  assert.equal(records[0].requestId.startsWith('room:' + sent.jobId + ':dispatch:'), true)
  const dump = JSON.stringify(db.prepare('SELECT * FROM usage_records').all())
  assert.equal(dump.includes(hash), false)
  assert.equal(dump.includes(reply), false)
  assert.equal(calls.length, 1)
})

test('zero budget and unknown strict price block paid API before dispatch, failures keep unknown cost and held reservation', async (t) => {
  const { room, db, calls, open } = fixture(t, {
    async dispatch(job) {
      calls.push(job)
      if (job.text === 'fail') throw Error('upstream failed')
      if (job.text === 'no usage') return { text: 'ok without usage' }
      return { text: 'ok' }
    },
  })
  addConnection(db, 'P1', 'api-1', 'demo')

  budget.setLimits(db, { scope: 'project', scopeId: 'P1', amountMicros: 0, strict: true })
  budget.setPrice(db, { provider: 'custom', model: 'demo', inputPerMillion: 1, outputPerMillion: 1 })
  await assert.rejects(
    open({ op: 'send', target: 'api-1', text: 'blocked zero', reviewMode: 'off' }),
    (error) => {
      assert.equal(error.kind, 'budget_blocked')
      assert.equal(error.code, 'BUDGET_EXCEEDED')
      assert.ok(Array.isArray(error.options) && error.options.length === 3)
      return /预算不足/.test(error.message)
    },
  )
  assert.equal(calls.length, 0)
  assert.equal((await open({ op: 'state' })).jobs.length, 0)
  assert.equal(budget.listRecords(db, { projectId: 'P1' }).length, 0)

  budget.removePrice(db, { provider: 'custom', model: 'demo' })
  budget.setLimits(db, { scope: 'project', scopeId: 'P1', amountMicros: 10_000_000, strict: true })
  await assert.rejects(
    open({ op: 'send', target: 'api-1', text: 'unknown price', reviewMode: 'off' }),
    (error) => {
      assert.equal(error.kind, 'budget_blocked')
      assert.equal(error.code, 'PRICE_UNKNOWN')
      return /价格未知/.test(error.message)
    },
  )
  assert.equal(calls.length, 0)

  budget.setPrice(db, { provider: 'custom', model: 'demo', inputPerMillion: 1, outputPerMillion: 1, version: 'v1' })
  const failedSend = await open({ op: 'send', target: 'api-1', text: 'fail', reviewMode: 'off' })
  const failed = await room.wait('P1', failedSend.jobId)
  assert.equal(failed.status, 'failed')
  const failedRecord = budget.listRecords(db, { projectId: 'P1', taskId: failedSend.jobId })[0]
  assert.equal(failedRecord.status, 'failed')
  assert.equal(failedRecord.usageStatus, 'unknown')
  assert.equal(failedRecord.costStatus, 'unknown')
  assert.equal(failedRecord.costMicros, null)
  assert.equal(failedRecord.cost, null)
  assert.ok(failedRecord.heldMicros > 0)
  assert.equal(failedRecord.heldMicros, failedRecord.reservedMicros)

  const noUsageSend = await open({ op: 'send', target: 'api-1', text: 'no usage', reviewMode: 'off' })
  const noUsage = await room.wait('P1', noUsageSend.jobId)
  assert.equal(noUsage.status, 'completed')
  const noUsageRecord = budget.listRecords(db, { projectId: 'P1', taskId: noUsageSend.jobId })[0]
  assert.equal(noUsageRecord.status, 'completed')
  assert.equal(noUsageRecord.costStatus, 'unknown')
  assert.equal(noUsageRecord.costMicros, null)
  const state = await open({ op: 'state' })
  assert.ok(state.budget.summary.api.unknownCostRequests >= 2)
  assert.equal(calls.length, 2)
})

test('subscription CLI, review and Grok-to-DSH subtasks record usage without inventing balance or cost', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-route-subtask-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const { room, db, open } = fixture(t, {
    async dispatch(job) {
      if (job.target === 'grok') {
        if (job.text === 'grok usage') {
          return {
            text: 'grok reply',
            usage: {
              promptTokens: 10, completionTokens: 4, cacheReadTokens: 2,
              cacheCreationTokens: 1, totalTokens: 14, estimated: false,
            },
            reportedModel: 'grok-cli-model',
          }
        }
        return { text: 'plan\n```evident-dsh\n{"text":"subtask work","write":true}\n```' }
      }
      if (job.text === 'subtask work') return { text: 'subtask result' }
      return { text: 'DSH result' }
    },
    async review() {
      return { verdict: 'pass', text: 'verified', reportedModel: 'codex-review-model' }
    },
  }, { allowPaths: true })

  // 即使金额预算为 0，订阅 CLI 与复核也不虚构余额，仍可记录 token 用量。
  budget.setLimits(db, { scope: 'project', scopeId: 'P1', amountMicros: 0, strict: true })

  const sent = await open({ op: 'send', target: 'dsh', text: 'review me', reviewMode: 'medium' })
  const job = await room.wait('P1', sent.jobId)
  assert.equal(job.status, 'completed')
  assert.equal(job.medium.verdict, 'pass')
  const records = budget.listRecords(db, { projectId: 'P1', taskId: sent.jobId })
  assert.equal(records.length, 2)
  const dispatchRecord = records.find((record) => record.stage === 'dispatch')
  const reviewRecord = records.find((record) => record.stage === 'review')
  assert.ok(dispatchRecord && reviewRecord)
  assert.notEqual(dispatchRecord.requestId, reviewRecord.requestId)
  for (const record of [dispatchRecord, reviewRecord]) {
    assert.equal(record.billing, 'subscription')
    assert.equal(record.costMicros, null)
    assert.equal(record.costStatus, 'subscription')
    assert.equal(record.status, 'completed')
  }
  assert.equal(dispatchRecord.provider, 'dsh')
  assert.equal(reviewRecord.provider, 'codex')
  assert.equal(reviewRecord.reportedModel, 'codex-review-model')
  assert.equal(job.budgetStages.dispatch.status, 'completed')
  assert.equal(job.budgetStages['review:medium'].status, 'completed')

  const grok = await open({ op: 'send', target: 'grok', text: 'grok usage', reviewMode: 'off' })
  const grokJob = await room.wait('P1', grok.jobId)
  assert.equal(grokJob.status, 'completed')
  const grokRecord = budget.listRecords(db, { projectId: 'P1', taskId: grok.jobId })[0]
  assert.equal(grokRecord.billing, 'subscription')
  assert.equal(grokRecord.provider, 'grok-build')
  assert.equal(grokRecord.totalTokens, 14)
  assert.equal(grokRecord.cacheWriteTokens, 1)
  assert.equal(grokRecord.costMicros, null)
  assert.equal(grokRecord.costStatus, 'subscription')
  assert.equal(grokRecord.reportedModel, 'grok-cli-model')

  const codex = await open({ op: 'send', target: 'codex', text: 'codex task', reviewMode: 'off' })
  await room.wait('P1', codex.jobId)
  const codexRecord = budget.listRecords(db, { projectId: 'P1', taskId: codex.jobId })[0]
  assert.equal(codexRecord.billing, 'subscription')
  assert.equal(codexRecord.provider, 'codex')
  assert.equal(codexRecord.costMicros, null)

  const parentSend = await open({
    op: 'send', target: 'grok', text: 'plan subtask', directory: root, commandDsh: true, reviewMode: 'off',
  })
  const parent = await room.wait('P1', parentSend.jobId)
  assert.equal(parent.status, 'completed')
  assert.equal(parent.dispatchStatus, 'completed')
  const child = await room.wait('P1', parent.dispatchJobId)
  assert.equal(child.subtask, true)
  assert.equal(child.write, false) // 用户未授权 dshWrite，派工块 write:true 不能越权
  assert.equal(child.directory, fs.realpathSync(root))
  assert.equal(child.result.text, 'subtask result')
  const childRecords = budget.listRecords(db, { projectId: 'P1', taskId: child.id })
  assert.equal(childRecords.length, 1)
  assert.equal(childRecords[0].stage, 'subtask')
  assert.equal(childRecords[0].billing, 'subscription')
  assert.equal(childRecords[0].provider, 'dsh')
  assert.equal(childRecords[0].costMicros, null)
  const parentRecords = budget.listRecords(db, { projectId: 'P1', taskId: parent.id })
  assert.equal(parentRecords.length, 1)
  assert.equal(parentRecords[0].stage, 'dispatch')

  const state = await open({ op: 'state' })
  assert.equal(state.budget.summary.subscription.requests, 6)
  assert.equal(state.budget.summary.subscription.costMicros, null)
  assert.equal(state.budget.summary.subscription.knownCost, null)
  assert.equal(state.budget.summary.subscription.knownCostMicros, null)
  assert.equal(state.budget.summary.api.costMicros, 0)
  assert.equal(state.budget.summary.byStage.review.subscription.requests, 1)
  assert.equal(state.budget.summary.byStage.subtask.subscription.requests, 1)
  assert.match(state.budget.label, /不折算余额/)
})
