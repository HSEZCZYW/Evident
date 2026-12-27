const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { Store, sha } = require('../desktop/store.cjs')
const { parseRuns } = require('../desktop/domain.mjs')
const { normalizeStudy, studyManifest, studyProgress } = require('../desktop/study.mjs')

test('批量脚本预览、并行隔离、失败补跑、结果导入与版本保护', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-study-runner-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const script = path.join(dir, 'synthetic.py')
  fs.writeFileSync(script, [
    'import argparse, json, os, pathlib',
    'p = argparse.ArgumentParser()',
    'p.add_argument("--seed", type=int, required=True)',
    'p.add_argument("--dataset", required=True)',
    'p.add_argument("--weight", type=int, required=True)',
    'a = p.parse_args()',
    'assert os.environ.get("CUDA_VISIBLE_DEVICES") in ("0", "1")',
    'marker = pathlib.Path.cwd().parent / "retry-marker"',
    'if a.seed == 2 and a.weight == 0 and not marker.exists():',
    '    marker.write_text("first")',
    '    raise RuntimeError("synthetic failure")',
    'pathlib.Path("output.txt").write_text(a.dataset)',
    'print(json.dumps({"ACC": 0.5 + a.weight / 10 + a.seed / 100}))',
  ].join('\n'))
  const store = new Store(':memory:')
  t.after(() => store.db.close())
  const id = store.list()[0].id
  store.change(id, { field: 'tasks', value: [{ id: 'task-a', title: '远端合成任务', path: '/demo', remote: 'fixture' }] })
  const plan = normalizeStudy({
    title: '测试并行', taskId: 'task-a', kind: 'ablation', datasetArgument: 'dataset',
    datasets: [{ name: 'Demo', seeds: ['1', '2'] }],
    variants: [{ method: 'Full', params: { weight: 1 } }, { method: 'Drop', params: { weight: 0 } }],
  })
  const saved = store.change(id, { field: 'study', value: { op: 'add', study: plan } }).studies[0]
  const study = { ...saved, binding: { script, version: sha(fs.readFileSync(script)) } }
  const manifest = path.join(dir, 'study-manifest.json')
  fs.writeFileSync(manifest, JSON.stringify(studyManifest(study)))
  const output = path.join(dir, 'results')
  const runner = path.resolve('desktop/study_runner.py')
  const run = (...flags) => spawnSync(process.env.PYTHON || 'python',
    [runner, '--manifest', manifest, '--script', script, '--output', output, '--workers', '2', '--devices', '0,1', ...flags],
    { encoding: 'utf8', timeout: 20000, env: { ...process.env, PYTHONIOENCODING: 'cp1252' } })
  const exports = () => fs.readdirSync(output).filter((name) => name.endsWith('.jsonl'))
  const preview = run()
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stdout, /测试并行/)
  assert.equal(fs.existsSync(output), false)
  assert.match(preview.stdout, /Preview only/)
  const first = run('--execute')
  assert.equal(first.status, 2, first.stderr)
  assert.match(first.stdout, /Verified 3 \/ 4/)
  const firstFile = exports()[0]
  const firstContent = fs.readFileSync(path.join(output, firstFile), 'utf8')
  const partial = parseRuns(firstContent, firstFile)
  assert.equal(partial.length, 3)
  const second = run('--execute')
  assert.equal(second.status, 2, second.stderr)
  assert.match(second.stdout, /0 selected/)
  const recovered = run('--execute', '--retry-failed')
  assert.equal(recovered.status, 0, recovered.stderr)
  assert.match(recovered.stdout, /Verified 4 \/ 4/)
  assert.equal(fs.readFileSync(path.join(output, firstFile), 'utf8'), firstContent)
  const complete = exports().map((name) => parseRuns(fs.readFileSync(path.join(output, name), 'utf8'), name))
    .find((rows) => rows.length === 4)
  assert.ok(complete)
  assert.equal(studyProgress(study, { runs: complete }, []).counts.done, 4)
  assert.throws(() => store.change(id, { field: 'append', value: [{ ...complete[0], taskId: 'different-task' }] }), /原实验任务/)
  assert.throws(() => store.change(id, { field: 'append', value: [{ ...complete[0], seed: '9' }] }), /运行范围/)
  assert.equal(store.get(id).runs.length, 0)
  const initial = store.change(id, { field: 'append', value: partial }).runs
  store.change(id, { field: 'exclude', value: initial[0].id })
  const resumed = store.change(id, { field: 'append', value: complete }).runs
  assert.equal(resumed.length, 4, '累计结果只追加补跑成功的记录')
  assert.ok(resumed.every((row) => row.studyId === study.id && row.taskId === study.taskId))
  assert.equal(resumed[0].id, initial[0].id)
  assert.equal(resumed[0].excluded, true)
  assert.ok(resumed.every((row) => fs.existsSync(path.join(output, row.attemptPath, 'stdout.log'))))
  assert.equal(studyProgress(saved, { runs: resumed }, []).counts.recorded, 3)
  assert.throws(() => store.change(id, { field: 'append', value: [{ ...complete[0], metrics: { ACC: 0.99 } }] }), /同一次运行尝试/)
  const restored = store.restore(JSON.stringify({ schema: 1, data: store.get(id) }))
  assert.deepEqual(restored.runs, resumed)
  const attempts = fs.readdirSync(output, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    .flatMap((entry) => fs.readdirSync(path.join(output, entry.name)).filter((name) => name.startsWith('attempt-')))
  assert.equal(attempts.length, 5)
  fs.appendFileSync(script, '\n# new version')
  const changed = run('--execute')
  assert.equal(changed.status, 1)
  assert.match(changed.stderr, /SHA-256 differs/)
})
