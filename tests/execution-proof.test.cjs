'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { Store } = require('../desktop/store.cjs')
const { expandStudy } = require('../desktop/study.mjs')
const {
  verifyExecutionResults, reconcileResultImport, deriveExecutionState,
  recoverySnapshot, compareRecoverySnapshots, buildConclusionReference, checkConclusionReferences,
  EXECUTION_STATES,
} = require('../desktop/execution-proof.cjs')

const VERSION = 'a'.repeat(64)
const OLD_VERSION = 'b'.repeat(64)
const NOW = '2026-01-01T00:00:00.000Z'

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-proof-'))
  const store = new Store(':memory:')
  const id = store.create('核验合成').id
  store.change(id, { field: 'tasks', value: [{ id: 't1', title: '任务一', path: dir, remote: false }] })
  const design = {
    title: '核验方案', taskId: 't1', kind: 'ablation', datasetArgument: 'dataset',
    datasets: [{ name: 'D1', seeds: ['1', '2', '3', '4'] }],
    variants: [{ method: 'Full', params: { weight: 1 } }, { method: 'Base', params: { weight: 0 } }],
  }
  const saved = store.change(id, { field: 'study', value: { op: 'add', study: design } }).studies[0]
  const bound = store.change(id, { field: 'study', value: { op: 'bind', id: saved.id, script: path.join(dir, 'train.py'), version: VERSION } }).studies[0]
  return { dir, store, id, studyId: bound.id, rows: expandStudy(bound), getProject: () => store.get(id) }
}

function makeRun(row, patch = {}) {
  return {
    id: 'run-' + row.dataset + '-' + row.method + '-' + row.seed,
    taskId: row.taskId, studyId: row.studyId, dataset: row.dataset, method: row.method,
    seed: String(row.seed), params: { ...row.params }, metrics: { ACC: 0.8, loss: 0.2 },
    version: VERSION, source: 'fixture-runner', command: 'python train.py', ...patch,
  }
}

test('通过核验要求退出码、有限指标、必需指标、seed、有效参数、版本与产物来源，模型 completed 不算通过', () => {
  const f = fixture()
  try {
    const [row] = f.rows
    const existing = path.join(f.dir, 'model.pt')
    fs.writeFileSync(existing, 'weights')
    const run = makeRun(row, {
      artifacts: [{ name: 'model.pt', path: existing, exists: true, runId: 'run-D1-Full-1', source: 'fixture-runner', sha256: crypto.createHash('sha256').update('weights').digest('hex') }],
    })
    const project = f.getProject()
    project.runs.push(run)
    f.store.save(project)
    const passed = verifyExecutionResults(f.getProject(), [{ ...row, id: 'job-1', status: 'done', exitCode: 0 }], {
      expected: [row], expectedVersion: VERSION, requiredMetrics: ['ACC', 'loss'],
      requiredArtifacts: [{ name: 'model.pt' }], now: NOW,
    })
    assert.equal(passed.status, 'passed')
    assert.equal(passed.complete, true)
    assert.equal(passed.passed, true)
    assert.equal(passed.rows[0].status, 'passed')
    assert.equal(passed.rows[0].runId, run.id)
    assert.equal(passed.rows[0].evidence.runId, run.id)
    assert.equal(passed.reports.model, null, '模型报告单独记录')

    const missingMetric = verifyExecutionResults(f.getProject(), [], {
      expected: [row], expectedVersion: VERSION, requiredMetrics: ['ACC', 'F1'], now: NOW,
    })
    assert.equal(missingMetric.passed, false)
    assert.ok(missingMetric.gaps.some((gap) => gap.code === 'missing-required-metric' && gap.message.includes('F1')))

    const badArtifact = verifyExecutionResults(f.getProject(), [], {
      expected: [row], expectedVersion: VERSION, requiredArtifacts: [{ name: 'other.bin' }], now: NOW,
    })
    assert.equal(badArtifact.passed, false)
    assert.ok(badArtifact.gaps.some((gap) => gap.code === 'missing-artifact'))

    const badProvenance = verifyExecutionResults(f.getProject(), [], {
      expected: [row], expectedVersion: VERSION, requiredArtifacts: [{ name: 'model.pt' }],
      artifacts: { 'model.pt': { exists: true, runId: 'other-run' } }, now: NOW,
    })
    assert.equal(badProvenance.passed, false)
    assert.ok(badProvenance.gaps.some((gap) => gap.code === 'artifact-provenance'))

    const badChecksum = verifyExecutionResults(f.getProject(), [], {
      expected: [row], expectedVersion: VERSION, requiredArtifacts: [{ name: 'model.pt' }],
      artifacts: { 'model.pt': { exists: true, sha256: 'f'.repeat(64) } }, now: NOW,
    })
    assert.equal(badChecksum.passed, false)
    assert.ok(badChecksum.gaps.some((gap) => gap.code === 'artifact-checksum'))

    const modelOnly = verifyExecutionResults(f.getProject(), [], {
      expected: [row], expectedVersion: VERSION, modelReport: { status: 'completed' }, now: NOW,
    })
    // 已有证据仍按证据判定；但仅模型报告不得替代核验。
    const emptyProject = { ...f.getProject(), runs: [] }
    const noEvidence = verifyExecutionResults(emptyProject, [], {
      expected: [row], expectedVersion: VERSION, modelReport: { status: 'completed' }, now: NOW,
    })
    assert.equal(noEvidence.passed, false)
    assert.equal(noEvidence.rows[0].status, 'missing')
    const state = deriveExecutionState({ plan: { status: 'ready' }, confirmed: true, verification: noEvidence, modelReport: { status: 'completed' } })
    assert.notEqual(state.status, 'passed')
    assert.equal(state.modelCompletedIsNotPassed, true)
    assert.deepEqual(state.underlying.modelReport, { status: 'completed' })
    assert.equal(modelOnly.rows[0].status, 'passed')
  } finally {
    f.store.db.close()
    fs.rmSync(f.dir, { recursive: true, force: true })
  }
})

test('旧版、冲突、运行中、失败、缺失、取消、非有限指标与缺口逐项识别', () => {
  const f = fixture()
  try {
    const rows = f.rows.slice(0, 4)
    const project = f.getProject()
    project.runs.push(
      makeRun(rows[1], { version: OLD_VERSION }),
      makeRun(rows[2], { params: { ...rows[2].params, weight: 9 } }),
      makeRun(rows[3], { metrics: { ACC: Infinity } }),
    )
    f.store.save(project)
    const jobs = [
      { id: 'j-run', ...rows[0], version: VERSION, status: 'running', at: NOW },
    ]
    const report = verifyExecutionResults(f.getProject(), jobs, { expected: rows, expectedVersion: VERSION, now: NOW })
    const bySeed = Object.fromEntries(report.rows.map((row) => [row.seed, row]))
    assert.equal(bySeed['1'].status, 'running')
    assert.equal(bySeed['2'].status, 'old-version')
    assert.ok(bySeed['2'].gaps.some((gap) => gap.code === 'version-mismatch'))
    assert.equal(bySeed['3'].status, 'conflict')
    assert.ok(bySeed['3'].gaps.some((gap) => gap.code === 'params-mismatch'))
    assert.equal(bySeed['4'].status, 'failed')
    assert.ok(bySeed['4'].gaps.some((gap) => gap.code === 'invalid-metrics'))
    assert.equal(report.passed, false)
    assert.equal(report.status, 'incomplete')
    assert.equal(report.total, 4)

    const [missingRow] = f.rows
    const noResult = verifyExecutionResults({ ...f.getProject(), runs: [] }, [], { expected: [missingRow], expectedVersion: VERSION, now: NOW })
    assert.equal(noResult.rows[0].status, 'missing')
    assert.deepEqual(noResult.rows[0].gaps.map((gap) => gap.code), ['missing-result'])

    const failedJob = verifyExecutionResults({ ...f.getProject(), runs: [] }, [{ ...missingRow, id: 'j-fail', status: 'failed', error: '进程退出码 2', exitCode: 2, at: NOW }], { expected: [missingRow], expectedVersion: VERSION, now: NOW })
    assert.equal(failedJob.rows[0].status, 'failed')
    assert.ok(failedJob.gaps.some((gap) => gap.code === 'exit-code'))

    const cancelledJob = verifyExecutionResults({ ...f.getProject(), runs: [] }, [{ ...missingRow, id: 'j-c', status: 'cancelled', at: NOW }], { expected: [missingRow], expectedVersion: VERSION, now: NOW })
    assert.equal(cancelledJob.rows[0].status, 'cancelled')

    const pendingJob = verifyExecutionResults({ ...f.getProject(), runs: [] }, [{ ...missingRow, id: 'j-p', status: 'pending', at: NOW }], { expected: [missingRow], expectedVersion: VERSION, now: NOW })
    assert.equal(pendingJob.rows[0].status, 'pending')

    const excludedProject = f.getProject()
    excludedProject.runs = excludedProject.runs.map((run) => ({ ...run, excluded: true }))
    const excluded = verifyExecutionResults(excludedProject, [], { expected: [f.rows[3]], expectedVersion: VERSION, now: NOW })
    assert.equal(excluded.passed, false)
    assert.ok(excluded.gaps.some((gap) => gap.code === 'excluded-result'))

    const noSource = verifyExecutionResults({ ...f.getProject(), runs: [{ ...makeRun(f.rows[0]), source: '', command: '', builtin: false }] }, [], { expected: [f.rows[0]], expectedVersion: VERSION, now: NOW })
    assert.equal(noSource.passed, false)
    assert.ok(noSource.gaps.some((gap) => gap.code === 'missing-provenance'))
  } finally {
    f.store.db.close()
    fs.rmSync(f.dir, { recursive: true, force: true })
  }
})

test('重复导入幂等，版本或结果冲突只报告不覆盖旧结果', () => {
  const f = fixture()
  try {
    const [row] = f.rows
    const base = makeRun(row, { attemptPath: 'k/attempt-1', id: undefined })
    delete base.id
    const project = f.getProject()
    project.runs.push({ ...base, id: 'old-run' })
    f.store.save(project)
    const before = JSON.stringify(f.getProject())
    // 完全相同记录重复导入 → 跳过。
    const dup = reconcileResultImport(f.getProject(), [{ ...base }])
    assert.equal(dup.accepted.length, 0)
    assert.equal(dup.skipped.length, 1)
    assert.equal(dup.skipped[0].reason, 'duplicate-attempt')
    assert.equal(dup.conflicts.length, 0)
    // 同 attemptPath 不同指标 → 冲突，不覆盖。
    const tampered = reconcileResultImport(f.getProject(), [{ ...base, metrics: { ACC: 0.1, loss: 0.9 } }])
    assert.equal(tampered.accepted.length, 0)
    assert.equal(tampered.conflicts[0].reason, 'attempt-mismatch')
    assert.equal(tampered.ok, false)
    // 同 key 同版本不同结果 → 结果冲突。
    const diffMetrics = { ...base, metrics: { ACC: 0.5, loss: 0.5 } }
    delete diffMetrics.attemptPath
    const conflict = reconcileResultImport(f.getProject(), [diffMetrics])
    assert.equal(conflict.accepted.length, 0)
    assert.equal(conflict.conflicts[0].reason, 'result-conflict')
    // 同 key 不同版本 → 版本冲突，旧结果保留。
    const newVersion = { ...diffMetrics, version: OLD_VERSION, attemptPath: 'k/attempt-2' }
    const versionConflict = reconcileResultImport(f.getProject(), [newVersion])
    assert.equal(versionConflict.accepted.length, 0)
    assert.equal(versionConflict.conflicts[0].reason, 'version-conflict')
    assert.equal(versionConflict.runs.find((run) => run.id === 'old-run').version, VERSION)
    assert.equal(JSON.stringify(f.getProject()), before, '纯函数不修改原项目')
    // 新运行项可接受，且批内重复同样幂等。
    const row2 = f.rows[1]
    const fresh = makeRun(row2, { attemptPath: 'k2/attempt-1' })
    delete fresh.id
    const accepted = reconcileResultImport(f.getProject(), [fresh, { ...fresh }])
    assert.equal(accepted.accepted.length, 1)
    assert.equal(accepted.skipped[0].reason, 'duplicate-in-batch')
    assert.equal(accepted.conflicts.length, 0)
    assert.equal(accepted.runs.length, 2)
    assert.equal(f.getProject().runs.length, 1)
  } finally {
    f.store.db.close()
    fs.rmSync(f.dir, { recursive: true, force: true })
  }
})

test('任务总状态保留底层状态：待计划/待确认/执行中/受阻/核验中/已通过/失败/已取消', () => {
  for (const status of Object.keys(EXECUTION_STATES)) assert.ok(EXECUTION_STATES[status])
  assert.equal(deriveExecutionState({}).status, 'pending_plan')
  const ready = { status: 'ready', reasons: [] }
  assert.equal(deriveExecutionState({ plan: ready }).status, 'awaiting_confirm')
  assert.equal(deriveExecutionState({ plan: ready, confirmed: true, jobs: [{ status: 'pending' }] }).status, 'running')
  assert.equal(deriveExecutionState({ plan: ready, confirmed: true, jobs: [{ status: 'failed' }] }).status, 'failed')
  assert.equal(deriveExecutionState({ plan: { status: 'blocked', reasons: ['规则阻断'] } }).status, 'blocked')
  assert.equal(deriveExecutionState({ plan: ready, budgetBlocked: true }).status, 'blocked')
  assert.equal(deriveExecutionState({ plan: ready, remoteUnknown: true }).status, 'blocked')
  assert.equal(deriveExecutionState({ plan: ready, cancelled: true }).status, 'cancelled')
  const verification = { status: 'passed', passed: true, counts: { passed: 1 }, passedCount: 1 }
  assert.equal(deriveExecutionState({ plan: ready, confirmed: true, verification }).status, 'passed')
  const rejected = deriveExecutionState({ plan: ready, confirmed: true, verification, human: { decision: 'rejected' } })
  assert.equal(rejected.status, 'failed')
  assert.equal(rejected.underlying.plan, 'ready')
  assert.equal(rejected.underlying.human.decision, 'rejected')
  const modelDone = deriveExecutionState({ plan: ready, confirmed: true, modelReport: { status: 'completed' } })
  assert.equal(modelDone.status, 'verifying')
  assert.equal(modelDone.modelCompletedIsNotPassed, true)
  assert.equal(modelDone.underlying.modelReport.status, 'completed')
  const incomplete = deriveExecutionState({ plan: ready, confirmed: true, verification: { status: 'incomplete', passed: false, counts: { missing: 1 } } })
  assert.equal(incomplete.status, 'verifying')
})

test('恢复快照比对精确证据：已完成、变化、仍未知与安全下一步，远端未知仅给核查步骤', () => {
  const f = fixture()
  try {
    const [row] = f.rows
    const rowKey = JSON.stringify([row.taskId || '', row.dataset, row.method, String(row.seed)])
    const project = f.getProject()
    const previous = recoverySnapshot(project, [], { expected: f.rows.slice(0, 2), expectedVersion: VERSION, now: NOW })
    assert.equal(previous.evidence[rowKey].status, 'missing')
    assert.ok(previous.next.some((text) => /不补零/.test(text)))

    const nextProject = f.getProject()
    nextProject.runs.push(makeRun(row))
    f.store.save(nextProject)
    const current = recoverySnapshot(f.getProject(), [], { expected: f.rows.slice(0, 2), expectedVersion: VERSION, now: '2026-01-01T00:10:00.000Z' })
    assert.equal(current.evidence[rowKey].status, 'passed')
    assert.ok(current.evidence[rowKey].runId)
    assert.ok(current.evidence[rowKey].metricsHash && current.evidence[rowKey].paramsHash)
    const diff = compareRecoverySnapshots(previous, current)
    assert.equal(diff.completed.length, 1)
    assert.equal(diff.completed[0].key, rowKey)
    assert.ok(diff.stillUnknown.length >= 1)
    assert.equal(diff.summaryOnly, false)
    assert.ok(diff.safeNext.length >= 1)

    // 结果指标变化标记为 changed（精确指纹变化）。
    const changedProject = f.getProject()
    changedProject.runs[0].metrics = { ACC: 0.9, loss: 0.1 }
    f.store.save(changedProject)
    const changed = recoverySnapshot(f.getProject(), [], { expected: f.rows.slice(0, 2), expectedVersion: VERSION, now: '2026-01-01T00:20:00.000Z' })
    const diff2 = compareRecoverySnapshots(current, changed)
    assert.ok(diff2.changed.some((item) => item.key === rowKey && item.fields.includes('metricsHash')))

    const remoteUnknown = recoverySnapshot(f.getProject(), [], { expected: f.rows.slice(0, 2), expectedVersion: VERSION, now: NOW, remoteUnknown: true })
    assert.ok(remoteUnknown.next.some((text) => /远端观测未知/.test(text)))
    const remoteDiff = compareRecoverySnapshots(current, remoteUnknown)
    assert.ok(remoteDiff.safeNext.some((text) => /远端观测未知/.test(text)))
  } finally {
    f.store.db.close()
    fs.rmSync(f.dir, { recursive: true, force: true })
  }
})

test('结论引用保留运行 ID、数据集、方法、基线与共同种子；跨任务拒绝，结果变化标记过期且不自动改稿', () => {
  const f = fixture()
  try {
    const rows = f.rows
    const targetRows = rows.filter((row) => row.method === 'Full' && ['1', '2'].includes(row.seed))
    const baseRows = rows.filter((row) => row.method === 'Base' && ['1', '2', '3'].includes(row.seed))
    const runs = [
      ...targetRows.map((row) => makeRun(row)),
      ...baseRows.map((row) => makeRun(row)),
      makeRun({ ...rows[0], taskId: 't2', method: 'Full' }, { id: 'run-other-task' }),
    ]
    const project = { ...f.getProject(), runs }
    f.store.save(project)
    const reference = buildConclusionReference(f.getProject(), {
      taskId: 't1', dataset: 'D1', method: 'Full', baseline: 'Base',
      runIds: targetRows.map((row) => 'run-' + row.dataset + '-' + row.method + '-' + row.seed),
      baselineRunIds: baseRows.map((row) => 'run-' + row.dataset + '-' + row.method + '-' + row.seed),
    })
    assert.equal(reference.taskId, 't1')
    assert.equal(reference.dataset, 'D1')
    assert.equal(reference.method, 'Full')
    assert.equal(reference.baseline, 'Base')
    assert.deepEqual(reference.commonSeeds, ['1', '2'])
    assert.equal(reference.runIds.length, 2)
    assert.equal(reference.baselineRunIds.length, 3)
    assert.ok(reference.signature)
    assert.ok(reference.evidence.every((item) => item.runId && item.fingerprint))

    const fresh = checkConclusionReferences(f.getProject(), reference)
    assert.equal(fresh.allFresh, true)
    assert.equal(fresh.stale, false)
    assert.equal(fresh.autoEdit, false)

    assert.throws(() => buildConclusionReference(f.getProject(), {
      taskId: 't1', dataset: 'D1', method: 'Full', runIds: ['run-other-task'],
    }), /跨任务/)
    assert.throws(() => buildConclusionReference(f.getProject(), {
      taskId: 't1', dataset: 'D1', method: 'Full', runIds: ['run-D1-Full-1', 'run-D1-Base-1'],
    }), /方法不一致/)
    assert.throws(() => buildConclusionReference(f.getProject(), {
      taskId: 't1', dataset: 'D2', method: 'Full', runIds: ['run-D1-Full-1'],
    }), /数据集不一致/)
    assert.throws(() => buildConclusionReference(f.getProject(), { taskId: '', dataset: 'D1', method: 'Full', runIds: ['x'] }), /指定任务/)

    // 结果变化 → 引用过期，不自动改稿。
    const changedProject = f.getProject()
    changedProject.runs.find((run) => run.id === 'run-D1-Full-1').metrics = { ACC: 0.95, loss: 0.05 }
    f.store.save(changedProject)
    const stale = checkConclusionReferences(f.getProject(), reference)
    assert.equal(stale.stale, true)
    assert.equal(stale.allFresh, false)
    assert.equal(stale.autoEdit, false)
    const item = stale.results[0]
    assert.equal(item.changed[0].runId, 'run-D1-Full-1')
    assert.ok(item.changed[0].fields.includes('metrics'))

    // 删除运行 → missing；跨任务 → crossTask。
    const removed = f.getProject()
    removed.runs = removed.runs.filter((run) => run.id !== 'run-D1-Full-2')
    f.store.save(removed)
    const missing = checkConclusionReferences(f.getProject(), reference)
    assert.deepEqual(missing.results[0].missingRunIds, ['run-D1-Full-2'])
    assert.equal(missing.stale, true)

    const moved = f.getProject()
    moved.runs.find((run) => run.id === 'run-D1-Full-1').taskId = 't2'
    f.store.save(moved)
    const cross = checkConclusionReferences(f.getProject(), reference)
    assert.ok(cross.results[0].crossTask.includes('run-D1-Full-1'))
    assert.equal(cross.stale, true)
  } finally {
    f.store.db.close()
    fs.rmSync(f.dir, { recursive: true, force: true })
  }
})
