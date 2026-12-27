const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { createHash } = require('node:crypto')
const scheduler = require('../desktop/scheduler.cjs')
const flowModule = require('../desktop/flow.cjs')
const { flow, scanRoot, staleImports, writeFresh } = flowModule
const { summarizeItems } = require('../desktop/workspace.cjs')
const { Store } = require('../desktop/store.cjs')

const flush = () => new Promise((resolve) => setImmediate(resolve))
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function withModules(mocks, fn) {
  const original = Module._load
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request]
    return original.call(this, request, parent, isMain)
  }
  try {
    return await fn()
  } finally {
    Module._load = original
  }
}

function makeStore(project) {
  let state = {
    id: project.id || 'p1',
    tasks: (project.tasks || []).map((task) => ({ ...task })),
    runs: project.runs || [],
  }
  return {
    get(id) {
      if (!state || state.id !== id) throw Error('找不到项目')
      return state
    },
    save(next) {
      state = next
      return state
    },
    updateTaskRuntime(id, taskId, patch, guard) {
      if (!state || state.id !== id) return null
      const task = (state.tasks || []).find((item) => item.id === taskId)
      if (!task || (typeof guard === 'function' && !guard(task))) return null
      let changed = false
      for (const field of ['mirror', 'mirrorFiles', 'lastSync', 'lastSyncFiles', 'syncError']) {
        if (Object.prototype.hasOwnProperty.call(patch, field)) {
          task[field] = patch[field]
          changed = true
        }
      }
      return changed ? state : null
    },
  }
}

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('只对合法间隔的远程任务创建独立计时器，并清理更新/移除/dispose', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  t.after(() => scheduler.disposeSchedules())
  const calls = []
  const mirror = {
    async syncMirror(store, projectId, task) {
      calls.push(task.id)
      return {
        mirror: '/mirror/' + task.id,
        copied: ['a.csv'],
        summary: { results: 1 },
        mirrorFiles: [{ relative: 'results/a.csv', stored: 'results/a.csv', hash: 'h' }],
      }
    },
  }
  await withModules({ './mirror.cjs': mirror }, async () => {
    const store = makeStore({
      tasks: [
        { id: 'ok', path: '/remote/ok', remote: 'u@h:22', syncMinutes: 5 },
        { id: 'disabled', path: '/remote/d', remote: 'u@h:22', syncMinutes: 0 },
        { id: 'empty', path: '/remote/e', remote: 'u@h:22', syncMinutes: '' },
        { id: 'text', path: '/remote/t', remote: 'u@h:22', syncMinutes: '5' },
        { id: 'float', path: '/remote/f', remote: 'u@h:22', syncMinutes: 1.5 },
        { id: 'overflow', path: '/remote/o', remote: 'u@h:22', syncMinutes: 35792 },
        { id: 'local', path: '/local', remote: '', syncMinutes: 5 },
      ],
    })
    scheduler.reconcileSchedules(store, 'p1', null)
    t.mock.timers.tick(5 * 60 * 1000 - 1)
    await flush()
    assert.deepEqual(calls, [])
    t.mock.timers.tick(1)
    await flush()
    assert.deepEqual(calls, ['ok'])
    assert.equal(store.get('p1').tasks[0].mirror, '/mirror/ok')
    assert.equal(store.get('p1').tasks[0].lastSyncFiles, 1)

    // update interval immediately replaces old timer
    store.get('p1').tasks[0].syncMinutes = 10
    scheduler.reconcileSchedules(store, 'p1', null)
    t.mock.timers.tick(5 * 60 * 1000)
    await flush()
    assert.deepEqual(calls, ['ok'])
    t.mock.timers.tick(5 * 60 * 1000)
    await flush()
    assert.deepEqual(calls, ['ok', 'ok'])

    // disable and delete clear timers
    store.get('p1').tasks[0].syncMinutes = 0
    scheduler.reconcileSchedules(store, 'p1', null)
    t.mock.timers.tick(30 * 60 * 1000)
    await flush()
    assert.deepEqual(calls, ['ok', 'ok'])
    store.get('p1').tasks[0].syncMinutes = 1
    scheduler.reconcileSchedules(store, 'p1', null)
    store.get('p1').tasks = store.get('p1').tasks.filter((task) => task.id !== 'ok')
    scheduler.reconcileSchedules(store, 'p1', null)
    t.mock.timers.tick(10 * 60 * 1000)
    await flush()
    assert.deepEqual(calls, ['ok', 'ok'])

    // maximum legal interval remains bounded and dispose clears all
    store.get('p1').tasks.push({ id: 'max', path: '/remote/m', remote: 'u@h:22', syncMinutes: 35791 })
    scheduler.reconcileSchedules(store, 'p1', null)
    t.mock.timers.tick(35791 * 60 * 1000 - 1)
    await flush()
    assert.deepEqual(calls, ['ok', 'ok'])
    t.mock.timers.tick(1)
    await flush()
    assert.deepEqual(calls, ['ok', 'ok', 'max'])
    const busy = makeStore({
      tasks: [{ id: 'timer', path: '/remote/x', remote: 'u@h:22', syncMinutes: 1 }],
    })
    scheduler.reconcileSchedules(busy, 'p1', null)
    scheduler.disposeSchedules()
    t.mock.timers.tick(10 * 60 * 1000)
    await flush()
    assert.deepEqual(calls, ['ok', 'ok', 'max'])
  })
})

test('手动和定时共用同一在途 Promise，慢同步不重叠', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  t.after(() => scheduler.disposeSchedules())
  let running = 0
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const mirror = {
    syncMirror() {
      running++
      return gate.then(() => ({
        mirror: '/mirror/t',
        copied: ['one.csv'],
        summary: {},
        mirrorFiles: [],
      }))
    },
  }
  await withModules({ './mirror.cjs': mirror }, async () => {
    const store = makeStore({
      tasks: [{ id: 't', path: '/remote/t', remote: 'u@h:22', syncMinutes: 1 }],
    })
    scheduler.reconcileSchedules(store, 'p1', null)
    const manual = scheduler.runSync(store, 'p1', 't', null)
    const again = scheduler.runSync(store, 'p1', 't', null)
    assert.equal(manual, again)
    t.mock.timers.tick(60 * 1000)
    t.mock.timers.tick(60 * 1000)
    await flush()
    assert.equal(running, 1)
    release()
    const result = await manual
    assert.equal(result.mirror, '/mirror/t')
    assert.equal(store.get('p1').tasks[0].lastSyncFiles, 1)
    await flush()
    const next = scheduler.runSync(store, 'p1', 't', null)
    assert.notEqual(next, manual)
    release()
    await next
  })
})

test('失败写入 syncError 且可重试，成功清空错误并保留最新任务状态', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  t.after(() => scheduler.disposeSchedules())
  let attempt = 0
  const mirror = {
    async syncMirror() {
      attempt++
      if (attempt === 1) throw Error('网络中断')
      return {
        mirror: '/mirror/r',
        copied: ['a.csv', 'b.csv'],
        summary: { results: 2 },
        mirrorFiles: [{ relative: 'results/a.csv', stored: 'results/a.csv', hash: 'h1' }],
      }
    },
  }
  await withModules({ './mirror.cjs': mirror }, async () => {
    const store = makeStore({
      tasks: [{ id: 'r', title: '旧标题', path: '/remote/r', remote: 'u@h:22', syncMinutes: 1 }],
    })
    await assert.rejects(scheduler.runSync(store, 'p1', 'r', null), /网络中断/)
    const failed = store.get('p1').tasks[0]
    assert.equal(failed.syncError, '网络中断')
    assert.equal(failed.mirror, undefined)
    failed.title = '用户刚编辑'
    const result = await scheduler.runSync(store, 'p1', 'r', null)
    assert.equal(result.copied.length, 2)
    const latest = store.get('p1').tasks[0]
    assert.equal(latest.title, '用户刚编辑')
    assert.equal(latest.mirror, '/mirror/r')
    assert.equal(latest.lastSyncFiles, 2)
    assert.equal(latest.syncError, '')
    assert.deepEqual(latest.mirrorFiles, [{ relative: 'results/a.csv', stored: 'results/a.csv', hash: 'h1' }])
    assert.ok(latest.lastSync)

    // scheduled retry also works after a failure
    attempt = 0
    scheduler.reconcileSchedules(store, 'p1', null)
    t.mock.timers.tick(60 * 1000)
    await flush()
    assert.equal(store.get('p1').tasks[0].syncError, '网络中断')
    t.mock.timers.tick(60 * 1000)
    await flush()
    assert.equal(store.get('p1').tasks[0].syncError, '')
    assert.equal(attempt, 2)
  })
})

test('同步期间任务被删除或重绑时不写回主进程字段', async () => {
  for (const mode of ['deleted', 'rebound']) {
    const gate = deferred()
    const mirror = {
      syncMirror() {
        return gate.promise
      },
    }
    await withModules({ './mirror.cjs': mirror }, async () => {
      const store = makeStore({
        tasks: [{ id: 'x', path: '/remote/x', remote: 'u@h:22', syncMinutes: 5 }],
      })
      const pending = scheduler.runSync(store, 'p1', 'x', null)
      const target = store.get('p1').tasks[0]
      if (mode === 'deleted') store.get('p1').tasks = []
      else {
        target.remote = 'other@host:22'
        target.path = '/remote/other'
      }
      gate.resolve({
        mirror: '/mirror/x',
        copied: ['a.csv'],
        summary: {},
        mirrorFiles: [{ relative: 'a.csv', stored: 'a.csv', hash: 'h' }],
      })
      await pending
      if (mode === 'deleted') assert.equal(store.get('p1').tasks.length, 0)
      else {
        const latest = store.get('p1').tasks[0]
        assert.equal(latest.remote, 'other@host:22')
        assert.equal(latest.mirror, undefined)
        assert.equal(latest.lastSync, undefined)
        assert.equal(latest.mirrorFiles, undefined)
      }
    })
  }
})

test('Store 保留主进程字段并拒绝备份/IPC 注入镜像路径和非法定时', async () => {
  const domainStub = {
    checkMetrics(metrics) {
      if (!metrics || !Object.keys(metrics).length) throw Error('指标无效')
      return metrics
    },
  }
  await withModules({ './domain.mjs': domainStub }, async () => {
    const store = new Store(':memory:')
    try {
      const id = store.list()[0].id
      store.change(id, {
        field: 'tasks',
        value: [
          { id: 't1', title: 'A', path: '/remote/a', remote: 'u@h:22', syncMinutes: 5 },
          { id: 't2', title: 'B', path: '/local/b', remote: '', syncMinutes: 35792, mirror: '/evil' },
        ],
      })
      let project = store.get(id)
      assert.equal(project.tasks[0].syncMinutes, 5)
      assert.equal(project.tasks[1].syncMinutes, 0)
      assert.equal(project.tasks[1].mirror, undefined)
      assert.equal(project.tasks[0].syncError, '')
      assert.equal(project.tasks[1].syncError, '')
      store.updateTaskRuntime(id, 't1', {
        mirror: '/trusted/mirror',
        mirrorFiles: [{ relative: 'a.csv', stored: 'a.csv', hash: 'h' }],
        lastSync: '2026-01-01T00:00:00.000Z',
        lastSyncFiles: 1,
        syncError: '',
      })
      // stale frontend change cannot overwrite runtime fields or inject mirror
      store.change(id, {
        field: 'tasks',
        value: [
          { id: 't1', title: 'A edited', path: '/remote/a', remote: 'u@h:22', mirror: '/evil2', syncMinutes: 5 },
          { id: 't3', title: 'C', path: '/local/c', remote: '', mirrorFiles: [{ relative: 'x', stored: '..', hash: 'x' }] },
        ],
      })
      project = store.get(id)
      const t1 = project.tasks.find((task) => task.id === 't1')
      assert.equal(t1.title, 'A edited')
      assert.equal(t1.mirror, '/trusted/mirror')
      assert.equal(t1.lastSyncFiles, 1)
      assert.deepEqual(t1.mirrorFiles, [{ relative: 'a.csv', stored: 'a.csv', hash: 'h' }])
      const t3 = project.tasks.find((task) => task.id === 't3')
      assert.equal(t3.mirror, undefined)
      assert.equal(t3.mirrorFiles, undefined)
      // rebind drops old mirror fields
      store.change(id, {
        field: 'tasks',
        value: [
          { id: 't1', title: 'A', path: '/remote/new', remote: 'other@host:22', mirror: '/evil3', syncMinutes: 5 },
        ],
      })
      project = store.get(id)
      assert.equal(project.tasks[0].mirror, undefined)
      assert.equal(project.tasks[0].mirrorFiles, undefined)
      // restore strips mirror paths and timers
      const backup = {
        schema: 1,
        data: {
          ...store.get(id),
          tasks: [
            {
              id: 'r1',
              title: 'Restored',
              path: '/remote/r',
              remote: 'u@h:22',
              mirror: '/evil',
              mirrorFiles: [{ relative: 'a', stored: 'a', hash: 'h' }],
              lastSync: 'x',
              syncMinutes: 1,
            },
          ],
        },
      }
      const restored = store.restore(JSON.stringify(backup))
      assert.equal(restored.tasks[0].mirror, undefined)
      assert.equal(restored.tasks[0].mirrorFiles, undefined)
      assert.equal(restored.tasks[0].syncMinutes, 0)
    } finally {
      store.db.close()
    }
  })
})

test('scanRoot 过滤 .plot.json、内部结果目录并保持扫描总量有界', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-scan-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'A01', 'results'), { recursive: true })
  fs.writeFileSync(path.join(root, 'A01', 'TASK.md'), '# A01\n')
  fs.writeFileSync(path.join(root, 'A01', 'results', 'TASK.md'), '# inner\n')
  fs.writeFileSync(path.join(root, 'only-plot.plot.json'), '{"rows":[]}')
  fs.mkdirSync(path.join(root, 'PlotOnly'))
  fs.writeFileSync(path.join(root, 'PlotOnly', 'figure.plot.json'), '{"rows":[]}')
  const { found } = await scanRoot(root, { depth: 2 })
  assert.deepEqual(
    found.map((item) => item.name),
    ['A01'],
  )
  assert.ok(!found.some((item) => item.path.includes(path.join('A01', 'results'))))
  assert.ok(!found.some((item) => item.name === 'PlotOnly'))
  for (let i = 0; i < 12; i++) {
    fs.mkdirSync(path.join(root, 'T' + i))
    fs.writeFileSync(path.join(root, 'T' + i, 'TASK.md'), '# t\n')
  }
  const bounded = await scanRoot(root, { depth: 2, limit: 4 })
  assert.ok(bounded.found.length <= 4)
})

test('discoverRoot 持久化 autoRoots 并遵守 ignoredTaskPaths', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-discover-'))
  const cleanup = () => flowModule.disposeFlow()
  try {
    fs.mkdirSync(path.join(root, 'A01'))
    fs.writeFileSync(path.join(root, 'A01', 'TASK.md'), '# A01\n')
    fs.mkdirSync(path.join(root, 'B02'))
    fs.writeFileSync(path.join(root, 'B02', 'TASK.md'), '# B02\n')
    const store = makeStore({ id: 'p1', tasks: [], runs: [], autoRoots: [], watchRoots: [] })
    store.change = (id, { field, value }) => {
      const project = store.get(id)
      if (field === 'tasks') {
        const prev = project.tasks || []
        const kept = new Set(value.map((task) => task.id))
        const ignored = new Set(project.ignoredTaskPaths || [])
        for (const task of prev) if (!task.remote && !kept.has(task.id)) ignored.add(task.path)
        for (const task of value) if (!task.remote) ignored.delete(task.path)
        project.ignoredTaskPaths = [...ignored]
        project.tasks = value.map((task) => ({ syncMinutes: 0, ...task }))
      } else project[field] = value
      return project
    }
    let result = await flow({ id: 'p1', op: 'discoverRoot', root }, { store, win: null })
    assert.deepEqual(result.added.map((task) => task.title).sort(), ['A01', 'B02'])
    let project = store.get('p1')
    assert.deepEqual(project.autoRoots, [root])
    const a01 = project.tasks.find((task) => task.title === 'A01')
    // user removes A01, then watches root again; ignored path blocks re-add
    store.change('p1', { field: 'tasks', value: project.tasks.filter((task) => task.id !== a01.id) })
    result = await flow({ id: 'p1', op: 'discoverRoot', root }, { store, win: null })
    assert.equal(result.added.length, 0)
    project = store.get('p1')
    assert.ok(!project.tasks.some((task) => task.path === a01.path))
  } finally {
    cleanup()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('inspectTask 与 summarizeItems 符合任务列表契约并排除 .plot.json', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-inspect-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'figures'), { recursive: true })
  fs.mkdirSync(path.join(root, 'results'), { recursive: true })
  fs.writeFileSync(path.join(root, 'TASK.md'), 'status: done\n')
  fs.writeFileSync(path.join(root, 'figures', 'a.plot.json'), '{"rows":[]}')
  fs.writeFileSync(path.join(root, 'results', 'runs.csv'), 'dataset,method,seed,ACC\nCora,Full,1,0.8\n')
  const store = makeStore({
    id: 'p1',
    tasks: [{ id: 't1', title: 'local', path: root, remote: '' }],
    runs: [],
  })
  const summary = await flow({ id: 'p1', op: 'inspectTask', taskId: 't1' }, { store, win: null })
  assert.equal(summary.offline, false)
  assert.equal(summary.finished, true)
  assert.equal(summary.results, 1)
  const plot = summary.items.find((item) => item.name === 'a.plot.json')
  assert.equal(plot.remote, '')
  assert.equal(plot.relative, 'figures/a.plot.json')
  assert.equal(plot.sourcePath, path.join(root, 'figures', 'a.plot.json'))
  const csv = summary.items.find((item) => item.name === 'runs.csv')
  assert.equal(csv.relative, 'results/runs.csv')
  const viaHelper = await summarizeItems(summary.items, async () => 'status: done\n')
  assert.equal(viaHelper.results, 1)
  assert.equal(viaHelper.finished, true)
})

test('local inspection keeps the selected root when the OS expands a directory alias', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-alias-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const actual = path.join(base, 'full directory name')
  const root = path.join(base, 'alias')
  fs.mkdirSync(path.join(actual, 'results'), { recursive: true })
  fs.writeFileSync(path.join(actual, 'results', 'runs.csv'), 'dataset,method,seed,ACC\nD,M,1,0.8\n')
  fs.symlinkSync(actual, root, process.platform === 'win32' ? 'junction' : 'dir')
  const store = makeStore({ id: 'p', tasks: [{ id: 't', title: 'Local', path: root, remote: '' }], runs: [] })
  const summary = await flow({ id: 'p', op: 'inspectTask', taskId: 't' }, { store, win: null })
  assert.equal(summary.items[0].relative, 'results/runs.csv')
  assert.equal(summary.items[0].path, path.join(root, 'results', 'runs.csv'))
  assert.equal(summary.items[0].sourcePath, summary.items[0].path)
})

test('stale 按完整路径精确匹配且忽略绘图配置', () => {
  const task = { id: 't1' }
  const oldHash = 'old'
  const files = [
    { path: '/a/runs.csv', name: 'runs.csv', hash: 'new-a' },
    { path: '/b/runs.csv', name: 'runs.csv', hash: 'new-b' },
    { path: '/a/fig.plot.json', name: 'fig.plot.json', hash: 'x' },
  ]
  const runs = [{ taskId: 't1', sourcePath: '/a/runs.csv', source: '/a/runs.csv', sourceHash: oldHash, at: '2026-01-01' }]
  const stale = staleImports(task, runs, files)
  assert.deepEqual(stale.map((file) => file.path), ['/a/runs.csv'])
})

test('importCsv 保留显式 taskId、统一原始字节哈希并映射镜像来源', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-import-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const mirror = path.join(root, 'mirror')
  fs.mkdirSync(path.join(mirror, 'results'), { recursive: true })
  const physical = path.join(mirror, 'results', 'runs.csv')
  const raw = Buffer.from('\uFEFFdataset,method,seed,ACC\nCora,Full,1,0.8\n', 'utf8')
  fs.writeFileSync(physical, raw)
  const task = {
    id: 't1',
    path: '/home/u/exp',
    remote: 'u@h:22',
    mirror,
    mirrorFiles: [{ relative: 'results/runs.csv', stored: 'results/runs.csv', hash: sha(raw) }],
  }
  const store = makeStore({ id: 'p1', tasks: [task], runs: [] })
  const domainStub = {
    parseRuns(text, file) {
      assert.ok(!text.startsWith('\uFEFF'))
      return [
        { dataset: 'Cora', method: 'Full', seed: '1', metrics: { ACC: 0.8 }, source: file, taskId: 'explicit' },
        { dataset: 'Cora', method: 'Drop', seed: '1', metrics: { ACC: 0.7 }, source: file },
      ]
    },
  }
  const mirrorStub = {
    resultSource(task, file) {
      return file === physical
        ? '/home/u/exp/results/runs.csv'
        : file
    },
  }
  await withModules({ './domain.mjs': domainStub, './mirror.cjs': mirrorStub }, async () => {
    const runs = await flow({ id: 'p1', op: 'importCsv', taskId: 't1', file: physical }, { store, win: null })
    assert.equal(runs.length, 2)
    assert.equal(runs[0].taskId, 'explicit')
    assert.equal(runs[1].taskId, 't1')
    assert.equal(runs[0].sourcePath, '/home/u/exp/results/runs.csv')
    assert.equal(runs[0].sourceHash, sha(raw))
    assert.ok(runs[0].importedAt)
    await assert.rejects(
      flow({ id: 'p1', op: 'importCsv', taskId: 't1', file: path.join(mirror, 'results', 'x.plot.json') }, { store, win: null }),
      /绘图配置/,
    )
  })
})

test('readPlot 只读取任务下 .plot.json，saveReport 安全独占写入', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-files-'))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-outside-'))
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  })
  const figures = path.join(root, 'figures')
  fs.mkdirSync(figures, { recursive: true })
  const plotFile = path.join(figures, 'a.plot.json')
  const payload = { rows: [{ x: 1 }], config: { kind: 'scatter' }, source: 'a.csv', savedAt: '2026-01-01' }
  fs.writeFileSync(plotFile, '\uFEFF' + JSON.stringify(payload))
  const store = makeStore({
    id: 'p1',
    tasks: [{ id: 't1', title: 'local', path: root, remote: '' }],
    runs: [],
  })
  const parsed = await flow({ id: 'p1', op: 'readPlot', taskId: 't1', file: plotFile }, { store, win: null })
  assert.deepEqual(parsed, payload)
  await assert.rejects(
    flow({ id: 'p1', op: 'readPlot', taskId: 't1', file: path.join(root, 'TASK.txt') }, { store, win: null }),
    /plot\.json/,
  )
  const outsidePlot = path.join(outside, 'evil.plot.json')
  fs.writeFileSync(outsidePlot, JSON.stringify(payload))
  await assert.rejects(
    flow({ id: 'p1', op: 'readPlot', taskId: 't1', file: outsidePlot }, { store, win: null }),
    /任务目录/,
  )

  const first = await flow({ id: 'p1', op: 'saveReport', taskId: 't1', text: 'v1', name: 'report.md' }, { store, win: null })
  const second = await flow({ id: 'p1', op: 'saveReport', taskId: 't1', text: 'v2', name: 'report.md' }, { store, win: null })
  assert.equal(path.dirname(first), path.join(root, 'analysis'))
  assert.equal(fs.readFileSync(first, 'utf8'), 'v1')
  assert.notEqual(first, second)
  assert.equal(fs.readFileSync(second, 'utf8'), 'v2')
  await assert.rejects(
    flow({ id: 'p1', op: 'saveReport', taskId: 't1', text: 'x', name: '../evil.md' }, { store, win: null }),
    /文件名|非法/,
  )
  const fresh = await writeFresh(path.join(root, 'analysis', 'report.md'), Buffer.from('v3'))
  assert.equal(path.dirname(fresh), path.join(root, 'analysis'))
  assert.equal(fs.readFileSync(fresh, 'utf8'), 'v3')
})

test('archivePlot 只向绘图归档模块传入约定参数和安全 figures 目录', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-archive-'))
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-resources-'))
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(resources, { recursive: true, force: true })
  })
  let captured
  const archive = {
    async archivePlot(params) {
      captured = params
      return { png: path.join(params.dir, 'a.png'), pdf: '', config: '', script: '' }
    },
  }
  const store = makeStore({
    id: 'p1',
    tasks: [{ id: 't1', title: 'local', path: root, remote: '' }],
    runs: [],
  })
  const oldResources = process.resourcesPath
  await withModules(
    { './plot-archive.cjs': archive, electron: { app: { isPackaged: true } } },
    async () => {
      process.resourcesPath = resources
      try {
        await flow(
          {
            id: 'p1',
            op: 'archivePlot',
            taskId: 't1',
            dir: '/evil/frontend',
            script: 'custom.py',
            name: 'a',
            rows: [1],
            config: { kind: 'scatter' },
            source: 'src.csv',
            png: 'data:image/png;base64,AA==',
            pdf: 'AA==',
          },
          { store, win: null },
        )
      } finally {
        if (oldResources === undefined) delete process.resourcesPath
        else process.resourcesPath = oldResources
      }
    },
  )
  assert.equal(captured.dir, path.join(root, 'figures'))
  assert.equal(captured.workerPath, path.join(resources, 'plot.py'))
  assert.deepEqual(Object.keys(captured).sort(), [
    'config',
    'dir',
    'name',
    'pdf',
    'png',
    'rows',
    'source',
    'workerPath',
  ])
  await assert.rejects(
    flow({ id: 'p1', op: 'writeLocal', file: path.join(root, 'x'), text: 'x' }, { store, win: null }),
    /无效流程操作/,
  )
})
