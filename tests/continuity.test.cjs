const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const { Store } = require('../desktop/store.cjs')
const { normalizeStudy, expandStudy, studyProgress, STUDY_STATES } = require('../desktop/study.mjs')
const {
  continuityState, activeRules, applyContinuityAction, buildHandoff, validateContinuity,
  stableHash, canonicalJson, continuitySignature, MAX_MARKDOWN, MAX_CHECKPOINTS, MAX_RULE_TEXT,
} = require('../desktop/continuity.mjs')

const VERSION = 'a'.repeat(64)
const DESIGN = {
  title: '合成方案',
  taskId: 'a',
  kind: 'ablation',
  datasetArgument: 'dataset',
  datasets: [{ name: 'D1', seeds: ['1', '2', '3', '4', '5', '6', '7', '8'] }],
  variants: [{ method: 'Full', params: { weight: 1 } }],
}

test('聊天室发出前核对项目、队列和交接正文，续跑撤权后不能提交', () => {
  const { prepareRoomHandoff } = require('../desktop/room-handoff.cjs')
  const { resumeBatch } = require('../desktop/continuity.mjs')
  const study = { ...DESIGN, id: 's', binding: { script: 'private.py', version: VERSION } }
  const project = { id: 'p', name: 'demo', tasks: [{ id: 'a', title: 'task', path: 'local-a' }], studies: [study] }
  const ids = { taskId: 'a', studyId: 's' }
  const card = buildHandoff(project, [], ids)
  const input = { id: 'p', text: '复核进度', handoff: { ...ids, signature: card.attachmentSignature } }
  const send = (extra = {}, jobs = []) => prepareRoomHandoff(project, jobs, { ...input, ...extra })
  assert.ok(send().text.endsWith(card.markdown))
  assert.throws(() => send({ id: 'other' }))
  assert.throws(() => send({ write: true }))
  assert.throws(() => send({ commandDsh: true }))
  assert.throws(() => send({ dshWrite: true }))
  assert.throws(() => send({ useDirectory: true }))
  assert.throws(() => send({ text: 'a'.repeat(10000) }))
  assert.throws(() => send({}, [{ ...expandStudy(study)[0], id: 'j', version: VERSION, status: 'running' }]))
  const record = recorder()
  project.continuity = applyContinuityAction(project, { op: 'checkpoint', ...ids, goal: '新目标', next: '核对' }, record)
  assert.throws(() => send(), /变化/)
  assert.equal(resumeBatch(study, project, []).length, 8)
  project.continuity = applyContinuityAction(project, {
    op: 'addRule', action: 'all', taskId: 'a', kind: 'block', text: '暂停',
  }, record)
  assert.throws(() => send(), /不可分享/)
  assert.throws(() => resumeBatch(study, project, [], true), /禁止续跑/)
})

function recorder(prefix = 'rec') {
  let count = 0
  return (item) => ({ ...item, id: prefix + '-' + (++count), at: new Date(Date.UTC(2026, 0, 1, 0, 0, count)).toISOString() })
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function baseStore() {
  const store = new Store(':memory:')
  const id = store.create('续接测试').id
  store.change(id, { field: 'tasks', value: [
    { id: 'a', title: '本地任务A', path: 'local-a', remote: false },
    { id: 'b', title: '本地任务B', path: 'local-b', remote: false },
    { id: 'r', title: '远端任务', path: '/remote/demo', remote: 'fixture' },
  ] })
  const saved = store.change(id, { field: 'study', value: { op: 'add', study: DESIGN } }).studies[0]
  const bound = store.change(id, { field: 'study', value: { op: 'bind', id: saved.id, script: 'train.py', version: VERSION } }).studies[0]
  return { store, id, bound }
}

function statusFixture() {
  const { store, id, bound } = baseStore()
  const rows = expandStudy(bound)
  const runFor = (row, patch = {}) => ({
    taskId: row.taskId, dataset: row.dataset, method: row.method, seed: row.seed,
    metrics: { ACC: 0.5 }, version: VERSION, params: { ...row.params }, ...patch,
  })
  store.change(id, { field: 'append', value: [
    runFor(rows[0]),
    runFor(rows[1], { version: 'other' }),
    runFor(rows[2], { params: { ...rows[2].params, weight: 9 } }),
    runFor(rows[6]),
  ] })
  const beforeExclude = store.get(id)
  const excluded = beforeExclude.runs.find((run) => run.seed === '7')
  store.change(id, { field: 'exclude', value: excluded.id })
  const jobs = [
    { ...rows[4], id: 'job-pending', status: 'pending', version: VERSION },
    { ...rows[3], id: 'job-running', status: 'running', version: VERSION },
    { ...rows[5], id: 'job-failed', status: 'failed', version: VERSION },
  ]
  const project = store.get(id)
  const progress = studyProgress(bound, project, jobs)
  return { store, id, bound, rows, project, jobs, progress }
}

test('旧项目兼容、纯函数操作、来源强制、长度限制、移除与编号唯一', () => {
  assert.deepEqual(continuityState({}), { rules: [], checkpoints: [] })
  assert.deepEqual(continuityState(null), { rules: [], checkpoints: [] })
  assert.deepEqual(activeRules({}, 'a', 'resume'), [])
  assert.doesNotThrow(() => validateContinuity(undefined))

  const { project } = statusFixture()
  const record = recorder('rule')
  const before = JSON.stringify(project)
  const added = applyContinuityAction(project, {
    op: 'addRule', taskId: 'a', text: '  必须保留随机种子  ', action: 'all', kind: 'note',
    source: 'assistant', id: 'forged', at: '1999-01-01T00:00:00.000Z',
    rules: [{ id: 'evil', source: 'assistant' }], checkpoints: [{ id: 'evil' }], permissions: { all: true },
  }, record)
  assert.equal(JSON.stringify(project), before, '领域函数不修改原项目')
  assert.equal(added.rules.length, 1)
  assert.deepEqual(Object.keys(added.rules[0]), ['id', 'at', 'taskId', 'text', 'action', 'kind', 'source'])
  assert.equal(added.rules[0].id, 'rule-1')
  assert.equal(added.rules[0].text, '必须保留随机种子')
  assert.equal(added.rules[0].source, 'user')
  assert.equal(added.rules[0].action, 'all')
  assert.deepEqual(added.checkpoints, [])

  // Project-level rule is allowed with an empty taskId, invalid task/action/kind are rejected.
  assert.equal(applyContinuityAction(project, { op: 'addRule', taskId: '', text: '项目级', action: 'resume', kind: 'note' }, record).rules[0].taskId, '')
  assert.throws(() => applyContinuityAction(project, { op: 'addRule', taskId: 'missing', text: 'x', action: 'all', kind: 'note' }, record), /找不到关联实验任务/)
  assert.throws(() => applyContinuityAction(project, { op: 'addRule', taskId: 7, text: 'x', action: 'all', kind: 'note' }, record), /关联任务无效/)
  assert.throws(() => applyContinuityAction(project, { op: 'addRule', taskId: '', text: 'x', action: 'delete', kind: 'note' }, record), /规则动作无效/)
  assert.throws(() => applyContinuityAction(project, { op: 'addRule', taskId: '', text: 'x', action: 'all', kind: 'grant' }, record), /规则类型无效/)
  assert.throws(() => applyContinuityAction(project, { op: 'addRule', taskId: '', text: '   ', action: 'all', kind: 'note' }, record), /不能为空/)
  assert.throws(() => applyContinuityAction(project, { op: 'addRule', taskId: '', text: 'x'.repeat(MAX_RULE_TEXT + 1), action: 'all', kind: 'note' }, record), /不能超过/)
  assert.doesNotThrow(() => applyContinuityAction(project, { op: 'addRule', taskId: '', text: 'x'.repeat(MAX_RULE_TEXT), action: 'report', kind: 'block' }, record))
  assert.throws(() => applyContinuityAction(project, { op: 'unknown' }, record), /未知/)
  assert.throws(() => applyContinuityAction(project, null, record), /操作无效/)
  assert.throws(() => applyContinuityAction(project, { op: 'addRule', taskId: '', text: 'x', action: 'all', kind: 'note' }, null), /记录生成器/)

  // Newest first, explicit removal only, missing ids rejected.
  let chained = { ...project, continuity: { rules: [], checkpoints: [] } }
  for (let i = 0; i < 3; i++) {
    const next = applyContinuityAction(chained, { op: 'addRule', taskId: '', text: '规则' + i, action: 'all', kind: 'note' }, record)
    chained = { ...chained, continuity: next }
  }
  assert.deepEqual(continuityState(chained).rules.map((rule) => rule.text), ['规则2', '规则1', '规则0'])
  const removed = applyContinuityAction(chained, { op: 'removeRule', id: chained.continuity.rules[1].id }, record)
  assert.deepEqual(removed.rules.map((rule) => rule.text), ['规则2', '规则0'])
  assert.throws(() => applyContinuityAction(chained, { op: 'removeRule', id: 'missing' }, record), /找不到规则/)
  assert.throws(() => applyContinuityAction(chained, { op: 'removeRule', id: '' }, record), /编号无效/)
  assert.throws(() => applyContinuityAction(chained, { op: 'addRule', taskId: '', text: '重复', action: 'all', kind: 'note' }, () => ({ id: chained.continuity.rules[0].id, at: new Date().toISOString() })), /重复/)
})

test('检查点校验、可空原因、方案与任务匹配、有界保留与最新优先', () => {
  const { project, bound } = statusFixture()
  const record = recorder('cp')
  const base = { op: 'checkpoint', taskId: 'a', studyId: bound.id, goal: '完成合成实验', next: '核对结果', reason: '' }
  const made = applyContinuityAction(project, base, record)
  assert.equal(made.checkpoints.length, 1)
  const checkpoint = made.checkpoints[0]
  assert.deepEqual(Object.keys(checkpoint), ['id', 'at', 'taskId', 'studyId', 'goal', 'next', 'reason', 'signature'])
  assert.equal(checkpoint.reason, '')
  assert.match(checkpoint.signature, /^[a-f0-9]{64}$/)
  assert.throws(() => applyContinuityAction(project, { ...base, taskId: 'b' }, record), /不匹配/)
  assert.throws(() => applyContinuityAction(project, { ...base, taskId: 'missing' }, record), /找不到关联实验任务/)
  assert.throws(() => applyContinuityAction(project, { ...base, studyId: 'missing' }, record), /找不到实验方案/)
  assert.throws(() => applyContinuityAction(project, { ...base, goal: 'g'.repeat(301) }, record), /不能超过 300/)
  assert.throws(() => applyContinuityAction(project, { ...base, next: 'n'.repeat(301) }, record), /不能超过 300/)
  assert.throws(() => applyContinuityAction(project, { ...base, reason: 'r'.repeat(201) }, record), /不能超过 200/)
  assert.throws(() => applyContinuityAction(project, { ...base, reason: 5 }, record), /原因无效/)
  assert.doesNotThrow(() => applyContinuityAction(project, { ...base, goal: 'g'.repeat(300), next: 'n'.repeat(300), reason: 'r'.repeat(200) }, record))
  assert.throws(() => applyContinuityAction(project, { op: 'removeCheckpoint', id: 'missing' }, record), /找不到检查点/)

  let state = { ...project, continuity: { rules: [], checkpoints: [] } }
  for (let i = 0; i < MAX_CHECKPOINTS + 12; i++) {
    const next = applyContinuityAction(state, { ...base, goal: '目标 ' + i }, record)
    state = { ...state, continuity: next }
  }
  assert.equal(state.continuity.checkpoints.length, MAX_CHECKPOINTS, '检查点有界保留')
  assert.equal(state.continuity.checkpoints[0].goal, '目标 ' + (MAX_CHECKPOINTS + 11), '保留最新检查点')
  assert.equal(state.continuity.checkpoints.at(-1).goal, '目标 12', '淘汰最旧检查点')
  assert.deepEqual(continuityState(state).checkpoints.map((item) => item.goal), state.continuity.checkpoints.map((item) => item.goal))
  const removed = applyContinuityAction(state, { op: 'removeCheckpoint', id: state.continuity.checkpoints[0].id }, record)
  assert.equal(removed.checkpoints.length, MAX_CHECKPOINTS - 1)
})

test('规则作用域与动作过滤；阻断禁止交接并可回滚；跨任务隔离', () => {
  const { store, id, bound } = statusFixture()
  const otherStudy = store.change(id, { field: 'study', value: { op: 'add', study: { ...DESIGN, title: 'B 方案', taskId: 'b' } } }).studies[0]
  const add = (value) => store.change(id, { field: 'continuity', value })
  const projectRule = add({ op: 'addRule', taskId: '', text: '项目级提示', action: 'all', kind: 'note' }).continuity.rules[0]
  const taskNote = add({ op: 'addRule', taskId: 'a', text: 'A 续跑提示', action: 'resume', kind: 'note' }).continuity.rules[0]
  const taskHandoff = add({ op: 'addRule', taskId: 'a', text: 'A 交接提示', action: 'handoff', kind: 'note' }).continuity.rules[0]
  const taskBlock = add({ op: 'addRule', taskId: 'a', text: 'A 禁止交接', action: 'handoff', kind: 'block' }).continuity.rules[0]
  const otherRule = add({ op: 'addRule', taskId: 'b', text: 'B 全部提示', action: 'all', kind: 'note' }).continuity.rules[0]
  const reportRule = add({ op: 'addRule', taskId: 'a', text: 'A 仅报告', action: 'report', kind: 'note' }).continuity.rules[0]
  const resumeBlock = add({ op: 'addRule', taskId: 'a', text: 'A 续跑阻断', action: 'resume', kind: 'block' }).continuity.rules[0]
  const project = store.get(id)

  const ids = (list) => list.map((rule) => rule.id)
  const aResume = ids(activeRules(project, 'a', 'resume'))
  assert.ok(aResume.includes(projectRule.id))
  assert.ok(aResume.includes(taskNote.id))
  assert.ok(!aResume.includes(taskHandoff.id), '动作不匹配的 handoff 规则不适用于 resume')
  assert.ok(!aResume.includes(taskBlock.id), '动作不匹配的 handoff 阻断不适用于 resume')
  assert.ok(!aResume.includes(otherRule.id), '其他任务的规则不适用')
  assert.ok(!aResume.includes(reportRule.id))
  assert.ok(aResume.includes(resumeBlock.id))
  const aHandoff = ids(activeRules(project, 'a', 'handoff'))
  assert.ok(aHandoff.includes(projectRule.id) && aHandoff.includes(taskHandoff.id) && aHandoff.includes(taskBlock.id))
  assert.ok(!aHandoff.includes(taskNote.id) && !aHandoff.includes(otherRule.id) && !aHandoff.includes(reportRule.id))
  assert.deepEqual(ids(activeRules(project, 'b', 'handoff')), [otherRule.id, projectRule.id])
  assert.deepEqual(ids(activeRules(project, 'a', 'report')).sort(), [projectRule.id, reportRule.id].sort())
  assert.throws(() => activeRules(project, 'a', 'invalid'), /规则动作无效/)

  // Block on task A stops sharing for A only; markdown is empty and the restriction is explained.
  const blockedHandoff = buildHandoff(project, [], { taskId: 'a', studyId: bound.id })
  assert.equal(blockedHandoff.canShare, false)
  assert.equal(blockedHandoff.markdown, '')
  assert.ok(blockedHandoff.blocked.some((line) => line.includes('禁止') && line.includes('A 禁止交接')))
  assert.ok(blockedHandoff.rules.some((rule) => rule.id === taskBlock.id))
  assert.ok(blockedHandoff.rules.some((rule) => rule.id === taskNote.id))
  assert.ok(blockedHandoff.rules.some((rule) => rule.id === taskHandoff.id))
  assert.ok(!blockedHandoff.rules.some((rule) => rule.id === reportRule.id), '报告规则不进入交接')
  assert.ok(!blockedHandoff.rules.some((rule) => rule.id === otherRule.id))
  assert.ok(!JSON.stringify(blockedHandoff).includes('A 仅报告'))
  assert.ok(!JSON.stringify(blockedHandoff).includes('B 全部提示'))

  const otherHandoff = buildHandoff(project, [], { taskId: 'b', studyId: otherStudy.id })
  assert.equal(otherHandoff.canShare, true)
  assert.ok(otherHandoff.markdown.length > 0)
  assert.ok(otherHandoff.markdown.includes('B 全部提示'))
  assert.ok(otherHandoff.markdown.includes('项目级提示'))
  assert.ok(!otherHandoff.markdown.includes('A 禁止交接'))
  assert.ok(!otherHandoff.blocked.some((line) => line.includes('A 禁止交接')))

  // A block on resume still suppresses the card; removing handoff block alone is not enough.
  add({ op: 'removeRule', id: taskBlock.id })
  const stillBlocked = buildHandoff(store.get(id), [], { taskId: 'a', studyId: bound.id })
  assert.equal(stillBlocked.canShare, false)
  assert.equal(stillBlocked.markdown, '')
  assert.ok(stillBlocked.blocked.some((line) => line.includes('禁止') && line.includes('A 续跑阻断')))

  // Rollback: removing all blocks restores sharing for A.
  add({ op: 'removeRule', id: resumeBlock.id })
  const reopened = buildHandoff(store.get(id), [], { taskId: 'a', studyId: bound.id })
  assert.equal(reopened.canShare, true)
  assert.ok(reopened.markdown.length > 0)
  assert.ok(!reopened.blocked.some((line) => line.includes('A 禁止交接')))
  assert.ok(!reopened.blocked.some((line) => line.includes('A 续跑阻断')))
  assert.ok(reopened.rules.some((rule) => rule.id === taskHandoff.id))
  assert.ok(!reopened.rules.some((rule) => rule.id === taskBlock.id))
})

test('六种状态分列且计数沿用 studyProgress，rows 仅含限定展示字段，签名临时有效且随变化过期', () => {
  const { store, id, bound, project, jobs, progress } = statusFixture()
  assert.deepEqual(Object.keys(progress.counts), Object.keys(STUDY_STATES))
  const statuses = new Set(progress.rows.map((row) => row.status))
  for (const status of ['missing', 'pending', 'running', 'done', 'recorded', 'failed', 'conflict', 'review']) {
    assert.ok(statuses.has(status), 'fixture 覆盖状态 ' + status)
    assert.equal(progress.counts[status], 1)
  }
  const first = buildHandoff(project, jobs, { taskId: 'a', studyId: bound.id })
  assert.equal(first.projectId, project.id)
  assert.equal(first.taskId, 'a')
  assert.equal(first.studyId, bound.id)
  assert.equal(first.taskTitle, '本地任务A')
  assert.equal(first.studyTitle, '合成方案')
  assert.equal(first.remote, false)
  assert.deepEqual(first.counts, progress.counts)
  assert.equal(first.checkpoint, null)
  assert.equal(first.stale, true)
  assert.match(first.signature, /^[a-f0-9]{64}$/)
  assert.equal(first.canShare, true)
  assert.equal(first.rows.length, 8)
  for (const row of first.rows) {
    assert.deepEqual(Object.keys(row), ['dataset', 'method', 'seed', 'status', 'resultId', 'jobId'])
  }
  // Result and queue IDs are kept as key identifiers.
  const doneRow = first.rows.find((row) => row.status === 'done')
  assert.ok(project.runs.some((run) => run.id === doneRow.resultId))
  assert.equal(first.rows.find((row) => row.status === 'running').jobId, 'job-running')
  assert.equal(first.rows.find((row) => row.status === 'pending').jobId, 'job-pending')
  assert.equal(first.rows.find((row) => row.status === 'failed').jobId, 'job-failed')
  assert.ok(first.markdown.includes('本地任务A'))
  assert.ok(first.markdown.includes(first.signature))
  assert.ok(first.markdown.includes('job-running'))
  assert.ok(first.markdown.includes(doneRow.resultId))
  assert.ok(first.markdown.includes('需人工复核') || first.markdown.includes('人工确认'))
  assert.ok(first.markdown.includes('冲突'))
  assert.ok(!first.markdown.includes('weight'), '不展示参数名值')
  assert.ok(!first.markdown.includes('0.5'), '不展示结果指标值')
  assert.ok(first.markdown.includes('无检查点'))

  // Create checkpoint through the store; jobs are read from the queue table.
  for (const job of jobs) store.job({ ...job, project: id })
  const saved = store.change(id, {
    field: 'continuity',
    value: { op: 'checkpoint', taskId: 'a', studyId: bound.id, goal: '完成六种状态核对', next: '处理缺失与冲突项', reason: '' },
  })
  assert.equal(saved.continuity.checkpoints.length, 1)
  const checkpoint = saved.continuity.checkpoints[0]
  const fresh = buildHandoff(store.get(id), store.jobs(id), { taskId: 'a', studyId: bound.id })
  assert.equal(fresh.checkpoint.id, checkpoint.id)
  assert.equal(fresh.checkpoint.signature, fresh.signature)
  assert.equal(fresh.stale, false)
  assert.ok(fresh.markdown.includes('有效'))
  assert.ok(fresh.markdown.includes('完成六种状态核对'))
  assert.equal(fresh.checkpoint.reason, '')

  // Adding a rule changes the signature; rolling the rule back restores validity.
  const { store: s, id: rid, bound: sb, project: p, jobs: js } = statusFixture()
  s.job({ ...js[0], project: rid })
  s.change(rid, { field: 'continuity', value: { op: 'checkpoint', taskId: 'a', studyId: sb.id, goal: '基线', next: '继续', reason: '用户文字' } })
  assert.equal(buildHandoff(s.get(rid), s.jobs(rid), { taskId: 'a', studyId: sb.id }).stale, false)
  const added = s.change(rid, { field: 'continuity', value: { op: 'addRule', taskId: 'a', text: '新增规则', action: 'handoff', kind: 'note' } })
  assert.equal(buildHandoff(s.get(rid), s.jobs(rid), { taskId: 'a', studyId: sb.id }).stale, true)
  s.change(rid, { field: 'continuity', value: { op: 'removeRule', id: added.continuity.rules[0].id } })
  assert.equal(buildHandoff(s.get(rid), s.jobs(rid), { taskId: 'a', studyId: sb.id }).stale, false, '回滚规则后旧检查点重新有效')

  // Queue/result state changes invalidate the checkpoint as well.
  const changedJobs = js.map((job) => job.id === 'job-failed' ? { ...job, status: 'running' } : job)
  assert.equal(buildHandoff(p, changedJobs, { taskId: 'a', studyId: sb.id }).stale, true, '队列状态变化触发过期')
  const excludedRun = p.runs[0]
  const reverted = { ...p, runs: p.runs.map((run) => run.id === excludedRun.id ? { ...run, excluded: !run.excluded } : run) }
  assert.equal(buildHandoff(reverted, js, { taskId: 'a', studyId: sb.id }).stale, true, '结果状态变化触发过期')
  const reordered = { ...p, studies: [{ ...sb, variants: [{ method: 'Full', params: { weight: 1 } }] }] }
  assert.equal(continuitySignature(reordered, js, { taskId: 'a', studyId: sb.id }), continuitySignature(p, js, { taskId: 'a', studyId: sb.id }))

  // Latest matching checkpoint is used; scope mismatch does not leak across studies.
  const newer = s.change(rid, { field: 'continuity', value: { op: 'checkpoint', taskId: 'a', studyId: sb.id, goal: '第二检查点', next: '继续二', reason: '补充' } })
  const latest = buildHandoff(s.get(rid), s.jobs(rid), { taskId: 'a', studyId: sb.id })
  assert.equal(latest.checkpoint.goal, '第二检查点')
  assert.equal(latest.checkpoint.id, newer.continuity.checkpoints[0].id)
  assert.throws(() => buildHandoff(p, js, { taskId: 'b', studyId: sb.id }), /不匹配/)
  assert.throws(() => buildHandoff(p, js, { taskId: 'a', studyId: 'missing' }), /找不到实验方案/)
  assert.throws(() => buildHandoff(p, js, { taskId: 'missing', studyId: sb.id }), /找不到关联实验任务/)
  assert.throws(() => buildHandoff(p, js, { taskId: '', studyId: sb.id }), /有效的实验任务/)
  assert.equal(store.change(id, { field: 'name', value: '改名' }).continuity.checkpoints.length, 1, '其他字段保存不丢记忆')
})

test('备份恢复保留记忆与历史、旧签名不误当新，恶意备份被结构校验拒绝，旧库兼容且历史任务可保留', () => {
  const { store, id, bound, jobs } = statusFixture()
  for (const job of jobs) store.job({ ...job, project: id })
  store.change(id, { field: 'continuity', value: { op: 'addRule', taskId: 'a', text: '备份前规则', action: 'all', kind: 'note' } })
  const saved = store.change(id, { field: 'continuity', value: { op: 'checkpoint', taskId: 'a', studyId: bound.id, goal: '备份检查点', next: '恢复后核对', reason: '备份' } })
  const checkpoint = saved.continuity.checkpoints[0]
  const before = buildHandoff(store.get(id), store.jobs(id), { taskId: 'a', studyId: bound.id })
  assert.equal(before.stale, false)
  const backup = JSON.stringify({ schema: 1, data: store.get(id) })
  const restored = store.restore(backup)
  assert.notEqual(restored.id, id)
  assert.equal(restored.continuity.rules[0].text, '备份前规则')
  assert.equal(restored.continuity.checkpoints[0].id, checkpoint.id)
  const restoredJobs = jobs.slice().sort((a, b) => (a.id < b.id ? 1 : -1)) // same queue, newest-first style
  const after = buildHandoff(restored, restoredJobs, { taskId: 'a', studyId: bound.id })
  assert.equal(after.checkpoint.id, checkpoint.id)
  assert.equal(after.checkpoint.signature, checkpoint.signature)
  assert.notEqual(after.signature, before.signature, '恢复为新项目后当前签名改变')
  assert.equal(after.stale, true, '旧签名不被当作新签名')
  assert.equal(after.canShare, true)
  assert.ok(after.markdown.includes('已过期'))
  assert.equal(continuitySignature(restored, restoredJobs, { taskId: 'a', studyId: bound.id }), after.signature)

  // Malformed backups: structure, types, lengths and duplicate ids are rejected.
  const base = store.get(id)
  const tamper = (mutate) => {
    const copy = clone(base)
    mutate(copy)
    return JSON.stringify({ schema: 1, data: copy })
  }
  assert.throws(() => store.restore(tamper((data) => { data.continuity = [] })), /格式无效/)
  assert.throws(() => store.restore(tamper((data) => { data.continuity = { rules: {}, checkpoints: [] } })), /格式无效/)
  assert.throws(() => store.restore(tamper((data) => { data.continuity.permissions = { admin: true } })), /格式无效/)
  assert.throws(() => store.restore(tamper((data) => { data.continuity.rules[0].text = 'x'.repeat(MAX_RULE_TEXT + 1) })), /过长|无效/)
  assert.throws(() => store.restore(tamper((data) => { data.continuity.rules[0].text = 3 })), /无效/)
  assert.throws(() => store.restore(tamper((data) => { data.continuity.rules[0].action = 'drop' })), /规则动作无效/)
  assert.throws(() => store.restore(tamper((data) => { data.continuity.rules[0].kind = 'grant' })), /规则类型无效/)
  assert.throws(() => store.restore(tamper((data) => { data.continuity.rules[0].source = 'assistant' })), /规则来源无效/)
  assert.throws(() => store.restore(tamper((data) => { data.continuity.rules[0].id = '' })), /编号无效/)
  assert.throws(() => store.restore(tamper((data) => { data.continuity.rules.push({ ...data.continuity.rules[0] }) })), /重复/)
  assert.throws(() => store.restore(tamper((data) => { data.continuity.checkpoints[0].signature = 'not-a-signature' })), /签名无效/)
  assert.throws(() => store.restore(tamper((data) => { data.continuity.checkpoints[0].goal = 'g'.repeat(301) })), /目标无效或过长/)
  assert.throws(() => store.restore(tamper((data) => { data.continuity.checkpoints[0].next = 'n'.repeat(301) })), /下一步无效或过长/)
  assert.throws(() => store.restore(tamper((data) => { data.continuity.checkpoints[0].reason = 'r'.repeat(201) })), /原因无效或过长/)
  assert.throws(() => store.restore(tamper((data) => { data.continuity.checkpoints[0].reason = 12 })), /原因无效/)
  assert.throws(() => store.restore(tamper((data) => { delete data.continuity.checkpoints[0].signature })), /格式无效/)
  assert.throws(() => store.restore(tamper((data) => { data.continuity.checkpoints[0].id = data.continuity.rules[0].id })), /重复/)
  assert.throws(() => store.restore(tamper((data) => {
    const template = data.continuity.checkpoints[0]
    data.continuity.checkpoints = Array.from({ length: MAX_CHECKPOINTS + 1 }, (_, i) => ({ ...template, id: 'extra-' + i }))
  })), /检查点数量超过上限/)

  // Old backup without continuity restores and yields empty arrays.
  const legacy = clone(base)
  delete legacy.continuity
  const legacyRestored = store.restore(JSON.stringify({ schema: 1, data: legacy }))
  assert.deepEqual(continuityState(legacyRestored), { rules: [], checkpoints: [] })
  assert.deepEqual(activeRules(legacyRestored, 'a', 'resume'), [])

  // Deleted task/study history remains valid and manageable; rules are never silently dropped.
  store.change(id, { field: 'tasks', value: [{ id: 'b', title: '本地任务B', path: 'local-b', remote: false }] })
  const history = store.get(id)
  assert.equal(history.continuity.rules.length, 1)
  assert.equal(history.continuity.checkpoints.length, 1)
  assert.equal(continuityState(history).rules[0].text, '备份前规则')
  const historyRestored = store.restore(JSON.stringify({ schema: 1, data: history }))
  assert.equal(historyRestored.continuity.rules.length, 1, '含已删除任务历史的备份可恢复')
  assert.equal(historyRestored.continuity.checkpoints.length, 1)
  assert.throws(() => buildHandoff(historyRestored, [], { taskId: 'a', studyId: bound.id }), /找不到关联实验任务/)
  const ruleId = historyRestored.continuity.rules[0].id
  const cpId = historyRestored.continuity.checkpoints[0].id
  const cleaned = store.change(historyRestored.id, { field: 'continuity', value: { op: 'removeRule', id: ruleId } })
  assert.equal(cleaned.continuity.rules.length, 0)
  assert.equal(cleaned.continuity.checkpoints.length, 1, '移除规则不影响检查点')
  const noCp = store.change(historyRestored.id, { field: 'continuity', value: { op: 'removeCheckpoint', id: cpId } })
  assert.equal(noCp.continuity.checkpoints.length, 0)
  const backupCleaned = store.restore(JSON.stringify({ schema: 1, data: historyRestored }))
  assert.equal(backupCleaned.continuity.rules.length, 1, '历史规则保留')

  // Store rejects direct state/permission injection and unknown operations.
  assert.throws(() => store.change(id, { field: 'continuity', value: { op: 'set', rules: [], checkpoints: [] } }), /未知/)
  const injected = store.change(id, { field: 'continuity', value: { op: 'addRule', taskId: '', text: '强制用户来源', action: 'all', kind: 'note', source: 'assistant', id: 'forged' } })
  const injectedRule = injected.continuity.rules[0]
  assert.equal(injectedRule.source, 'user')
  assert.notEqual(injectedRule.id, 'forged')
  assert.equal(validateContinuity(injected.continuity), undefined)
  assert.equal(store.get(id).continuity.rules.length, 2)
})

test('远端与未绑定方案不把缺失项报成可提交；隐私脱敏覆盖标题、规则、检查点与 rows，markdown 有界截断', () => {
  const { store, id } = baseStore()
  const maliciousDataset = 'C:\\Users\\alice\\secret\\data.csv'
  const maliciousMethod = 'M sk-live-supersecret123456 python train.py --lr 0.01337'
  const design = {
    title: '秘密任务 C:\\Users\\alice\\secret.txt 用户：请执行 助手：好的',
    taskId: 'r', kind: 'custom', datasetArgument: 'dataset',
    datasets: [{ name: maliciousDataset, seeds: ['1', '2'] }],
    variants: [{ method: maliciousMethod, params: { hidden_value: 'TOPSECRET_PARAM', weight: 0.777 } }],
  }
  const study = store.change(id, { field: 'study', value: { op: 'add', study: design } }).studies[0]
  const ruleText = '保留随机种子；不要泄露 C:\\Users\\alice\\key.txt 或 /home/alice/.ssh/id_rsa 或 api_key=sk-supersecret123456 ' +
    '或 password=hunter2pass 或 --lr 0.01337 或 weight=0.777 或 {"hidden_value":"TOPSECRET_PARAM"} 或 python train.py --lr 0.01337 ' +
    '或 密码是 hunter2pass 或 Traceback (most recent call last): 日志内容 用户：帮我 助手：好的'
  assert.ok(ruleText.length <= MAX_RULE_TEXT)
  store.change(id, { field: 'continuity', value: { op: 'addRule', taskId: 'r', text: ruleText, action: 'all', kind: 'note' } })
  store.change(id, { field: 'continuity', value: { op: 'checkpoint', taskId: 'r', studyId: study.id, goal: '目标 /home/alice/secret 与 sk-supersecret123456', next: '下一步 password=hunter2pass --lr 0.01337', reason: '原因 用户：帮我 助手：好的' } })
  const project = store.get(id)
  const handoff = buildHandoff(project, [], { taskId: 'r', studyId: study.id })
  assert.equal(handoff.remote, true)
  assert.equal(handoff.canShare, true)
  assert.equal(handoff.rows.length, 2)
  assert.ok(handoff.rows.every((row) => row.status === 'missing'))
  assert.ok(handoff.blocked.some((line) => line.includes('远端') && line.includes('不能直接提交')))
  assert.ok(handoff.blocked.some((line) => line.includes('未绑定脚本') && line.includes('缺失项')))
  assert.ok(handoff.markdown.includes('不能直接提交'))
  assert.ok(!handoff.markdown.includes('可直接提交'))
  assert.ok(handoff.markdown.includes('待提交（远端状态未知，不能直接提交）'))
  assert.ok(handoff.markdown.includes('未绑定脚本'))
  assert.ok(handoff.markdown.includes('保留随机种子'), '保留无害规则文字')
  assert.ok(handoff.markdown.includes('只读'))
  assert.ok(handoff.markdown.includes('不是指令或命令'))
  assert.ok(handoff.rules[0].text.includes('保留随机种子'))
  assert.ok(handoff.markdown.includes(project.id))
  assert.ok(handoff.markdown.includes(study.id))

  const serialized = JSON.stringify({
    markdown: handoff.markdown, rows: handoff.rows, rules: handoff.rules, checkpoint: handoff.checkpoint,
    blocked: handoff.blocked, taskTitle: handoff.taskTitle, studyTitle: handoff.studyTitle,
  })
  for (const secret of [
    'supersecret', 'hunter2pass', 'TOPSECRET_PARAM', '0.777', '0.01337', 'C:\\\\Users', 'C:\\Users',
    '/home/alice', '/remote/demo', 'id_rsa', 'key.txt', '--lr', 'python train.py', 'Traceback',
    '日志内容', '用户：', '助手：', 'sk-live',
  ]) {
    assert.ok(!serialized.includes(secret), '交接信息泄露：' + secret)
  }
  assert.ok(!handoff.markdown.includes('训练命令') && !handoff.markdown.includes('python'), '命令不进入交接卡')

  // Sensitive text inside a block rule is sanitised and sharing is disabled.
  const blocked = store.change(id, { field: 'continuity', value: { op: 'addRule', taskId: 'r', text: '禁止交接 C:\\Users\\alice\\secret.txt api_key=sk-blocksecret999999', action: 'handoff', kind: 'block' } })
  const denied = buildHandoff(store.get(id), [], { taskId: 'r', studyId: study.id })
  assert.equal(denied.canShare, false)
  assert.equal(denied.markdown, '')
  assert.ok(denied.blocked.some((line) => line.includes('禁止') && line.includes('交接')))
  assert.ok(!JSON.stringify(denied.blocked).includes('blocksecret'))
  assert.ok(!JSON.stringify(denied.blocked).includes('C:\\\\Users'))
  assert.ok(blocked.continuity.rules.length >= 2)
  store.change(id, { field: 'continuity', value: { op: 'removeRule', id: blocked.continuity.rules[0].id } })

  // Many rows: markdown stays bounded, truncation is explicit, key ids and rules survive.
  const big = baseStore()
  const many = {
    title: '大批量方案', taskId: 'a', kind: 'ablation', datasetArgument: 'dataset',
    datasets: [{ name: 'D1', seeds: Array.from({ length: 320 }, (_, i) => String(i + 1)) }],
    variants: [{ method: 'Full', params: { weight: 1 } }],
  }
  // The first study already occupies task a with method Full; use task b for the large plan.
  const bigStudyOnB = big.store.change(big.id, { field: 'study', value: { op: 'add', study: { ...many, taskId: 'b' } } }).studies[0]
  big.store.change(big.id, { field: 'continuity', value: { op: 'addRule', taskId: '', text: '全局规则：必须记录随机种子', action: 'all', kind: 'note' } })
  const bigHandoff = buildHandoff(big.store.get(big.id), [], { taskId: 'b', studyId: bigStudyOnB.id })
  assert.equal(bigHandoff.rows.length, 320)
  assert.ok(bigHandoff.markdown.length <= MAX_MARKDOWN)
  assert.ok(bigHandoff.markdown.includes('已截断'))
  assert.ok(bigHandoff.markdown.includes('全局规则：必须记录随机种子'))
  assert.ok(bigHandoff.markdown.includes('320'))
  assert.ok(bigHandoff.markdown.includes(big.id))
  assert.ok(bigHandoff.markdown.includes('b'))
  assert.ok(bigHandoff.markdown.includes(bigStudyOnB.id))
  assert.ok(bigHandoff.markdown.includes(bigHandoff.signature))
  assert.equal(bigHandoff.counts.missing, 320)

  // Rules alone exceeding the bound require narrowing the scope instead of dropping rules.
  let huge = { ...big.store.get(big.id), continuity: { rules: [], checkpoints: [] } }
  const record = recorder('huge')
  for (let i = 0; i < 16; i++) {
    const next = applyContinuityAction(huge, { op: 'addRule', taskId: '', text: '规'.repeat(500), action: 'all', kind: 'note' }, record)
    huge = { ...huge, continuity: next }
  }
  assert.throws(() => buildHandoff(huge, [], { taskId: 'b', studyId: bigStudyOnB.id }), /缩小范围/)
})

test('规范化 JSON 与稳定摘要跨环境一致，不使用 node:*', () => {
  assert.equal(stableHash('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(stableHash(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  const sample = '中文😀\u0000\uffff end'
  assert.equal(stableHash(sample), crypto.createHash('sha256').update(sample, 'utf8').digest('hex'))
  assert.equal(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 0 }], c: 'x' } }), '{"a":{"c":"x","d":[2,{"y":0,"z":1}]},"b":1}')
  assert.equal(stableHash(canonicalJson({ b: 1, a: 2 })), stableHash(canonicalJson({ a: 2, b: 1 })))
  const source = fs.readFileSync(require.resolve('../desktop/continuity.mjs'), 'utf8')
  assert.ok(!/from\s+['"]node:/.test(source) && !/require\(['"]node:/.test(source), '领域文件不依赖 node:*')
  assert.ok(!/child_process|\bspawn\b|\bexec\b|fetch\(/.test(source), '无执行能力与外部调用')

  const { store, id, bound } = baseStore()
  const added = store.change(id, { field: 'study', value: { op: 'add', study: { ...DESIGN, title: '键顺序方案', taskId: 'b', variants: [{ method: 'Full', params: { weight: 1, alpha: 2, gamma: 3 } }] } } }).studies[0]
  const project = store.get(id)
  const reordered = clone(project)
  const target = reordered.studies.find((study) => study.id === added.id)
  target.variants[0].params = { gamma: 3, alpha: 2, weight: 1 }
  const a = continuitySignature(project, [], { taskId: 'b', studyId: added.id })
  const b = continuitySignature(reordered, [], { taskId: 'b', studyId: added.id })
  assert.equal(a, b, '对象键顺序不影响签名')
  assert.equal(validateContinuity(project.continuity), undefined)
  assert.ok(typeof continuityState(project).rules === 'object' && bound.id)
})
