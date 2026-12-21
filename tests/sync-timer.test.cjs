const test = require('node:test')
const assert = require('node:assert/strict')
const { scheduleSync, syncTimerCount, disposeFlow, autoDiscover } = require('../desktop/flow.cjs')
const { Store } = require('../desktop/store.cjs')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

function fakeStore(tasks) {
  return {
    get() {
      return { tasks }
    },
  }
}

test('没有同步配置时定时器数量为零', (t) => {
  t.after(() => disposeFlow())
  disposeFlow()
  scheduleSync(fakeStore([{ id: 't1', remote: 'host', syncMinutes: 0 }]), 'p1')
  assert.equal(syncTimerCount('p1'), 0)
  scheduleSync(fakeStore([{ id: 't2', path: 'C:/local' }]), 'p1')
  assert.equal(syncTimerCount('p1'), 0)
})

test('两个任务使用独立周期，改周期和停用即时生效', (t) => {
  t.after(() => disposeFlow())
  disposeFlow()
  const tasks = [
    { id: 'a', remote: 'host', syncMinutes: 5 },
    { id: 'b', remote: 'host', syncMinutes: 15 },
  ]
  const store = fakeStore(tasks)
  scheduleSync(store, 'p2')
  assert.equal(syncTimerCount('p2'), 2)
  tasks[0].syncMinutes = 8
  scheduleSync(store, 'p2')
  assert.equal(syncTimerCount('p2'), 2)
  tasks[1].syncMinutes = 0
  scheduleSync(store, 'p2')
  assert.equal(syncTimerCount('p2'), 1)
  tasks[0].syncMinutes = 0
  scheduleSync(store, 'p2')
  assert.equal(syncTimerCount('p2'), 0)
})

test('监视发现会跳过手动移除的任务路径', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-watch-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const keep = path.join(dir, 'Keep')
  const drop = path.join(dir, 'Drop')
  fs.mkdirSync(keep)
  fs.mkdirSync(drop)
  fs.writeFileSync(path.join(keep, 'TASK.md'), '# Keep\n')
  fs.writeFileSync(path.join(drop, 'TASK.md'), '# Drop\n')
  const store = new Store(':memory:')
  t.after(() => store.db.close())
  const id = store.list()[0].id
  const first = await autoDiscover(store, id, dir)
  assert.equal(first.added.length, 2)
  store.change(id, {
    field: 'tasks',
    value: store.get(id).tasks.filter((task) => task.path !== drop),
  })
  const again = await autoDiscover(store, id, dir, { rememberRoot: false })
  assert.equal(again.added.length, 0)
  assert.equal(store.get(id).tasks.some((task) => task.path === drop), false)
  const nested = path.join(dir, 'group', 'NewExp')
  fs.mkdirSync(nested, { recursive: true })
  fs.writeFileSync(path.join(nested, 'TASK.md'), '# NewExp\n')
  const found = await autoDiscover(store, id, dir, { rememberRoot: false })
  assert.ok(found.added.some((task) => task.path === nested))
})
