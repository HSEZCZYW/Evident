const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { Store } = require('../desktop/store.cjs')
const { Queue } = require('../desktop/queue.cjs')
const {
  parseRuns,
  activeRuns,
  stats,
  summarize,
  latex,
  fingerprint,
  exportRuns,
} = require('../desktop/domain.mjs')
const { nmiScore } = require('../bench/clustering.cjs')
const { compareSeeds, figure } = require('../desktop/comparison.mjs')
test('配对比较忽略未配对种子及平局，图形转义方法名', () => {
  const a = Array.from({ length: 7 }, (_, seed) => ({ seed, metrics: { loss: 1 } }))
  const b = Array.from({ length: 8 }, (_, seed) => ({ seed, metrics: { loss: seed === 0 ? 1 : 2 } }))
  const report = compareSeeds(a, b, 'loss', true)
  assert.equal(report.count, 7)
  assert.equal(report.wins, 6)
  assert.equal(report.ties, 1)
  assert.ok(Math.abs(report.p - 0.03125) < 1e-12)
  const svg = figure(summarize([{ ...a[0], dataset: 'x', method: '<test>' }], 'x'), 'loss', ['red'])
  assert.ok(svg.includes('&lt;test&gt;'))
})
const source = 'dataset,method,seed,ACC,param.lr\nCora,M_1,0,0.8,0.01\nCora,M_1,1,0.6,0.01'
const data = parseRuns(source, 'test.csv')
test('CSV、TSV、JSON 和 JSONL 导入，混合参数与损坏的文件', () => {
  assert.equal(data[0].params.lr, '0.01')
  assert.equal(parseRuns(source.replaceAll(',', '\t'), 'test.tsv').length, 2)
  const row = { dataset: 'Cora', method: 'M_1', seed: 0, metrics: { loss: 0.3 } }
  for (const file of ['run.json', 'run.jsonl']) {
    assert.equal(parseRuns(JSON.stringify(row), file)[0].metrics.loss, 0.3)
  }
  assert.throws(() => parseRuns(source + '\nCora,M_1,0,0.9,0.1', 'test.csv'), /重复/)
  assert.throws(() => parseRuns(source.replace('0.6', 'NaN'), 'test.csv'), /数值/)
  const again = parseRuns(exportRuns(data), 'again.csv')
  assert.deepEqual(again[0].metrics, data[0].metrics)
})
test('样本标准差、单次运行、NMI 与 LaTeX 转义', () => {
  assert.equal(stats([4]).sd, null)
  assert.equal(stats([1, 2, 3]).sd, 1)
  assert.equal(nmiScore([0, 1, 2, 3], [3, 2, 1, 0]), 1)
  assert.equal(nmiScore([0, 0, 1, 1], [1, 0, 1, 0]), 0)
  assert.match(latex(summarize(data, 'Cora')), /M\\_1 .*0.700 .*0.141/)
})
test('覆盖、回退、备份、恢复和重启时中断恢复', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-test-'))
  const file = path.join(dir, 'test.sqlite')
  let store = new Store(file)
  t.after(() => {
    store.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const id = store.list()[0].id
  const saved = store.change(id, { field: 'append', value: data })
  const compute = (p) => fingerprint(summarize(activeRuns(p.runs), 'Cora'), p.directions)
  const updated = store.change(id, { field: 'append', value: [data[0]] })
  assert.notEqual(compute(saved), compute(updated))
  const reverted = store.change(id, { field: 'exclude', value: updated.runs[2].id })
  assert.equal(compute(saved), compute(reverted))
  const copy = store.restore(JSON.stringify({ schema: 1, data: reverted }))
  assert.notEqual(copy.id, id)
  store.job({ id: 'test', project: id, status: 'running' })
  store.db.close()
  store = new Store(file)
  assert.equal(store.get(copy.id).runs.length, 3)
  assert.equal(store.jobs(id)[0].status, 'interrupted')
  assert.throws(() => store.restore('{"schema":1,"data":{}}'))
  assert.equal(store.list().length, 2)
})
test('队列执行真实 Python 子进程，失败不入表，后续任务继续执行', { timeout: 15000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-queue-'))
  const script = path.join(dir, '测试 Python.py')
  fs.writeFileSync(
    script,
    'import sys,json\nprint("training")\nif sys.argv[2]=="2":sys.exit(3)\nprint(json.dumps({"result":float(sys.argv[-1])}))',
  )
  const store = new Store(':memory:')
  t.after(() => {
    store.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const id = store.list()[0].id
  await new Promise((resolve) => {
    const queue = new Queue(store, () => {
      if (store.jobs(id).every((j) => ['done', 'failed', 'cancelled'].includes(j.status))) resolve()
    })
    queue.enqueue(
      id,
      ['1', '2', '3', '4'].map((seed) => ({
        script,
        seed,
        dataset: 'Cora',
        method: 'test',
        params: { lr: 0.1 },
      })),
    )
    queue.stop(store.jobs(id)[0].id)
  })
  assert.deepEqual(
    store.jobs(id).map((j) => j.status),
    ['cancelled', 'done', 'failed', 'done'],
  )
  assert.equal(store.get(id).runs.length, 2)
  assert.equal(store.get(id).runs[0].metrics.result, 0.1)
})

test('脚本运行期间内容变化时保留失败日志，不写入旧版本结果', { timeout: 15000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-queue-version-'))
  const script = path.join(dir, 'version.py')
  fs.writeFileSync(script, [
    'from pathlib import Path',
    'with Path(__file__).open("a", encoding="utf-8") as output:',
    '    output.write("\\n# changed during run")',
    'print(\'{"ACC": 0.75}\')',
  ].join('\n'))
  const store = new Store(':memory:')
  t.after(() => {
    store.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const id = store.list()[0].id
  const job = await new Promise((resolve) => {
    const queue = new Queue(store, () => {
      const [current] = store.jobs(id)
      if (current.finished) resolve(current)
    })
    queue.enqueue(id, [{ script, seed: '1', dataset: 'Demo', method: 'Full', params: {} }])
  })
  assert.equal(job.status, 'failed')
  assert.match(job.error, /运行期间/)
  assert.match(job.log, /ACC/)
  assert.equal(store.get(id).runs.length, 0)
})
