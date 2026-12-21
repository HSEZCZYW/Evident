const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Store } = require('../desktop/store.cjs')
const tools = require('../desktop/agent/tools.cjs')
const gateway = require('../desktop/agent/gateway.cjs')

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-tools-'))
  const store = new Store(path.join(dir, 'research.sqlite'))
  const project = store.create('工具测试')
  const taskDir = path.join(dir, 'exp-a')
  fs.mkdirSync(taskDir)
  store.change(project.id, {
    field: 'tasks',
    value: [{ id: 'task-a', title: '基线实验', path: taskDir, remote: false }],
  })
  store.change(project.id, {
    field: 'append',
    value: [
      {
        method: 'Full',
        dataset: 'Demo',
        seed: '1',
        metrics: { ACC: 0.8 },
        taskId: 'task-a',
      },
    ],
  })
  return { dir, store, project: store.get(project.id), taskDir }
}

test('只读工具返回当前项目的任务和结果，不含凭据字段', async () => {
  const { store, project } = fixture()
  const listed = await tools.execute('list_tasks', {}, { store, projectId: project.id, mode: 'ask' })
  assert.equal(listed.result[0].title, '基线实验')
  assert.equal(listed.result[0].password, undefined)
  const summary = await tools.execute('summarize_results', { dataset: 'Demo' }, { store, projectId: project.id, mode: 'ask' })
  assert.equal(summary.result.rows[0].cells.ACC.mean, 0.8)
  const notes = await tools.execute('check_results', { dataset: 'Demo' }, { store, projectId: project.id, mode: 'plan' })
  assert.ok(notes.result.notes.length > 0)
})

test('Ask 模式拒绝写入，Agent 写入必须确认且目录必须存在', async () => {
  const { store, project, taskDir } = fixture()
  await assert.rejects(
    () => tools.execute('save_plan', { title: '计划', text: '先核对种子' }, { store, projectId: project.id, mode: 'ask' }),
    /不能执行写入/,
  )
  const pending = await tools.execute(
    'create_task',
    { title: '新任务', path: taskDir },
    { store, projectId: project.id, mode: 'agent' },
  )
  assert.equal(pending.pending, true)
  assert.equal(store.get(project.id).tasks.length, 1)
  await assert.rejects(
    () =>
      tools.execute(
        'create_task',
        { title: '新任务', path: taskDir },
        { store, projectId: project.id, mode: 'agent', confirmed: true },
      ),
    /已经是实验任务/,
  )
  const nextDir = path.join(path.dirname(taskDir), 'exp-b')
  fs.mkdirSync(nextDir)
  const created = await tools.execute(
    'create_task',
    { title: '对照实验', path: nextDir },
    { store, projectId: project.id, mode: 'agent', confirmed: true },
  )
  assert.equal(created.result.title, '对照实验')
  assert.equal(store.get(project.id).tasks.length, 2)
})

test('打开页面只接受已知页面，并回传导航目标', async () => {
  const { store, project } = fixture()
  let opened = null
  const result = await tools.execute(
    'open_page',
    { page: 'results', taskId: 'task-a' },
    { store, projectId: project.id, mode: 'ask', navigate: (target) => (opened = target) },
  )
  assert.equal(result.result.opened, 'results')
  assert.deepEqual(opened, { page: 'results', taskId: 'task-a' })
  await assert.rejects(
    () => tools.execute('open_page', { page: 'secrets' }, { store, projectId: project.id, mode: 'ask' }),
    /不能打开这个页面/,
  )
})

test('配对比较按同一任务种子计算，确认后把报告写入 analysis 且不覆盖', async () => {
  const { store, project, taskDir } = fixture()
  store.change(project.id, {
    field: 'append',
    value: [{ method: 'Drop', dataset: 'Demo', seed: '1', metrics: { ACC: 0.6 }, taskId: 'task-a' }],
  })
  const compared = await tools.execute(
    'compare_methods',
    { dataset: 'Demo', metric: 'ACC', baseline: 'Full', variant: 'Drop', taskId: 'task-a' },
    { store, projectId: project.id, mode: 'ask' },
  )
  assert.equal(compared.result.wins, 0)
  assert.equal(compared.result.losses, 1)
  assert.ok(Math.abs(compared.result.difference + 0.2) < 1e-9)
  await assert.rejects(
    () => tools.execute('save_report', { taskId: 'task-a' }, { store, projectId: project.id, mode: 'ask' }),
    /不能执行写入/,
  )
  const pending = await tools.execute(
    'save_report',
    { taskId: 'task-a', dataset: 'Demo', metric: 'ACC', baseline: 'Full' },
    { store, projectId: project.id, mode: 'agent' },
  )
  assert.equal(pending.pending, true)
  assert.equal(fs.existsSync(path.join(taskDir, 'analysis')), false)
  const saved = await tools.execute(
    'save_report',
    { taskId: 'task-a', dataset: 'Demo', metric: 'ACC', baseline: 'Full' },
    { store, projectId: project.id, mode: 'agent', confirmed: true },
  )
  assert.ok(fs.existsSync(saved.result.path))
  const text = fs.readFileSync(saved.result.path, 'utf8')
  assert.match(text, /Full/)
  assert.match(text, /Drop/)
  const again = await tools.execute(
    'save_report',
    { taskId: 'task-a', dataset: 'Demo', metric: 'ACC', baseline: 'Full' },
    { store, projectId: project.id, mode: 'agent', confirmed: true },
  )
  assert.notEqual(again.result.path, saved.result.path)
  assert.ok(fs.existsSync(saved.result.path))
})

test('模拟模型在要求列出任务时先返回工具调用', async () => {
  const first = await gateway.complete({
    requestId: 'tool-1',
    settings: { provider: 'mock', stream: false },
    messages: [{ role: 'user', content: '请列出任务' }],
    signal: new AbortController().signal,
  })
  assert.equal(first.toolCalls[0].name, 'list_tasks')
  const second = await gateway.complete({
    requestId: 'tool-2',
    settings: { provider: 'mock', stream: false },
    messages: [
      { role: 'user', content: '请列出任务' },
      { role: 'tool', content: '[]' },
    ],
    signal: new AbortController().signal,
  })
  assert.match(second.text, /已根据软件数据完成查询/)
})
