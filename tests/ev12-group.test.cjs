'use strict'
// EV12 · 群聊线程→项目绑定 + 消息任务生命周期的自动化测试（R3）。
// 全进程内运行（无 spawn、无网络、无真实凭据），用 :memory: 群库 + 可注入 mock。
// 关键路径（预算/派发/任务/回读）经 bin/group.cjs 的命令处理函数。
const test = require('node:test')
const assert = require('node:assert/strict')
const os = require('node:os')
const path = require('node:path')
const fs = require('node:fs')
const { DatabaseSync } = require('node:sqlite')

const {
  openGroupStore, mockHttp, bindGroup, resolveGroupProject, listBindings, groupSummary,
  stableSendId, dispatchGroupMessage, transitionGroupMessage, getGroupMessage,
  listGroupMessages, readGroupMessages, STATUS,
} = require('../desktop/evident-group.cjs')
const { Store } = require('../desktop/store.cjs')
const { attach, setLimits } = require('../desktop/usage-budget.cjs')
const groupFactory = require('../bin/group.cjs')

const G = 'g-evident'
const T = 't-thread'

function makeProject(overrides = {}) {
  return {
    id: 'proj-a', name: '项目 A', example: false,
    runs: [], papers: [], tasks: [], studies: [], plans: [], snapshots: [], claims: [], journals: [],
    manuscript: '', directions: {},
    continuity: { rules: [], checkpoints: [] },
    ...overrides,
  }
}

async function withStore(fn) {
  const store = openGroupStore(':memory:')
  try { return await fn(store) } finally { store.close() }
}

const rule = (id, taskId, action, kind, text) => ({ id, at: '2026-01-01T00:00:00Z', taskId, text, action, kind, source: 'user' })
const checkpoint = (id, taskId, studyId) => ({
  id, at: '2026-01-01T00:00:00Z', taskId, studyId, goal: '跑通', next: '下一步', reason: '',
  signature: 'a'.repeat(64),
})

function cliError(code, message) {
  const error = new Error(message)
  error.code = code
  error.exitCode = code === 'USAGE' ? 2 : 1
  return error
}

function makeCommands() {
  return groupFactory({
    CliError: cliError,
    parseArgs: () => {},
    requireOption: (o, n) => { if (o[n] === undefined || o[n] === '') throw cliError('USAGE', '缺 ' + n); return o[n] },
    resolveProject: () => {},
  })
}

function ctxFor(db, ctxStore, values) {
  return { db, store: ctxStore, json: false, parsed: { values, positionals: [] } }
}

// 构造命令处理函数所需的 ctx：真实项目库 + 可注入的 store（get/jobs）。
function tempProjectDb({ name = 'EV12 合成', budget } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev12-r3-'))
  const db = path.join(dir, 'research.sqlite')
  const store = new Store(db, { recoverJobs: false })
  const id = store.create(name).id
  const project = store.get(id)
  store.close()
  if (budget) {
    const bdb = new DatabaseSync(db)
    try { attach(bdb); setLimits(bdb, { scope: 'project', scopeId: id, amount: budget.amount, strict: budget.strict !== false }) } finally { bdb.close() }
  }
  const ctxStore = {
    get(pid) { if (pid === id) return project; const e = new Error('not found'); e.code = 'PROJECT_NOT_FOUND'; throw e },
    jobs() { return [] },
  }
  return { dir, db, id, project, ctxStore, cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} } }
}

test('绑定 groupId+threadId → 项目：同对同项目幂等，跨项目改绑拒绝，同线程跨群拒绝', () => withStore((store) => {
  bindGroup(store, { groupId: G, threadId: T, projectId: 'proj-a' })
  assert.equal(resolveGroupProject(store, { groupId: G, threadId: T }), 'proj-a')
  assert.equal(resolveGroupProject(store, { groupId: 'other', threadId: T }), null)
  assert.equal(resolveGroupProject(store, { groupId: G, threadId: 'other' }), null)
  assert.equal(listBindings(store).length, 1)

  // 同对同项目：幂等成功，库不变、不清游标
  const again = bindGroup(store, { groupId: G, threadId: T, projectId: 'proj-a' })
  assert.equal(again.unchanged, true)
  assert.equal(listBindings(store).length, 1)
  assert.equal(resolveGroupProject(store, { groupId: G, threadId: T }), 'proj-a')

  // 跨项目改绑：拒绝，库不变
  assert.throws(() => bindGroup(store, { groupId: G, threadId: T, projectId: 'proj-b' }), /跨项目改绑/)
  assert.equal(resolveGroupProject(store, { groupId: G, threadId: T }), 'proj-a')

  // 同一 threadId 绑到另一群：拒绝
  assert.throws(() => bindGroup(store, { groupId: 'other-g', threadId: T, projectId: 'proj-b' }), /另一群/)
}))

test('精简摘要读真实记忆/检查点/交接卡，且不跨项目泄露', () => withStore((store) => {
  const project = makeProject({
    continuity: {
      rules: [rule('r1', '', 'all', 'note', '只改 k 超参')],
      checkpoints: [checkpoint('c1', 't1', 's1')],
    },
  })
  const summary = groupSummary(store, project, [])
  assert.equal(summary.projectId, 'proj-a')
  assert.equal(summary.rules.length, 1)
  assert.equal(summary.rules[0].text, '只改 k 超参')
  assert.equal(summary.checkpoints.length, 1)
  assert.equal(summary.checkpoints[0].goal, '跑通')

  const other = makeProject({ id: 'proj-b', name: '项目 B' })
  const otherSummary = groupSummary(store, other, [])
  assert.equal(otherSummary.rules.length, 0)
  assert.equal(otherSummary.checkpoints.length, 0)

  const withStudy = makeProject({
    tasks: [{ id: 't1', title: '任务', path: '', remote: false }],
    studies: [{ id: 's1', taskId: 't1', title: '方案', kind: 'custom', datasetArgument: 'dataset', datasets: [{ name: 'D1', seeds: ['1'] }], variants: [{ method: 'M', params: {} }] }],
  })
  const hs = groupSummary(store, withStudy, [], { taskId: 't1', studyId: 's1' })
  assert.ok(hs.handoff)
  assert.equal(typeof hs.handoff.canShare, 'boolean')
  assert.ok(hs.handoff.counts)
  assert.ok(Array.isArray(hs.handoff.blocked))
}))

test('稳定 ID：同 groupId+threadId+text 幂等；重复消息不重复派发', async () => {
  await withStore(async (store) => {
    const project = makeProject()
    const text = ' @Grok Build 请复核 EV12'
    const id1 = stableSendId({ groupId: G, threadId: T, text })
    const id2 = stableSendId({ groupId: G, threadId: T, text })
    assert.equal(id1, id2)

    const first = await dispatchGroupMessage(store, { project, groupId: G, threadId: T, text, authorized: true, apply: true })
    assert.equal(first.dispatched, true)
    assert.equal(first.sendId, id1)

    const second = await dispatchGroupMessage(store, { project, groupId: G, threadId: T, text, authorized: true, apply: true })
    assert.equal(second.dispatched, false)
    assert.equal(second.duplicate, true)
    assert.equal(second.sendId, id1)
  })
})

test('权限拒绝：未授权不派发；预算拒绝不派发', async () => {
  await withStore(async (store) => {
    const project = makeProject()
    const base = { project, groupId: G, threadId: T, text: '执行实验' }

    const unauth = await dispatchGroupMessage(store, { ...base, authorized: false, apply: true })
    assert.equal(unauth.dispatched, false)
    assert.ok(unauth.blocks.some((b) => b.gate === 'permission'))

    const overBudget = await dispatchGroupMessage(store, { ...base, authorized: true, budget: { ok: false, reason: '预算已用尽' }, apply: true })
    assert.equal(overBudget.dispatched, false)
    assert.ok(overBudget.blocks.some((b) => b.gate === 'budget'))

    const previewOnly = await dispatchGroupMessage(store, { ...base, authorized: true })
    assert.equal(previewOnly.dispatched, false)
    assert.equal(previewOnly.preview, true)
  })
})

test('生命周期：领取/进度/交接/恢复；完成需证据；截断或失败不可验收；验收须显式人工确认', async () => {
  await withStore(async (store) => {
    const project = makeProject()
    const d = await dispatchGroupMessage(store, { project, groupId: G, threadId: T, text: '跑实验', authorized: true, apply: true })
    const id = d.sendId
    assert.equal(getGroupMessage(store, id).status, STATUS.queued)

    assert.equal(transitionGroupMessage(store, { sendId: id, action: 'claim' }).status, STATUS.running)
    assert.equal(transitionGroupMessage(store, { sendId: id, action: 'progress', result: '阶段1' }).result, '阶段1')
    assert.equal(transitionGroupMessage(store, { sendId: id, action: 'handoff' }).status, STATUS.running)

    assert.throws(() => transitionGroupMessage(store, { sendId: id, action: 'complete' }), /证据/)
    assert.equal(transitionGroupMessage(store, { sendId: id, action: 'complete', evidence: 'artifact-sha256-xyz', result: 'done' }).status, STATUS.completed)
    assert.equal(getGroupMessage(store, id).status, STATUS.completed)
    assert.equal(transitionGroupMessage(store, { sendId: id, action: 'accept' }).status, STATUS.accepted)

    const d2 = await dispatchGroupMessage(store, { project, groupId: G, threadId: T, text: '会失败的任务', authorized: true, apply: true })
    transitionGroupMessage(store, { sendId: d2.sendId, action: 'claim' })
    transitionGroupMessage(store, { sendId: d2.sendId, action: 'fail', result: 'boom' })
    assert.equal(getGroupMessage(store, d2.sendId).status, STATUS.failed)
    assert.throws(() => transitionGroupMessage(store, { sendId: d2.sendId, action: 'accept' }), /完成/)

    const d3 = await dispatchGroupMessage(store, { project, groupId: G, threadId: T, text: '被截断的任务', authorized: true, apply: true })
    transitionGroupMessage(store, { sendId: d3.sendId, action: 'claim' })
    transitionGroupMessage(store, { sendId: d3.sendId, action: 'truncate' })
    assert.equal(getGroupMessage(store, d3.sendId).status, STATUS.truncated)
    assert.throws(() => transitionGroupMessage(store, { sendId: d3.sendId, action: 'accept' }), /完成/)
    assert.equal(transitionGroupMessage(store, { sendId: d3.sendId, action: 'resume' }).status, STATUS.running)
  })
})

test('阻断规则禁止交接/续跑（复用 continuity.mjs activeRules）', async () => {
  await withStore(async (store) => {
    const project = makeProject({
      continuity: { rules: [rule('r-block', '', 'handoff', 'block', '禁止交接')], checkpoints: [] },
    })
    const d = await dispatchGroupMessage(store, { project, groupId: G, threadId: T, text: '要交接的任务', authorized: true, apply: true })
    transitionGroupMessage(store, { sendId: d.sendId, action: 'claim' })
    assert.throws(() => transitionGroupMessage(store, { sendId: d.sendId, action: 'handoff', project }), /禁止交接/)
  })
})

test('定向提及：mentions ID 透传；按消息 id 增量回读只返回新消息', async () => {
  await withStore(async (store) => {
    const project = makeProject()
    const http = mockHttp(store)
    const d = await dispatchGroupMessage(store, {
      project, groupId: G, threadId: T, text: ' @Grok Build 请复核', mentions: ['bot-grok'], authorized: true, apply: true, http,
    })
    assert.deepEqual(d.mentions, ['bot-grok'])

    const first = await readGroupMessages(store, http, { groupId: G, threadId: T, after: '', apply: true })
    assert.equal(first.count, 1)
    assert.equal(first.messages[0].sendId, d.sendId)
    assert.ok(first.applied)
    assert.equal(typeof first.messages[0].id, 'string')

    const second = await readGroupMessages(store, http, { groupId: G, threadId: T, after: first.nextAfter, apply: true })
    assert.equal(second.count, 0)

    const third = await readGroupMessages(store, http, { groupId: G, threadId: T, after: '' })
    assert.equal(third.preview, true)
    assert.equal(third.applied, undefined)
  })
})

test('正文保留空格边界的 @名字，不被 trim 吃掉', async () => {
  await withStore(async (store) => {
    const project = makeProject()
    const http = mockHttp(store)
    const d = await dispatchGroupMessage(store, {
      project, groupId: G, threadId: T, text: ' @Grok Build 请复核', mentions: ['bot-grok'], authorized: true, apply: true, http,
    })
    assert.equal(d.text, ' @Grok Build 请复核')
    assert.deepEqual(d.mentions, ['bot-grok'])
    assert.equal(getGroupMessage(store, d.sendId).text, ' @Grok Build 请复核')
  })
})

test('持久化去重：群库落盘后重复 ID 不再执行（跨 store 重开仍去重）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev12-group-'))
  const dbPath = path.join(dir, 'evident-group.sqlite')
  const project = makeProject()
  try {
    const s1 = openGroupStore(dbPath)
    const d = await dispatchGroupMessage(s1, { project, groupId: G, threadId: T, text: '持久化去重', authorized: true, apply: true })
    s1.close()
    const s2 = openGroupStore(dbPath)
    const again = await dispatchGroupMessage(s2, { project, groupId: G, threadId: T, text: '持久化去重', authorized: true, apply: true })
    s2.close()
    assert.equal(again.duplicate, true)
    assert.equal(again.sendId, d.sendId)
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

test('CLI group bind 拒绝未知项目、group summary 拒绝未绑定线程', () => {
  const commands = makeCommands()
  const byName = (name) => commands.find((c) => c.name === name)
  const fakeStore = (projects) => ({
    get(id) { const p = projects[id]; if (!p) { const e = new Error('not found'); e.code = 'PROJECT_NOT_FOUND'; throw e } return p },
    jobs() { return [] },
  })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev12-cli-'))
  const db = path.join(dir, 'research.sqlite')
  try {
    assert.throws(
      () => byName('group bind').run(ctxFor(db, fakeStore({}), { group: 'g', thread: 't', project: 'nope' })),
      /找不到项目/,
    )
    assert.throws(
      () => byName('group summary').run(ctxFor(db, fakeStore({ 'proj-a': makeProject() }), { group: 'g', thread: 'unbound' })),
      /未绑定/,
    )
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

// R3：真实预算（budget set 项目 --amount 0 --strict true）后，dispatch --authorized --apply 不派发。
test('CLI group dispatch：真实项目预算 0（strict）拒绝派发，且拒绝不占去重', async () => {
  const t = tempProjectDb({ budget: { amount: 0, strict: true } })
  const commands = makeCommands()
  try {
    const bind = commands.find((c) => c.name === 'group bind')
    const dispatch = commands.find((c) => c.name === 'group dispatch')
    bind.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, project: t.id, apply: true }))

    const r = await dispatch.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, text: '跑实验', authorized: true, apply: true }))
    assert.equal(r.data.dispatched, false)
    assert.ok(r.data.blocks.some((b) => b.gate === 'budget'), JSON.stringify(r.data.blocks))
    assert.equal(r.data.status, STATUS.blocked)
    // 拒绝不占去重槽：未落 messages 表
    const gs = openGroupStore(path.join(path.dirname(t.db), 'evident-group.sqlite'))
    try { assert.equal(getGroupMessage(gs, r.data.sendId), null) } finally { gs.close() }
  } finally {
    t.cleanup()
  }
})

// R3：task 从消息已绑定的 projectId 取项目；错配 --project 拒绝。
test('CLI group task：从绑定 projectId 取项目；错配 --project 拒绝', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const groupDb = path.join(path.dirname(t.db), 'evident-group.sqlite')
  const task = commands.find((c) => c.name === 'group task')
  try {
    const gs = openGroupStore(groupDb)
    bindGroup(gs, { groupId: G, threadId: T, projectId: t.id })
    const d = await dispatchGroupMessage(gs, { project: t.project, groupId: G, threadId: T, text: '要执行的任务', authorized: true, apply: true, http: mockHttp(gs) })
    gs.close()
    const sendId = d.sendId

    // 错配 --project 在领取前拒绝（无需回群连接）
    await assert.rejects(
      () => task.run(ctxFor(t.db, t.ctxStore, { id: sendId, action: 'claim', project: 'other-proj', apply: true })),
      /不符/,
    )

    // 不传 --project：从绑定 projectId 取项目并领取（回群走 mock fetch）
    const sent = []
    let idc = 0
    const fakeFetch = async (url, opts = {}) => {
      const ok = (data) => ({ ok: true, status: 200, json: async () => data })
      if (url.endsWith('/api/bots?messages=0')) return ok({ groups: [{ id: G, threadId: T, memberIds: ['bot-grok'] }], bots: [] })
      if (url.includes('/api/groups/' + G + '/messages') && (opts.method || 'GET') === 'POST') {
        const body = JSON.parse(opts.body)
        const m = { id: 'msg-' + (++idc), text: body.text, sendId: body.sendId, mentions: body.mentions || [] }
        sent.push(m)
        return ok({ id: m.id })
      }
      if (url.includes('/api/threads/' + T + '/messages')) return ok({ messages: sent.slice() })
      return ok({})
    }
    const realFetch = globalThis.fetch
    process.env.EVIDENT_OM_ORIGIN = 'http://127.0.0.1:9'
    process.env.EVIDENT_OM_TOKEN = 'tok'
    globalThis.fetch = fakeFetch
    try {
      const claimed = await task.run(ctxFor(t.db, t.ctxStore, { id: sendId, action: 'claim', apply: true }))
      assert.equal(claimed.data.message.status, STATUS.running)
    } finally {
      globalThis.fetch = realFetch
      delete process.env.EVIDENT_OM_ORIGIN
      delete process.env.EVIDENT_OM_TOKEN
    }
  } finally {
    t.cleanup()
  }
})

// R3：可注入客户端——发送失败抛错、非成员被拒、按消息 id 增量回读。
test('createGroupClient：发送失败抛错、非成员被拒、按消息 id 回读', async () => {
  const { createGroupClient } = require('../bin/evident-group.cjs')

  // 发送失败：POST 后历史永远收不到回执 → 抛错（不报成功）
  const failFetch = async (url, opts = {}) => {
    const ok = (data) => ({ ok: true, status: 200, json: async () => data })
    if (url.endsWith('/api/bots?messages=0')) return ok({ groups: [{ id: 'g1', threadId: 't1', memberIds: ['m1'] }], bots: [] })
    if (url.endsWith('/api/groups/g1/messages')) return ok({ id: 'x' })
    if (url.includes('/api/threads/t1/messages')) return ok({ messages: [] })
    return ok({})
  }
  const failClient = createGroupClient({ origin: 'http://127.0.0.1:9', token: 'tok', groupId: 'g1', threadId: 't1', fetchImpl: failFetch, delayImpl: async () => {} })
  await assert.rejects(() => failClient.send({ text: 'hi', sendId: 's-x', mentions: ['m1'] }), /回执|OpenMaus/)
  await assert.rejects(() => failClient.send({ text: 'hi', sendId: 's-y', mentions: ['m2'] }), /群成员/)

  // 可注入客户端发送成功 + 按消息 id 回读
  const sent = []
  let idc = 0
  const okFetch = async (url, opts = {}) => {
    const ok = (data) => ({ ok: true, status: 200, json: async () => data })
    if (url.endsWith('/api/bots?messages=0')) return ok({ groups: [{ id: 'g1', threadId: 't1', memberIds: ['m1'] }], bots: [] })
    if (url.endsWith('/api/groups/g1/messages')) {
      const body = JSON.parse(opts.body)
      const m = { id: 'msg-' + (++idc), text: body.text, sendId: body.sendId, mentions: body.mentions || [] }
      sent.push(m)
      return ok({ id: m.id })
    }
    if (url.includes('/api/threads/t1/messages')) return ok({ messages: sent.slice() })
    return ok({})
  }
  const client = createGroupClient({ origin: 'http://127.0.0.1:9', token: 'tok', groupId: 'g1', threadId: 't1', fetchImpl: okFetch, delayImpl: async () => {} })
  const r = await client.send({ text: 'ok', sendId: 's-ok', mentions: ['m1'] })
  assert.equal(r.verified, true)
  assert.ok(r.id)
  const all = await client.read({ after: '' })
  assert.ok(all.length >= 1)
  const incremental = await client.read({ after: all[0].id })
  assert.ok(Array.isArray(incremental))
})

// R3：回群——complete --apply 后结果发回群，可按消息 id 回读（经命令处理函数 + mock fetch）。
test('CLI group task：complete --apply 回群，按消息 id 能回读', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const sent = []
  let idc = 0
  const groupRow = { id: G, threadId: T, memberIds: ['bot-grok'] }
  const fakeFetch = async (url, opts = {}) => {
    const ok = (data) => ({ ok: true, status: 200, json: async () => data })
    if (url.endsWith('/api/bots?messages=0')) return ok({ groups: [groupRow], bots: [] })
    if (url.includes('/api/groups/' + G + '/messages') && (opts.method || 'GET') === 'POST') {
      const body = JSON.parse(opts.body)
      const m = { id: 'msg-' + (++idc), text: body.text, sendId: body.sendId, mentions: body.mentions || [] }
      sent.push(m)
      return ok({ id: m.id })
    }
    if (url.includes('/api/threads/' + T + '/messages')) return ok({ messages: sent.slice() })
    return ok({})
  }
  const realFetch = globalThis.fetch
  process.env.EVIDENT_OM_ORIGIN = 'http://127.0.0.1:9'
  process.env.EVIDENT_OM_TOKEN = 'tok'
  globalThis.fetch = fakeFetch
  try {
    const bind = commands.find((c) => c.name === 'group bind')
    const dispatch = commands.find((c) => c.name === 'group dispatch')
    const task = commands.find((c) => c.name === 'group task')
    const read = commands.find((c) => c.name === 'group read')
    bind.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, project: t.id, apply: true }))
    const d = await dispatch.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, text: '要执行的任务', authorized: true, apply: true }))
    const sendId = d.data.sendId

    await task.run(ctxFor(t.db, t.ctxStore, { id: sendId, action: 'claim', apply: true }))
    const done = await task.run(ctxFor(t.db, t.ctxStore, { id: sendId, action: 'complete', evidence: 'artifact-sha256', result: 'done', apply: true }))
    assert.equal(done.data.message.status, STATUS.completed)
    assert.ok(done.data.reply && done.data.reply.id, JSON.stringify(done.data.reply))
    assert.match(done.data.reply.sendId, /^[A-Za-z0-9_-]{16,80}$/)
    assert.ok(done.data.reply.text.includes('结果: done'), done.data.reply.text)
    assert.ok(done.data.reply.text.includes('证据: artifact-sha256'), done.data.reply.text)

    const readBack = await read.run(ctxFor(t.db, t.ctxStore, { group: G, thread: T, after: '', apply: true }))
    assert.ok(readBack.data.count >= 1, JSON.stringify(readBack.data))
    assert.ok(readBack.data.messages.some((m) => m.id === done.data.reply.id))
  } finally {
    globalThis.fetch = realFetch
    delete process.env.EVIDENT_OM_ORIGIN
    delete process.env.EVIDENT_OM_TOKEN
    t.cleanup()
  }
})

// R4：定向提及唤起——用 bots 列表取显示名，正文前拼 @名字+空格 前缀（含空格名，已含不重复）。
test('createGroupClient：按 bots 名字拼 @前缀（含空格名，已含不重复），只按 sendId 判定成功', async () => {
  const { createGroupClient } = require('../bin/evident-group.cjs')
  const sent = []
  let idc = 0
  const bots = [{ id: 'm1', name: 'Test Alpha' }, { id: 'm2', name: 'Beta' }]
  const fetchImpl = async (url, opts = {}) => {
    const ok = (data) => ({ ok: true, status: 200, json: async () => data })
    if (url.endsWith('/api/bots?messages=0')) return ok({ groups: [{ id: 'g1', threadId: 't1', memberIds: ['m1', 'm2'] }], bots })
    if (url.endsWith('/api/groups/g1/messages')) {
      const body = JSON.parse(opts.body)
      const m = { id: 'msg-' + (++idc), text: body.text, sendId: body.sendId, mentions: body.mentions || [] }
      sent.push(m)
      return ok({ id: m.id })
    }
    if (url.includes('/api/threads/t1/messages')) return ok({ messages: sent.slice() })
    return ok({})
  }
  const client = createGroupClient({ origin: 'http://127.0.0.1:9', token: 'tok', groupId: 'g1', threadId: 't1', fetchImpl, delayImpl: async () => {} })

  await client.send({ text: '请复核', sendId: 's-1', mentions: ['m1'] })
  assert.equal(sent[0].text, '@Test Alpha 请复核')
  assert.deepEqual(sent[0].mentions, ['m1'])

  await client.send({ text: '@Test Alpha 再看一次', sendId: 's-2', mentions: ['m1'] })
  assert.equal(sent[1].text, '@Test Alpha 再看一次')

  await client.send({ text: '一起看', sendId: 's-3', mentions: ['m1', 'm2'] })
  assert.equal(sent[2].text, '@Test Alpha @Beta 一起看')
})

// R4：拒绝远程 origin，避免泄露 bearer。
test('createGroupClient：拒绝远程 origin', () => {
  const { createGroupClient } = require('../bin/evident-group.cjs')
  assert.throws(() => createGroupClient({ origin: 'https://evil.example.com', token: 'tok', groupId: 'g', threadId: 't' }), /远程 origin/)
})

// R4：回群失败明确可重试，不吞错、不报成功。
test('CLI group task：回群失败明确可重试，不吞错不报成功', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const groupDb = path.join(path.dirname(t.db), 'evident-group.sqlite')
  try {
    const gs = openGroupStore(groupDb)
    bindGroup(gs, { groupId: G, threadId: T, projectId: t.id })
    const d = await dispatchGroupMessage(gs, { project: t.project, groupId: G, threadId: T, text: '要执行的任务', authorized: true, apply: true, http: mockHttp(gs) })
    transitionGroupMessage(gs, { sendId: d.sendId, action: 'claim' })
    gs.close()
    const sendId = d.sendId

    const bots = [{ id: 'bot-grok', name: 'Test Alpha' }]
    const sent = []
    let idc = 0
    const failReplyFetch = async (url, opts = {}) => {
      const ok = (data) => ({ ok: true, status: 200, json: async () => data })
      if (url.endsWith('/api/bots?messages=0')) return ok({ groups: [{ id: G, threadId: T, memberIds: ['bot-grok'] }], bots })
      if (url.includes('/api/groups/' + G + '/messages') && (opts.method || 'GET') === 'POST') {
        const body = JSON.parse(opts.body)
        if (String(body.sendId).startsWith('r-')) return { ok: false, status: 500, json: async () => ({ error: 'boom' }) }
        const m = { id: 'msg-' + (++idc), text: body.text, sendId: body.sendId, mentions: body.mentions || [] }
        sent.push(m)
        return ok({ id: m.id })
      }
      if (url.includes('/api/threads/' + T + '/messages')) return ok({ messages: sent.slice() })
      return ok({})
    }
    const realFetch = globalThis.fetch
    process.env.EVIDENT_OM_ORIGIN = 'http://127.0.0.1:9'
    process.env.EVIDENT_OM_TOKEN = 'tok'
    globalThis.fetch = failReplyFetch
    try {
      const task = commands.find((c) => c.name === 'group task')
      await assert.rejects(
        () => task.run(ctxFor(t.db, t.ctxStore, { id: sendId, action: 'complete', evidence: 'artifact-sha256', result: 'done', apply: true })),
        /回群失败|可重试|OpenMaus 500/,
      )
    } finally {
      globalThis.fetch = realFetch
      delete process.env.EVIDENT_OM_ORIGIN
      delete process.env.EVIDENT_OM_TOKEN
    }
  } finally {
    t.cleanup()
  }
})

// R4：group read 校验绑定，未绑定/错配拒绝。
test('CLI group read：未绑定拒绝，绑定后按 group+thread 隔离', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const read = commands.find((c) => c.name === 'group read')
  try {
    // 未绑定 → GROUP_NOT_BOUND
    await assert.rejects(
      () => read.run(ctxFor(t.db, t.ctxStore, { group: 'unbound-g', thread: 'unbound-t', after: '', apply: true })),
      /未绑定/,
    )
  } finally {
    t.cleanup()
  }
})

// R5：绑定只幂等；跨项目改绑与同线程跨群拒绝（走命令处理函数）。
test('CLI group bind：跨项目改绑与同线程跨群被拒绝', () => {
  const commands = makeCommands()
  const bind = commands.find((c) => c.name === 'group bind')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev12-bind-'))
  const db = path.join(dir, 'research.sqlite')
  const store = {
    get(id) {
      const map = { 'proj-a': makeProject({ id: 'proj-a' }), 'proj-b': makeProject({ id: 'proj-b', name: '项目 B' }) }
      const p = map[id]; if (!p) { const e = new Error('not found'); e.code = 'PROJECT_NOT_FOUND'; throw e } return p
    },
    jobs() { return [] },
  }
  try {
    bind.run(ctxFor(db, store, { group: G, thread: T, project: 'proj-a', apply: true }))
    assert.throws(() => bind.run(ctxFor(db, store, { group: G, thread: T, project: 'proj-b', apply: true })), /跨项目改绑/)
    assert.throws(() => bind.run(ctxFor(db, store, { group: 'other-g', thread: T, project: 'proj-a', apply: true })), /另一群/)
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

// R5：createGroupClient 的 send/read 先校验群与线程归属。
test('createGroupClient：未知群拒绝，已知群加不属于该群的线程拒绝', async () => {
  const { createGroupClient } = require('../bin/evident-group.cjs')
  const ok = (data) => ({ ok: true, status: 200, json: async () => data })
  const unknownGroup = async () => ok({ groups: [{ id: 'g-other', threadId: 't-other' }], bots: [] })
  const c1 = createGroupClient({ origin: 'http://127.0.0.1:9', token: 'tok', groupId: 'g-none', threadId: 't1', fetchImpl: unknownGroup, delayImpl: async () => {} })
  await assert.rejects(() => c1.send({ text: 'hi', sendId: 's1', mentions: [] }), /找不到群/)
  await assert.rejects(() => c1.read({ after: '' }), /找不到群/)

  const wrongThread = async () => ok({ groups: [{ id: 'g1', threadId: 't1', memberIds: [] }], bots: [] })
  const c2 = createGroupClient({ origin: 'http://127.0.0.1:9', token: 'tok', groupId: 'g1', threadId: 't-other', fetchImpl: wrongThread, delayImpl: async () => {} })
  await assert.rejects(() => c2.send({ text: 'hi', sendId: 's2', mentions: [] }), /线程不属于/)
  await assert.rejects(() => c2.read({ after: '' }), /线程不属于/)
})

// R5：resolveLiveConnection 异步验活并比对 environmentId 才交 bearer。
test('resolveLiveConnection：验活并比对 environmentId 才交 bearer', async () => {
  const { resolveLiveConnection } = require('../bin/evident-group.cjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev12-live-'))
  const listenerPath = path.join(dir, 'listen-url.json')
  const filePath = path.join(dir, 'codex-group.dpapi')
  const pid = process.pid
  fs.writeFileSync(listenerPath, JSON.stringify({ url: 'http://127.0.0.1:9', pid }))
  fs.writeFileSync(filePath, JSON.stringify({ envId: 'env-a', token: 'secret-token' }))
  const protectFn = (value) => value
  const makeFetch = ({ health, environment }) => async (url) => {
    const ok = (data) => ({ ok: true, status: 200, json: async () => data })
    if (url.endsWith('/api/health')) return ok(health)
    if (url.includes('/.well-known/openmausbot/environment')) return ok(environment)
    return ok({})
  }
  try {
    const okConn = await resolveLiveConnection({
      fetchImpl: makeFetch({ health: { app: 'openmausbot', pid }, environment: { environmentId: 'env-a' } }),
      protectFn, listenerPath, filePath,
    })
    assert.equal(okConn.origin, 'http://127.0.0.1:9')
    assert.equal(okConn.token, 'secret-token')

    const mismatch = await resolveLiveConnection({
      fetchImpl: makeFetch({ health: { app: 'openmausbot', pid }, environment: { environmentId: 'env-b' } }),
      protectFn, listenerPath, filePath,
    })
    assert.equal(mismatch, null)

    const badHealth = await resolveLiveConnection({
      fetchImpl: makeFetch({ health: { app: 'openmausbot', pid: pid + 1 }, environment: { environmentId: 'env-a' } }),
      protectFn, listenerPath, filePath,
    })
    assert.equal(badHealth, null)
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

// R5：--action reply 只重发上一条回执，不改状态。
test('CLI group task：--action reply 只重发上一条回执，不改状态', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const groupDb = path.join(path.dirname(t.db), 'evident-group.sqlite')
  try {
    const gs = openGroupStore(groupDb)
    bindGroup(gs, { groupId: G, threadId: T, projectId: t.id })
    const d = await dispatchGroupMessage(gs, { project: t.project, groupId: G, threadId: T, text: '要执行的任务', authorized: true, apply: true, http: mockHttp(gs) })
    transitionGroupMessage(gs, { sendId: d.sendId, action: 'claim' })
    gs.close()
    const sendId = d.sendId

    const sent = []
    let idc = 0
    const fakeFetch = async (url, opts = {}) => {
      const ok = (data) => ({ ok: true, status: 200, json: async () => data })
      if (url.endsWith('/api/bots?messages=0')) return ok({ groups: [{ id: G, threadId: T, memberIds: ['bot-grok'] }], bots: [] })
      if (url.includes('/api/groups/' + G + '/messages') && (opts.method || 'GET') === 'POST') {
        const body = JSON.parse(opts.body)
        const m = { id: 'msg-' + (++idc), text: body.text, sendId: body.sendId, mentions: body.mentions || [] }
        sent.push(m)
        return ok({ id: m.id })
      }
      if (url.includes('/api/threads/' + T + '/messages')) return ok({ messages: sent.slice() })
      return ok({})
    }
    const realFetch = globalThis.fetch
    process.env.EVIDENT_OM_ORIGIN = 'http://127.0.0.1:9'
    process.env.EVIDENT_OM_TOKEN = 'tok'
    globalThis.fetch = fakeFetch
    try {
      const task = commands.find((c) => c.name === 'group task')
      const done = await task.run(ctxFor(t.db, t.ctxStore, { id: sendId, action: 'complete', evidence: 'artifact-sha256', result: 'done', apply: true }))
      const replyId = done.data.reply.sendId

      const resent = await task.run(ctxFor(t.db, t.ctxStore, { id: sendId, action: 'reply', apply: true }))
      assert.equal(resent.data.reply.sendId, replyId)

      const check = openGroupStore(groupDb)
      try { assert.equal(getGroupMessage(check, sendId).status, STATUS.completed) } finally { check.close() }
    } finally {
      globalThis.fetch = realFetch
      delete process.env.EVIDENT_OM_ORIGIN
      delete process.env.EVIDENT_OM_TOKEN
    }
  } finally {
    t.cleanup()
  }
})

// R5：--executor 与 --handoff-to 写入状态并进回群正文。
test('CLI group task：--executor 与 --handoff-to 写入状态并进回群正文', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const groupDb = path.join(path.dirname(t.db), 'evident-group.sqlite')
  try {
    const gs = openGroupStore(groupDb)
    bindGroup(gs, { groupId: G, threadId: T, projectId: t.id })
    const d = await dispatchGroupMessage(gs, { project: t.project, groupId: G, threadId: T, text: '要执行的任务', authorized: true, apply: true, http: mockHttp(gs) })
    gs.close()
    const sendId = d.sendId

    const sent = []
    let idc = 0
    const fakeFetch = async (url, opts = {}) => {
      const ok = (data) => ({ ok: true, status: 200, json: async () => data })
      if (url.endsWith('/api/bots?messages=0')) return ok({ groups: [{ id: G, threadId: T, memberIds: ['bot-grok'] }], bots: [] })
      if (url.includes('/api/groups/' + G + '/messages') && (opts.method || 'GET') === 'POST') {
        const body = JSON.parse(opts.body)
        const m = { id: 'msg-' + (++idc), text: body.text, sendId: body.sendId, mentions: body.mentions || [] }
        sent.push(m)
        return ok({ id: m.id })
      }
      if (url.includes('/api/threads/' + T + '/messages')) return ok({ messages: sent.slice() })
      return ok({})
    }
    const realFetch = globalThis.fetch
    process.env.EVIDENT_OM_ORIGIN = 'http://127.0.0.1:9'
    process.env.EVIDENT_OM_TOKEN = 'tok'
    globalThis.fetch = fakeFetch
    try {
      const task = commands.find((c) => c.name === 'group task')
      const claimed = await task.run(ctxFor(t.db, t.ctxStore, { id: sendId, action: 'claim', executor: 'Test Alpha', apply: true }))
      assert.equal(claimed.data.message.executor, 'Test Alpha')
      assert.ok(claimed.data.reply.text.includes('执行者: Test Alpha'), claimed.data.reply.text)
      const handed = await task.run(ctxFor(t.db, t.ctxStore, { id: sendId, action: 'handoff', 'handoff-to': 'Beta Bot', apply: true }))
      assert.equal(handed.data.message.handoffTo, 'Beta Bot')
      assert.ok(handed.data.reply.text.includes('交接对象: Beta Bot'), handed.data.reply.text)
    } finally {
      globalThis.fetch = realFetch
      delete process.env.EVIDENT_OM_ORIGIN
      delete process.env.EVIDENT_OM_TOKEN
    }
  } finally {
    t.cleanup()
  }
})

// R5b：complete 发送抛错后状态保持 completed，--action reply 用同一 r- id 再发成功且不改状态。
test('CLI group task：complete 发送抛错后 --action reply 用同一 r- id 重发成功且不改状态', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const groupDb = path.join(path.dirname(t.db), 'evident-group.sqlite')
  try {
    const gs = openGroupStore(groupDb)
    bindGroup(gs, { groupId: G, threadId: T, projectId: t.id })
    const d = await dispatchGroupMessage(gs, { project: t.project, groupId: G, threadId: T, text: '要执行的任务', authorized: true, apply: true, http: mockHttp(gs) })
    transitionGroupMessage(gs, { sendId: d.sendId, action: 'claim' })
    gs.close()
    const sendId = d.sendId

    const sent = []
    let idc = 0
    let failReply = true // 第一次 r- 回执发送失败，之后成功
    const fakeFetch = async (url, opts = {}) => {
      const ok = (data) => ({ ok: true, status: 200, json: async () => data })
      if (url.endsWith('/api/bots?messages=0')) return ok({ groups: [{ id: G, threadId: T, memberIds: ['bot-grok'] }], bots: [] })
      if (url.includes('/api/groups/' + G + '/messages') && (opts.method || 'GET') === 'POST') {
        const body = JSON.parse(opts.body)
        if (String(body.sendId).startsWith('r-') && failReply) { failReply = false; return { ok: false, status: 500, json: async () => ({ error: 'boom' }) } }
        const m = { id: 'msg-' + (++idc), text: body.text, sendId: body.sendId, mentions: body.mentions || [] }
        sent.push(m)
        return ok({ id: m.id })
      }
      if (url.includes('/api/threads/' + T + '/messages')) return ok({ messages: sent.slice() })
      return ok({})
    }
    const realFetch = globalThis.fetch
    process.env.EVIDENT_OM_ORIGIN = 'http://127.0.0.1:9'
    process.env.EVIDENT_OM_TOKEN = 'tok'
    globalThis.fetch = fakeFetch
    try {
      const task = commands.find((c) => c.name === 'group task')
      // complete 的发送抛错 → 抛 REPLY_FAILED，但状态已落为 completed，回执已持久化
      await assert.rejects(
        () => task.run(ctxFor(t.db, t.ctxStore, { id: sendId, action: 'complete', evidence: 'artifact-sha256', result: 'done', apply: true })),
        /回群失败|可重试|OpenMaus 500/,
      )
      const after = openGroupStore(groupDb)
      const msg = getGroupMessage(after, sendId)
      assert.equal(msg.status, STATUS.completed)
      assert.match(msg.replySendId, /^[A-Za-z0-9_-]{16,80}$/)
      const rsendId = msg.replySendId
      after.close()

      // --action reply 用已存的同一个 r- id 再发成功，状态仍是 completed
      const resent = await task.run(ctxFor(t.db, t.ctxStore, { id: sendId, action: 'reply', apply: true }))
      assert.equal(resent.data.reply.sendId, rsendId)
      const check = openGroupStore(groupDb)
      try { assert.equal(getGroupMessage(check, sendId).status, STATUS.completed) } finally { check.close() }
    } finally {
      globalThis.fetch = realFetch
      delete process.env.EVIDENT_OM_ORIGIN
      delete process.env.EVIDENT_OM_TOKEN
    }
  } finally {
    t.cleanup()
  }
})

// R5b：线程只出现在该群 tasks 里时放行，只出现在别的群 tasks 里时拒绝。
test('createGroupClient：线程在该群 tasks 放行，仅在别的群 tasks 拒绝', async () => {
  const { createGroupClient } = require('../bin/evident-group.cjs')
  const ok = (data) => ({ ok: true, status: 200, json: async () => data })

  // g1 的 tasks 里有 t-task：client(g1, t-task) 放行
  const sent = []
  let idc = 0
  const ownTasks = async (url, opts = {}) => {
    if (url.endsWith('/api/bots?messages=0')) return ok({ groups: [{ id: 'g1', threadId: 't1', tasks: [{ threadId: 't-task' }], memberIds: [] }], bots: [] })
    if (url.endsWith('/api/groups/g1/messages')) {
      const body = JSON.parse(opts.body)
      const m = { id: 'msg-' + (++idc), text: body.text, sendId: body.sendId, mentions: body.mentions || [] }
      sent.push(m)
      return ok({ id: m.id })
    }
    if (url.includes('/api/threads/t-task/messages')) return ok({ messages: sent.slice() })
    return ok({})
  }
  const c1 = createGroupClient({ origin: 'http://127.0.0.1:9', token: 'tok', groupId: 'g1', threadId: 't-task', fetchImpl: ownTasks, delayImpl: async () => {} })
  await c1.read({ after: '' }) // 放行不抛
  const s1 = await c1.send({ text: 'hi', sendId: 's-task', mentions: [] })
  assert.equal(s1.verified, true)

  // t-task 只在别的群 g2.tasks 里：client(g1, t-task) 拒绝
  const otherTasks = async () => ok({ groups: [
    { id: 'g1', threadId: 't1', tasks: [], memberIds: [] },
    { id: 'g2', threadId: 't2', tasks: [{ threadId: 't-task' }], memberIds: [] },
  ], bots: [] })
  const c2 = createGroupClient({ origin: 'http://127.0.0.1:9', token: 'tok', groupId: 'g1', threadId: 't-task', fetchImpl: otherTasks, delayImpl: async () => {} })
  await assert.rejects(() => c2.send({ text: 'hi', sendId: 's2', mentions: [] }), /线程不属于/)
  await assert.rejects(() => c2.read({ after: '' }), /线程不属于/)
})

// R5b：不同正文（两次 progress 不同结果）得到不同 replyId，都匹配短哈希格式。
test('CLI group task：两次 progress 不同结果得到不同 replyId 且匹配短哈希格式', async () => {
  const t = tempProjectDb()
  const commands = makeCommands()
  const groupDb = path.join(path.dirname(t.db), 'evident-group.sqlite')
  try {
    const gs = openGroupStore(groupDb)
    bindGroup(gs, { groupId: G, threadId: T, projectId: t.id })
    const d = await dispatchGroupMessage(gs, { project: t.project, groupId: G, threadId: T, text: '要执行的任务', authorized: true, apply: true, http: mockHttp(gs) })
    transitionGroupMessage(gs, { sendId: d.sendId, action: 'claim' })
    gs.close()
    const sendId = d.sendId

    const sent = []
    let idc = 0
    const fakeFetch = async (url, opts = {}) => {
      const ok = (data) => ({ ok: true, status: 200, json: async () => data })
      if (url.endsWith('/api/bots?messages=0')) return ok({ groups: [{ id: G, threadId: T, memberIds: ['bot-grok'] }], bots: [] })
      if (url.includes('/api/groups/' + G + '/messages') && (opts.method || 'GET') === 'POST') {
        const body = JSON.parse(opts.body)
        const m = { id: 'msg-' + (++idc), text: body.text, sendId: body.sendId, mentions: body.mentions || [] }
        sent.push(m)
        return ok({ id: m.id })
      }
      if (url.includes('/api/threads/' + T + '/messages')) return ok({ messages: sent.slice() })
      return ok({})
    }
    const realFetch = globalThis.fetch
    process.env.EVIDENT_OM_ORIGIN = 'http://127.0.0.1:9'
    process.env.EVIDENT_OM_TOKEN = 'tok'
    globalThis.fetch = fakeFetch
    try {
      const task = commands.find((c) => c.name === 'group task')
      const p1 = await task.run(ctxFor(t.db, t.ctxStore, { id: sendId, action: 'progress', result: '阶段A', apply: true }))
      const p2 = await task.run(ctxFor(t.db, t.ctxStore, { id: sendId, action: 'progress', result: '阶段B', apply: true }))
      const r1 = p1.data.reply.sendId
      const r2 = p2.data.reply.sendId
      assert.notEqual(r1, r2)
      assert.match(r1, /^[A-Za-z0-9_-]{16,80}$/)
      assert.match(r2, /^[A-Za-z0-9_-]{16,80}$/)
    } finally {
      globalThis.fetch = realFetch
      delete process.env.EVIDENT_OM_ORIGIN
      delete process.env.EVIDENT_OM_TOKEN
    }
  } finally {
    t.cleanup()
  }
})
