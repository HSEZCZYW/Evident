'use strict'

const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { Store, record, sha } = require('../desktop/store.cjs')
const { main: cliMain } = require('../bin/evident.cjs')

let output = ''
let errors = ''
let originalOut
let originalErr

before(() => {
  originalOut = process.stdout.write
  originalErr = process.stderr.write
  process.stdout.write = (chunk, ...rest) => {
    if (typeof chunk !== 'string') return originalOut.call(process.stdout, chunk, ...rest)
    output += chunk
    return true
  }
  process.stderr.write = (chunk, ...rest) => {
    if (typeof chunk !== 'string') return originalErr.call(process.stderr, chunk, ...rest)
    errors += chunk
    return true
  }
})

after(() => {
  process.stdout.write = originalOut
  process.stderr.write = originalErr
})

async function cli(f, args) {
  output = ''
  errors = ''
  const code = await cliMain([...args, '--db', f.dbPath, '--json'])
  const parsed = output.trim() ? JSON.parse(output.trim()) : null
  return { code, parsed, output, errors }
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-evidence-'))
  const dbPath = path.join(dir, 'research.sqlite')
  const script = path.join(dir, 'train.py')
  fs.writeFileSync(script, 'print(1)\n')
  const version = sha(fs.readFileSync(script))
  const store = new Store(dbPath)
  const project = store.create('证据接线')
  const task = record({ title: '本地任务', path: dir })
  project.tasks = [task]
  store.save(project)
  const saved = store.change(project.id, {
    field: 'study',
    value: {
      op: 'add',
      study: {
        title: '证据方案', taskId: task.id, kind: 'ablation', datasetArgument: '',
        datasets: [{ name: 'D1', seeds: ['1', '2', '3'] }],
        variants: [{ method: 'Full', params: { weight: 1 } }, { method: 'Base', params: { weight: 0 } }],
      },
    },
  }).studies[0]
  const bound = store.change(project.id, {
    field: 'study', value: { op: 'bind', id: saved.id, script, version },
  }).studies[0]
  return {
    dir, dbPath, store, projectId: project.id, taskId: task.id, studyId: bound.id, version, script,
    cleanup() {
      try { store.close() } catch {}
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

function addRuns(f, list) {
  const project = f.store.get(f.projectId)
  project.runs.push(...list)
  f.store.save(project)
}

function run(f, method, seed, patch = {}) {
  return {
    id: 'run-' + method + '-' + seed,
    taskId: f.taskId, studyId: f.studyId, dataset: 'D1', method, seed: String(seed),
    params: { weight: method === 'Full' ? 1 : 0 }, metrics: { ACC: 0.8, loss: 0.2 },
    version: f.version, source: 'fixture', command: 'python train.py', ...patch,
  }
}

function writeJson(f, name, value) {
  const file = path.join(f.dir, name)
  fs.writeFileSync(file, JSON.stringify(value, null, 2))
  return file
}

test('execution show --conclusions 核对结论引用变化与共同种子，结果变化标记过期且不自动改稿', async () => {
  const f = setup()
  try {
    addRuns(f, [
      run(f, 'Full', 1), run(f, 'Full', 2),
      run(f, 'Base', 1), run(f, 'Base', 2), run(f, 'Base', 3),
    ])
    const spec = writeJson(f, 'conclusion.json', {
      taskId: f.taskId, dataset: 'D1', method: 'Full', baseline: 'Base',
      runIds: ['run-Full-1', 'run-Full-2'],
      baselineRunIds: ['run-Base-1', 'run-Base-2', 'run-Base-3'],
    })
    const fresh = await cli(f, ['execution', 'show', '--study', f.studyId, '--conclusions', spec])
    assert.equal(fresh.code, 0, fresh.output + fresh.errors)
    assert.equal(fresh.parsed.readOnly, true)
    assert.equal(fresh.parsed.data.conclusions.allFresh, true)
    assert.equal(fresh.parsed.data.conclusions.stale, false)
    assert.equal(fresh.parsed.data.conclusions.autoEdit, false)
    assert.deepEqual(fresh.parsed.data.conclusions.results[0].commonSeeds, ['1', '2'])
    assert.equal(fresh.parsed.data.conclusions.results[0].baseline, 'Base')
    assert.equal(fresh.parsed.data.conclusions.references[0].commonSeeds.length, 2)
    const built = writeJson(f, 'built-reference.json', fresh.parsed.data.conclusions.references)

    const project = f.store.get(f.projectId)
    project.runs.find((item) => item.id === 'run-Full-1').metrics = { ACC: 0.95, loss: 0.05 }
    f.store.save(project)
    const stale = await cli(f, ['execution', 'show', '--study', f.studyId, '--conclusions', built])
    assert.equal(stale.code, 0, stale.errors)
    assert.equal(stale.parsed.data.conclusions.stale, true)
    assert.equal(stale.parsed.data.conclusions.autoEdit, false)
    assert.ok(stale.parsed.data.conclusions.results[0].changed.some((item) => item.runId === 'run-Full-1' && item.fields.includes('metrics')))
    assert.deepEqual(stale.parsed.data.conclusions.results[0].commonSeeds, ['1', '2'])
  } finally {
    f.cleanup()
  }
})

test('execution import 默认只读预览，显式 --apply 绑定方案写入；重复幂等、冲突不覆盖、事务内重查', async () => {
  const f = setup()
  try {
    const attempt = 'a'.repeat(64) + '/attempt-' + 'b'.repeat(32)
    const file = writeJson(f, 'results.json', [{
      taskId: f.taskId, studyId: f.studyId, dataset: 'D1', method: 'Full', seed: '1',
      params: { weight: 1 }, metrics: { ACC: 0.81, loss: 0.19 }, version: f.version,
      attemptPath: attempt, command: 'python train.py --seed 1',
    }])
    const preview = await cli(f, ['execution', 'import', '--study', f.studyId, '--file', file])
    assert.equal(preview.code, 0, preview.output + preview.errors)
    assert.equal(preview.parsed.readOnly, true)
    assert.equal(preview.parsed.data.applied, false)
    assert.equal(preview.parsed.data.canApply, true)
    assert.equal(preview.parsed.data.acceptedCount, 1)
    assert.equal(preview.parsed.data.skippedCount, 0)
    assert.equal(Object.hasOwn(preview.parsed.data, 'acceptedRows'), false)
    assert.equal(f.store.get(f.projectId).runs.length, 0, '预览不得写入数据库')

    const applied = await cli(f, ['execution', 'import', '--study', f.studyId, '--file', file, '--apply'])
    assert.equal(applied.code, 0, applied.output + applied.errors)
    assert.equal(applied.parsed.data.applied, true)
    assert.equal(applied.parsed.data.appliedCount, 1)
    assert.equal(applied.parsed.data.runs[0].sourcePath, fs.realpathSync(file))
    assert.equal(applied.parsed.data.runs[0].sourceHash, sha(fs.readFileSync(file)))
    assert.equal(applied.parsed.data.runs[0].version, f.version)
    assert.equal(f.store.get(f.projectId).runs.length, 1)

    const duplicate = await cli(f, ['execution', 'import', '--study', f.studyId, '--file', file, '--apply'])
    assert.equal(duplicate.code, 0, duplicate.output + duplicate.errors)
    assert.equal(duplicate.parsed.data.appliedCount, 0)
    assert.equal(duplicate.parsed.data.acceptedCount, 0)
    assert.equal(duplicate.parsed.data.skippedCount, 1)
    assert.equal(duplicate.parsed.data.skipped[0].reason, 'duplicate-attempt')
    assert.equal(f.store.get(f.projectId).runs.length, 1, '重复导入保持幂等')

    const conflictFile = writeJson(f, 'conflict.json', [{
      taskId: f.taskId, studyId: f.studyId, dataset: 'D1', method: 'Full', seed: '1',
      params: { weight: 1 }, metrics: { ACC: 0.5, loss: 0.5 }, version: f.version,
    }])
    const conflictPreview = await cli(f, ['execution', 'import', '--study', f.studyId, '--file', conflictFile])
    assert.equal(conflictPreview.code, 0, conflictPreview.errors)
    assert.equal(conflictPreview.parsed.data.canApply, false)
    assert.equal(conflictPreview.parsed.data.conflicts[0].reason, 'result-conflict')
    const conflictApply = await cli(f, ['execution', 'import', '--study', f.studyId, '--file', conflictFile, '--apply'])
    assert.equal(conflictApply.code, 1)
    assert.equal(conflictApply.parsed.error.code, 'IMPORT_CONFLICT')
    const kept = f.store.get(f.projectId).runs.find((item) => item.id === 'run-Full-1') ||
      f.store.get(f.projectId).runs.find((item) => item.method === 'Full' && item.seed === '1')
    assert.notEqual(kept.metrics.ACC, 0.5, '冲突不覆盖旧结果')

    // 预览后写入竞争记录，--apply 事务内重查并拒绝覆盖。
    const raceFile = writeJson(f, 'race.json', [{
      taskId: f.taskId, studyId: f.studyId, dataset: 'D1', method: 'Full', seed: '2',
      params: { weight: 1 }, metrics: { ACC: 0.82, loss: 0.18 }, version: f.version,
      attemptPath: 'c'.repeat(64) + '/attempt-' + 'd'.repeat(32), command: 'python train.py --seed 2',
    }])
    const racePreview = await cli(f, ['execution', 'import', '--study', f.studyId, '--file', raceFile])
    assert.equal(racePreview.parsed.data.canApply, true)
    addRuns(f, [run(f, 'Full', 2, { id: 'race-existing', metrics: { ACC: 0.3, loss: 0.7 } })])
    const raced = await cli(f, ['execution', 'import', '--study', f.studyId, '--file', raceFile, '--apply'])
    assert.equal(raced.code, 1)
    assert.equal(raced.parsed.error.code, 'IMPORT_CONFLICT')
    const raceKept = f.store.get(f.projectId).runs.find((item) => item.id === 'race-existing')
    assert.equal(raceKept.metrics.ACC, 0.3)

    // 来源/版本无法证明时只预览并明确阻止写入。
    const blockedFile = writeJson(f, 'blocked.json', [
      {
        taskId: f.taskId, studyId: f.studyId, dataset: 'D1', method: 'Full', seed: '3',
        params: { weight: 1 }, metrics: { ACC: 0.7, loss: 0.3 }, version: f.version,
      },
      {
        taskId: f.taskId, studyId: f.studyId, dataset: 'D1', method: 'Base', seed: '1',
        params: { weight: 0 }, metrics: { ACC: 0.7, loss: 0.3 }, version: 'f'.repeat(64),
        command: 'python train.py --seed 1',
      },
    ])
    const beforeBlocked = f.store.get(f.projectId).runs.length
    const blockedPreview = await cli(f, ['execution', 'import', '--study', f.studyId, '--file', blockedFile])
    assert.equal(blockedPreview.code, 0, blockedPreview.errors)
    assert.equal(blockedPreview.parsed.data.canApply, false)
    assert.ok(blockedPreview.parsed.data.blockers.some((item) => item.code === 'missing-provenance'))
    assert.ok(blockedPreview.parsed.data.blockers.some((item) => item.code === 'version-mismatch'))
    const blockedApply = await cli(f, ['execution', 'import', '--study', f.studyId, '--file', blockedFile, '--apply'])
    assert.equal(blockedApply.code, 1)
    assert.equal(blockedApply.parsed.error.code, 'IMPORT_BLOCKED')
    assert.equal(f.store.get(f.projectId).runs.length, beforeBlocked, '阻止写入不得改动已有结果')
  } finally {
    f.cleanup()
  }
})

test('未绑定方案与方案范围外结果被阻止写入；CLI 能力列出新入口', async () => {
  const f = setup()
  try {
    const file = writeJson(f, 'outside.json', [{
      taskId: f.taskId, studyId: f.studyId, dataset: 'D2', method: 'Full', seed: '1',
      params: { weight: 1 }, metrics: { ACC: 0.9, loss: 0.1 }, version: f.version,
      command: 'python train.py --seed 1',
    }])
    const outside = await cli(f, ['execution', 'import', '--study', f.studyId, '--file', file, '--apply'])
    assert.equal(outside.code, 1)
    assert.equal(outside.parsed.error.code, 'IMPORT_BLOCKED')
    assert.equal(f.store.get(f.projectId).runs.length, 0)

    // 新建未绑定方案并通过直接写库准备，CLI 必须阻止。
    const project = f.store.get(f.projectId)
    const unbound = storeAddUnbound(f.store, project)
    const validFile = writeJson(f, 'valid.json', [{
      taskId: f.taskId, studyId: unbound.id, dataset: 'D1', method: 'Full', seed: '1',
      params: { weight: 1 }, metrics: { ACC: 0.9, loss: 0.1 }, version: f.version,
      command: 'python train.py --seed 1',
    }])
    const unboundPreview = await cli(f, ['execution', 'import', '--study', unbound.id, '--file', validFile])
    assert.equal(unboundPreview.code, 0, unboundPreview.errors)
    assert.equal(unboundPreview.parsed.data.canApply, false)
    assert.ok(unboundPreview.parsed.data.blockers.some((item) => item.code === 'study-unbound'))

    const caps = await cli(f, ['capabilities'])
    assert.ok(caps.parsed.data.commands.some((command) => command.name === 'execution import' && command.requiresApply === true))
    assert.ok(caps.parsed.data.commands.find((command) => command.name === 'execution show').usage.includes('--conclusions'))
  } finally {
    f.cleanup()
  }
})

function storeAddUnbound(store, project) {
  const next = { ...project, studies: [...(project.studies || [])] }
  const id = crypto.randomUUID()
  next.studies.push({
    id, at: new Date().toISOString(), title: '未绑定方案', taskId: project.tasks[0].id, kind: 'ablation',
    datasetArgument: '', datasets: [{ name: 'D1', seeds: ['1'] }], variants: [{ method: 'Full', params: { weight: 1 } }],
  })
  store.save(next)
  return { id }
}
