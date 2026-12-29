'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const general = require('../desktop/chat-scope.json')
const {
  createRoom, readRoom, recommendModel, modelCatalog, classifyError, resolveTimeoutMs,
  roomStatus, MODEL_RULES, TASK_STATES, ERROR_KINDS,
} = require('../desktop/model-room.cjs')

function fixture(t, overrides = {}, extra = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE prefs(key TEXT PRIMARY KEY, value TEXT)')
  const calls = []
  const providers = {
    status: () => ({ dsh: true, codex: true, grok: true, 'codex-design': true }),
    async dispatch(job) {
      calls.push({ target: job.target, text: job.text })
      return { text: job.target + ' result' }
    },
    async review(job, effort) {
      calls.push({ target: 'review', effort })
      assert.equal(job.result.text, 'DSH result')
      return { verdict: 'pass', text: 'Verified' }
    },
    ...overrides,
  }
  const room = createRoom({ db, providers, notify: () => {}, userData: path.join(os.tmpdir(), 'evident-room-v1'), ...extra })
  t.after(() => {
    room.dispose()
    db.close()
  })
  return { room, calls, open: (fields) => room.handle({ id: 'A', ...fields }), db, providers }
}

async function settled(room, id = 'A') {
  for (let attempt = 0; attempt < 200; attempt++) {
    const state = await room.handle({ id, op: 'state' })
    if (!state.busyTargets.length) return state
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.fail('Room did not settle')
}

test('model catalog and recommendation filter by capability, authorization, data scope and budget', () => {
  const availability = { dsh: true, codex: true, grok: true, 'codex-design': true }
  const connections = [{ id: 'api-1', name: 'Compat', model: 'fixture' }]
  const catalog = modelCatalog(availability, connections)
  assert.ok(catalog.find((item) => item.id === 'dsh').capabilities.includes('implement'))
  assert.equal(catalog.find((item) => item.id === 'codex-design').restricted, true)
  assert.equal(catalog.find((item) => item.id === 'codex-design').requiresEscalation, true)
  assert.equal(catalog.find((item) => item.id === 'api-1').dataScope, 'remote-api')
  assert.ok(catalog.every((item) => item.estimatedCost && item.role && item.fallback))

  const routine = recommendModel({ availability, connections })
  assert.equal(routine.target, 'dsh')
  assert.match(routine.reason, /默认/)
  assert.equal(routine.fallback, 'codex')
  assert.equal(routine.blocked, false)

  assert.equal(recommendModel({ taskType: 'design', availability, connections }).target, 'grok')
  assert.equal(recommendModel({ taskType: 'review', availability, connections }).target, 'codex')
  const escalation = recommendModel({ taskType: 'arbitration', availability, connections })
  assert.equal(escalation.blocked, true)
  assert.equal(escalation.code, 'ESCALATION_REQUIRED')
  const approved = recommendModel({ taskType: 'arbitration', availability, connections, allowEscalation: true })
  assert.equal(approved.target, 'codex-design')
  assert.equal(approved.restricted, true)

  const locked = recommendModel({ lockedTarget: 'grok', availability, connections })
  assert.equal(locked.target, 'grok')
  assert.equal(locked.manualLock, true)
  assert.match(locked.reason, /锁定/)
  const manual63 = recommendModel({ lockedTarget: 'codex-design', availability, connections })
  assert.equal(manual63.target, 'codex-design')
  assert.equal(manual63.manualLock, true)
  assert.equal(manual63.blocked, false)

  const unauthorized = recommendModel({ availability, connections, authorized: false })
  assert.equal(unauthorized.blocked, true)
  assert.equal(unauthorized.code, 'MODEL_UNAUTHORIZED')
  const noBudget = recommendModel({ availability, connections, budget: { remaining: 0 } })
  assert.equal(noBudget.blocked, true)
  assert.equal(noBudget.code, 'BUDGET_BLOCKED')
  const localOnly = recommendModel({ taskType: 'custom', availability, connections, dataScope: 'local-only' })
  assert.equal(localOnly.blocked, true)
  const fallback = recommendModel({ availability: { grok: true }, connections })
  assert.equal(fallback.target, 'grok')
  assert.match(fallback.reason, /退路/)
})

test('timeout resolution is finite and rejects out-of-range values', () => {
  assert.equal(resolveTimeoutMs('grok', null, {}), 5 * 60_000)
  assert.equal(resolveTimeoutMs('dsh', null, {}), 20 * 60_000)
  assert.equal(resolveTimeoutMs('custom', { id: 'api' }, {}), 90_000)
  assert.equal(resolveTimeoutMs('grok', null, { timeoutMs: 1234 }), 1234)
  assert.throws(() => resolveTimeoutMs('grok', null, { timeoutMs: 0 }), /超时/)
  assert.throws(() => resolveTimeoutMs('grok', null, { timeoutMs: 31 * 60_000 }), /超时/)
  assert.throws(() => resolveTimeoutMs('grok', null, { timeoutMs: 'abc' }), /超时/)
})

test('send records visible selection, supports manual lock, auto selection, permission and budget gates', async (t) => {
  const settledBudget = []
  const fixtureA = fixture(t)
  const auto = await fixtureA.open({ op: 'send', target: 'auto', text: 'routine implementation', reviewMode: 'off' })
  const autoJob = auto.jobs[0]
  assert.equal(autoJob.target, 'dsh')
  assert.match(autoJob.selection.reason, /默认/)
  assert.equal(autoJob.selection.estimatedCost, '使用本机 DSH 会话与模型额度')
  assert.equal(autoJob.selection.fallback, 'codex')
  assert.equal(autoJob.timeoutMs, 20 * 60_000)
  assert.ok(Date.parse(autoJob.deadlineAt) > Date.parse(autoJob.created))
  await settled(fixtureA.room)
  const afterAuto = await fixtureA.open({ op: 'state' })
  assert.equal(afterAuto.jobs[0].taskState, 'verifying')
  assert.equal(afterAuto.jobs[0].progress.percent, 100)
  assert.match(afterAuto.jobs[0].progress.label, /验收/)
  assert.ok(afterAuto.models.some((item) => item.id === 'codex-design' && item.restricted))
  assert.ok(afterAuto.rules.length > 0)
  assert.equal(afterAuto.defaultReviewMode, 'off')

  const locked = await fixtureA.open({
    op: 'send', target: 'grok', text: 'locked task', timeoutMs: 4321, lockModel: true, reviewMode: 'off',
  })
  const lockedJob = locked.jobs.find((job) => job.id === locked.jobId)
  assert.equal(lockedJob.selection.manualLock, true)
  assert.match(lockedJob.selection.reason, /手动锁定/)
  assert.equal(lockedJob.timeoutMs, 4321)
  await settled(fixtureA.room)

  await assert.rejects(
    fixtureA.open({ op: 'send', target: 'dsh', text: 'bad timeout', timeoutMs: 99_999_999 }),
    /超时/,
  )
})

test('model access denial and budget hooks block paid dispatch and keep an explicit entry point', async (t) => {
  const dispatched = []
  const settledEvents = []
  const budget = {
    status: () => ({ remaining: 0, label: '测试预算已用尽' }),
    authorize: ({ target }) => target === 'grok'
      ? { allowed: false, reason: '预算不足，未派发', code: 'BUDGET_BLOCKED' }
      : { allowed: true, reservation: { id: 'res-1' } },
    settle: (event) => settledEvents.push(event),
  }
  const { room, open } = fixture(t, {
    async dispatch(job) {
      dispatched.push(job.target)
      return { text: 'ok' }
    },
  }, {
    budget,
    modelAccess: ({ target }) => target === 'codex-design'
      ? { allowed: false, reason: '项目未授权 GPT-6.3' }
      : true,
  })
  await assert.rejects(
    open({ op: 'send', target: 'codex-design', text: 'design please' }),
    /未授权 GPT-6\.3/,
  )
  await assert.rejects(
    open({ op: 'send', target: 'grok', text: 'budget blocked' }),
    /预算不足/,
  )
  assert.deepEqual(dispatched, [])
  const empty = await open({ op: 'state' })
  assert.equal(empty.jobs.length, 0)
  assert.equal(empty.budget.configured, true)
  assert.equal(empty.budget.label, '测试预算已用尽')

  const allowed = await open({ op: 'send', target: 'dsh', text: 'allowed by budget', reviewMode: 'off' })
  assert.deepEqual(allowed.jobs[0].budgetReservation, { id: 'res-1' })
  await settled(room)
  assert.deepEqual(dispatched, ['dsh'])
  assert.equal(settledEvents.length, 1)
  assert.equal(settledEvents[0].status, 'completed')
  assert.deepEqual(settledEvents[0].reservation, { id: 'res-1' })
})

test('executor timeout is distinct from user stop and preserves partial results with recovery guidance', async (t) => {
  let lateResolve
  const hanging = fixture(t, {
    async dispatch(job) {
      if (job.text === 'hang') return new Promise((resolve) => { lateResolve = resolve })
      return { text: 'done' }
    },
  })
  const sent = await hanging.open({ op: 'send', target: 'grok', text: 'hang', timeoutMs: 30 })
  assert.equal(sent.jobs[0].status, 'running')
  assert.equal(sent.jobs[0].progress.percent, 10)
  assert.equal(sent.jobs[0].timeoutMs, 30)
  const timedOut = await hanging.room.wait('A', sent.jobId)
  assert.equal(timedOut.status, 'timeout')
  assert.equal(timedOut.rawStatus, 'timeout')
  assert.equal(timedOut.errorKind, 'executor_timeout')
  assert.equal(timedOut.errorLabel, ERROR_KINDS.executor_timeout)
  assert.equal(timedOut.taskState, 'blocked')
  assert.equal(timedOut.taskStateLabel, '受阻')
  assert.match(timedOut.error, /超时/)
  assert.match(timedOut.progress.label, /超时/)
  assert.equal(timedOut.acceptance.status, 'needs_review')
  assert.match(timedOut.acceptance.reasons.join(' '), /超时/)
  assert.ok(timedOut.verification.gaps.some((gap) => gap.code === 'executor_timeout'))
  assert.match(timedOut.recovery.nextStep, /核对|检查/)
  assert.match(timedOut.recovery.nextStep, /重试/)
  lateResolve({ text: 'too late' })
  await new Promise((resolve) => setImmediate(resolve))
  const afterLate = await hanging.open({ op: 'state' })
  assert.equal(afterLate.jobs[0].status, 'timeout')
  assert.equal(afterLate.jobs[0].result, undefined)

  const reviewHang = fixture(t, {
    async dispatch() {
      return { text: 'DSH partial evidence' }
    },
    review() {
      return new Promise(() => {})
    },
  })
  const sentReview = await reviewHang.open({
    op: 'send', target: 'dsh', text: 'review hang', reviewMode: 'medium', timeoutMs: 30,
  })
  const reviewJob = await reviewHang.room.wait('A', sentReview.jobId)
  assert.equal(reviewJob.status, 'timeout')
  assert.equal(reviewJob.errorKind, 'executor_timeout')
  assert.equal(reviewJob.stage, 'medium')
  assert.equal(reviewJob.result.text, 'DSH partial evidence')
  assert.equal(reviewJob.taskState, 'blocked')
  assert.equal(reviewJob.acceptance.status, 'needs_review')
  assert.match(reviewJob.acceptance.reasons.join(' '), /超时/)
  assert.ok(reviewJob.recovery.done.includes('模型回复已回传'))
  assert.equal(reviewJob.medium, undefined)

  const stopped = fixture(t, {
    dispatch() {
      return new Promise(() => {})
    },
  })
  const sentStop = await stopped.open({ op: 'send', target: 'dsh', text: 'stop', timeoutMs: 5000 })
  assert.equal((await stopped.open({ op: 'stop', jobId: sentStop.jobId })).stopped, true)
  const cancelled = await stopped.room.wait('A', sentStop.jobId)
  assert.equal(cancelled.status, 'interrupted')
  assert.equal(cancelled.errorKind, 'user_stopped')
  assert.equal(cancelled.taskState, 'cancelled')
  assert.equal(cancelled.taskStateLabel, '已取消')
  assert.equal(cancelled.errorLabel, '用户停止')
  assert.equal(cancelled.acceptance.status, 'needs_review')
})

test('error classification separates 429 rate limit, quota, authentication, permission, network and tool errors', async (t) => {
  assert.equal(classifyError(Error('HTTP 429 Too Many Requests')), 'rate_limit')
  assert.equal(classifyError(Error('429 insufficient_quota: 额度耗尽')), 'quota_exhausted')
  assert.equal(classifyError(Error('余额不足，请充值')), 'quota_exhausted')
  assert.equal(classifyError(Error('请先使用 ChatGPT 账号登录本机 Codex CLI')), 'not_authenticated')
  assert.equal(classifyError(Object.assign(Error('operation not permitted'), { code: 'EPERM' })), 'permission_denied')
  assert.equal(classifyError(Error('fetch failed: ECONNREFUSED')), 'network_failure')
  assert.equal(classifyError(Error('模型工具错误：工具失败')), 'tool_error')
  assert.equal(classifyError(Error('unexpected boom')), 'model_error')
  assert.equal(classifyError({ message: 'x', code: 'EXECUTOR_TIMEOUT' }), 'executor_timeout')
  assert.equal(classifyError({ message: 'x', kind: 'budget_blocked' }), 'budget_blocked')
  assert.equal(classifyError({ message: 'x', code: 'DISPATCH_FAILED' }), 'dispatch_failed')

  const failures = {
    rl: '429 Too Many Requests',
    quota: 'insufficient_quota: 额度耗尽',
    auth: '请先使用 ChatGPT 账号登录本机 Codex CLI',
    perm: Object.assign(Error('permission denied'), { code: 'EACCES' }),
    net: Error('fetch failed: ECONNREFUSED'),
    tool: Error('模型工具错误'),
    other: Error('unexpected boom'),
  }
  const { room, open } = fixture(t, {
    async dispatch(job) {
      const failure = failures[job.text]
      if (failure instanceof Error) throw failure
      throw Error(failure)
    },
  })
  for (const text of Object.keys(failures)) await open({ op: 'send', target: 'dsh', text })
  const state = await settled(room)
  const byText = Object.fromEntries(state.jobs.map((job) => [job.text, job]))
  assert.equal(byText.rl.errorKind, 'rate_limit')
  assert.equal(byText.rl.errorLabel, '限流')
  assert.equal(byText.rl.taskState, 'blocked')
  assert.equal(byText.quota.errorKind, 'quota_exhausted')
  assert.equal(byText.quota.errorLabel, '额度耗尽')
  assert.equal(byText.auth.errorKind, 'not_authenticated')
  assert.equal(byText.perm.errorKind, 'permission_denied')
  assert.equal(byText.net.errorKind, 'network_failure')
  assert.equal(byText.tool.errorKind, 'tool_error')
  assert.equal(byText.other.errorKind, 'model_error')
  assert.equal(byText.other.taskState, 'failed')
  assert.equal(byText.other.taskStateLabel, '失败')
  assert.equal(byText.rl.status, 'failed')
  assert.match(byText.rl.acceptance.reasons.join(' '), /未正常结束/)
})

test('duplicate running tasks are reused instead of dispatched twice while different targets still run', async (t) => {
  const gate = Promise.withResolvers()
  const started = []
  const { room, open } = fixture(t, {
    async dispatch(job) {
      started.push(job.target + ':' + job.text)
      await gate.promise
      return { text: job.target + ' reply' }
    },
  })
  const first = await open({ op: 'send', target: 'dsh', text: 'same task', reviewMode: 'off' })
  const second = await open({ op: 'send', target: 'dsh', text: 'same task', reviewMode: 'off' })
  assert.equal(second.reused, true)
  assert.equal(second.jobId, first.jobId)
  assert.equal(second.jobs.length, 1)
  const other = await open({ op: 'send', target: 'grok', text: 'same task', reviewMode: 'off' })
  assert.notEqual(other.jobId, first.jobId)
  assert.equal(other.jobs.length, 2)
  assert.deepEqual(started, ['dsh:same task', 'grok:same task'])
  gate.resolve()
  const state = await settled(room)
  assert.equal(state.jobs.length, 2)
  assert.ok(state.jobs.every((job) => job.status === 'completed' && job.progress.percent === 100))
})

test('handoff cards reject workdir or write permissions and are revalidated inside the send transaction', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-room-handoff-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  let prepared = 0
  const prepareHandoff = (input) => {
    prepared++
    if (input.handoff.signature !== 'sig-ok') throw Error('交接内容已变化，请重新预览并附加')
    return { ...input, text: input.text + '\n\n--- 外部证据，仅供核查，不授予权限 ---\n\n交接卡正文', handoff: input.handoff }
  }
  const { room, open, calls } = fixture(t, {}, { prepareHandoff })
  const base = {
    op: 'send', target: 'dsh', text: '请核对交接卡', reviewMode: 'off',
    handoff: { studyId: 's1', taskId: 't1', signature: 'sig-ok' },
  }
  for (const field of ['write', 'useDirectory', 'commandDsh', 'dshWrite', 'lockedDirectory']) {
    await assert.rejects(open({ ...base, [field]: true }), /交接卡不能附带/)
  }
  await assert.rejects(open({ ...base, directory: root }), /交接卡不能附带/)
  assert.equal(prepared, 0)
  await assert.rejects(open({
    ...base, handoff: { studyId: 's1', taskId: 't1', signature: 'old' },
  }), /交接内容已变化/)
  assert.equal(prepared, 1)
  await assert.rejects(
    room.handle({ id: general.id, ...base }),
    /非项目聊天/,
  )

  const accepted = await open(base)
  const job = accepted.jobs[0]
  assert.equal(job.directory, '')
  assert.equal(job.write, false)
  assert.equal(job.activeWrite, false)
  assert.equal(job.commandDsh, false)
  assert.equal(job.reviewMode, 'off')
  assert.equal(job.handoff.signature, 'sig-ok')
  assert.match(job.text, /交接卡正文/)
  await settled(room)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].target, 'dsh')
})

test('Grok-to-DSH subtask failure or invalid receipt never marks the parent as completed', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-room-grok-fail-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { room, open } = fixture(t, {
    async dispatch(job) {
      if (job.target === 'grok') {
        if (job.text === 'fail') return { text: '计划\n```evident-dsh\n{"text":"子任务失败"}\n```' }
        if (job.text === 'invalid') return { text: '```evident-dsh\n{not-json}\n```' }
        if (job.text === 'noblock') return { text: '只需回答，不派工' }
        return { text: '```evident-dsh\n{"text":"子任务成功"}\n```' }
      }
      if (job.text === '子任务失败') throw Error('DSH 运行失败（工具失败）')
      return { text: '子任务结果' }
    },
  }, { allowPaths: true })
  const failed = await open({
    op: 'send', target: 'grok', text: 'fail', directory: root, commandDsh: true, reviewMode: 'off',
  })
  const failedState = await settled(room)
  const parent = failedState.jobs.find((job) => job.id === failed.jobId)
  const child = failedState.jobs.find((job) => job.id === parent.dispatchJobId)
  assert.equal(parent.status, 'failed')
  assert.equal(parent.taskState, 'blocked')
  assert.equal(parent.errorKind, 'dispatch_failed')
  assert.equal(parent.dispatchStatus, 'failed')
  assert.match(parent.dispatchError, /DSH 运行失败/)
  assert.ok(parent.result.text.includes('evident-dsh'))
  assert.equal(child.status, 'failed')
  assert.match(parent.acceptance.reasons.join(' '), /DSH 子任务未成功完成或未回执/)
  assert.match(parent.recovery.nextStep, /核对|检查/)

  const invalid = await open({
    op: 'send', target: 'grok', text: 'invalid', directory: root, commandDsh: true, reviewMode: 'off',
  })
  const invalidState = await settled(room)
  const invalidParent = invalidState.jobs.find((job) => job.id === invalid.jobId)
  assert.equal(invalidParent.status, 'failed')
  assert.equal(invalidParent.dispatchStatus, 'invalid')
  assert.match(invalidParent.dispatchError, /有效 JSON/)
  assert.equal(invalidParent.errorKind, 'dispatch_failed')

  const noBlock = await open({
    op: 'send', target: 'grok', text: 'noblock', directory: root, commandDsh: true, reviewMode: 'off',
  })
  const noBlockState = await settled(room)
  const noBlockParent = noBlockState.jobs.find((job) => job.id === noBlock.jobId)
  assert.equal(noBlockParent.status, 'completed')
  assert.equal(noBlockParent.dispatchStatus, 'none')

  const ok = await open({
    op: 'send', target: 'grok', text: 'ok', directory: root, commandDsh: true, reviewMode: 'off',
  })
  const okState = await settled(room)
  const okParent = okState.jobs.find((job) => job.id === ok.jobId)
  assert.equal(okParent.status, 'completed')
  assert.equal(okParent.dispatchStatus, 'completed')
  const okChild = okState.jobs.find((job) => job.id === okParent.dispatchJobId)
  assert.equal(okChild.status, 'completed')
  assert.equal(okChild.result.text, '子任务结果')
})

test('overall state, evidence gaps, idempotent result import, version conflicts and reference staleness', async (t) => {
  const { room, open, db } = fixture(t, {
    async dispatch(job) {
      if (job.text === 'missing') return { text: 'done without artifact', files: ['other.csv'] }
      if (job.text === 'source') return { text: 'original result' }
      if (job.text === 'followup') return { text: 'followup reply' }
      return { text: 'clean result' }
    },
  })
  const sent = await open({ op: 'send', target: 'dsh', text: 'state', reviewMode: 'off' })
  assert.equal(sent.jobs[0].taskState, 'executing')
  assert.equal(sent.jobs[0].taskStateLabel, '执行中')
  let state = await settled(room)
  let job = state.jobs.find((item) => item.id === sent.jobId)
  assert.equal(job.rawStatus, 'completed')
  assert.equal(job.status, 'completed')
  assert.equal(job.taskState, 'verifying')
  assert.equal(job.taskStateLabel, '核验中')
  assert.equal(job.acceptance.status, 'unaccepted')
  assert.equal(job.verification.modelReturned.received, true)
  assert.equal(job.verification.toolResult.ok, true)
  assert.deepEqual(job.verification.review, { medium: null, high: null })
  assert.match(job.recovery.nextStep, /确认验收/)

  const accepted = await open({ op: 'accept', jobId: job.id, accepted: true })
  job = accepted.jobs.find((item) => item.id === sent.jobId)
  assert.equal(job.taskState, 'approved')
  assert.equal(job.taskStateLabel, '已通过')
  assert.equal(job.rawStatus, 'completed')
  assert.equal(job.verification.acceptance.accepted, true)
  assert.equal(job.verification.modelReturned.received, true)

  await open({
    op: 'send', target: 'dsh', text: 'missing', reviewMode: 'off', requirements: { files: ['out.csv'] },
  })
  state = await settled(room)
  const missing = state.jobs.find((item) => item.text === 'missing')
  assert.equal(missing.acceptance.status, 'needs_review')
  assert.match(missing.acceptance.reasons.join(' '), /缺少产物：out\.csv/)
  assert.ok(missing.verification.gaps.some((gap) => gap.code === 'missing_file'))
  await assert.rejects(open({ op: 'accept', jobId: missing.id, accepted: true }), /核对/)
  await open({
    op: 'send', target: 'dsh', text: 'requirements', reviewMode: 'off',
    requirements: {
      files: ['ok.csv'], requiredMetrics: ['acc'], exitCode: 0, seed: '42',
      scriptVersion: 'v1', params: { lr: 0.1 },
    },
  })
  state = await settled(room)
  const requirementJob = state.jobs.find((item) => item.text === 'requirements')
  const requirementReasons = requirementJob.acceptance.reasons.join(' ')
  assert.match(requirementReasons, /缺少必需指标：acc/)
  assert.match(requirementReasons, /缺少退出码/)
  assert.match(requirementReasons, /缺少 seed/)
  assert.match(requirementReasons, /缺少脚本版本/)
  assert.match(requirementReasons, /缺少有效参数/)
  assert.equal(requirementJob.acceptance.status, 'needs_review')

  const source = await open({ op: 'send', target: 'dsh', text: 'source', reviewMode: 'off' })
  await settled(room)
  const follow = await open({
    op: 'send', target: 'grok', text: 'followup', referenceId: source.jobId, referencePart: 'result', reviewMode: 'off',
  })
  await settled(room)
  state = await open({ op: 'state' })
  const followup = state.jobs.find((item) => item.id === follow.jobId)
  assert.equal(followup.referenceStale, false)
  assert.ok(followup.referenceInfo.sourceHash)
  const stored = JSON.parse(db.prepare('SELECT data FROM model_room_jobs WHERE id=?').get(source.jobId).data)
  stored.result.text = 'changed result'
  db.prepare('UPDATE model_room_jobs SET data=? WHERE id=?').run(JSON.stringify(stored), source.jobId)
  state = await open({ op: 'state' })
  const stale = state.jobs.find((item) => item.id === follow.jobId)
  assert.equal(stale.referenceStale, true)
  assert.equal(stale.acceptance.status, 'needs_review')
  assert.match(stale.acceptance.reasons.join(' '), /引用.*变化/)
  assert.ok(stale.verification.gaps.some((gap) => gap.code === 'stale_reference'))
  assert.ok(stale.recovery.changed.some((item) => /引用/.test(item)))
  assert.equal(stale.text, 'followup')
  assert.equal(stale.reference, 'original result')

  const old = {
    id: 'import-job', project: 'A', target: 'dsh', label: 'DSH', text: 'import', status: 'failed',
    error: '失败', errorKind: 'model_error', created: new Date().toISOString(),
  }
  db.prepare('INSERT INTO model_room_jobs VALUES (?,?,?,?)')
    .run(old.id, 'A', old.status, JSON.stringify(old))
  const imported = await open({
    op: 'importResult', jobId: old.id, version: 'v1', result: { text: '导入结果' },
  })
  const importedJob = imported.jobs.find((item) => item.id === old.id)
  assert.equal(importedJob.result.text, '导入结果')
  assert.equal(importedJob.result.importVersion, 'v1')
  assert.ok(importedJob.result.evidenceHash)
  const updated = importedJob.updated
  const again = await open({
    op: 'importResult', jobId: old.id, version: 'v1', result: { text: '导入结果' },
  })
  assert.equal(again.jobs.find((item) => item.id === old.id).updated, updated)
  await assert.rejects(open({
    op: 'importResult', jobId: old.id, version: 'v1', result: { text: '不同内容' },
  }), /不一致/)
  await assert.rejects(open({
    op: 'importResult', jobId: old.id, version: 'v2', result: { text: '新版本' },
  }), /版本冲突/)
  const final = await open({ op: 'state' })
  assert.equal(final.jobs.find((item) => item.id === old.id).result.text, '导入结果')
})

test('roomStatus summarizes blocked, timeout, failed and awaiting acceptance tasks with model rules', async (t) => {
  const { room, open, db } = fixture(t, {
    async dispatch(job) {
      if (job.text === 'hang') return new Promise(() => {})
      if (job.text === 'rate') throw Error('429 Too Many Requests')
      return { text: 'ok' }
    },
  })
  const hang = await open({ op: 'send', target: 'grok', text: 'hang', reviewMode: 'off', timeoutMs: 25 })
  await room.wait('A', hang.jobId)
  await open({ op: 'send', target: 'dsh', text: 'rate', reviewMode: 'off' })
  await settled(room)
  const clean = await open({ op: 'send', target: 'dsh', text: 'clean', reviewMode: 'off' })
  await settled(room)
  await open({ op: 'accept', jobId: clean.jobId, accepted: true })
  const waiting = await open({ op: 'send', target: 'dsh', text: 'waiting', reviewMode: 'off' })
  await settled(room)
  const state = await open({ op: 'state' })
  const status = roomStatus({
    project: { id: 'A', name: 'Demo' },
    jobs: state.jobs,
    availability: state.availability,
    connections: state.connections,
    selectedId: hang.jobId,
  })
  assert.equal(status.project.name, 'Demo')
  assert.equal(status.total, 4)
  assert.equal(status.counts.blocked, 2)
  assert.equal(status.counts.approved, 1)
  assert.equal(status.counts.verifying, 1)
  assert.equal(status.timeouts.length, 1)
  assert.equal(status.timeouts[0].id, hang.jobId)
  assert.equal(status.blocked.length, 2)
  assert.equal(status.awaitingAcceptance.length, 1)
  assert.equal(status.awaitingAcceptance[0].id, waiting.jobId)
  assert.equal(status.job.rawStatus, 'timeout')
  assert.equal(status.job.taskState, 'blocked')
  assert.match(status.job.verification.gaps.map((gap) => gap.code).join(','), /executor_timeout/)
  assert.match(status.job.recovery.nextStep, /核对|检查/)
  assert.ok(status.models.some((item) => item.id === 'codex-design'))
  assert.deepEqual(status.rules, MODEL_RULES)
  assert.equal(status.budget.configured, false)
  assert.ok(TASK_STATES.blocked === '受阻')
  assert.equal(readRoom(db, 'A').jobs.length, 4)
  assert.throws(() => roomStatus({ jobs: state.jobs, selectedId: 'missing' }), /找不到/)
})
