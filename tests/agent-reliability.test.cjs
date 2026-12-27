const test = require('node:test')
const assert = require('node:assert/strict')
const { Store } = require('../desktop/store.cjs')
const agent = require('../desktop/agent/index.cjs')
const { getSession, listSessions } = require('../desktop/agent/sessions.cjs')
const { composeMessages } = require('../desktop/agent/skills.cjs')
const { mentorInstruction } = require('../desktop/mentor.mjs')

function tool(name, args = {}) {
  return { id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }
}

function fixture(t, respond, stream = false) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const id = store.create('Example').id
  store.pref('agentSettings', JSON.stringify({ provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1', stream }))
  const requests = []
  const fetchImpl = async (_, options) => {
    requests.push(JSON.parse(options.body))
    const data = respond(requests.length)
    if (data instanceof Response) return data
    const choice = stream ? { delta: data } : { message: data }
    const payload = { choices: [choice], usage: { total_tokens: requests.length * 100 } }
    return stream ? new Response('data: ' + JSON.stringify(payload)) : Response.json(payload)
  }
  const send = (data, signal) => agent.handle({ op: 'send', id, text: 'demo', ...data }, { store, apiKey: 'mock', fetchImpl, signal })
  const latest = () => getSession(store.db, id, listSessions(store.db, id)[0].id).messages.at(-1)
  return { store, id, send, latest, requests }
}

test('explicit scope survives a full summary, tool defaults and a pending report', async t => {
  const { send, store, id, requests } = fixture(t, step => step === 1
    ? { tool_calls: [tool('summarize_results'), tool('check_results'), tool('compare_methods'), tool('save_report')] }
    : { content: '请确认' })
  store.change(id, { field: 'tasks', value: [{ id: 't', title: 'Synthetic', path: 'mock', remote: false }] })
  store.change(id, { field: 'append', value: ['D1', 'D2'].map((dataset, i) =>
    ({ taskId: 't', dataset, method: 'M', seed: '1', metrics: { ACC: i ? 0.75 : 0.45 } })) })
  await assert.rejects(send({ text: '@实验结果', taskId: 't' }), /D1.*D2/)
  await assert.rejects(send({ taskId: 'missing' }), /找不到实验任务/)
  await assert.rejects(send({ text: '@实验结果', taskId: 't', dataset: 'missing' }), /找不到数据集/)
  assert.equal(listSessions(store.db, id).length, 0)
  const result = await send({ taskId: 't', dataset: 'D2', text: '@实验结果', mode: 'agent', context: 'x'.repeat(8000) })
  const context = requests[0].messages.find(m => m.content.includes('引用结果')).content
  assert.match(context, /0\.75/)
  assert.doesNotMatch(context, /0\.45/)
  assert.match(context, /截断/)
  assert.equal(result.message.meta.dataset, 'D2')
  const traces = result.message.tools
  for (const trace of traces.slice(0, 3)) assert.equal(trace.result.dataset, 'D2')
  assert.equal(traces[3].status, 'pending')
  assert.match(traces[3].preview, /D2/)
  assert.match(result.message.content, /尚未写入/)
})

for (const stream of [false, true]) {
  test('turn usage counts tool roundtrips and persists partial fields, stream=' + stream, async t => {
    const { send, latest } = fixture(t, n => n === 1
      ? { tool_calls: [tool('project_overview')] } : { content: 'ok' }, stream)
    const result = await send()
    assert.deepEqual(result.usage, { totalTokens: 300, estimated: false })
    assert.deepEqual(latest().usage, result.usage)
    assert.deepEqual(latest().meta.usageSteps.map(s => s.totalTokens), [100, 200])
  })
}

test('repeated errors stop early and cannot claim success', async t => {
  const { send, requests } = fixture(t, () => ({ tool_calls: [tool('inspect_task')] }))
  const { message } = await send()
  assert.equal(requests.length, 2)
  assert.equal(message.status, 'error')
  assert.match(message.content, /重复失败.*找不到实验任务/)
  assert.doesNotMatch(message.content, /已完成/)
})

test('step limit denies abandoned proposals and keeps known usage', async t => {
  const { send } = fixture(t, n => ({ tool_calls: [n === 1
    ? tool('save_plan', { title: 'demo', text: 'test' }) : tool('list_tasks')] }))
  const { message } = await send({ mode: 'agent' })
  assert.equal(message.status, 'error')
  assert.match(message.content, /上限/)
  assert.equal(message.tools[0].status, 'denied')
  assert.equal(message.usage.totalTokens, 2100)
})

test('late provider failure keeps previous usage, disallows misleading success', async t => {
  const { send, latest } = fixture(t, n => n === 1
    ? { tool_calls: [tool('list_tasks')] } : new Response('', { status: 429 }))
  await assert.rejects(send(), /429/)
  assert.equal(latest().status, 'error')
  assert.equal(latest().usage.totalTokens, 100)
})

test('cancellation preserves previous usage and revokes unfinished proposals', async t => {
  const controller = new AbortController()
  const { send, latest } = fixture(t, n => {
    if (n === 1) return { tool_calls: [tool('save_plan', { title: 'demo', text: 'test' })] }
    controller.abort()
    throw controller.signal.reason
  })
  const result = await send({ mode: 'agent' }, controller.signal)
  assert.equal(result.cancelled, true)
  assert.equal(latest().status, 'cancelled')
  assert.equal(latest().usage.totalTokens, 100)
  assert.equal(latest().tools[0].status, 'denied')
})

test('an empty final answer and a failed tool followed by a success claim are not completion', async t => {
  const empty = fixture(t, () => ({ content: '' }))
  assert.equal((await empty.send()).message.status, 'error')
  const failed = fixture(t, n => n === 1 ? { tool_calls: [tool('inspect_task')] } : { content: '已完成' })
  const { message } = await failed.send()
  assert.equal(message.status, 'error')
  assert.doesNotMatch(message.content, /已完成/)
})

test('long history stays bounded, retains pending notices and the latest request', () => {
  const history = Array.from({ length: 150 }, () => ({ role: 'user', content: 'x'.repeat(200) }))
  history[0] = { role: 'assistant', content: 'old', tools: [{ name: 'save_plan', status: 'pending' }] }
  history.push({ role: 'user', content: 'latest' })
  const { messages } = composeMessages({ history })
  assert.ok(messages.length <= 41)
  assert.match(messages[0].content, /未决.*save_plan/)
  assert.equal(messages.at(-1).content, 'latest')
})

test('mentor keeps the sixth principle in scope and respects disabled mode', () => {
  const entries = Array.from({ length: 6 }, (_, i) => ({ kind: 'principle', title: 'p' + i, text: 'rule' + i }))
  entries.push({ kind: 'principle', title: 'hidden', text: 'other', dataset: 'D1' })
  const project = { mentor: { mode: 'guide', entries } }
  const prompt = mentorInstruction(project, 't', 'D2')
  assert.match(prompt, /rule5/)
  assert.doesNotMatch(prompt, /hidden/)
  project.mentor.mode = 'off'
  assert.equal(mentorInstruction(project, 't'), '')
})
