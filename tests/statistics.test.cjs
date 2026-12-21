const test = require('node:test')
const assert = require('node:assert/strict')
const {
  parseRuns,
  exportRuns,
  summarize,
  scopedRuns,
  tableRunIds,
  prepareImport,
  taskStatus,
} = require('../desktop/domain.mjs')
const { compareSeeds, ablation, analysisReport } = require('../desktop/comparison.mjs')

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`)

const run = (over = {}) => ({
  id: 'r1',
  taskId: 't1',
  dataset: 'Cora',
  method: 'Base',
  seed: '1',
  metrics: { ACC: 0.9 },
  params: {},
  source: 'base.csv',
  ...over,
})

test('同种子配对反例：基线 0.9/0.5、变体 0.8/0.4，均差 -0.1 且两负', () => {
  const baseline = [
    run({ id: 'b1', method: 'Baseline', seed: '1', metrics: { ACC: 0.9 }, sourcePath: 'logs/base.csv', sourceHash: 'h1' }),
    run({ id: 'b2', method: 'Baseline', seed: '2', metrics: { ACC: 0.5 }, sourcePath: 'logs/base.csv', sourceHash: 'h1' }),
  ]
  const variant = [
    run({ id: 'v1', method: 'Variant', seed: '1', metrics: { ACC: 0.8 }, sourcePath: 'logs/var.csv', sourceHash: 'h2' }),
    run({ id: 'v2', method: 'Variant', seed: '2', metrics: { ACC: 0.4 }, sourcePath: 'logs/var.csv', sourceHash: 'h2' }),
  ]
  const higher = compareSeeds(variant, baseline, 'ACC', false)
  assert.equal(higher.count, 2)
  assert.equal(higher.wins, 0)
  assert.equal(higher.losses, 2)
  assert.equal(higher.ties, 0)
  close(higher.difference, -0.1)
  assert.equal(higher.p, 0.5)
  const lower = compareSeeds(variant, baseline, 'ACC', true)
  assert.equal(lower.wins, 2)
  assert.equal(lower.losses, 0)
  close(lower.difference, -0.1)

  const table = summarize([...baseline, ...variant], 'Cora')
  const rows = ablation(table, 'ACC', 'Baseline', false)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].baseline, 'Baseline')
  close(rows[0].delta, -0.1)
  close(rows[0].difference, -0.1)
  assert.equal(rows[0].count, 2)
  assert.equal(rows[0].losses, 2)

  const reverse = ablation(table, 'ACC', 'Variant', false)
  assert.equal(reverse[0].baseline, 'Variant')
  assert.equal(reverse[0].method, 'Baseline')
  close(reverse[0].delta, 0.1)
  close(reverse[0].difference, 0.1)
  assert.equal(reverse[0].wins, 2)

  const report = analysisReport({
    table,
    directions: {},
    task: { id: 't1', title: '示例任务' },
    ablationRows: reverse,
  })
  assert.match(report, /当前任务/)
  assert.match(report, /基线：Variant/)
  assert.match(report, /全记录均值差/)
  assert.match(report, /配对平均差/)
  assert.match(report, /↑ 越高越好/)
  assert.match(report, /t1 · logs\/base\.csv · h1/)
  assert.match(report, /t1 · logs\/var\.csv · h2/)
})

test('两个任务各一个相同种子时，全项目配对为两负且差值 -0.10', () => {
  const baseline = [
    run({ id: 'a-base', taskId: 'A', method: 'Baseline', seed: '1', metrics: { ACC: 0.9 } }),
    run({ id: 'b-base', taskId: 'B', method: 'Baseline', seed: '1', metrics: { ACC: 0.5 } }),
  ]
  const variant = [
    run({ id: 'a-var', taskId: 'A', method: 'Variant', seed: '1', metrics: { ACC: 0.8 } }),
    run({ id: 'b-var', taskId: 'B', method: 'Variant', seed: '1', metrics: { ACC: 0.4 } }),
  ]
  const paired = compareSeeds(variant, baseline, 'ACC', false)
  assert.equal(paired.count, 2)
  assert.equal(paired.losses, 2)
  assert.equal(paired.wins, 0)
  close(paired.difference, -0.1)
  const crossed = compareSeeds(
    [run({ id: 'a-only', taskId: 'A', method: 'Variant', seed: '1', metrics: { ACC: 0.8 } })],
    [run({ id: 'b-only', taskId: 'B', method: 'Baseline', seed: '2', metrics: { ACC: 0.5 } })],
    'ACC',
    false,
  )
  assert.equal(crossed.count, 0)
})

test('带 BOM 的 CSV 可以导入', () => {
  const rows = parseRuns('\uFEFFdataset,method,seed,ACC\nCora,Full,1,0.91\n', 'bom.csv')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].metrics.ACC, 0.91)
})

test('compareSeeds 只按任务、数据集、字符串种子一一配对，旧记录单独成组', () => {
  const base = run({ id: 'b', taskId: 't1', dataset: 'Cora', seed: '1', metrics: { ACC: 0.5 } })
  assert.equal(compareSeeds([run({ id: 'a', taskId: 't2', seed: '1', metrics: { ACC: 0.8 } })], [base], 'ACC', false).count, 0)
  assert.equal(compareSeeds([run({ id: 'a', dataset: 'PubMed', seed: '1', metrics: { ACC: 0.8 } })], [base], 'ACC', false).count, 0)
  assert.equal(compareSeeds([run({ id: 'a', seed: '2', metrics: { ACC: 0.8 } })], [base], 'ACC', false).count, 0)
  assert.equal(compareSeeds([run({ id: 'a', seed: 1, metrics: { ACC: 0.8 } })], [base], 'ACC', false).count, 1)

  const legacyA = run({ id: 'la', taskId: undefined, seed: '1', metrics: { ACC: 0.8 } })
  const legacyB = run({ id: 'lb', taskId: undefined, seed: '1', metrics: { ACC: 0.5 } })
  assert.equal(compareSeeds([legacyA], [base], 'ACC', false).count, 0)
  assert.equal(compareSeeds([base], [legacyB], 'ACC', false).count, 0)
  assert.equal(compareSeeds([legacyA], [legacyB], 'ACC', false).count, 1)

  const duplicated = compareSeeds(
    [run({ id: 'a1', seed: '1', metrics: { ACC: 0.8 } }), run({ id: 'a2', seed: '1', metrics: { ACC: 0.7 } })],
    [base],
    'ACC',
    false,
  )
  assert.equal(duplicated.count, 1)
  close(duplicated.difference, 0.3)
})

test('旧数据任务范围与总览描述性统计明确分开', () => {
  const runs = [
    run({ id: 't1r', taskId: 't1', method: 'M', metrics: { ACC: 0.9 } }),
    run({ id: 't2r', taskId: 't2', method: 'M', metrics: { ACC: 0.7 } }),
    run({ id: 'oldr', taskId: undefined, method: 'M', metrics: { ACC: 0.5 } }),
  ]
  assert.equal(scopedRuns(runs, 't1').length, 1)
  assert.equal(scopedRuns(runs, 't1')[0].id, 't1r')
  assert.equal(scopedRuns(runs, '').length, 3)
  const overview = summarize(runs, 'Cora')
  assert.equal(overview.rows[0].cells.ACC.n, 3)
  close(overview.rows[0].cells.ACC.mean, 0.7)
  const scopedTable = summarize(scopedRuns(runs, 't1'), 'Cora')
  assert.deepEqual(tableRunIds(scopedTable), ['t1r'])
  assert.equal(scopedTable.rows[0].cells.ACC.n, 1)
})

test('原始记录导出导回保留 taskId，多任务同键合法', () => {
  const csv = [
    'taskId,dataset,method,seed,ACC,param.lr',
    't1,Cora,M,1,0.8,0.1',
    't2,Cora,M,1,0.7,0.2',
  ].join('\n')
  const parsed = parseRuns(csv, 'runs.csv')
  assert.deepEqual(parsed.map((r) => r.taskId), ['t1', 't2'])
  const exported = exportRuns(parsed)
  const again = parseRuns(exported, 'again.csv')
  assert.deepEqual(again.map((r) => r.taskId), ['t1', 't2'])
  assert.deepEqual(again.map((r) => r.metrics.ACC), [0.8, 0.7])
  assert.deepEqual(again.map((r) => r.params.lr), ['0.1', '0.2'])
  assert.throws(() => parseRuns(csv + '\nt1,Cora,M,1,0.6,0.1', 'dup.csv'), /重复/)
})

test('导入任务绑定默认保留、显式解绑换绑与冲突阻止', () => {
  const batch = [
    { dataset: 'Cora', method: 'M', seed: '1', metrics: { ACC: 0.8 }, sourcePath: 'a.csv', sourceHash: 'h1' },
  ]
  const ordinary = prepareImport(batch, 'current')
  assert.equal(ordinary.tagged[0].taskId, 'current')
  assert.equal(ordinary.focus, 'current')
  assert.equal(ordinary.conflict, false)
  assert.equal(ordinary.tagged[0].sourcePath, 'a.csv')
  assert.equal(ordinary.tagged[0].sourceHash, 'h1')

  const unbound = prepareImport(batch, '')
  assert.equal(unbound.tagged[0].taskId, '')
  assert.equal(unbound.focus, '')
  assert.equal(unbound.conflict, false)

  const multi = [
    { taskId: 't1', dataset: 'Cora', method: 'M', seed: '1', metrics: { ACC: 0.8 } },
    { taskId: 't2', dataset: 'Cora', method: 'M', seed: '1', metrics: { ACC: 0.7 } },
  ]
  const kept = prepareImport(multi, null)
  assert.deepEqual(kept.tagged.map((r) => r.taskId), ['t1', 't2'])
  assert.equal(kept.conflict, false)
  assert.equal(kept.focus, '')

  const clash = prepareImport(multi, 't1')
  assert.equal(clash.conflict, true)
  assert.equal(clash.duplicates.length, 2)

  const existing = [{ id: 'old', taskId: 't2', dataset: 'Cora', method: 'M', seed: '1', metrics: { ACC: 0.7 } }]
  const targetClash = prepareImport([multi[0]], 't2', existing)
  assert.equal(targetClash.conflict, true)
  assert.equal(targetClash.reboundConflicts.length, 1)

  const sameTaskUpdate = prepareImport(
    [{ ...batch[0], taskId: 't1' }],
    null,
    [{ id: 'old', taskId: 't1', dataset: 'Cora', method: 'M', seed: '1', metrics: { ACC: 0.7 } }],
  )
  assert.equal(sameTaskUpdate.conflict, false)
})

test('状态判定：手动 done 最高优先、重试恢复、失败种子与进行中可见', () => {
  const job = (over = {}) => ({
    taskId: 't1',
    dataset: 'Cora',
    method: 'M',
    seed: '1',
    status: 'done',
    at: '2025-01-01T00:00:00.000Z',
    ...over,
  })
  assert.equal(
    taskStatus({ id: 't1', done: true }, { status: 'failed' }, [job({ status: 'running' })]),
    'done',
  )
  assert.equal(
    taskStatus(
      { id: 't1', done: false },
      { finished: true, status: 'completed' },
      [job({ status: 'done' })],
    ),
    'pending',
  )

  const retried = [
    job({ seed: '1', status: 'done', at: '2025-01-01T02:00:00.000Z' }),
    job({ seed: '1', status: 'failed', at: '2025-01-01T01:00:00.000Z' }),
    job({ seed: '2', status: 'done', at: '2025-01-01T01:30:00.000Z' }),
  ]
  assert.equal(taskStatus({ id: 't1' }, null, retried), 'done')

  const newestFirstNoAt = [
    job({ seed: '1', status: 'done', at: undefined }),
    job({ seed: '1', status: 'failed', at: undefined }),
  ]
  assert.equal(taskStatus({ id: 't1' }, null, newestFirstNoAt), 'done')

  const latestFailed = [
    job({ seed: '1', status: 'failed', at: '2025-01-01T03:00:00.000Z' }),
    job({ seed: '1', status: 'done', at: '2025-01-01T02:00:00.000Z' }),
  ]
  assert.equal(taskStatus({ id: 't1' }, null, latestFailed), 'failed')

  const otherSeedFailed = [
    job({ seed: '1', status: 'done', at: '2025-01-01T03:00:00.000Z' }),
    job({ seed: '2', status: 'failed', at: '2025-01-01T02:00:00.000Z' }),
  ]
  assert.equal(taskStatus({ id: 't1' }, null, otherSeedFailed), 'failed')

  const inProgress = [
    job({ seed: '1', status: 'failed', at: '2025-01-01T03:00:00.000Z' }),
    job({ seed: '2', status: 'running', at: '2025-01-01T04:00:00.000Z' }),
  ]
  assert.equal(taskStatus({ id: 't1' }, null, inProgress), 'running')

  const pending = [job({ seed: '1', status: 'failed' }), job({ seed: '2', status: 'pending' })]
  assert.equal(taskStatus({ id: 't1' }, null, pending), 'running')

  assert.equal(taskStatus({ id: 't1' }, { status: 'failed' }, []), 'failed')
  assert.equal(taskStatus({ id: 't1' }, { finished: true }, []), 'done')
})
