const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process')
const { once } = require('node:events')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Store, record } = require('../desktop/store.cjs')

const ROOT = path.resolve(__dirname, '..')
const CLI = path.join(ROOT, 'bin', 'evident.cjs')
let work
let dbPath
let store
let project
let task

function invoke(args, env = process.env) {
  const withDb = args.includes('--db') || args.some((arg) => arg.startsWith('--db='))
    ? args
    : [...args, '--db', dbPath]
  const result = spawnSync(process.execPath, [CLI, ...withDb], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 25000,
    maxBuffer: 10 * 1024 * 1024,
  })
  let json = null
  try {
    json = JSON.parse(result.stdout)
  } catch {}
  return { ...result, json }
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

before(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-cli-test-'))
  dbPath = path.join(work, 'research.sqlite')
  store = new Store(dbPath)

  project = store.create('CLI 验证')
  task = record({ title: '主任务', path: work })
  project.tasks = [task]
  const run = (method, seed, acc, nmi) =>
    record({
      taskId: task.id,
      dataset: 'D1',
      method,
      seed: String(seed),
      metrics: { ACC: acc, NMI: nmi },
      params: { lr: 0.1 },
    })
  project.runs = [
    run('Alpha', 1, 0.8, 0.5),
    run('Alpha', 2, 0.82, 0.52),
    run('Alpha', 3, 0.84, 0.54),
    run('Beta', 1, 0.78, 0.4),
    run('Beta', 2, 0.8, 0.42),
    run('Beta', 3, 0.79, 0.43),
  ]
  project.directions = { NMI: true }
  project.manuscript = 'Alpha 的 ACC 均值为 0.82。'
  store.save(project)
  store.create('另一个项目')

  store.change(project.id, {
    field: 'mentor',
    value: {
      op: 'add',
      kind: 'decision',
      owner: 'researcher',
      title: '核验共同种子',
      text: '每个方法使用相同的随机种子。',
    },
  })
  store.change(project.id, {
    field: 'study',
    value: {
      op: 'add',
      study: {
        title: 'CLI 方案',
        taskId: task.id,
        kind: 'custom',
        datasetArgument: '',
        datasets: [{ name: 'D1', seeds: ['1', '2'] }],
        variants: [{ method: 'Alpha', params: { lr: 0.1 } }],
      },
    },
  })
  store.job({
    ...record({
      project: project.id,
      status: 'done',
      method: 'Alpha',
      dataset: 'D1',
      seed: '1',
      builtin: false,
      script: path.join(work, 'demo.py'),
      taskId: task.id,
    }),
  })
  store.pref('current', project.id)
  project = store.get(project.id)
})

after(() => {
  try {
    store.db.close()
  } catch {}
  try {
    fs.rmSync(work, { recursive: true, force: true })
  } catch {}
})

test('CLI advertises queries and operations with explicit apply without opening a database', () => {
  const result = invoke(['capabilities', '--json', '--db', path.join(work, 'missing.sqlite')])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.json.ok, true)
  assert.equal(result.json.readOnly, true)
  assert.equal(result.json.command, 'capabilities')
  assert.ok(result.json.data.commandCount >= 14)
  assert.equal(result.json.data.commands.length, result.json.data.commandCount)
  assert.equal(result.json.data.defaultAccess, 'read-only')
  assert.equal(result.json.data.commands.find((command) => command.name === 'results summary').mutates, false)
  assert.equal(result.json.data.commands.find((command) => command.name === 'results import').requiresApply, true)
  assert.ok(result.json.data.commands.every((command) => command.requiresApply === command.mutates))
  const help = invoke(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /需显式添加 --apply/)
  assert.match(help.stdout, /results compare/)
})

test('project listing, lookup and brief work from the command line', () => {
  const list = invoke(['project', 'list', '--json'])
  assert.equal(list.status, 0, list.stderr)
  assert.equal(list.json.data.currentId, project.id)
  assert.equal(list.json.data.projects.length, 3)
  assert.equal(list.json.data.projects.find((x) => x.id === project.id).current, true)
  assert.equal(list.json.data.projects.find((x) => x.id === project.id).runs, 6)

  const byCurrent = invoke(['project', 'show', '--json'])
  assert.equal(byCurrent.status, 0, byCurrent.stderr)
  assert.equal(byCurrent.json.data.id, project.id)
  assert.equal(byCurrent.json.data.name, 'CLI 验证')
  assert.equal(byCurrent.json.data.counts.runs, 6)
  assert.equal(byCurrent.json.data.counts.activeRuns, 6)
  assert.equal(byCurrent.json.data.counts.tasks, 1)
  assert.equal(byCurrent.json.data.counts.studies, 1)
  assert.equal(byCurrent.json.data.counts.jobs, 1)
  assert.deepEqual(byCurrent.json.data.datasets, ['D1'])
  assert.deepEqual(byCurrent.json.data.methods, ['Alpha', 'Beta'])
  assert.deepEqual(byCurrent.json.data.metrics, ['ACC', 'NMI'])
  assert.equal(byCurrent.json.data.directions.NMI, true)

  const byName = invoke(['project', 'show', 'CLI 验证', '--json'])
  assert.equal(byName.json.data.id, project.id)
  const byPrefix = invoke(['project', 'show', project.id.slice(0, 8), '--json'])
  assert.equal(byPrefix.json.data.id, project.id)

  const brief = invoke(['brief', '--json'])
  assert.equal(brief.status, 0, brief.stderr)
  assert.equal(brief.json.command, 'brief')
  assert.equal(brief.json.data.projectId, project.id)
  assert.equal(brief.json.data.tone, 'result')
  assert.match(brief.json.data.sentence, /Alpha/)
  assert.match(brief.json.data.markdown, /CLI 验证/)
})

test('results summary, comparison, ablation, report and export use the app calculations', () => {
  const summary = invoke(['results', 'summary', '--json'])
  assert.equal(summary.status, 0, summary.stderr)
  assert.equal(summary.json.data.scope, 'all')
  assert.equal(summary.json.data.datasets.length, 1)
  const dataset = summary.json.data.datasets[0]
  assert.equal(dataset.dataset, 'D1')
  assert.deepEqual(dataset.metrics, ['ACC', 'NMI'])
  assert.equal(dataset.directions.ACC, 'higher')
  assert.equal(dataset.directions.NMI, 'lower')
  const alpha = dataset.rows.find((row) => row.method === 'Alpha')
  assert.equal(alpha.cells.ACC.n, 3)
  assert.ok(Math.abs(alpha.cells.ACC.mean - 0.82) < 1e-12)
  assert.ok(Math.abs(alpha.cells.ACC.sd - 0.02) < 1e-12)
  assert.equal(alpha.cells.ACC.runIds.length, 3)
  assert.equal(Object.hasOwn(alpha.cells.ACC, 'records'), false)
  assert.ok(dataset.checks.some((note) => note.includes('ACC')))

  const filtered = invoke(['results', 'summary', '--metric', 'ACC', '--json'])
  assert.deepEqual(filtered.json.data.datasets[0].metrics, ['ACC'])
  assert.deepEqual(Object.keys(filtered.json.data.datasets[0].rows[0].cells), ['ACC'])

  const compare = invoke([
    'results', 'compare', '--dataset', 'D1', '--metric', 'ACC',
    '--method-a', 'Alpha', '--method-b', 'Beta', '--json',
  ])
  assert.equal(compare.status, 0, compare.stderr)
  assert.equal(compare.json.data.direction, 'higher')
  assert.equal(compare.json.data.methodA.name, 'Alpha')
  assert.equal(compare.json.data.comparison.count, 3)
  assert.equal(compare.json.data.comparison.wins, 3)
  assert.equal(compare.json.data.comparison.ties, 0)
  assert.equal(compare.json.data.comparison.losses, 0)
  assert.ok(Math.abs(compare.json.data.comparison.difference - 0.03) < 1e-12)
  assert.ok(Math.abs(compare.json.data.comparison.p - 0.25) < 1e-12)

  const ablation = invoke([
    'results', 'ablation', '--dataset', 'D1', '--metric', 'ACC', '--baseline', 'Beta', '--json',
  ])
  assert.equal(ablation.status, 0, ablation.stderr)
  assert.equal(ablation.json.data.rows.length, 1)
  assert.equal(ablation.json.data.rows[0].method, 'Alpha')
  assert.equal(ablation.json.data.rows[0].wins, 3)
  assert.ok(Math.abs(ablation.json.data.rows[0].delta - 0.03) < 1e-12)

  const report = invoke([
    'results', 'report', '--dataset', 'D1', '--metric', 'ACC', '--baseline', 'Beta', '--json',
  ])
  assert.equal(report.status, 0, report.stderr)
  assert.equal(report.json.data.format, 'markdown')
  assert.match(report.json.data.markdown, /均值与样本标准差/)
  assert.match(report.json.data.markdown, /消融比较/)
  assert.match(report.json.data.markdown, /Alpha/)

  const exported = invoke(['results', 'export', '--json'])
  assert.equal(exported.status, 0, exported.stderr)
  assert.equal(exported.json.data.rowCount, 6)
  assert.equal(exported.json.data.csv.charCodeAt(0), 0xfeff)
  assert.match(exported.json.data.csv, /Alpha/)
})

test('evidence, mentor, study and queue reads are exposed', () => {
  const evidence = invoke(['evidence', 'review', '--json'])
  assert.equal(evidence.status, 0, evidence.stderr)
  assert.equal(evidence.json.command, 'evidence review')
  assert.equal(evidence.json.data.review.runIds.length, 6)
  assert.equal(evidence.json.data.review.groups.length, 1)
  assert.equal(evidence.json.data.review.groups[0].dataset, 'D1')
  assert.equal(evidence.json.data.review.issues.length, 0)
  assert.match(evidence.json.data.summary, /有效记录 6 条/)

  const mentor = invoke(['mentor', 'list', '--json'])
  assert.equal(mentor.status, 0, mentor.stderr)
  assert.equal(mentor.json.data.entries.length, 1)
  assert.equal(mentor.json.data.entries[0].title, '核验共同种子')
  const exported = invoke(['mentor', 'export', '--json'])
  assert.match(exported.json.data.markdown, /核验共同种子/)

  const studies = invoke(['study', 'list', '--json'])
  assert.equal(studies.status, 0, studies.stderr)
  assert.equal(studies.json.data.studies.length, 1)
  assert.equal(studies.json.data.studies[0].title, 'CLI 方案')
  assert.equal(studies.json.data.studies[0].total, 2)
  assert.equal(studies.json.data.studies[0].counts.recorded, 2)

  const jobs = invoke(['jobs', 'list', '--json'])
  assert.equal(jobs.status, 0, jobs.stderr)
  assert.equal(jobs.json.data.total, 1)
  assert.equal(jobs.json.data.counts.done, 1)
  assert.equal(jobs.json.data.jobs[0].method, 'Alpha')
  assert.equal(Object.hasOwn(jobs.json.data.jobs[0], 'log'), false)
  const full = invoke(['jobs', 'list', '--full', '--json'])
  assert.equal(full.status, 0, full.stderr)
})

test('read-only commands do not change the database or WAL bytes', () => {
  const files = [dbPath, dbPath + '-wal'].filter((file) => fs.existsSync(file))
  const before = Object.fromEntries(files.map((file) => [file, sha256(file)]))
  for (const args of [
    ['project', 'list'], ['project', 'show'], ['brief'], ['results', 'summary'],
    ['evidence', 'review'], ['mentor', 'list'], ['study', 'list'], ['jobs', 'list'],
  ]) {
    const result = invoke([...args, '--json'])
    assert.equal(result.status, 0, result.stderr)
  }
  for (const file of files) {
    assert.equal(sha256(file), before[file], file + ' changed')
  }
})

test('errors use stable JSON codes and non-zero exit codes', () => {
  const missing = invoke(['project', 'list', '--db', path.join(work, 'missing.sqlite'), '--json'])
  assert.equal(missing.status, 1)
  assert.equal(missing.json.ok, false)
  assert.equal(missing.json.error.code, 'DB_NOT_FOUND')

  const unknownCommand = invoke(['not-a-command', '--json'])
  assert.equal(unknownCommand.status, 2)
  assert.equal(unknownCommand.json.error.code, 'USAGE')

  const unknownProject = invoke(['project', 'show', '不存在', '--json'])
  assert.equal(unknownProject.status, 1)
  assert.equal(unknownProject.json.error.code, 'PROJECT_NOT_FOUND')
  assert.equal(unknownProject.json.error.details.available.length, 3)

  const unknownDataset = invoke(['results', 'summary', '--dataset', 'Missing', '--json'])
  assert.equal(unknownDataset.status, 1)
  assert.equal(unknownDataset.json.error.code, 'UNKNOWN_DATASET')
  assert.deepEqual(unknownDataset.json.error.details.available, ['D1'])

  const unknownMetric = invoke(['results', 'summary', '--metric', 'Missing', '--json'])
  assert.equal(unknownMetric.status, 1)
  assert.equal(unknownMetric.json.error.code, 'UNKNOWN_METRIC')

  const badMethod = invoke([
    'results', 'compare', '--dataset', 'D1', '--metric', 'ACC',
    '--method-a', 'Alpha', '--method-b', 'Missing', '--json',
  ])
  assert.equal(badMethod.status, 1)
  assert.equal(badMethod.json.error.code, 'UNKNOWN_METHOD')

  const missingOption = invoke(['results', 'compare', '--dataset', 'D1', '--metric', 'ACC', '--json'])
  assert.equal(missingOption.status, 2)
  assert.equal(missingOption.json.error.code, 'USAGE')
})

function command(args, expected = 0, env) {
  const result = invoke([...args, '--json'], env)
  assert.equal(result.status, expected, result.stdout || result.stderr || String(result.error))
  assert.equal(result.json?.ok, expected === 0, result.stdout)
  return result.json
}

test('CLI previews project creation and result imports and round-trips project backups', () => {
  const fresh = path.join(work, 'fresh', 'research.sqlite')
  const db = ['--db', fresh]
  const create = ['project', 'create', '--name', '新项目', ...db]
  assert.equal(command(create).data.applied, false)
  assert.equal(fs.existsSync(fresh), false)
  const created = command([...create, '--apply'])
  assert.equal(created.readOnly, false)
  assert.equal(command(['project', 'list', ...db]).data.projects.length, 1)
  const task = command(['task', 'add', '--path', work, '--title', '结果任务', '--apply', ...db]).data.task
  const file = path.join(work, 'runs.tsv')
  fs.writeFileSync(file, '\uFEFFdataset\tmethod\tseed\tACC\nD1\tFull\t1\t0.81\n')
  const importArgs = ['results', 'import', '--file', file, '--task', task.id, ...db]
  assert.equal(command(importArgs).data.importCount, 1)
  assert.equal(command(['results', 'runs', ...db]).data.runs.length, 0)
  assert.equal(command([...importArgs, '--apply']).data.importCount, 1)
  const run = command(['results', 'runs', '--task', task.id, ...db]).data.runs[0]
  assert.equal(run.metrics.ACC, 0.81)
  assert.equal(run.sourceHash, sha256(file))
  const latex = command(['results', 'latex', '--dataset', 'D1', '--precision', '2', ...db]).data.tex
  assert.match(latex, /0\.81/)
  const exclude = ['results', 'exclude', '--id', run.id, '--status', 'excluded', '--apply', ...db]
  command(exclude)
  command(exclude)
  assert.equal(command(['results', 'runs', ...db]).data.runs.length, 0)
  assert.equal(command(['results', 'runs', '--history', ...db]).data.runs[0].excluded, true)
  const backup = invoke(['project', 'backup', ...db])
  assert.equal(backup.status, 0, backup.stderr)
  const backupPath = path.join(work, 'project.evident')
  fs.writeFileSync(backupPath, backup.stdout)
  const restored = command(['project', 'restore', '--file', backupPath, '--apply', ...db]).data.project
  assert.notEqual(restored.id, created.data.project.id)
  assert.equal(command(['project', 'show', ...db]).data.id, restored.id)
})

test('CLI manages plans, journals, bibliography, manuscript, and task report files', () => {
  const db = ['--db', path.join(work, 'research-notes.sqlite')]
  const run = (args, status) => command([...args, ...db], status).data
  run(['project', 'create', '--name', 'Notes', '--apply'])
  const task = run(['task', 'add', '--path', work, '--apply']).task
  const plan = run(['plan', 'add', '--title', '核验', '--due', '2026-12-26', '--apply']).plan
  assert.equal(run(['plan', 'set', '--id', plan.id, '--status', 'done', '--apply']).plan.done, true)
  const note = path.join(work, 'note.md')
  fs.writeFileSync(note, '# 研究日志')
  const journal = run(['journal', 'add', '--title', '记录', '--file', note, '--apply']).journal
  assert.equal(journal.text, '# 研究日志')
  const report = ['task', 'report', '--task', task.id, '--file', note]
  run(report)
  assert.equal(fs.existsSync(path.join(work, 'analysis', 'note.md')), false)
  const saved = run([...report, '--apply']).file
  assert.equal(fs.readFileSync(saved, 'utf8'), '# 研究日志')
  assert.notEqual(run([...report, '--apply']).file, saved)
  const bib = path.join(work, 'references.bib')
  fs.writeFileSync(bib, '@article{demo, title={Synthetic Demo}, year={2026}, doi={10.1/demo}}')
  assert.equal(run(['paper', 'import', '--file', bib, '--apply']).added.length, 1)
  assert.equal(run(['paper', 'import', '--file', bib, '--apply']).skipped, 1)
  assert.match(run(['paper', 'export']).bibtex, /@article\{demo/)
  const tex = path.join(work, 'manuscript.tex')
  fs.writeFileSync(tex, '\\section{Methods}')
  run(['manuscript', 'set', '--file', tex, '--apply'])
  assert.equal(run(['manuscript', 'export']).tex, '\\section{Methods}')
  run(['journal', 'remove', '--id', journal.id, '--apply'])
  assert.deepEqual(run(['journal', 'list']).journals, [])
})

test('CLI runs the bound Python study and skips completed seeds on retry', () => {
  const db = ['--db', path.join(work, 'study.sqlite')]
  const run = (args, status) => command([...args, ...db], status)
  run(['project', 'create', '--name', 'Study', '--apply'])
  const task = run(['task', 'add', '--path', work, '--apply']).data.task
  const file = path.join(work, 'study.json')
  fs.writeFileSync(file, JSON.stringify({
    title: '合成方案', kind: 'custom', taskId: task.id, datasetArgument: '',
    datasets: [{ name: 'Demo', seeds: [1, 2] }], variants: [{ method: 'Full', params: {} }],
  }))
  const study = run(['study', 'add', '--file', file, '--apply']).data.study
  const script = path.join(work, 'train.py')
  fs.writeFileSync(script, 'import json\nprint(json.dumps({"ACC": 0.8}))\n')
  run(['study', 'bind', '--id', study.id, '--script', script, '--apply'])
  assert.equal(run(['study', 'manifest', '--id', study.id]).data.runs.length, 2)
  const launch = ['study', 'run', '--id', study.id]
  assert.equal(run(launch).data.count, 2)
  assert.equal(run(['jobs', 'list']).data.total, 0)
  const result = run([...launch, '--apply']).data
  assert.equal(result.succeeded, 2)
  assert.ok(result.jobs.every((job) => job.version === sha256(script)))
  assert.equal(run(['study', 'show', '--id', study.id]).data.progress.counts.done, 2)
  assert.equal(run([...launch, '--retry-failed', '--apply']).data.jobs.length, 0)
  fs.writeFileSync(script, 'raise RuntimeError("synthetic failure")\n')
  const failed = run(['jobs', 'run', '--script', script, '--dataset', 'Demo', '--method', 'Fail', '--seeds', '1', '--apply'], 1)
  assert.equal(failed.error.code, 'JOB_FAILED')
  assert.match(failed.error.details.jobs[0].log, /synthetic failure/)
})

test('CLI cancels work across processes and normal desktop startup preserves a live CLI job', async (t) => {
  const file = path.join(work, 'cancellation.sqlite')
  const db = ['--db', file]
  const { id } = command(['project', 'create', '--name', 'Cancel', '--apply', ...db]).data.project
  const script = path.join(work, 'slow.py')
  fs.writeFileSync(script, 'import time\ntime.sleep(15)\nprint(\'{"ACC": 0.8}\')\n')
  const child = spawn(process.execPath, [CLI, 'jobs', 'run', '--script', script, '--dataset', 'D1',
    '--method', 'Slow', '--seeds', '1,2', '--apply', '--json', ...db], { cwd: ROOT, windowsHide: true })
  const finished = once(child, 'close', { signal: AbortSignal.timeout(20000) })
  t.after(() => { if (child.exitCode === null) child.kill() })
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', (text) => { stdout += text })
  const reader = new Store(file, { initialize: false, recoverJobs: false })
  t.after(() => reader.close())
  const jobs = await new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000
    const timer = setInterval(() => {
      const jobs = reader.jobs(id)
      if (jobs.some((job) => job.status === 'running') || Date.now() >= deadline) {
        clearInterval(timer)
        if (jobs.length !== 2) reject(Error('没有收到 CLI 作业'))
        else resolve(jobs)
      }
    }, 30)
  })
  const desktop = new Store(file)
  assert.ok(desktop.jobs(id).every((job) => ['pending', 'running'].includes(job.status)))
  desktop.close()
  for (const job of jobs) command(['jobs', 'cancel', '--id', job.id, '--apply', ...db])
  const [code] = await finished
  assert.equal(code, 1, stdout)
  assert.equal(JSON.parse(stdout).error.code, 'JOB_CANCELLED')
  assert.ok(reader.jobs(id).every((job) => job.status === 'cancelled'))
  assert.deepEqual(reader.get(id).runs, [])
})

test('CLI renders figures locally, previews target paths and refuses replacement', () => {
  const file = path.join(work, 'figure.plot.json')
  const out = path.join(work, 'figure.svg')
  const config = {
    kind: 'line', x: 'x', ys: ['y'], group: '', colors: '#4C72B0', markers: 'o',
    font: 'DejaVu Sans', size: 12, line: 2, markerSize: 6, width: 6, height: 4,
    bold: false, tickBold: false, grid: true, hatch: false, legend: true, band: false,
    title: 'CLI Plot', xlabel: '', ylabel: '', perplexity: 30,
  }
  fs.writeFileSync(file, JSON.stringify({ config, rows: [{ x: 1, y: 2 }, { x: 2, y: 4 }] }))
  const render = ['plot', 'render', '--spec', file, '--out', out]
  assert.equal(command(render).data.applied, false)
  assert.equal(fs.existsSync(out), false)
  command([...render, '--apply'])
  assert.match(fs.readFileSync(out, 'utf8'), /<svg/)
  const hash = sha256(out)
  command([...render, '--apply'], 1)
  assert.equal(sha256(out), hash)
})

test('CLI verifies a loopback SFTP host key and imports mirrored results with remote provenance', async (t) => {
  const fixture = path.join(ROOT, 'tests', 'fixture.py')
  const child = spawn('python', [fixture, '--seed-results'], { cwd: ROOT, windowsHide: true })
  const closed = once(child, 'close')
  t.after(async () => { child.kill(); await closed })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (text) => { stderr += text })
  const line = await Promise.race([
    once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) }).then(([chunk]) => String(chunk)),
    closed.then(() => {
      if (/No module named 'asyncssh'/.test(stderr)) return ''
      throw Error(stderr || 'SFTP fixture exited unexpectedly')
    }),
  ])
  if (!line) return t.skip('本地 SFTP 测试需要 asyncssh')
  const [port, fingerprint] = line.trim().split(/\s+/)
  const db = ['--db', path.join(work, 'remote.sqlite')]
  const server = 'tester@127.0.0.1:' + port
  const env = { ...process.env, EVIDENT_SSH_PASSWORD: 'fixture' }
  command(['project', 'create', '--name', 'Remote', '--apply', ...db])
  const task = command(['task', 'add', '--path', '/demo', '--remote', server, '--apply', ...db]).data.task
  const sync = ['task', 'sync', '--task', task.id, ...db]
  assert.equal(command(sync).data.applied, false)
  const mismatch = command([...sync, '--fingerprint', 'SHA256:' + 'A'.repeat(43), '--apply'], 1, env)
  assert.match(mismatch.error.message, /verification/i)
  const synced = command([...sync, '--fingerprint', fingerprint, '--apply'], 0, env).data
  const remote = command(['terminal', 'exec', '--task', task.id, '--fingerprint', fingerprint,
    '--command', 'evident_fixture_command', '--apply', ...db], 0, env).data
  assert.equal(remote.stdout, 'ssh fixture output\n')
  const file = path.join(synced.mirror, 'results', 'runs.csv')
  assert.equal(fs.readFileSync(file, 'utf8'), 'dataset,method,seed,ACC\nDemo,Full,1,0.8\n')
  command(['results', 'import', '--task', task.id, '--file', file, '--apply', ...db])
  const [run] = command(['results', 'runs', '--task', task.id, ...db]).data.runs
  assert.equal(run.sourcePath, '/demo/results/runs.csv')
  assert.equal(run.source, server + run.sourcePath)
})
