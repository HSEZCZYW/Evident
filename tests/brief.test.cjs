const test = require('node:test')
const assert = require('node:assert/strict')
const { researchBrief } = require('../desktop/brief.mjs')

test('空项目引导打开示例，已有任务则引导导入', () => {
  const start = researchBrief({ name: '我的研究', tasks: [], plans: [], directions: {} }, [], [])
  assert.equal(start.tone, 'start')
  assert.equal(start.action, 'example')
  const next = researchBrief(
    { name: '实验', tasks: [{ id: 't1', title: '基线' }], plans: [], directions: {} },
    [],
    [],
  )
  assert.equal(next.tone, 'import')
  assert.equal(next.action, 'import')
})

test('结论句只报告已导入均值和同种子配对，不写显著性', () => {
  const brief = researchBrief(
    { name: '对照', directions: {}, tasks: [], plans: [] },
    [
      { dataset: 'Demo', method: 'Full', seed: '1', taskId: 'a', metrics: { ACC: 0.9 } },
      { dataset: 'Demo', method: 'Drop', seed: '1', taskId: 'a', metrics: { ACC: 0.4 } },
      { dataset: 'Other', method: 'Full', seed: '1', taskId: 'a', metrics: { ACC: 0.1 } },
    ],
    [],
  )
  assert.equal(brief.tone, 'result')
  assert.equal(brief.dataset, 'Demo')
  assert.equal(brief.metric, 'ACC')
  assert.match(brief.sentence, /Full 在 Demo 上的 ACC 均值为 0\.9000/)
  assert.match(brief.sentence, /与 Drop 的同种子配对为 1 胜 0 负/)
  assert.doesNotMatch(brief.sentence, /显著/)
  assert.equal(brief.board[0].method, 'Full')
  assert.equal(brief.board[0].lead, true)
  assert.match(brief.markdown, /\| Full \| 0\.9000 \| 1 \|/)
})

test('运行中的队列优先于结果摘要', () => {
  const brief = researchBrief(
    { name: '对照', directions: {}, tasks: [], plans: [] },
    [{ dataset: 'Demo', method: 'Full', seed: '1', metrics: { ACC: 0.9 } }],
    [{ id: 'j1', status: 'running' }],
  )
  assert.equal(brief.tone, 'running')
  assert.equal(brief.action, 'experiments')
})
