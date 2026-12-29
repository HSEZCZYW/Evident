'use strict'
// EV12 · `evident group …` 命令族：群聊线程→项目绑定、精简摘要、消息任务派发/生命周期、游标回读。
// 复用 desktop/evident-group.cjs（其下复用 continuity.mjs / preflight.cjs / usage-budget.cjs）。
// 无隐式当前项目：绑定与解析都要求显式 --project / --group --thread。

const group = require('../desktop/evident-group.cjs')
const plan = require('../desktop/evident-plan.cjs')
const { createHash } = require('node:crypto')
const replySendId = (sendId, action, body) => 'r-' + createHash('sha256').update(String(sendId) + ':' + String(action) + ':' + String(body)).digest('hex').slice(0, 24)

module.exports = ({ CliError, parseArgs, requireOption, resolveProject }) => {
  const usageError = (message) => new CliError('USAGE', message, null, 2)
  const required = (opts, name) => {
    const value = requireOption(opts, name).trim()
    if (!value) throw usageError('--' + name + ' 不能为空')
    return value
  }
  const output = (data, text) => ({ data, text })
  const preview = (data) => output({ applied: false, ...data }, '预览（添加 --apply 后执行）\n' + JSON.stringify(data, null, 2))
  const applied = (data) => output({ applied: true, ...data })

  // 明确项目解析：--project 指定，回退到当前项目仅当明确给了 --project；否则报错（无隐式当前项目）。
  function explicitProject(ctx, opts) {
    const projectId = required(opts, 'project')
    let project
    try { project = ctx.store.get(projectId) } catch (error) {
      throw new CliError('PROJECT_NOT_FOUND', '找不到项目：' + projectId, { projectId })
    }
    return project
  }

  function openGroup(ctx) {
    return group.openGroupStore(group.groupDbPath(ctx.db))
  }

  // 正式收发客户端：从 bin/evident-group.cjs 抽出，按 groupId+threadId 路由；
  // 未设环境参数时优先复用本机已配对 DPAPI + 已校验 live 服务（resolveLiveConnection）。
  async function groupClient({ groupId = '', threadId }) {
    const origin = process.env.EVIDENT_OM_ORIGIN
    const token = process.env.EVIDENT_OM_TOKEN
    const conn = (origin && token) ? { origin, token } : await require('./evident-group.cjs').resolveLiveConnection()
    if (!conn || !conn.origin || !conn.token) {
      return {
        async send() { throw new Error('未配置 OpenMaus 连接（EVIDENT_OM_ORIGIN / EVIDENT_OM_TOKEN）') },
        async readWindow() { throw new Error('未配置 OpenMaus 连接，请检查本机配对与服务状态') },
        async read() { throw new Error('未配置 OpenMaus 连接（EVIDENT_OM_ORIGIN / EVIDENT_OM_TOKEN）') },
      }
    }
    const { createGroupClient } = require('./evident-group.cjs')
    return createGroupClient({ origin: conn.origin, token: conn.token, groupId, threadId, fetchImpl: globalThis.fetch })
  }

  function resolveBoundProject(ctx, opts) {
    const store = openGroup(ctx)
    const projectId = group.resolveGroupProject(store, { groupId: opts.group, threadId: opts.thread })
    store.close()
    if (!projectId) {
      throw new CliError('GROUP_NOT_BOUND', '该群聊线程未绑定项目，请先 group bind', {
        groupId: opts.group, threadId: opts.thread,
      })
    }
    const project = ctx.store.get(projectId)
    return { store: openGroup(ctx), project, projectId }
  }

  // 预算门槛：复用 usage-budget.cjs（未配置预算时放行；预算不可知或读取失败时拒绝，不放行）。
  function budgetGateFor(dbPath, projectId) {
    const { DatabaseSync } = require('node:sqlite')
    const { attach, budgetStatus } = require('../desktop/usage-budget.cjs')
    const db = new DatabaseSync(dbPath)
    try {
      attach(db)
      // 读真实项目预算：budgetStatus 按 input.projectId 解析 project 限额（不再丢 scopeId）。
      const limits = budgetStatus(db, { projectId })
      const exhausted = limits.some((limit) => limit.exhausted && limit.strict)
      return { ok: !exhausted, reason: exhausted ? '项目预算已用尽' : '', exhausted }
    } catch (error) {
      // 预算不可知时拒绝本次派发，不得静默放行。
      return { ok: false, reason: '预算检查失败：' + (error && error.message ? error.message : String(error)), unknown: true }
    } finally { db.close() }
  }

  const commands = []

  commands.push({
    name: 'group bind',
    usage: 'evident group bind --group ID --thread ID --project ID [--apply] [--json]',
    summary: '持久化绑定 OpenMaus groupId+threadId → 明确项目 ID（无隐式当前项目）。',
    options: { group: 'value', thread: 'value', project: 'value', apply: 'boolean' },
    mutates: true, maxPositionals: 0,
    run(ctx) {
      const opts = ctx.parsed.values
      const project = explicitProject(ctx, opts)
      const data = { groupId: required(opts, 'group'), threadId: required(opts, 'thread'), projectId: project.id, projectName: project.name }
      if (!opts.apply) return preview(data)
      const store = openGroup(ctx)
      try {
        group.bindGroup(store, data)
        return applied(data)
      } finally { store.close() }
    },
  })

  commands.push({
    name: 'group summary',
    usage: 'evident group summary --group ID --thread ID [--task ID] [--study ID] [--json]',
    summary: '按绑定解析项目并给出记忆/约束、检查点与交接卡的精简摘要（未绑定或错误项目拒绝）。',
    options: { group: 'value', thread: 'value', task: 'value', study: 'value' },
    mutates: false, maxPositionals: 0,
    run(ctx) {
      const opts = ctx.parsed.values
      const { store, project, projectId } = resolveBoundProject(ctx, { group: required(opts, 'group'), thread: required(opts, 'thread') })
      try {
        const summary = group.groupSummary(store, project, ctx.store.jobs(projectId), { taskId: opts.task || '', studyId: opts.study || '' })
        return output({ projectId, summary }, JSON.stringify(summary, null, 2))
      } finally { store.close() }
    },
  })

  commands.push({
    name: 'group dispatch',
    usage: 'evident group dispatch --group ID --thread ID --text 文本 [--mentions ID,ID] [--authorized] [--apply] [--json]',
    summary: '按稳定 ID 派发群消息任务：持久化去重、权限与预算拒绝不派发；默认预览，--apply 才派发。',
    options: { group: 'value', thread: 'value', text: 'value', mentions: 'value', authorized: 'boolean', apply: 'boolean' },
    mutates: true, maxPositionals: 0,
    async run(ctx) {
      const opts = ctx.parsed.values
      const { store, project, projectId } = resolveBoundProject(ctx, { group: required(opts, 'group'), thread: required(opts, 'thread') })
      try {
        const mentions = opts.mentions ? String(opts.mentions).split(',').map((s) => s.trim()).filter(Boolean) : []
        const budget = budgetGateFor(ctx.db, projectId)
        const result = await group.dispatchGroupMessage(store, {
          project, jobs: ctx.store.jobs(projectId), groupId: opts.group, threadId: opts.thread,
          text: required(opts, 'text'), mentions, authorized: opts.authorized === true, budget,
          apply: opts.apply === true, http: await groupClient({ groupId: opts.group, threadId: opts.thread }),
        })
        const text = result.preview
          ? '派发预览（添加 --apply 后执行）\n' + JSON.stringify(result, null, 2)
          : result.duplicate
            ? '重复消息，不重复执行\n' + JSON.stringify(result, null, 2)
            : result.dispatched
              ? '已派发\n' + JSON.stringify(result, null, 2)
              : '已阻止派发\n' + JSON.stringify(result, null, 2)
        return output(result, text)
      } finally { store.close() }
    },
  })

  commands.push({
    name: 'group task',
    usage: 'evident group task --id SENDID --action claim|progress|handoff|resume|complete|fail|truncate|accept|reply [--evidence 文本] [--result 文本] [--project ID] [--executor 名字] [--handoff-to 名字] [--apply] [--json]',
    summary: '任务生命周期：领取/进度/交接/恢复；完成需证据，截断或失败不可验收，验收须显式人工确认；reply 只重发上一条回执不改状态。',
    options: { id: 'value', action: 'value', evidence: 'value', result: 'value', project: 'value', executor: 'value', 'handoff-to': 'value', apply: 'boolean' },
    mutates: true, maxPositionals: 0,
    async run(ctx) {
      const opts = ctx.parsed.values
      const sendId = required(opts, 'id')
      const action = required(opts, 'action')
      const ACTIONS = ['claim', 'progress', 'handoff', 'resume', 'complete', 'fail', 'truncate', 'accept', 'reply']
      if (!ACTIONS.includes(action)) {
        throw usageError('--action 只能是 ' + ACTIONS.join('|'))
      }
      const store = openGroup(ctx)
      try {
        const existing = group.getGroupMessage(store, sendId)
        if (!existing) throw new CliError('TASK_NOT_FOUND', '找不到群消息任务：' + sendId, { sendId })

        // reply：只重发上一条回执，不改状态；默认预览，--apply 才重发。
        if (action === 'reply') {
          if (!opts.apply) return preview({ sendId, action, replySendId: existing.replySendId, replyText: existing.replyText, note: '重发上一条回执（不改状态）' })
          if (!existing.replySendId || !existing.replyText) throw new CliError('NO_REPLY', '该任务没有可重发的回执', { sendId })
          const http = await groupClient({ groupId: existing.groupId, threadId: existing.threadId })
          let reply
          try {
            reply = await http.send({ text: existing.replyText, sendId: existing.replySendId, mentions: [] })
          } catch (error) {
            throw new CliError('REPLY_FAILED', '回执重发失败（可重试）：' + (error && error.message ? error.message : String(error)), { sendId, replySendId: existing.replySendId, retryable: true })
          }
          return applied({ sendId, action: 'reply', reply })
        }

        const boundProjectId = existing.projectId
        let project
        let jobs = []
        if (opts.project) {
          if (opts.project !== boundProjectId) {
            throw new CliError('PROJECT_MISMATCH', '--project 与消息绑定项目不符', { project: opts.project, bound: boundProjectId })
          }
          project = explicitProject(ctx, opts)
          jobs = ctx.store.jobs(project.id)
        } else {
          project = ctx.store.get(boundProjectId)
          jobs = ctx.store.jobs(boundProjectId)
        }
        const executor = opts.executor || ''
        const handoffTo = opts['handoff-to'] || ''
        if (!opts.apply) return preview({ sendId, action, projectId: boundProjectId, evidence: opts.evidence || '', result: opts.result || '', executor, handoffTo, note: '变更需 --apply；accept 为显式人工确认' })
        const message = group.transitionGroupMessage(store, {
          sendId, action, evidence: opts.evidence || '', result: opts.result || '', project, jobs,
          executor, handoffTo,
        })
        // 回群：完成/失败/截断/验收等结果与证据摘要显式发回群聊，供按消息 id 回读。
        const replyTextParts = ['[ev12 ' + action + '] ' + sendId + ' → ' + message.status]
        if (message.executor) replyTextParts.push('执行者: ' + message.executor)
        if (message.handoffTo) replyTextParts.push('交接对象: ' + message.handoffTo)
        if (message.result) replyTextParts.push('结果: ' + message.result)
        if (message.evidence) replyTextParts.push('证据: ' + message.evidence)
        const replyText = replyTextParts.join('\n')
        const rsendId = replySendId(sendId, action, replyText)
        // 先持久化回执（发送前）：回群失败后 --action reply 用同一个 rsendId 重发，不再改状态。
        group.saveReply(store, sendId, { replySendId: rsendId, replyText })
        let reply = null
        try {
          const http = await groupClient({ groupId: message.groupId, threadId: message.threadId })
          reply = await http.send({ text: replyText, sendId: rsendId, mentions: [] })
        } catch (error) {
          throw new CliError('REPLY_FAILED', '任务已更新为 ' + message.status + '，但结果回群失败（可重试，sendId 稳定不重复）：' + (error && error.message ? error.message : String(error)), { sendId, action, replySendId: rsendId, retryable: true })
        }
        return applied({ sendId, action, projectId: boundProjectId, message, reply })
      } finally { store.close() }
    },
  })

  commands.push({
    name: 'group read',
    usage: 'evident group read --group ID --thread ID [--after MSGID] [--apply] [--json]',
    summary: '按绑定校验并按消息 id 增量回读群消息；未绑定/错配拒绝；默认预览，--apply 才推进游标。',
    options: { group: 'value', thread: 'value', after: 'value', apply: 'boolean' },
    mutates: true, maxPositionals: 0,
    async run(ctx) {
      const opts = ctx.parsed.values
      const groupId = required(opts, 'group')
      const threadId = required(opts, 'thread')
      const after = opts.after === undefined ? '' : String(opts.after)
      const store = openGroup(ctx)
      try {
        const projectId = group.resolveGroupProject(store, { groupId, threadId })
        if (!projectId) throw new CliError('GROUP_NOT_BOUND', '该群聊线程未绑定项目，请先 group bind', { groupId, threadId })
        ctx.store.get(projectId)
        const result = await group.readGroupMessages(store, await groupClient({ groupId, threadId }), { groupId, threadId, after, apply: opts.apply === true })
        return output(result, (result.preview ? '回读预览（--apply 推进游标）\n' : '已回读并推进游标\n') + JSON.stringify(result, null, 2))
      } finally { store.close() }
    },
  })

  commands.push({
    name: 'group list',
    usage: 'evident group list [--thread ID] [--project ID] [--json]',
    summary: '列出绑定与群消息任务状态。',
    options: { thread: 'value', project: 'value' },
    mutates: false, maxPositionals: 0,
    run(ctx) {
      const opts = ctx.parsed.values
      const store = openGroup(ctx)
      try {
        const bindings = group.listBindings(store)
        const messages = group.listGroupMessages(store, { threadId: opts.thread || '', projectId: opts.project || '' })
        return output({ bindings, messages }, JSON.stringify({ bindings, messages }, null, 2))
      } finally { store.close() }
    },
  })

  commands.push({
    name: 'group plan',
    usage: 'evident group plan --group ID --thread ID [--authorized] [--apply] [--reserve N] [--subscription-remaining N | --subscription-unknown] [--window N] [--timeout-ms N] [--json]',
    summary: '可控自动分工：按增量消息生成可预览调度计划，授权并额度通过后才执行，留下审计与检查点。',
    options: { group: 'value', thread: 'value', authorized: 'boolean', apply: 'boolean', reserve: 'value', 'subscription-remaining': 'value', 'subscription-unknown': 'boolean', window: 'value', 'timeout-ms': 'value' },
    mutates: true, maxPositionals: 0,
    async run(ctx) {
      const opts = ctx.parsed.values
      const groupId = required(opts, 'group')
      const threadId = required(opts, 'thread')
      const { store, project, projectId } = resolveBoundProject(ctx, { group: groupId, thread: threadId })
      let planStore, unlock
      try {
        if (opts.apply) {
          planStore = plan.openPlanStore(plan.planDbPath(ctx.db))
          unlock = plan.acquirePlanLock(planStore, groupId, threadId)
        }
        const reserve = opts.reserve === undefined ? 0 : Number(opts.reserve)
        if (!Number.isFinite(reserve) || reserve < 0 || reserve > 100 || (opts.reserve !== undefined && !String(opts.reserve).trim())) {
          throw usageError('--reserve 应为 0 到 100 之间的百分比')
        }
        const subscription = opts['subscription-unknown'] === true
          ? { known: false }
          : (String(opts['subscription-remaining'] ?? '').trim() !== ''
            ? { known: true, remaining: Number(opts['subscription-remaining']) }
            : { known: false })
        const quota = plan.quotaFor(ctx.db, projectId, { subscription, reserve })
        const http = await groupClient({ groupId, threadId })
        const window = Number(opts.window ?? 50)
        if (!Number.isInteger(window) || window < 1 || window > 50) throw usageError('--window 应为 1 到 50 的整数')
        const timeoutMs = Number(opts['timeout-ms'] ?? 0)
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) throw usageError('--timeout-ms 应为非负整数')
        const read = await plan.readNewMessages(store, http, { groupId, threadId, window })
        const authorized = opts.authorized === true
        const built = plan.buildPlan({ groupId, threadId, projectId, project, messages: read.messages, recipients: read.recipients, resuming: Boolean(read.base), authorized, quota })
        if (!opts.apply) {
          const result = { applied: false, groupId, threadId, projectId, gap: read.gap, gapReason: read.gapReason, cursorFound: read.cursorFound, quota, authorized, ...built }
          return output(result, '调度计划预览（添加 --apply 后执行）\n' + JSON.stringify(result, null, 2))
        }
        const executed = await plan.executePlan(store, planStore, {
          groupId, threadId, projectId, project, jobs: ctx.store.jobs(projectId),
          assignments: built.assignments, http,
          timeoutMs,
        })
        const stopped = executed.audited.find((row) => ['failed', 'blocked'].includes(row.action))
        const applied = executed.dispatched.length > 0
        const result = { applied, groupId, threadId, projectId, gap: read.gap, gapReason: read.gapReason, cursorFound: read.cursorFound, quota, assignments: built.assignments, ...executed }
        const summary = { groupId, threadId, projectId, gap: read.gap, gapReason: read.gapReason, dispatched: executed.dispatched, audited: executed.audited, timedOut: executed.timedOut }
        const head = (!read.cursorFound ? '未执行，历史消息有缺口'
          : executed.timedOut ? '已暂停，从检查点续（超时）'
          : stopped ? '已暂停，' + (stopped.reason || '派发失败')
          : applied ? '已执行' : '没有新任务派发') + '\n'
        return output(result, head + JSON.stringify(summary, null, 2))
      } finally {
        unlock?.()
        planStore?.close()
        store.close()
      }
    },
  })

  commands.push({
    name: 'group audit',
    usage: 'evident group audit --group ID --thread ID [--json]',
    summary: '列出自动分工的指派与审计记录。',
    options: { group: 'value', thread: 'value' },
    mutates: false, maxPositionals: 0,
    run(ctx) {
      const opts = ctx.parsed.values
      const groupId = required(opts, 'group')
      const threadId = required(opts, 'thread')
      const planStore = plan.openPlanStore(plan.planDbPath(ctx.db))
      try {
        const assignments = plan.listAssignments(planStore, { groupId, threadId })
        const audit = plan.listAudit(planStore, { groupId, threadId })
        return output({ assignments, audit }, JSON.stringify({ assignments, audit }, null, 2))
      } finally { planStore.close() }
    },
  })

  return commands
}
