const test = require('node:test')
const assert = require('node:assert/strict')
const { Store } = require('../desktop/store.cjs')
const { researchEvidence, mentorState, mentorInstruction, reviewIsStale } = require('../desktop/mentor.mjs')
const tools = require('../desktop/agent/tools.cjs')

function fixture() {
  const store = new Store(':memory:')
  const project = store.create('合成实验')
  const id = project.id
  store.change(id, { field: 'tasks', value: [
    { id: 'A', title: '任务 A', path: 'test-a', remote: false },
    { id: 'B', title: '任务 B', path: 'test-b', remote: false },
  ] })
  const run = (taskId, method, seed, metrics, params = {}) => ({ taskId, dataset: 'Demo', method, seed, metrics, params })
  store.change(id, { field: 'append', value: [
    run('A', 'Full', '1', { ACC: 0.8, NMI: 0.6 }, { lr: 0.1, gamma: 2 }),
    run('A', 'Full', '2', { ACC: 0.9, NMI: 0.7 }, { gamma: 2, lr: 0.1 }),
    run('A', 'Drop', '1', { ACC: 0.7 }),
    run('B', 'Full', '1', { ACC: 0.2 }),
    run('B', 'Full', '2', { ACC: 0.2 }),
  ] })
  return { store, id, run }
}

test('证据检查区分任务与数据集、报告缺失指标和种子，忽略参数键顺序', () => {
  const { store, id } = fixture()
  const all = researchEvidence(store.get(id))
  assert.equal(all.groups.length, 2)
  assert.equal(all.runIds.length, 5)
  const a = researchEvidence(store.get(id), { taskId: 'A' })
  assert.equal(a.runIds.length, 3)
  assert.ok(a.issues.some((issue) => issue.code === 'single-run'))
  assert.ok(a.issues.some((issue) => issue.code === 'unmatched'))
  assert.ok(a.issues.some((issue) => issue.code === 'metric-gap'))
  assert.ok(!a.issues.some((issue) => issue.code === 'configuration'))
  assert.equal(researchEvidence(store.get(id), { taskId: 'B' }).issues.length, 0)
  store.db.close()
})

test('科研记录按项目保留，复核快照可追溯，备份恢复兼容旧项目', () => {
  const { store, id, run } = fixture()
  assert.equal(mentorState(store.get(id)).mode, 'off')
  store.change(id, { field: 'mentor', value: { op: 'mode', mode: 'guide' } })
  store.change(id, { field: 'mentor', value: { op: 'add', kind: 'decision', owner: 'researcher',
    title: '固定种子', text: '保证配对条件一致', taskId: 'A' } })
  const withReview = store.change(id, { field: 'mentor', value: { op: 'add', kind: 'review', taskId: 'A' } })
  const entry = withReview.mentor.entries[0]
  assert.equal(entry.runIds.length, 3)
  assert.equal(reviewIsStale(entry, researchEvidence(withReview, { taskId: 'A' })), false)
  store.change(id, { field: 'append', value: [run('A', 'Drop', '2', { ACC: 0.75 })] })
  assert.equal(reviewIsStale(entry, researchEvidence(store.get(id), { taskId: 'A' })), true)
  const restored = store.restore(JSON.stringify({ schema: 1, data: store.get(id) }))
  assert.equal(restored.mentor.entries.length, 2)
  assert.equal(restored.mentor.entries[0].taskId, 'A')
  assert.equal(mentorState(store.create('旧项目')).entries.length, 0)
  assert.match(mentorInstruction(restored, 'A'), /固定种子/)
  assert.doesNotMatch(mentorInstruction(restored, 'B'), /固定种子/)
  assert.throws(() => store.change(id, { field: 'mentor', value: { op: 'add', kind: 'principle',
    owner: 'assistant', title: '无效', text: '无效', taskId: 'missing' } }), /找不到关联实验任务/)
  store.db.close()
})

test('论文关联异常和有效运行变化被复核发现', () => {
  const { store, id, run } = fixture()
  const p = store.get(id)
  const linked = p.runs.filter((r) => r.taskId === 'A' && Number.isFinite(r.metrics.ACC)).map((r) => r.id)
  store.change(id, { field: 'manuscript', value: '合成结论。' })
  store.change(id, { field: 'claims', value: [{ id: 'claim', quote: '合成结论。', dataset: 'Demo',
    metric: 'ACC', taskId: 'A', minimize: false, runIds: linked }] })
  assert.ok(!researchEvidence(store.get(id), { taskId: 'A' }).issues.some((x) => x.code.startsWith('claim')))
  store.change(id, { field: 'manuscript', value: '已改写。' })
  store.change(id, { field: 'append', value: [run('A', 'Drop', '2', { ACC: 0.75 })] })
  const codes = researchEvidence(store.get(id), { taskId: 'A' }).issues.map((x) => x.code)
  assert.ok(codes.includes('claim-text'))
  assert.ok(codes.includes('claim-source'))
  store.db.close()
})

test('Agent 科研建议需要确认，任务范围固定，禁用导师时不读取私人笔记', async () => {
  const { store, id } = fixture()
  const context = { store, projectId: id, mode: 'agent', taskId: 'A' }
  const args = { kind: 'decision', title: '补齐种子', text: '补两个共同种子，再查看均值和波动' }
  assert.ok(!tools.schemas('agent', { mentorNotes: false }).some((tool) => tool.function.name === 'mentor_notes'))
  await assert.rejects(() => tools.execute('save_mentor_entry', args, { ...context, mode: 'ask' }), /不能执行写入/)
  await assert.rejects(() => tools.execute('mentor_notes', {}, { ...context, mentorNotes: false }), /明确请求/)
  const pending = await tools.execute('save_mentor_entry', args, context)
  assert.equal(pending.args.taskId, 'A')
  assert.match(pending.preview, /补两个共同种子/)
  assert.equal(mentorState(store.get(id)).entries.length, 0)
  await tools.execute('save_mentor_entry', pending.args, { ...context, confirmed: true, taskId: 'B', guard: pending.guard })
  const entry = store.get(id).mentor.entries[0]
  assert.equal(entry.taskId, 'A')
  assert.equal(entry.owner, 'assistant')
  const notes = await tools.execute('mentor_notes', {}, { ...context, taskId: 'B' })
  assert.deepEqual(notes.result, [])
  store.db.close()
})

test('报告确认绑定任务和数据版本，数据变化时请求重新确认', async () => {
  const { store, id, run } = fixture()
  const context = { store, projectId: id, mode: 'agent', taskId: 'A' }
  const pending = await tools.execute('save_report', {}, context)
  assert.equal(pending.args.taskId, 'A')
  assert.equal(pending.args.dataset, 'Demo')
  store.change(id, { field: 'append', value: [run('A', 'Drop', '2', { ACC: 0.9 })] })
  await assert.rejects(() => tools.execute('save_report', pending.args,
    { ...context, taskId: 'B', confirmed: true, guard: pending.guard }), /重新提出/)
  await assert.rejects(() => tools.execute('compare_methods', { taskId: 'A', dataset: '不存在' },
    { ...context, mode: 'ask' }), /找不到数据集/)
  store.db.close()
})
