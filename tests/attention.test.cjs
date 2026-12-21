const test = require('node:test')
const assert = require('node:assert/strict')
const { attention } = require('../desktop/domain.mjs')

test('工作台提醒列出同步失败、运行失败、过期计划和未绑定记录', () => {
  const items = attention(
    {
      tasks: [{ id: 't1', title: '远程实验', syncError: '连接中断' }],
      plans: [
        { id: 'p1', title: '补种子', due: '2026-12-01', done: false },
        { id: 'p2', title: '已完成', due: '2026-12-01', done: true },
        { id: 'p3', title: '未到期', due: '2026-12-30', done: false },
      ],
    },
    [
      { taskId: 't1', excluded: false },
      { taskId: '', excluded: false },
      { excluded: false },
    ],
    [{ id: 'j1', method: 'Full', status: 'failed', error: '退出码 1', dataset: 'Demo', seed: '2' }],
    '2026-12-21',
  )
  assert.deepEqual(
    items.map((item) => item.kind),
    ['sync', 'job', 'plan', 'unbound'],
  )
  assert.equal(items[0].taskId, 't1')
  assert.match(items[3].title, /2 条/)
})
