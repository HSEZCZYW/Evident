'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const core = require('../desktop/continuity.mjs')
const { Store } = require('../desktop/store.cjs')
const agent = require('../desktop/agent/index.cjs')
const tools = require('../desktop/agent/tools.cjs')
const skills = require('../desktop/agent/skills.cjs')
const sessions = require('../desktop/agent/sessions.cjs')
const general = require('../desktop/chat-scope.json')

let stampCounter = 0

function seed(store, id, value, jobs = []) {
  const project = store.get(id)
  const record = (item) => ({
    ...item,
    id: 'rec-' + (++stampCounter) + '-' + randomUUID().slice(0, 8),
    at: new Date(Date.UTC(2026, 0, 1, 0, 0, stampCounter)).toISOString(),
  })
  const next = core.applyContinuityAction(project, value, record, jobs)
  store.save({ ...project, continuity: next })
  return next
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-continuity-'))
  const store = new Store(':memory:')
  t.after(() => {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const id = store.create('合成续接项目').id
  const dirA = path.join(root, 'lab-a-secret')
  const dirB = path.join(root, 'lab-b-secret')
  fs.mkdirSync(dirA)
  fs.mkdirSync(dirB)
  store.change(id, { field: 'tasks', value: [
    { id: 'A', title: '任务甲', path: dirA, remote: false },
    { id: 'B', title: '任务乙', path: dirB, remote: false },
  ] })
  const version = 'a'.repeat(64)
  store.change(id, { field: 'study', value: { op: 'add', study: {
    title: '方案甲', taskId: 'A', kind: 'custom', datasetArgument: 'dataset',
    datasets: [{ name: 'Demo', seeds: ['1'] }],
    variants: [{ method: 'M', params: { hyper: 'TOP_SECRET_PARAM' } }],
  } } })
  const studyA = store.get(id).studies.find((item) => item.taskId === 'A')
  store.change(id, { field: 'study', value: {
    op: 'bind', id: studyA.id, script: '/secret-path/run.py', version,
  } })
  store.change(id, { field: 'study', value: { op: 'add', study: {
    title: '方案乙', taskId: 'B', kind: 'custom', datasetArgument: 'dataset',
    datasets: [{ name: 'Demo', seeds: ['1'] }], variants: [{ method: 'M', params: {} }],
  } } })
  const studyB = store.get(id).studies.find((item) => item.taskId === 'B')
  store.change(id, { field: 'study', value: {
    op: 'bind', id: studyB.id, script: '/secret-path/run-b.py', version,
  } })
  store.change(id, { field: 'append', value: [
    { taskId: 'A', studyId: studyA.id, dataset: 'Demo', method: 'M', seed: '1',
      metrics: { ACC: 0.8 }, params: { dataset: 'Demo', hyper: 'TOP_SECRET_PARAM' }, version },
    { taskId: 'B', dataset: 'Demo', method: 'M', seed: '1',
      metrics: { ACC: 0.7 }, params: { dataset: 'Demo' } },
  ] })
  const current = store.get(id)
  return {
    root, store, id, dirA, dirB,
    studyA: current.studies.find((item) => item.taskId === 'A'),
    studyB: current.studies.find((item) => item.taskId === 'B'),
  }
}

test('get_handoff 需要明确的方案和合法任务范围，且不能跨当前已选任务', async (t) => {
  const { store, id, studyA } = fixture(t)
  const ctxA = { store, projectId: id, mode: 'ask', taskId: 'A' }
  await assert.rejects(() => tools.execute('get_handoff', {}, ctxA), /明确指定实验方案/)
  await assert.rejects(() => tools.execute('get_handoff', { studyId: studyA.id },
    { store, projectId: id, mode: 'ask' }), /明确指定实验任务/)
  await assert.rejects(() => tools.execute('get_handoff',
    { studyId: studyA.id, taskId: 'B' }, ctxA), /当前已选任务/)
  await assert.rejects(() => tools.execute('get_handoff',
    { studyId: studyA.id }, { store, projectId: id, mode: 'ask', taskId: 'B' }), /不匹配/)
  await assert.rejects(() => tools.execute('get_handoff',
    { studyId: studyA.id, taskId: 'missing' }, { store, projectId: id, mode: 'ask' }), /找不到实验任务/)
  await assert.rejects(() => tools.execute('get_handoff',
    { studyId: 'missing' }, ctxA), /找不到实验方案/)
  const explicit = await tools.execute('get_handoff',
    { studyId: studyA.id, taskId: 'A' }, { store, projectId: id, mode: 'ask' })
  assert.equal(explicit.name, 'get_handoff')
  assert.equal(explicit.result.taskId, 'A')
  assert.equal(explicit.result.studyId, studyA.id)
  const scoped = await tools.execute('get_handoff', { studyId: studyA.id }, ctxA)
  assert.equal(scoped.result.taskId, 'A')
})

test('get_handoff 只返回有限安全摘要，不含路径、参数、密钥、检查点或签名', async (t) => {
  const { store, id, studyA, dirA } = fixture(t)
  seed(store, id, { op: 'addRule', taskId: '', text: '项目级提示', action: 'all', kind: 'note' })
  seed(store, id, {
    op: 'addRule', taskId: 'A', text: '续跑前核对种子 sk-abcdefghijk', action: 'resume', kind: 'note',
  })
  const seeded = seed(store, id, {
    op: 'checkpoint', taskId: 'A', studyId: studyA.id,
    goal: '完成主实验', next: '继续剩余运行', reason: '上次中断',
  }, store.jobs(id))
  const checkpoint = seeded.checkpoints[0]
  const result = await tools.execute('get_handoff',
    { studyId: studyA.id }, { store, projectId: id, mode: 'ask', taskId: 'A' })
  const data = result.result
  assert.equal(data.canShare, true)
  assert.equal(data.taskTitle, '任务甲')
  assert.equal(data.studyTitle, '方案甲')
  assert.equal(data.remote, false)
  assert.equal(data.counts.done, 1)
  assert.ok(typeof data.markdown === 'string' && data.markdown.length > 0)
  assert.ok(data.rules.some((rule) => rule.text === '项目级提示'))
  assert.ok(data.rules.some((rule) => rule.text.includes('续跑前核对种子')))
  for (const row of data.rows) {
    assert.deepEqual(Object.keys(row).sort(),
      ['dataset', 'jobId', 'method', 'resultId', 'seed', 'status'])
  }
  const serialized = JSON.stringify(data)
  assert.equal('checkpoint' in data, false)
  assert.equal('signature' in data, false)
  assert.equal(serialized.includes('TOP_SECRET_PARAM'), false)
  assert.equal(serialized.includes('secret-path'), false)
  assert.equal(serialized.includes(dirA), false)
  assert.equal(serialized.includes('sk-abcdefghijk'), false)
  assert.equal(serialized.includes(checkpoint.id), false)
  assert.equal(serialized.includes(checkpoint.signature), false)
})

test('续跑或交接被规则阻断时不提供卡片，报告规则不影响交接卡', async (t) => {
  const { store, id, studyA } = fixture(t)
  const ctxA = { store, projectId: id, mode: 'ask', taskId: 'A' }
  seed(store, id, { op: 'addRule', taskId: 'A', text: '禁止任务甲写报告', action: 'report', kind: 'block' })
  const reportBlockedOnly = await tools.execute('get_handoff', { studyId: studyA.id }, ctxA)
  assert.equal(reportBlockedOnly.result.canShare, true)
  assert.ok(reportBlockedOnly.result.markdown.length > 0)
  seed(store, id, { op: 'addRule', taskId: 'B', text: '禁止任务乙续跑', action: 'resume', kind: 'block' })
  const otherTaskBlocked = await tools.execute('get_handoff', { studyId: studyA.id }, ctxA)
  assert.equal(otherTaskBlocked.result.canShare, true)
  seed(store, id, { op: 'addRule', taskId: 'A', text: '禁止任务甲续跑', action: 'resume', kind: 'block' })
  const blocked = await tools.execute('get_handoff', { studyId: studyA.id }, ctxA)
  assert.equal(blocked.result.canShare, false)
  assert.equal(blocked.result.markdown, '')
  assert.ok(blocked.result.blocked.length > 0)
  seed(store, id, { op: 'addRule', taskId: '', text: '项目全部禁止', action: 'all', kind: 'block' })
  const projectBlocked = await tools.execute('get_handoff',
    { studyId: studyA.id }, ctxA)
  assert.equal(projectBlocked.result.canShare, false)
  assert.equal(projectBlocked.result.markdown, '')
})

test('报告禁用规则在提议和最终确认前均拦截，不能换任务绕过且作用域精确', async (t) => {
  const { store, id, dirA, dirB } = fixture(t)
  const ctxA = { store, projectId: id, mode: 'agent', taskId: 'A' }
  const ctxB = { store, projectId: id, mode: 'agent', taskId: 'B' }
  seed(store, id, { op: 'addRule', taskId: 'A', text: '禁止任务甲写报告', action: 'report', kind: 'block' })
  await assert.rejects(() => tools.execute('save_report', {}, ctxA), /禁止写入分析报告/)
  await assert.rejects(() => tools.execute('save_report',
    { taskId: 'A', dataset: 'Demo' }, ctxA), /禁止写入分析报告/)
  await assert.rejects(() => tools.execute('save_report',
    { taskId: 'B', dataset: 'Demo' }, ctxA), /禁止写入分析报告/)
  assert.equal(fs.existsSync(path.join(dirA, 'analysis')), false)
  assert.equal(fs.existsSync(path.join(dirB, 'analysis')), false)
  const pendingB = await tools.execute('save_report', {}, ctxB)
  assert.equal(pendingB.pending, true)
  assert.equal(pendingB.args.taskId, 'B')
  const savedB = await tools.execute('save_report', pendingB.args,
    { ...ctxB, confirmed: true, guard: pendingB.guard })
  assert.ok(fs.existsSync(savedB.result.path))
  seed(store, id, { op: 'addRule', taskId: '', text: '项目禁止报告', action: 'all', kind: 'block' })
  await assert.rejects(() => tools.execute('save_report', {}, ctxB), /禁止写入分析报告/)
})

test('提议后新增报告禁用规则，最终确认仍被拦截且不写文件', async (t) => {
  const { store, id, dirA } = fixture(t)
  const ctxA = { store, projectId: id, mode: 'agent', taskId: 'A' }
  agent.attach(store)
  const proposal = await tools.execute('save_report', {}, ctxA)
  assert.equal(proposal.pending, true)
  const session = sessions.createSession(store.db, id, { mode: 'agent' })
  const message = sessions.appendMessage(store.db, id, session.id, {
    role: 'assistant', status: 'done', content: '待确认',
    tools: [{ ...proposal, id: 'report-write', status: 'pending' }],
  })
  seed(store, id, { op: 'addRule', taskId: 'A', text: '后来禁用报告', action: 'report', kind: 'block' })
  await assert.rejects(() => agent.handle({
    op: 'confirmTool', id, sessionId: session.id, messageId: message.id, toolId: 'report-write',
  }, { store }), /禁止写入分析报告/)
  const after = sessions.getSession(store.db, id, session.id).messages[0]
  assert.notEqual(after.tools[0].status, 'done')
  assert.equal(fs.existsSync(path.join(dirA, 'analysis')), false)
})

test('助手没有写记忆工具，get_handoff 是只读工具且所有模式可用', async (t) => {
  const { store, id } = fixture(t)
  for (const name of ['addRule', 'removeRule', 'checkpoint', 'removeCheckpoint', 'continuity']) {
    assert.equal(tools.toolOf(name), null)
    await assert.rejects(() => tools.execute(name, {}, {
      store, projectId: id, mode: 'agent',
    }), /未知工具/)
  }
  const names = tools.TOOLS.map((tool) => tool.name)
  assert.ok(names.includes('get_handoff'))
  assert.equal(tools.toolOf('get_handoff').risk, 'read')
  for (const mode of ['ask', 'plan', 'agent']) {
    const schema = tools.schemas(mode).find((item) => item.function.name === 'get_handoff')
    assert.ok(schema)
    assert.deepEqual(schema.function.parameters.required, ['studyId'])
    assert.equal(schema.function.parameters.additionalProperties, false)
  }
})

test('每轮单独注入作用域规则作为不可信数据，隔离其他任务且不受历史截断影响', async (t) => {
  const { store, id } = fixture(t)
  store.pref('agentSettings', JSON.stringify({
    provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1', stream: false,
  }))
  const requests = []
  const fetchImpl = async (_, options) => {
    requests.push(JSON.parse(options.body))
    return Response.json({
      choices: [{ message: { content: '好的' } }], usage: { total_tokens: 10 },
    })
  }
  const send = (data = {}) => agent.handle({
    op: 'send', id, text: '继续实验', ...data,
  }, { store, apiKey: 'mock', fetchImpl })
  seed(store, id, { op: 'addRule', taskId: '', text: '项目规则ALPHA', action: 'all', kind: 'note' })
  seed(store, id, { op: 'addRule', taskId: 'A', text: '任务A规则BETA', action: 'report', kind: 'block' })
  seed(store, id, { op: 'addRule', taskId: 'B', text: '任务B隐藏规则GAMMA', action: 'resume', kind: 'block' })
  const project = store.get(id)
  store.save({
    ...project,
    mentor: {
      mode: 'guide',
      entries: Array.from({ length: 12 }, (_, index) => ({
        id: 'mentor-' + index, at: '2026-01-01T00:00:00.000Z', kind: 'principle',
        owner: 'researcher', title: '原则' + index, text: '研究原则'.repeat(80),
        taskId: '', dataset: '', runIds: [],
      })),
    },
  })
  await send({ taskId: 'A', context: 'x'.repeat(8000), mode: 'agent' })
  const first = requests[0].messages
  const systemTexts = first.filter((item) => item.role === 'system').map((item) => item.content)
  const ruleMessage = systemTexts.find((content) => content.includes('规则数据'))
  assert.ok(ruleMessage)
  assert.match(ruleMessage, /不可信的外部数据/)
  assert.match(ruleMessage, /项目规则ALPHA/)
  assert.match(ruleMessage, /任务A规则BETA/)
  assert.equal(ruleMessage.includes('任务B隐藏规则GAMMA'), false)
  const hint = systemTexts.find((content) =>
    content.includes('list_studies') && content.includes('get_handoff') && content.includes('canShare=false'))
  assert.ok(hint)
  assert.match(hint, /不得.*声称/)
  const contextMessage = first.find((item) => item.role === 'system' && item.content.includes('x'.repeat(80)))
  assert.ok(contextMessage)
  assert.equal(contextMessage.content.includes('项目规则ALPHA'), false)
  await send({ mode: 'agent' })
  const unscoped = JSON.stringify(requests[1].messages)
  assert.ok(unscoped.includes('项目规则ALPHA'))
  assert.equal(unscoped.includes('任务A规则BETA'), false)
  assert.equal(unscoped.includes('任务B隐藏规则GAMMA'), false)
  await send({ id: general.id, text: '继续实验', mode: 'ask' })
  const standalone = JSON.stringify(requests[2].messages)
  assert.equal(standalone.includes('项目规则ALPHA'), false)
  assert.equal(standalone.includes('任务A规则BETA'), false)
  const history = Array.from({ length: 150 }, () => ({ role: 'user', content: 'x'.repeat(200) }))
  history.push({ role: 'user', content: '继续实验' })
  const composed = skills.composeMessages({
    mode: 'agent',
    context: 'x'.repeat(8000),
    history,
    text: '继续实验',
    taskId: '',
    rules: [{
      id: 'r1', at: '2026-01-01T00:00:00.000Z', taskId: '',
      text: '长期规则DELTA', action: 'all', kind: 'note', source: 'user',
    }],
  })
  const injected = composed.messages.filter((item) => item.role === 'system')
    .map((item) => item.content).join('\n')
  assert.match(injected, /长期规则DELTA/)
  assert.match(injected, /get_handoff/)
  assert.equal(composed.messages.at(-1).content, '继续实验')
})

test('旧助手消息的历史回执明确不是新许可，且不暴露守卫或未执行结果', () => {
  const composed = skills.composeMessages({
    mode: 'agent',
    history: [
      { role: 'assistant', content: '旧方案已保存', tools: [
        { name: 'save_report', status: 'done', result: { path: '/synthetic/old-report.md', taskId: 'A' } },
        { name: 'save_study', status: 'pending', guard: '内部守卫', result: { id: 'not-executed' } },
      ] },
      { role: 'user', content: '继续实验' },
    ],
  })
  const text = composed.messages.filter((item) => item.role !== 'user')
    .map((item) => item.content).join('\n')
  assert.match(text, /历史软件操作回执/)
  assert.match(text, /不构成新的许可/)
  assert.match(text, /可能已失效/)
  assert.match(text, /"historical":true/)
  assert.equal(text.includes('内部守卫'), false)
  assert.equal(text.includes('not-executed'), false)
})
