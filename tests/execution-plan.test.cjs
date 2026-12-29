'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { Store } = require('../desktop/store.cjs')
const { Queue } = require('../desktop/queue.cjs')
const { expandStudy, studyProgress, studyBatch } = require('../desktop/study.mjs')
const {
  planExecution, confirmExecutionPlan, submitExecutionPlan, planCancellation, diffExecutionPlans,
  PLAN_TTL_MS,
} = require('../desktop/execution-plan.cjs')

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex')
const NOW = '2026-01-01T00:00:00.000Z'

function fixture({ remote = false, sixStates = false, budget } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-plan-'))
  const script = path.join(dir, 'train.py')
  fs.writeFileSync(script, 'print("ok")\n')
  const version = sha(fs.readFileSync(script))
  const store = new Store(':memory:')
  const id = store.create('计划合成').id
  store.change(id, { field: 'tasks', value: [{ id: 't1', title: '合成任务', path: remote ? '/remote/lab' : dir, remote: remote ? 'user@trusted:22' : false }] })
  const design = {
    title: '计划方案', taskId: 't1', kind: 'ablation', datasetArgument: 'dataset',
    datasets: [{ name: 'D1', seeds: ['1', '2', '3', '4', '5', '6'] }],
    variants: [{ method: 'Full', params: { weight: 1 } }],
  }
  const saved = store.change(id, { field: 'study', value: { op: 'add', study: design } }).studies[0]
  let bound
  if (remote) {
    const project = store.get(id)
    project.studies = project.studies.map((item) => item.id === saved.id
      ? { ...item, binding: { script: '/remote/lab/train.py', version } } : item)
    if (budget) project.budget = budget
    store.save(project)
    bound = project.studies.find((item) => item.id === saved.id)
  } else {
    bound = store.change(id, { field: 'study', value: { op: 'bind', id: saved.id, script, version } }).studies[0]
    if (budget) {
      const project = store.get(id)
      project.budget = budget
      store.save(project)
    }
  }
  const rows = expandStudy(bound)
  const jobs = []
  if (sixStates) {
    const project = store.get(id)
    const runFor = (row, patch = {}) => ({ ...row, metrics: { ACC: 0.8 }, version, source: 'fixture', ...patch })
    project.runs.push(
      runFor(rows[0]),
      runFor(rows[1], { version: 'b'.repeat(64) }),
      runFor(rows[2], { params: { ...rows[2].params, weight: 9 } }),
    )
    store.save(project)
    jobs.push(
      { ...rows[3], id: 'job-running', project: id, version, status: 'running', at: NOW },
      { ...rows[4], id: 'job-failed', project: id, version, status: 'failed', error: 'boom', at: NOW },
    )
  }
  return { dir, script, version, store, id, studyId: bound.id, rows, jobs, getProject: () => store.get(id) }
}

test('六状态样例：默认只选缺失，显式重试最多两项，待核单列，首项试跑', () => {
  const f = fixture({ sixStates: true })
  try {
    const project = f.getProject()
    const progress = studyProgress(project.studies[0], project, f.jobs)
    assert.deepEqual(progress.rows.map((row) => row.status), ['done', 'recorded', 'conflict', 'running', 'failed', 'missing'])
    const plan = planExecution(project, f.jobs, { studyId: f.studyId, now: NOW })
    assert.equal(plan.status, 'ready')
    assert.equal(plan.batch.length, 1)
    assert.equal(plan.batch[0].seed, '6')
    assert.equal(plan.batch[0].taskId, 't1')
    assert.equal(plan.batch[0].studyId, f.studyId)
    assert.equal(plan.batch[0].expectedVersion, f.version)
    assert.deepEqual(plan.review.map((row) => row.status).sort(), ['conflict', 'recorded'])
    assert.equal(plan.entries.find((row) => row.status === 'failed').reasonCode, 'failed-not-retried')
    assert.equal(plan.entries.find((row) => row.status === 'failed').selected, false)
    assert.deepEqual(plan.counts, progress.counts)

    const retry = planExecution(project, f.jobs, { studyId: f.studyId, retryFailed: true, now: NOW })
    assert.equal(retry.status, 'ready')
    assert.equal(retry.batch.length, 2)
    assert.deepEqual(retry.batch.map((row) => row.seed).sort(), ['5', '6'])
    assert.equal(retry.entries.find((row) => row.status === 'failed').reasonCode, 'retry-failed')

    const pilot = planExecution(project, f.jobs, { studyId: f.studyId, retryFailed: true, pilot: true, now: NOW })
    assert.equal(pilot.batch.length, 1)
    assert.equal(pilot.options.pilot, true)
    assert.equal(pilot.options.limit, 1)
    // 复用 studyBatch/resumeBatch 的允许范围。
    const direct = studyBatch(project.studies[0], project, f.jobs, true).map((row) => row.seed)
    assert.deepEqual(retry.batch.map((row) => row.seed).sort(), direct.sort())
  } finally {
    f.store.db.close()
    fs.rmSync(f.dir, { recursive: true, force: true })
  }
})

test('计划字段完整、预览与确认共用逻辑、筛选与不支持选项明确关闭', () => {
  const f = fixture()
  try {
    const project = f.getProject()
    const plan = planExecution(project, [], { studyId: f.studyId, datasets: ['D1'], methods: ['Full'], seeds: ['1', '2'], limit: 2, now: NOW })
    assert.equal(plan.status, 'ready')
    assert.equal(plan.batch.length, 2)
    assert.match(plan.planId, /^plan_[a-f0-9]{24}$/)
    assert.match(plan.signature, /^[a-f0-9]{64}$/)
    assert.equal(plan.projectId, f.id)
    assert.equal(plan.taskId, 't1')
    assert.equal(plan.studyId, f.studyId)
    assert.ok(plan.expiresAt > plan.createdAt)
    assert.equal(plan.script.match, true)
    assert.equal(plan.script.bindingVersion, f.version)
    assert.ok(plan.environment.signature && plan.environment.summary)
    assert.ok(plan.acceptance.exitCodeZero && plan.acceptance.finiteMetrics && plan.acceptance.scriptVersionMatch)
    assert.equal(plan.capabilities.disabled.shell, false)
    assert.equal(plan.capabilities.queue.timeout, false)
    assert.equal(plan.capabilities.disabled.autoCleanupLocks, false)
    for (const item of plan.batch) {
      assert.deepEqual(Object.keys(item).sort(), ['dataset', 'expectedVersion', 'method', 'params', 'script', 'seed', 'studyId', 'taskId'])
    }
    assert.throws(() => planExecution(project, [], { studyId: f.studyId, datasets: ['nope'] }), /不在方案范围/)
    assert.throws(() => planExecution(project, [], { studyId: f.studyId, methods: ['nope'] }), /不在方案范围/)
    assert.throws(() => planExecution(project, [], { studyId: f.studyId, seeds: ['99'] }), /不在方案范围/)
    assert.throws(() => planExecution(project, [], { studyId: f.studyId, shell: true }), /不支持的选项/)
    assert.throws(() => planExecution(project, [], { studyId: f.studyId, timeout: 30 }), /现有队列仅串行/)
    assert.throws(() => planExecution(project, [], { studyId: f.studyId, concurrency: 2 }), /现有队列仅串行/)
    assert.throws(() => planExecution(project, [], { studyId: f.studyId, limit: 101 }), /批次上限/)
    assert.throws(() => planExecution(project, [], { studyId: 'missing' }), /找不到实验方案/)
    assert.throws(() => planExecution(project, [], { studyId: f.studyId, taskId: 'other' }), /不匹配/)
    const empty = planExecution(project, [], { studyId: f.studyId, seeds: ['1'], limit: 5, now: NOW })
    // seed 1 是缺失的，应选中；再造一个已完成场景验证空计划。
    assert.equal(empty.batch.length, 1)
    const runner = planExecution(project, [], {
      studyId: f.studyId, transport: 'runner', concurrency: 2, timeout: 30,
      outputDir: f.dir, limit: 2, now: NOW,
    })
    assert.equal(runner.status, 'ready')
    assert.equal(runner.batch.length, 0)
    assert.equal(runner.execution.mode, 'runner')
    assert.equal(runner.manifest.runs.length, 2)
    assert.ok(runner.runner.args.includes('--timeout'))
    assert.equal(runner.runner.args.includes('--workers'), true)
    assert.throws(() => confirmExecutionPlan(f.store, f.id, runner, { now: NOW }), (error) => error.code === 'RUNNER_REQUIRED')
  } finally {
    f.store.db.close()
    fs.rmSync(f.dir, { recursive: true, force: true })
  }
})

test('预算、数据缺失、未知远端进程与远端无回执：阻断且不补零、不声称启动', () => {
  const f = fixture()
  try {
    let project = f.getProject()
    const over = planExecution(project, [], { studyId: f.studyId, budget: { limit: 1, estimatedCost: 5, currency: 'CNY' }, now: NOW })
    assert.equal(over.status, 'blocked')
    assert.equal(over.batch.length, 0)
    assert.ok(over.blockers.some((item) => item.code === 'budget-exceeded'))
    const unknownCost = planExecution(project, [], { studyId: f.studyId, budget: { limit: 10, hard: true, currency: 'CNY' }, now: NOW })
    assert.equal(unknownCost.status, 'blocked')
    assert.ok(unknownCost.blockers.some((item) => item.code === 'budget-unknown'))
    assert.equal(unknownCost.budget.estimatedCost, null, '未知费用不能写成零')
    const okBudget = planExecution(project, [], { studyId: f.studyId, budget: { limit: 10, estimatedCost: 5 }, now: NOW })
    assert.equal(okBudget.status, 'ready')

    const noData = planExecution(project, [], { studyId: f.studyId, dataAvailability: { D1: false }, now: NOW })
    assert.equal(noData.status, 'blocked')
    assert.equal(noData.batch.length, 0)
    assert.ok(noData.blockers.some((item) => item.code === 'data-missing'))
    assert.ok(noData.entries.every((entry) => entry.selected === false))
    assert.equal(noData.entries.some((entry) => entry.metrics), false)

    const unknown = planExecution(project, [], { studyId: f.studyId, unknownRemoteProcesses: true, now: NOW })
    assert.equal(unknown.status, 'blocked')
    assert.equal(unknown.batch.length, 0)
    assert.ok(unknown.blockers.some((item) => item.code === 'unknown-remote-process'))
  } finally {
    f.store.db.close()
    fs.rmSync(f.dir, { recursive: true, force: true })
  }

  const remoteOffline = fixture({ remote: true })
  try {
    const project = remoteOffline.getProject()
    const blocked = planExecution(project, [], { studyId: remoteOffline.studyId, now: NOW })
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.batch.length, 0)
    assert.equal(blocked.remote, true)
    assert.equal(blocked.exportOnly, true)
    assert.ok(blocked.blockers.some((item) => /remote-connection/.test(item.code)))
  } finally {
    remoteOffline.store.db.close()
    fs.rmSync(remoteOffline.dir, { recursive: true, force: true })
  }

  const remoteOk = fixture({ remote: true })
  try {
    const project = remoteOk.getProject()
    const observation = {
      authorized: true, trusted: true, connected: true, observedAt: NOW,
      hostFingerprint: 'SHA256:trusted', directory: '/remote/lab', directoryExists: true,
      runtimeAvailable: true, interpreter: '/usr/bin/python3', scriptVersion: remoteOk.version,
      processesKnown: true, processes: [], logsAvailable: true, artifactsMissing: [], artifactConflict: false,
    }
    const plan = planExecution(project, [], {
      studyId: remoteOk.studyId, now: NOW,
      preflight: { authorized: true, trustedHostFingerprint: 'SHA256:trusted', remote: { t1: observation } },
    })
    assert.equal(plan.status, 'ready')
    assert.equal(plan.remote, true)
    assert.equal(plan.exportOnly, true)
    assert.equal(plan.batch.length, 0)
    assert.equal(plan.execution.mode, 'export-only')
    assert.equal(plan.manifest.runs.length, 6)
    assert.ok(plan.runner.args.includes('--manifest'))
    assert.ok(plan.checklist.length >= 4)
    assert.match(plan.execution.reason, /仅导出清单/)
    assert.throws(() => confirmExecutionPlan(remoteOk.store, remoteOk.id, plan, { now: NOW }), (error) => error.code === 'REMOTE_EXPORT_ONLY')
  } finally {
    remoteOk.store.db.close()
    fs.rmSync(remoteOk.dir, { recursive: true, force: true })
  }
})

test('确认在事务内重算签名并去重：重复点击/重启/并发最多启动一次，返回精确队列批次', () => {
  const f = fixture()
  try {
    const plan = planExecution(f.getProject(), [], { studyId: f.studyId, limit: 2, now: NOW, model: 'model-a' })
    assert.equal(plan.status, 'ready')
    assert.equal(plan.batch.length, 2)
    const queue = new Queue(f.store, () => {})
    queue.next = () => {}
    const first = submitExecutionPlan(f.store, f.id, plan, queue, { now: NOW })
    assert.equal(first.status, 'confirmed')
    assert.equal(first.batch.length, 2)
    assert.equal(first.jobIds.length, 2)
    clearInterval(queue.cancelTimer)
    queue.cancelTimer = null
    const jobsAfterFirst = f.store.jobs(f.id)
    assert.equal(jobsAfterFirst.length, 2)
    assert.ok(jobsAfterFirst.every((job) => job.status === 'pending' && job.project === f.id && job.studyId === f.studyId && job.expectedVersion === undefined && job.version === f.version))

    const second = submitExecutionPlan(f.store, f.id, plan, queue, { now: NOW })
    assert.equal(second.status, 'duplicate')
    assert.equal(second.submitted, 0)
    assert.equal(second.batch.length, 0)
    assert.equal(second.duplicates.length, 2)
    assert.equal(f.store.jobs(f.id).length, 2, '重复提交不得新增作业')
    assert.equal(queue.waiting.length, 2, '队列不得再次入队')

    // 直接用 confirmExecutionPlan 重复点击同样只返回空批次。
    const third = confirmExecutionPlan(f.store, f.id, plan, { now: NOW })
    assert.equal(third.status, 'duplicate')
    assert.equal(third.batch.length, 0)

    // 更换模型后重新规划：在途项仍被跳过，不会重复启动同一项。
    const switched = planExecution(f.getProject(), f.store.jobs(f.id), { studyId: f.studyId, limit: 2, now: NOW, model: 'model-b' })
    assert.equal(switched.batch.some((item) => ['1', '2'].includes(item.seed)), false)
    assert.equal(switched.options.model, 'model-b')
  } finally {
    f.store.db.close()
    fs.rmSync(f.dir, { recursive: true, force: true })
  }
})

test('规则、脚本版本、目标、预算、数据变化与过期均使旧确认失效并展示差异', () => {
  const staleFixture = () => fixture()
  const setup = (options = {}) => {
    const f = staleFixture()
    const plan = planExecution(f.getProject(), [], { studyId: f.studyId, limit: 2, now: NOW, ...options })
    assert.equal(plan.status, 'ready')
    return { f, plan }
  }
  const expectStale = (f, plan, { now = NOW, part, context } = {}) => {
    assert.throws(() => confirmExecutionPlan(f.store, f.id, plan, { now, ...(context ? { preflight: context } : {}) }), (error) => {
      assert.equal(error.code, 'PLAN_STALE')
      if (part) assert.ok(error.changes.some((item) => item.part === part), '缺少差异项 ' + part + '：' + JSON.stringify(error.changes))
      return true
    })
  }
  // 规则变化
  {
    const { f, plan } = setup()
    try {
      f.store.change(f.id, { field: 'continuity', value: { op: 'addRule', action: 'resume', taskId: 't1', kind: 'block', text: '暂停续跑' } })
      expectStale(f, plan, { part: 'rules' })
    } finally { f.store.db.close(); fs.rmSync(f.dir, { recursive: true, force: true }) }
  }
  // 脚本版本变化
  {
    const { f, plan } = setup()
    try {
      fs.writeFileSync(f.script, 'print("changed")\n')
      expectStale(f, plan, { part: 'script' })
    } finally { f.store.db.close(); fs.rmSync(f.dir, { recursive: true, force: true }) }
  }
  // 目标变化
  {
    const { f, plan } = setup()
    try {
      const project = f.getProject()
      project.tasks[0].title = '换了一个任务'
      f.store.save(project)
      expectStale(f, plan, { part: 'target' })
    } finally { f.store.db.close(); fs.rmSync(f.dir, { recursive: true, force: true }) }
  }
  // 预算变化（项目预算）
  {
    const { f, plan } = setup()
    try {
      const project = f.getProject()
      project.budget = { limit: 1, estimatedCost: 5, currency: 'CNY' }
      f.store.save(project)
      expectStale(f, plan, { part: 'budget' })
    } finally { f.store.db.close(); fs.rmSync(f.dir, { recursive: true, force: true }) }
  }
  // 数据/结果变化
  {
    const { f, plan } = setup()
    try {
      const project = f.getProject()
      const row = expandStudy(project.studies[0])[5]
      project.runs.push({ ...row, metrics: { ACC: 0.9 }, version: f.version, source: 'fixture' })
      f.store.save(project)
      expectStale(f, plan, { part: 'data' })
    } finally { f.store.db.close(); fs.rmSync(f.dir, { recursive: true, force: true }) }
  }
  // 过期
  {
    const f = staleFixture()
    try {
      const plan = planExecution(f.getProject(), [], { studyId: f.studyId, limit: 2, now: NOW, ttlMs: 1000 })
      assert.throws(() => confirmExecutionPlan(f.store, f.id, plan, { now: new Date(Date.parse(NOW) + 5000).toISOString() }),
        (error) => error.code === 'PLAN_EXPIRED')
    } finally { f.store.db.close(); fs.rmSync(f.dir, { recursive: true, force: true }) }
  }
  // 差异比较公开辅助函数
  {
    const f = staleFixture()
    try {
      const plan = planExecution(f.getProject(), [], { studyId: f.studyId, limit: 1, now: NOW })
      fs.writeFileSync(f.script, 'print("v2")\n')
      const next = planExecution(f.getProject(), [], { studyId: f.studyId, limit: 1, now: NOW })
      const changes = diffExecutionPlans(plan, next)
      assert.ok(changes.some((item) => item.part === 'script'))
      assert.ok(changes.some((item) => item.part === 'environment'))
      assert.notEqual(plan.signature, next.signature)
    } finally { f.store.db.close(); fs.rmSync(f.dir, { recursive: true, force: true }) }
  }
})

test('三种取消明确区分：停止等待、取消未启动、仅停止明确归属作业且远端仅导出核查步骤', () => {
  const project = { id: 'p1', name: '项目' }
  const jobs = [
    { id: 'wait1', project: 'p1', taskId: 't1', studyId: 's1', status: 'pending', dataset: 'D1', method: 'Full', seed: '1' },
    { id: 'wait2', project: 'p1', taskId: 't1', studyId: 's1', status: 'pending', dataset: 'D1', method: 'Full', seed: '2' },
    { id: 'run1', project: 'p1', taskId: 't1', studyId: 's1', status: 'running', dataset: 'D1', method: 'Full', seed: '3', cliPid: 42 },
    { id: 'other', project: 'p2', taskId: 't1', status: 'pending' },
    { id: 'remote1', project: 'p1', taskId: 'r1', status: 'running', remote: true, dataset: 'D1', method: 'Full', seed: '4' },
  ]
  const waiting = planCancellation(project, jobs, { op: 'stop-waiting' })
  assert.equal(waiting.label, '停止等待')
  assert.equal(waiting.mutatesQueue, false)
  assert.deepEqual(waiting.jobIds, [])
  const pending = planCancellation(project, jobs, { op: 'cancel-pending' })
  assert.equal(pending.label, '取消尚未启动项')
  assert.deepEqual(pending.jobIds.sort(), ['wait1', 'wait2'])
  assert.equal(pending.jobIds.includes('run1'), false)
  const owned = planCancellation(project, jobs, { op: 'stop-owned', jobId: 'run1', owner: 42 })
  assert.equal(owned.label, '停止明确归属的作业')
  assert.deepEqual(owned.jobIds, ['run1'])
  const done = planCancellation(project, jobs, { op: 'stop-owned', jobId: 'wait1', owner: 42 })
  assert.equal(done.allowed, true)
  assert.throws(() => planCancellation(project, jobs, { op: 'stop-owned', jobId: 'run1', owner: 99 }), (error) => error.code === 'JOB_NOT_OWNED')
  assert.throws(() => planCancellation(project, jobs, { op: 'stop-owned', jobId: 'other' }), (error) => error.code === 'JOB_NOT_OWNED')
  assert.throws(() => planCancellation(project, jobs, { op: 'stop-owned' }), /作业编号/)
  assert.throws(() => planCancellation(project, jobs, { op: 'explode' }), /stop-waiting/)
  const remote = planCancellation(project, jobs, { op: 'stop-owned', jobId: 'remote1' })
  assert.equal(remote.allowed, false)
  assert.equal(remote.exportOnly, true)
  assert.deepEqual(remote.jobIds, [])
  assert.ok(remote.checklist.length >= 3)
})

test('有效期上限由服务端策略约束；权限观测过期后旧确认失效且不提交', () => {
  const f = fixture()
  try {
    const project = f.getProject()
    const long = planExecution(project, [], { studyId: f.studyId, limit: 1, now: NOW, ttlMs: 999999999 })
    assert.equal(long.ttlMs, PLAN_TTL_MS)
    assert.equal(Date.parse(long.expiresAt) - Date.parse(long.createdAt), PLAN_TTL_MS)
    const capability = {
      name: 'model', executableVisible: true, credentialUsable: true, toolSupported: true,
      authorized: true, observedAt: NOW, lastSuccessAt: NOW,
      expiresAt: new Date(Date.parse(NOW) + 2000).toISOString(),
    }
    const plan = planExecution(project, [], {
      studyId: f.studyId, limit: 1, now: NOW, preflight: { capabilities: [capability] },
    })
    assert.equal(plan.status, 'ready')
    const queue = new Queue(f.store, () => {})
    queue.next = () => {}
    try {
      assert.throws(
        () => submitExecutionPlan(f.store, f.id, plan, queue, {
          now: new Date(Date.parse(NOW) + 5000).toISOString(),
          preflight: { capabilities: [capability] },
        }),
        (error) => error.code === 'PLAN_STALE' && error.changes.some((item) => item.part === 'environment'),
      )
      assert.equal(f.store.jobs(f.id).length, 0)
    } finally {
      clearInterval(queue.cancelTimer)
      queue.cancelTimer = null
    }
  } finally {
    f.store.db.close()
    fs.rmSync(f.dir, { recursive: true, force: true })
  }
})
