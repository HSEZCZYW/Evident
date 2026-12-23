const test = require('node:test')
const assert = require('node:assert/strict')
const { Store } = require('../desktop/store.cjs')
const { normalizeStudy, expandStudy, studyProgress, studyBatch, studyManifest } = require('../desktop/study.mjs')
const tools = require('../desktop/agent/tools.cjs')
const VERSION = 'a'.repeat(64)

const design = {
  title: '合成消融', taskId: 'a', kind: 'ablation', datasetArgument: 'dataset',
  datasets: [{ name: 'D1', seeds: ['1', '01', '2'] }, { name: 'D2', seeds: ['2'] }],
  variants: [{ method: 'Full', params: { weight: 1 } }, { method: 'Drop', params: { weight: 0 } }],
}

function fixture() {
  const store = new Store(':memory:')
  const id = store.create('方案测试').id
  store.change(id, { field: 'tasks', value: [
    { id: 'a', title: '本地 A', path: 'local-a', remote: false },
    { id: 'b', title: '本地 B', path: 'local-b', remote: false },
    { id: 'r', title: '远端', path: '/tmp/demo', remote: true },
  ] })
  const saved = store.change(id, { field: 'study', value: { op: 'add', study: design } }).studies[0]
  const bound = store.change(id, { field: 'study', value: { op: 'bind', id: saved.id, script: 'test.py', version: VERSION } }).studies[0]
  return { store, id, bound }
}

test('运行清单按数据集独立种子展开，重复种子去重，禁止覆盖数据集和同名变体', () => {
  const plan = normalizeStudy(design)
  const rows = expandStudy(plan)
  assert.equal(rows.length, 6)
  assert.equal(rows[0].params.dataset, 'D1')
  assert.equal(rows.at(-1).params.dataset, 'D2')
  assert.equal(rows.at(-1).params.weight, 0)
  assert.throws(() => normalizeStudy({ ...design, datasetArgument: '' }), /多数据集/)
  assert.throws(() => normalizeStudy({ ...design, variants: [design.variants[0], design.variants[0]] }), /唯一方法名/)
  assert.throws(() => normalizeStudy({ ...design, variants: [{ method: 'Full', params: { dataset: 'wrong' } }] }), /不可覆盖/)
  assert.throws(() => normalizeStudy({ ...design, variants: [{ method: 'Full', params: { password: 'demo' } }] }), /不可保存账号凭据/)
})

test('方案保护任务内同名配置，跨任务独立，绑定版本不可静默修改且备份保留', () => {
  const { store, id, bound } = fixture()
  const different = { ...design, variants: [{ method: 'Full', params: { weight: 2 } }] }
  assert.throws(() => store.change(id, { field: 'study', value: { op: 'add', study: different } }), /同名不同配置/)
  assert.doesNotThrow(() => store.change(id, { field: 'study', value: { op: 'add', study: { ...different, taskId: 'b' } } }))
  assert.throws(() => store.change(id, { field: 'study', value: { op: 'bind', id: bound.id, script: 'test.py', version: 'b'.repeat(64) } }), /另一版脚本/)
  const restored = store.restore(JSON.stringify({ schema: 1, data: store.get(id) }))
  assert.equal(restored.studies.length, 2)
  assert.equal(restored.studies.find((study) => study.id === bound.id).binding.version, VERSION)
  assert.equal(studyManifest(bound).runs.length, 6)
  const remote = store.change(id, { field: 'study', value: { op: 'add', study: { ...design, taskId: 'r' } } }).studies[0]
  assert.throws(() => store.change(id, { field: 'study', value: { op: 'bind', id: remote.id, script: 'test.py', version: VERSION } }), /本地实验任务/)
  store.db.close()
})

test('进度区分已验证、旧版、失败、在途、冲突与缺失，队列只提交允许的项', () => {
  const { store, id, bound } = fixture()
  const rows = expandStudy(bound)
  const [a, b, c, d, e, f] = rows
  const run = (row, patch = {}) => ({ ...row, metrics: { ACC: 0.8 }, version: VERSION, ...patch })
  store.change(id, { field: 'append', value: [
    run(a, { params: { dataset: a.dataset, weight: '1' } }),
    run(b, { version: 'other' }),
    run(c, { params: { ...c.params, weight: 9 } }),
    run(f, { taskId: 'b' }),
  ] })
  const jobs = [
    { ...d, id: 'running', version: VERSION, status: 'running' },
    { ...e, id: 'failed', version: VERSION, status: 'failed' },
  ]
  const project = store.get(id)
  const progress = studyProgress(bound, project, jobs)
  assert.deepEqual(progress.rows.map((row) => row.status), ['done', 'recorded', 'conflict', 'running', 'failed', 'missing'])
  assert.deepEqual(studyBatch(bound, project, jobs).map((row) => row.seed), [f.seed])
  assert.equal(studyBatch(bound, project, jobs, true).length, 2)
  assert.equal(studyBatch(bound, project, jobs)[0].expectedVersion, VERSION)
  store.change(id, { field: 'exclude', value: project.runs[0].id })
  assert.equal(studyProgress(bound, store.get(id), jobs).rows[0].status, 'review')
  store.db.close()
})

test('Agent 只能在确认后的原任务保存完整实验方案，列表回报计划进度', async () => {
  const { store, id } = fixture()
  const context = { store, projectId: id, mode: 'agent', taskId: 'a' }
  const input = { ...design, title: '新方案', taskId: 'b' }
  await assert.rejects(() => tools.execute('save_study', input, { ...context, mode: 'plan' }), /不能执行写入/)
  const pending = await tools.execute('save_study', input, context)
  assert.equal(pending.args.taskId, 'b')
  assert.match(pending.preview, /6 次运行/)
  assert.equal(store.get(id).studies.length, 1)
  const outcome = await tools.execute('save_study', pending.args, { ...context, confirmed: true, guard: pending.guard })
  assert.equal(outcome.result.taskId, 'b')
  const list = await tools.execute('list_studies', { taskId: 'b' }, context)
  assert.equal(list.result.studies[0].counts.missing, 6)
  store.db.close()
})
