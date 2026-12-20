const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawnSync } = require('node:child_process')
const { Store } = require('../desktop/store.cjs')
const { parseRuns, activeRuns, key, summarize, taskStatus } = require('../desktop/domain.mjs')
const { ablation, analysisReport } = require('../desktop/comparison.mjs')
const { scanRoot, writeFresh, staleImports } = require('../desktop/flow.cjs')
const { inspect } = require('../desktop/workspace.cjs')

test('不同任务即使 dataset/method/seed 相同也不互相覆盖', () => {
  const a = parseRuns('dataset,method,seed,ACC\nCora,Full,1,0.80\n', 'a.csv').map((r) => ({
    ...r,
    id: 'a',
    taskId: 'task-a',
  }))
  const b = parseRuns('dataset,method,seed,ACC\nCora,Full,1,0.70\n', 'b.csv').map((r) => ({
    ...r,
    id: 'b',
    taskId: 'task-b',
  }))
  const active = activeRuns([...a, ...b])
  assert.equal(active.length, 2)
  assert.notEqual(key(a[0]), key(b[0]))
})

test('任务状态覆盖待运行、运行中、完成和失败', () => {
  assert.equal(taskStatus({ id: 't1' }, { finished: false }, []), 'pending')
  assert.equal(taskStatus({ id: 't1' }, {}, [{ taskId: 't1', status: 'running' }]), 'running')
  assert.equal(taskStatus({ id: 't1' }, { finished: true }, []), 'done')
  assert.equal(taskStatus({ id: 't1' }, { status: '失败' }, []), 'failed')
})

test('扫描识别 TASK.md、Python 脚本和结果目录，写入不覆盖旧文件', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-flow-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const exp = path.join(dir, 'A01')
  fs.mkdirSync(path.join(exp, 'results'), { recursive: true })
  fs.writeFileSync(path.join(exp, 'TASK.md'), '# A01\n\n状态：待运行\n')
  fs.writeFileSync(path.join(exp, 'train.py'), 'print(1)\n')
  fs.writeFileSync(path.join(exp, 'results', 'runs.csv'), 'dataset,method,seed,ACC\nCora,Full,1,0.8\n')
  const pyOnly = path.join(dir, 'B02')
  fs.mkdirSync(pyOnly)
  fs.writeFileSync(path.join(pyOnly, 'eval.py'), 'print(2)\n')
  const { found } = await scanRoot(dir)
  assert.ok(found.some((x) => x.name === 'A01'))
  assert.ok(found.some((x) => x.name === 'B02' && x.reason === 'eval.py'))
  const summary = await inspect(exp, '', 'local')
  assert.equal(summary.results, 1)
  assert.ok(summary.scripts.some((p) => p.endsWith('train.py')))
  const first = await writeFresh(path.join(exp, 'analysis-keep.md'), Buffer.from('v1'))
  const second = await writeFresh(path.join(exp, 'analysis-keep.md'), Buffer.from('v2'))
  assert.equal(fs.readFileSync(first, 'utf8'), 'v1')
  assert.equal(fs.readFileSync(second, 'utf8'), 'v2')
  assert.notEqual(first, second)
})

test('源文件哈希变化会提示重新导入，历史记录仍保留', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-stale-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'runs.csv')
  fs.writeFileSync(file, 'dataset,method,seed,ACC\nCora,Full,1,0.8\n')
  const hash = require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  const stale = staleImports(
    { id: 't1' },
    [{ taskId: 't1', source: file, sourcePath: file, sourceHash: hash, at: '2026-01-01' }],
    [{ path: file, name: 'runs.csv', hash: 'changed' }],
  )
  assert.equal(stale.length, 1)
  const store = new Store(':memory:')
  t.after(() => store.db.close())
  const id = store.list()[0].id
  store.change(id, {
    field: 'append',
    value: parseRuns('dataset,method,seed,ACC\nCora,Full,1,0.8\n', 'runs.csv').map((r) => ({
      ...r,
      taskId: 't1',
      sourceHash: hash,
    })),
  })
  store.change(id, {
    field: 'append',
    value: parseRuns('dataset,method,seed,ACC\nCora,Full,1,0.81\n', 'runs.csv').map((r) => ({
      ...r,
      taskId: 't1',
      sourceHash: 'changed',
    })),
  })
  assert.equal(store.get(id).runs.length, 2)
  assert.equal(activeRuns(store.get(id).runs)[0].metrics.ACC, 0.81)
})

test('消融报告包含均值差和配对结果', () => {
  const runs = parseRuns(
    'dataset,method,seed,ACC\nCora,Full,1,0.80\nCora,Full,2,0.82\nCora,DropA,1,0.76\nCora,DropA,2,0.77\n',
    'ablation.csv',
  ).map((r, i) => ({ ...r, id: String(i) }))
  const table = summarize(runs, 'Cora')
  const rows = ablation(table, 'ACC', 'Full', false)
  assert.equal(rows.length, 1)
  assert.ok(rows[0].delta < 0)
  const report = analysisReport({ table, ablationRows: rows, task: { id: 't1', title: 'A01' } })
  assert.match(report, /消融比较/)
  assert.match(report, /DropA/)
})

test('散点图和误差棒可由本机 plot.py 生成 PNG', () => {
  const worker = path.join(__dirname, '../desktop/plot.py')
  const payload = {
    format: 'png',
    rows: [
      { method: 'Full', seed: '1', ACC: '0.80' },
      { method: 'Full', seed: '2', ACC: '0.82' },
      { method: 'DropA', seed: '1', ACC: '0.76' },
      { method: 'DropA', seed: '2', ACC: '0.77' },
    ],
    config: {
      kind: 'scatter',
      x: 'seed',
      ys: ['ACC'],
      group: 'method',
      colors: '#C44E52 #4C72B0',
      markers: 'o s',
      font: 'DejaVu Sans',
      size: 12,
      line: 2,
      markerSize: 8,
      bold: false,
      tickBold: false,
      grid: true,
      hatch: false,
      legend: true,
      band: true,
      title: 'ablation',
      xlabel: 'seed',
      ylabel: 'ACC',
      width: 6,
      height: 4,
      perplexity: 5,
    },
  }
  const result = spawnSync('python', [worker], {
    input: JSON.stringify(payload),
    windowsHide: true,
  })
  assert.equal(result.status, 0, result.stderr.toString())
  assert.ok(result.stdout.length > 100)
  assert.equal(result.stdout.subarray(1, 4).toString(), 'PNG')
})
