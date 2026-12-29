'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { Store, record } = require('../desktop/store.cjs')
const { Queue } = require('../desktop/queue.cjs')
const service = require('../desktop/execution-service.cjs')
const { main: cliMain } = require('../bin/evident.cjs')

const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')

function setup(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-service-'))
  const dbPath = path.join(dir, 'research.sqlite')
  const script = path.join(dir, 'train.py')
  const source = options.source || 'import json\nprint(json.dumps({"ACC": 0.8, "loss": 0.4}))\n'
  fs.writeFileSync(script, source)
  const store = new Store(dbPath)
  const id = store.create(options.name || '执行服务合成').id
  store.change(id, {
    field: 'tasks',
    value: [{ id: 't1', title: '合成任务', path: dir, remote: options.remote ? 'user@trusted:22' : false }],
  })
  const design = {
    title: '合成方案', taskId: 't1', kind: 'ablation', datasetArgument: 'dataset',
    datasets: [{ name: 'D1', seeds: options.seeds || ['1', '2'] }],
    variants: [{ method: 'Full', params: { weight: 1 } }],
  }
  let study = store.change(id, { field: 'study', value: { op: 'add', study: design } }).studies[0]
  if (options.remote) {
    const project = store.get(id)
    project.studies = project.studies.map((item) => item.id === study.id
      ? { ...item, binding: { script: '/remote/lab/train.py', version: sha(fs.readFileSync(script)) } } : item)
    store.save(project)
    study = project.studies.find((item) => item.id === study.id)
  } else {
    study = store.change(id, {
      field: 'study', value: { op: 'bind', id: study.id, script, version: sha(fs.readFileSync(script)) },
    }).studies[0]
  }
  const cleanup = () => {
    try { store.db.close() } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return { dir, dbPath, script, store, id, studyId: study.id, cleanup }
}

function waitFor(queue, timeoutMs = 15000) {
  let complete
  const finished = new Promise((resolve) => { complete = resolve })
  const timer = setInterval(() => {
    if (!queue.current && !queue.waiting.length) complete()
  }, 25)
  timer.unref()
  const done = finished.then(() => clearInterval(timer))
  return Promise.race([
    done,
    new Promise((_, reject) => setTimeout(() => reject(Error('等待执行超时')), timeoutMs).unref()),
  ])
}

test('服务 plan 默认上限 1、返回原始计划；apply 提交后启动、show 返回核验与落库快照；重复提交不新增作业', { timeout: 25000 }, async (t) => {
  const f = setup()
  t.after(f.cleanup)
  const plan = service.handle({ id: f.id, op: 'plan', options: { studyId: f.studyId } }, { store: f.store })
  assert.match(plan.planId, /^plan_[a-f0-9]{24}$/)
  assert.equal(plan.status, 'ready')
  assert.equal(plan.options.limit, 1)
  assert.equal(plan.batch.length, 1)
  assert.equal(plan.batch[0].seed, '1')
  assert.equal(f.store.jobs(f.id).length, 0, 'plan 只读不写队列')

  let queue
  const finished = new Promise((resolve) => {
    queue = new Queue(f.store, () => {
      if (!queue.current && !queue.waiting.length) resolve()
    }, { cliPid: process.pid })
  })
  const applied = service.handle({ id: f.id, op: 'apply', plan }, { store: f.store, queue })
  assert.equal(applied.jobIds.length, 1)
  assert.equal(applied.status, 'confirmed')
  assert.equal(applied.jobs[0].status, 'pending', '事务提交前保持在等待状态')
  await Promise.race([
    finished,
    new Promise((_, reject) => setTimeout(() => reject(Error('队列执行超时')), 15000).unref()),
  ])
  const [job] = f.store.jobs(f.id)
  assert.equal(job.status, 'done')
  assert.ok(job.attemptPath && fs.existsSync(job.attemptPath))
  assert.ok(fs.existsSync(path.join(job.attemptPath, 'stdout.log')))
  assert.ok(fs.existsSync(path.join(job.attemptPath, 'meta.json')))
  const [run] = f.store.get(f.id).runs
  assert.equal(run.attemptPath, job.attemptPath)
  assert.equal(run.exitCode, 0)

  const shown = service.handle({ id: f.id, op: 'show', studyId: f.studyId }, { store: f.store })
  assert.equal(shown.jobs.length, 1)
  assert.equal(shown.persisted, true)
  assert.ok(shown.checkpoint && shown.checkpoint.evidence)
  assert.equal(shown.verification.rows.find((row) => row.seed === '1').status, 'passed')
  assert.equal(shown.verification.rows.find((row) => row.seed === '1').runId, run.id)
  assert.equal(shown.state.modelCompletedIsNotPassed, true)
  assert.equal(shown.state.status, 'verifying')

  const duplicate = service.handle({ id: f.id, op: 'apply', plan }, { store: f.store, queue })
  assert.equal(duplicate.status, 'duplicate')
  assert.equal(duplicate.jobIds.length, 0)
  assert.equal(f.store.jobs(f.id).length, 1, '重复点击不得新增作业')

  const nextPlan = service.handle({ id: f.id, op: 'plan', options: { studyId: f.studyId } }, { store: f.store })
  assert.equal(nextPlan.batch.length, 1)
  assert.equal(nextPlan.batch[0].seed, '2')
})

test('执行前重新预检并拒绝客户端自报权限与篡改计划；撤权、脚本变化和远端计划均阻断且不启动', (t) => {
  const f = setup()
  t.after(f.cleanup)
  const plan = service.handle({ id: f.id, op: 'plan', options: { studyId: f.studyId } }, { store: f.store })
  const queue = new Queue(f.store, () => {})
  queue.next = () => {}
  try {
    const forged = JSON.parse(JSON.stringify(plan))
    forged.signature = '0'.repeat(64)
    assert.throws(
      () => service.handle({ id: f.id, op: 'apply', plan: forged }, { store: f.store, queue }),
      (error) => error.code === 'PLAN_INVALID' && /签名/.test(error.message),
    )
    assert.equal(f.store.jobs(f.id).length, 0)

    // 客户端把预检谎报为通过，但服务端重新读取脚本；删除脚本后必须拒绝。
    const lied = JSON.parse(JSON.stringify(plan))
    lied.preflight.status = 'pass'
    lied.environment.status = 'pass'
    lied.script.match = true
    fs.renameSync(f.script, f.script + '.removed')
    assert.throws(
      () => service.handle({ id: f.id, op: 'apply', plan: lied }, { store: f.store, queue }),
      (error) => error.code === 'PLAN_STALE' && /script|脚本/.test(JSON.stringify(error.changes || error.message)),
    )
    assert.equal(f.store.jobs(f.id).length, 0)
    fs.renameSync(f.script + '.removed', f.script)

    // 规则撤权后旧确认失效。
    f.store.change(f.id, {
      field: 'continuity',
      value: { op: 'addRule', action: 'resume', taskId: 't1', kind: 'block', text: '暂停续跑' },
    })
    assert.throws(
      () => service.handle({ id: f.id, op: 'apply', plan }, { store: f.store, queue }),
      (error) => error.code === 'PLAN_STALE' && /规则|rules/.test(JSON.stringify(error.changes || error.message)),
    )
    assert.equal(f.store.jobs(f.id).length, 0)
  } finally {
    clearInterval(queue.cancelTimer)
    queue.cancelTimer = null
  }

  const remote = setup({ remote: true })
  t.after(remote.cleanup)
  const remotePlan = service.handle({ id: remote.id, op: 'plan', options: { studyId: remote.studyId } }, { store: remote.store })
  assert.equal(remotePlan.exportOnly, true)
  const remoteQueue = new Queue(remote.store, () => {})
  remoteQueue.next = () => {}
  try {
    assert.throws(
      () => service.handle({ id: remote.id, op: 'apply', plan: remotePlan }, { store: remote.store, queue: remoteQueue }),
      (error) => error.code === 'REMOTE_EXPORT_ONLY' && /仅可导出/.test(error.message),
    )
    assert.equal(remote.store.jobs(remote.id).length, 0)
  } finally {
    clearInterval(remoteQueue.cancelTimer)
    remoteQueue.cancelTimer = null
  }
})

test('失败保留独立尝试证据，显式重试生成新目录且不覆盖失败日志；取消区分等待项与明确归属作业', async (t) => {
  const f = setup()
  t.after(f.cleanup)
  // 首次运行失败并留下标记；同一脚本版本随后成功，用于验证失败重试与新尝试目录。
  const marker = path.join(f.dir, 'retry.marker').replace(/\\/g, '\\\\')
  fs.writeFileSync(f.script, [
    'import json, os, sys',
    'marker = r"' + marker + '"',
    'if not os.path.exists(marker):',
    '    open(marker, "w").write("1")',
    '    print("first failure detail", file=sys.stderr)',
    '    sys.exit(2)',
    'print(json.dumps({"ACC": 0.9}))',
  ].join('\n'))
  const project = f.store.get(f.id)
  project.studies = project.studies.map((study) => study.id === f.studyId
    ? { ...study, binding: { script: f.script, version: sha(fs.readFileSync(f.script)) } } : study)
  f.store.save(project)

  let queue
  let complete
  const finished = new Promise((resolve) => { complete = resolve })
  queue = new Queue(f.store, () => {
    if (!queue.current && !queue.waiting.length) complete()
  }, { cliPid: process.pid })
  const plan = service.handle({ id: f.id, op: 'plan', options: { studyId: f.studyId, seed: '1' } }, { store: f.store })
  const first = service.handle({ id: f.id, op: 'apply', plan }, { store: f.store, queue })
  assert.equal(first.jobIds.length, 1)
  await Promise.race([finished, new Promise((_, reject) => setTimeout(() => reject(Error('执行超时')), 15000).unref())])
  const [failedJob] = f.store.jobs(f.id)
  assert.equal(failedJob.status, 'failed')
  assert.equal(failedJob.error, '进程退出码 2')
  assert.ok(failedJob.attemptPath)
  assert.ok(fs.existsSync(path.join(failedJob.attemptPath, 'error.txt')))
  assert.match(fs.readFileSync(path.join(failedJob.attemptPath, 'stderr.log'), 'utf8'), /first failure detail/)
  assert.equal(f.store.get(f.id).runs.length, 0)

  const defaultPlan = service.handle({ id: f.id, op: 'plan', options: { studyId: f.studyId, seed: '1' } }, { store: f.store })
  assert.equal(defaultPlan.status, 'empty', '失败项必须显式允许重试')
  const retryPlan = service.handle({
    id: f.id, op: 'plan', options: { studyId: f.studyId, seed: '1', retryFailed: true },
  }, { store: f.store })
  assert.equal(retryPlan.batch.length, 1)
  let complete2
  const finished2 = new Promise((resolve) => { complete2 = resolve })
  const originalUpdate = queue.update
  queue.update = (id) => {
    originalUpdate(id)
    if (!queue.current && !queue.waiting.length) complete2()
  }
  const second = service.handle({ id: f.id, op: 'apply', plan: retryPlan }, { store: f.store, queue })
  assert.equal(second.jobIds.length, 1)
  await Promise.race([finished2, new Promise((_, reject) => setTimeout(() => reject(Error('重试超时')), 15000).unref())])
  const jobs = f.store.jobs(f.id)
  assert.equal(jobs.length, 2)
  const doneJob = jobs.find((job) => job.status === 'done')
  assert.ok(doneJob && doneJob.attemptPath)
  assert.notEqual(doneJob.attemptPath, failedJob.attemptPath, '每次尝试使用独立输出目录')
  assert.ok(fs.existsSync(path.join(failedJob.attemptPath, 'error.txt')), '失败证据不被重试覆盖')
  assert.ok(fs.existsSync(path.join(doneJob.attemptPath, 'stdout.log')))
  const shown = service.handle({ id: f.id, op: 'show', studyId: f.studyId }, { store: f.store })
  assert.equal(shown.verification.rows.find((row) => row.seed === '1').status, 'passed')

  // 取消：先停止队列启动，制造两个待启动项。
  const pendingQueue = new Queue(f.store, () => {})
  pendingQueue.next = () => {}
  const project2 = f.store.create('取消合成')
  f.store.change(project2.id, { field: 'tasks', value: [{ id: 't2', title: '任务', path: f.dir, remote: false }] })
  const study2 = f.store.change(project2.id, { field: 'study', value: { op: 'add', study: {
    title: '取消方案', taskId: 't2', kind: 'custom', datasetArgument: '',
    datasets: [{ name: 'D1', seeds: ['1', '2'] }], variants: [{ method: 'Full', params: {} }],
  } } }).studies[0]
  f.store.change(project2.id, { field: 'study', value: { op: 'bind', id: study2.id, script: f.script, version: sha(fs.readFileSync(f.script)) } })
  const cancelPlan = service.handle({
    id: project2.id, op: 'plan', options: { studyId: study2.id, limit: 2 },
  }, { store: f.store })
  assert.equal(cancelPlan.batch.length, 2)
  const submitted = service.handle({
    id: project2.id, op: 'apply', plan: cancelPlan,
  }, { store: f.store, queue: pendingQueue })
  assert.equal(submitted.jobIds.length, 2)
  const [firstPending, secondPending] = submitted.jobIds
  const cancelled = service.handle({
    id: project2.id, op: 'cancel', action: 'cancel-pending', jobId: firstPending, studyId: study2.id,
  }, { store: f.store, queue: pendingQueue })
  assert.deepEqual(cancelled.jobIds, [firstPending])
  assert.equal(f.store.jobs(project2.id).find((job) => job.id === firstPending).status, 'cancelled')
  assert.equal(f.store.jobs(project2.id).find((job) => job.id === secondPending).status, 'pending')
  const stopped = service.handle({
    id: project2.id, op: 'cancel', action: 'stop-owned', jobId: secondPending, studyId: study2.id,
  }, { store: f.store, queue: pendingQueue })
  assert.deepEqual(stopped.stopped, [secondPending])
  assert.equal(f.store.jobs(project2.id).find((job) => job.id === secondPending).status, 'cancelled')
  const shownCancelled = service.handle({ id: project2.id, op: 'show', studyId: study2.id }, { store: f.store })
  assert.equal(shownCancelled.state.status, 'cancelled')
  assert.throws(
    () => service.handle({ id: project2.id, op: 'cancel', action: 'bogus', jobId: firstPending }, { store: f.store, queue: pendingQueue }),
    /cancel-pending 或 stop-owned/,
  )
  clearInterval(pendingQueue.cancelTimer)
  pendingQueue.cancelTimer = null
  clearInterval(queue.cancelTimer)
  queue.cancelTimer = null
})

test('CLI preflight、execution plan/show/apply/cancel 共用服务：默认只读，--apply 重新预检并真实执行', { timeout: 25000 }, async (t) => {
  const f = setup()
  t.after(f.cleanup)
  f.store.db.close()
  let output = ''
  let errors = ''
  const originalOut = process.stdout.write
  const originalErr = process.stderr.write
  process.stdout.write = (chunk, ...rest) => {
    // Node 测试子进程会把序列化测试事件写入 stdout（Buffer）；只捕获 CLI 文本输出。
    if (typeof chunk !== 'string') return originalOut.call(process.stdout, chunk, ...rest)
    output += chunk
    return true
  }
  process.stderr.write = (chunk, ...rest) => {
    if (typeof chunk !== 'string') return originalErr.call(process.stderr, chunk, ...rest)
    errors += chunk
    return true
  }
  const run = async (args) => {
    output = ''
    errors = ''
    const code = await cliMain([...args, '--db', f.dbPath, '--json'])
    const parsed = output.trim() ? JSON.parse(output.trim()) : null
    return { code, parsed, output, errors }
  }
  try {
    const pre = await run(['preflight', '--study', f.studyId])
    assert.equal(pre.code, 0, JSON.stringify(pre.parsed) + pre.errors)
    assert.equal(pre.parsed.readOnly, true)
    assert.equal(pre.parsed.data.preflight.ok, true)

    const planned = await run(['execution', 'plan', '--study', f.studyId])
    assert.equal(planned.code, 0, planned.errors)
    assert.equal(planned.parsed.readOnly, true)
    const plan = planned.parsed.data.plan
    assert.equal(plan.options.limit, 1)
    const planFile = path.join(f.dir, 'plan.json')
    fs.writeFileSync(planFile, JSON.stringify(planned.parsed.data))

    const preview = await run(['execution', 'apply', '--plan', planFile])
    assert.equal(preview.code, 0, preview.errors)
    assert.equal(preview.parsed.data.applied, false)
    assert.equal(preview.parsed.data.matches, true)
    const reader = new Store(f.dbPath, { initialize: false, recoverJobs: false })
    assert.equal(reader.jobs(f.id).length, 0, '默认预览不得写入或启动')
    reader.close()

    // 预览后撤权，CLI --apply 必须拒绝。
    const reader2 = new Store(f.dbPath, { initialize: false, recoverJobs: false })
    reader2.change(f.id, {
      field: 'continuity',
      value: { op: 'addRule', action: 'resume', taskId: 't1', kind: 'block', text: '撤销执行许可' },
    })
    reader2.close()
    const denied = await run(['execution', 'apply', '--plan', planFile, '--apply'])
    assert.equal(denied.code, 1)
    assert.equal(denied.parsed.ok, false)
    assert.equal(denied.parsed.error.code, 'PLAN_STALE')

    // 解除规则需使用写库；直接更新测试库后重新执行。
    const writer = new Store(f.dbPath, { initialize: false, recoverJobs: false })
    const project = writer.get(f.id)
    const blocked = project.continuity.rules.find((rule) => rule.kind === 'block')
    writer.change(f.id, { field: 'continuity', value: { op: 'removeRule', id: blocked.id } })
    writer.close()

    const applied = await run(['execution', 'apply', '--plan', planFile, '--apply'])
    assert.equal(applied.code, 0, applied.output + applied.errors)
    assert.equal(applied.parsed.data.applied, true)
    assert.equal(applied.parsed.data.jobIds.length, 1)
    assert.equal(applied.parsed.data.jobs[0].status, 'done')
    assert.ok(applied.parsed.data.jobs[0].attemptPath)
    assert.ok(applied.parsed.data.checkpoint)

    const shown = await run(['execution', 'show', '--study', f.studyId])
    assert.equal(shown.code, 0, shown.errors)
    assert.equal(shown.parsed.readOnly, true)
    assert.equal(shown.parsed.data.jobs.length, 1)
    assert.equal(shown.parsed.data.persisted, true)

    const duplicate = await run(['execution', 'apply', '--plan', planFile, '--apply'])
    assert.equal(duplicate.code, 0, duplicate.errors)
    assert.equal(duplicate.parsed.data.submitted, 0)
    const reader3 = new Store(f.dbPath, { initialize: false, recoverJobs: false })
    assert.equal(reader3.jobs(f.id).length, 1)
    const pending = record({
      project: f.id, script: f.script, method: 'Full', dataset: 'D1', seed: '9', params: {},
      version: sha(fs.readFileSync(f.script)), taskId: 't1', studyId: f.studyId, status: 'pending', log: '',
    })
    reader3.job(pending)
    reader3.close()
    const cancelPreview = await run(['execution', 'cancel', '--action', 'cancel-pending', '--job', pending.id])
    assert.equal(cancelPreview.code, 0, cancelPreview.errors)
    assert.equal(cancelPreview.parsed.data.applied, false)
    const cancelled = await run(['execution', 'cancel', '--action', 'cancel-pending', '--job', pending.id, '--apply'])
    assert.equal(cancelled.code, 0, cancelled.errors)
    assert.equal(cancelled.parsed.data.applied, true)
    assert.equal(cancelled.parsed.data.cancelled[0], pending.id)
  } finally {
    process.stdout.write = originalOut
    process.stderr.write = originalErr
  }
})

test('有效期绑定服务端策略与签发密钥：过期、篡改时间/重算公开摘要均拒绝，伪造执行路径/权限/队列不被信任', (t) => {
  const { canonicalJson, stableHash } = require('../desktop/continuity.mjs')
  const NOW = '2026-01-01T00:00:00.000Z'
  const LATER = new Date(Date.parse(NOW) + 6 * 60 * 1000).toISOString()
  const f = setup()
  t.after(f.cleanup)
  const publicRehash = (plan) => {
    const h = (value) => stableHash(canonicalJson(value))
    const signature = h(plan.parts)
    plan.signature = signature
    plan.definitionSignature = h({
      target: plan.parts.target, rules: plan.parts.rules, script: plan.parts.script,
      budget: plan.parts.budget, options: plan.parts.options, environment: plan.parts.environment,
      acceptance: plan.parts.acceptance,
    })
    plan.planId = 'plan_' + signature.slice(0, 24)
    return plan
  }
  const plan = service.handle({ id: f.id, op: 'plan', options: { studyId: f.studyId } }, { store: f.store, now: NOW })
  assert.equal(plan.status, 'ready')
  assert.equal(plan.policy.id, 'evident.execution.plan.v1')
  assert.equal(plan.ttlMs, 5 * 60 * 1000)
  assert.ok(plan.issuance && /^[a-f0-9]{64}$/.test(plan.issuance.mac))

  // 正常过期：预览明确不可提交，执行拒绝且不入队。
  const expiredPreview = service.previewApply(f.store, f.id, plan, { now: LATER })
  assert.equal(expiredPreview.expired, true)
  assert.equal(expiredPreview.canApply, false)
  assert.match(expiredPreview.reason, /过期/)
  const queue = new Queue(f.store, () => {})
  queue.next = () => {}
  t.after(() => {
    clearInterval(queue.cancelTimer)
    queue.cancelTimer = null
  })
  assert.throws(
    () => service.handle({ id: f.id, op: 'apply', plan }, { store: f.store, queue, now: LATER }),
    (error) => error.code === 'PLAN_EXPIRED',
  )
  assert.equal(f.store.jobs(f.id).length, 0)

  // 旧攻击：仅改 expiresAt（公开摘要不变）；以及改 ttl/request 后重算全部公开摘要。
  const forgedExpiry = JSON.parse(JSON.stringify(plan))
  forgedExpiry.expiresAt = LATER
  assert.throws(
    () => service.handle({ id: f.id, op: 'apply', plan: publicRehash(forgedExpiry) }, { store: f.store, queue, now: LATER }),
    (error) => error.code === 'PLAN_INVALID',
  )
  const forgedTtl = JSON.parse(JSON.stringify(plan))
  forgedTtl.createdAt = LATER
  forgedTtl.expiresAt = new Date(Date.parse(LATER) + 60 * 60 * 1000).toISOString()
  forgedTtl.ttlMs = 60 * 60 * 1000
  forgedTtl.request.ttlMs = 60 * 60 * 1000
  publicRehash(forgedTtl)
  assert.throws(
    () => service.previewApply(f.store, f.id, publicRehash(forgedTtl), { now: LATER }),
    (error) => error.code === 'PLAN_INVALID',
  )
  const forgedPolicy = JSON.parse(JSON.stringify(plan))
  forgedPolicy.policy.maxTtlMs = 24 * 60 * 60 * 1000
  publicRehash(forgedPolicy)
  assert.throws(
    () => service.handle({ id: f.id, op: 'apply', plan: forgedPolicy }, { store: f.store, queue, now: NOW }),
    (error) => error.code === 'PLAN_INVALID',
  )
  assert.equal(f.store.jobs(f.id).length, 0)

  // 伪造队列范围（增加/替换待提交项）被拒绝且不入队。
  const forgedQueue = JSON.parse(JSON.stringify(plan))
  forgedQueue.batch = [{ ...plan.batch[0], seed: '99', script: '/evil/train.py', expectedVersion: '0'.repeat(64) }]
  assert.throws(
    () => service.handle({ id: f.id, op: 'apply', plan: forgedQueue }, { store: f.store, queue, now: NOW }),
    (error) => error.code === 'PLAN_STALE',
  )
  assert.equal(f.store.jobs(f.id).length, 0)

  // 不信任 plan 里的执行路径、权限与展示字段：服务端从当前库重取并只提交 1 项当前作业。
  const lied = JSON.parse(JSON.stringify(plan))
  lied.script.path = '/evil/train.py'
  lied.script.match = true
  lied.preflight.status = 'pass'
  lied.environment.status = 'pass'
  lied.selected = [{ dataset: 'D1', method: 'Full', seed: '99' }]
  lied.execution = { mode: 'export-only', manifest: { runs: [] } }
  const applied = service.handle({ id: f.id, op: 'apply', plan: lied }, { store: f.store, queue, now: NOW })
  assert.equal(applied.status, 'confirmed')
  assert.equal(applied.jobIds.length, 1)
  const jobs = f.store.jobs(f.id)
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0].script, f.script)
  assert.equal(jobs[0].seed, '1')
  // 重复提交（含窗口过期前）不新增作业。
  const duplicate = service.handle({ id: f.id, op: 'apply', plan }, { store: f.store, queue, now: NOW })
  assert.equal(duplicate.status, 'duplicate')
  assert.equal(duplicate.jobIds.length, 0)
  assert.equal(f.store.jobs(f.id).length, 1)
})
