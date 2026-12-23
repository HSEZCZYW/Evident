const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { sha } = require('../desktop/store.cjs')
const { parseRuns } = require('../desktop/domain.mjs')
const { normalizeStudy, studyManifest, studyProgress } = require('../desktop/study.mjs')

test('批量脚本预览、并行隔离、失败补跑、结果导入与版本保护', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-study-runner-'))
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
  const study = { ...normalizeStudy({
    title: '测试并行', taskId: 'task-a', kind: 'ablation', datasetArgument: 'dataset',
    datasets: [{ name: 'Demo', seeds: ['1', '2'] }],
    variants: [{ method: 'Full', params: { weight: 1 } }, { method: 'Drop', params: { weight: 0 } }],
  }), id: 'study-a', binding: { script, version: sha(fs.readFileSync(script)) } }
  const manifest = path.join(dir, 'study-manifest.json')
  fs.writeFileSync(manifest, JSON.stringify(studyManifest(study)))
  const output = path.join(dir, 'results')
  const runner = path.resolve('desktop/study_runner.py')
  const run = (...flags) => spawnSync(process.env.PYTHON || 'python',
    [runner, '--manifest', manifest, '--script', script, '--output', output, '--workers', '2', '--devices', '0,1', ...flags],
    { encoding: 'utf8', timeout: 20000 })
  const exports = () => fs.readdirSync(output).filter((name) => name.endsWith('.jsonl'))
  const preview = run()
  assert.equal(preview.status, 0, preview.stderr)
  assert.equal(fs.existsSync(output), false)
  assert.match(preview.stdout, /Preview only/)
  const first = run('--execute')
  assert.equal(first.status, 2, first.stderr)
  assert.match(first.stdout, /Verified 3 \/ 4/)
  const firstFile = exports()[0]
  const firstContent = fs.readFileSync(path.join(output, firstFile), 'utf8')
  assert.equal(parseRuns(firstContent, firstFile).length, 3)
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
  const attempts = fs.readdirSync(output, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    .flatMap((entry) => fs.readdirSync(path.join(output, entry.name)).filter((name) => name.startsWith('attempt-')))
  assert.equal(attempts.length, 5)
  fs.appendFileSync(script, '\n# new version')
  const changed = run('--execute')
  assert.equal(changed.status, 1)
  assert.match(changed.stderr, /SHA-256 differs/)
})
