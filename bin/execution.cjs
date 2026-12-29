'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { Queue } = require('../desktop/queue.cjs')
const { datasets, methods } = require('../bench/clustering.cjs')
const service = require('../desktop/execution-service.cjs')
const output = (data, text = JSON.stringify(data, null, 2)) => ({ data, text })

async function runBatch(ctx, buildItems) {
  if (!ctx.opts.apply) return { items: buildItems(ctx.project, ctx.store) }
  const store = ctx.openWrite()
  let ids, interrupted = false, complete
  const finished = new Promise((resolve) => { complete = resolve })
  const queue = new Queue(store, () => {
    if (!queue.current && !queue.waiting.length) complete()
  }, { cliPid: process.pid })
  const stop = () => {
    interrupted = true
    queue.closing = true
    for (const job of [...queue.waiting]) queue.stop(job.id)
    if (queue.current) queue.stop(queue.current.job.id)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    ctx.update((write, project) => {
      write.recoverJobs(true)
      const items = buildItems(project, write)
      if (!items.length) return
      ids = queue.enqueue(project.id, items)
    })
    if (!ids) return { jobs: [], interrupted }
    await finished
    const selected = new Set(ids)
    return { jobs: store.jobs(ctx.project.id).filter((job) => selected.has(job.id)).reverse(), interrupted }
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

module.exports = ({ write, CliError, required, usageError, taskOf, studyOf, fileText, scriptInfo, ref, preview, applied }) => {
  async function execute(ctx, buildItems) {
    const batch = await runBatch(ctx, buildItems)
    const project = ref(ctx.project)
    if (!ctx.opts.apply) return preview({ project, count: batch.items.length, items: batch.items })
    const details = { project, ...batch, succeeded: batch.jobs.filter((job) => job.status === 'done').length }
    if (batch.interrupted) throw new CliError('INTERRUPTED', '实验运行已中断', details, 130)
    if (batch.jobs.some((job) => job.status === 'failed')) throw new CliError('JOB_FAILED', '部分实验运行失败，请检查作业日志', details)
    if (batch.jobs.some((job) => job.status === 'cancelled')) throw new CliError('JOB_CANCELLED', '部分作业已取消', details)
    return applied(details)
  }

  write('jobs run', {
    script: 'Python', builtin: true, task: 'ID', dataset: '!名称', method: '!名称', seeds: '!1,2', params: 'JSON',
  }, '预览或在前台串行执行本地实验，并将作业和结果登记到项目。', (ctx) => {
    const { opts } = ctx
    const dataset = required(opts, 'dataset')
    const method = required(opts, 'method')
    const seeds = required(opts, 'seeds').split(',').map((seed) => seed.trim())
    if (seeds.length > 100 || seeds.some((seed) => !/^\d{1,9}$/.test(seed))) throw usageError('--seeds 需要 1 到 100 个非负整数')
    const uniqueSeeds = [...new Set(seeds.map((seed) => String(Number(seed))))]
    if (uniqueSeeds.length !== seeds.length) throw usageError('--seeds 中存在重复种子')
    if (Boolean(opts.script) === Boolean(opts.builtin)) throw usageError('请选择 --script 或 --builtin')
    if (opts.builtin && (!datasets.includes(dataset) || !methods.includes(method)))
      throw usageError('内置数据集：' + datasets.join('、') + '。内置方法：' + methods.join('、'))
    if (opts.builtin && opts.params) throw usageError('内置实验使用固定参数')
    const params = opts.params ? JSON.parse(opts.params) : {}
    if (!params || typeof params !== 'object' || Array.isArray(params) ||
        Object.entries(params).some(([name, value]) => !/^[a-zA-Z][\w-]*$/.test(name) ||
          name.toLowerCase() === 'seed' || !['string', 'number', 'boolean'].includes(typeof value) ||
          (typeof value === 'number' && !Number.isFinite(value))))
      throw usageError('--params 需要参数名到字符串、有限数值或布尔值的 JSON 对象，种子请用 --seeds')
    const script = opts.script ? scriptInfo(opts.script) : null
    const taskId = opts.task || ''
    return execute(ctx, (project) => {
      if (taskId && taskOf(project, taskId).remote) throw Error('前台实验需要本地任务')
      return uniqueSeeds.map((seed) => ({
        taskId, dataset, method, seed, params, builtin: Boolean(opts.builtin),
        ...(script ? { script: script.script, expectedVersion: script.version } : {}),
      }))
    })
  })

  write('study run', { id: '!ID', 'retry-failed': true }, '在本地执行方案的下一批，按版本与进度跳过已有记录。', (ctx) => {
    const id = required(ctx.opts, 'id')
    return execute(ctx, (project, store) => {
      const study = studyOf(project, id)
      const batch = require('../desktop/continuity.mjs').resumeBatch(study, project, store.jobs(project.id), ctx.opts['retry-failed'] === true)
      if (batch.length && scriptInfo(study.binding.script).version !== study.binding.version)
        throw Error('已绑定脚本内容发生变化，请新建可区分的方案')
      return batch
    })
  })

  write('task sync', { task: '!ID', fingerprint: 'SHA256:指纹', identity: 'SSH私钥路径' }, '通过 SFTP 下载远程任务的结果到本地镜像。', async (ctx) => {
    const { project, opts, store } = ctx
    const task = taskOf(project, required(opts, 'task'))
    const address = /^([^@\s]+)@([^\s]+):(\d+)$/.exec(task.remote || '')
    if (!address || Number(address[3]) < 1 || Number(address[3]) > 65535) throw Error('任务未绑定有效的远程连接')
    const [, username, host, port] = address
    const identity = opts.identity ? path.resolve(opts.identity) : undefined
    const prefKey = 'host:' + JSON.stringify([host, Number(port)])
    const known = store.pref(prefKey)
    const fingerprint = (opts.fingerprint || '').replace(/=+$/, '') || known
    const data = { project: ref(project), taskId: task.id, server: task.remote, path: task.path, fingerprint: fingerprint || null }
    if (!opts.apply) return preview(data)
    if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint || '')) throw usageError('请提供已核验的 SSH SHA256 主机指纹')
    if (known && fingerprint !== known) throw Error('提供的指纹与桌面已信任的主机指纹不一致')
    const password = identity ? undefined : process.env.EVIDENT_SSH_PASSWORD
    const passphrase = identity ? process.env.EVIDENT_SSH_PASSPHRASE : undefined
    if (!identity && !password) throw usageError('请使用 --identity，或设置 EVIDENT_SSH_PASSWORD')
    const workspace = require('../desktop/workspace.cjs')
    const writeStore = ctx.openWrite()
    try {
      await workspace.connect({ id: project.id, host, port, username, identity, password, passphrase },
        writeStore, null, () => {}, { sftpOnly: true, fingerprint })
      const result = await require('../desktop/scheduler.cjs').runSync(writeStore, project.id, task.id, null, {
        mirrorRoot: path.join(path.dirname(ctx.db), 'mirrors'), expectedTask: task,
      })
      return applied({ ...data, ...result })
    } finally {
      workspace.stop(project.id)
    }
  })

  write('task report', { task: '!ID', file: '!Markdown', name: '文件名' }, '将 Markdown 报告归档到任务的 analysis 目录。', async (ctx) => {
    const task = taskOf(ctx.project, required(ctx.opts, 'task'))
    const source = path.resolve(required(ctx.opts, 'file'))
    const text = fileText(source, 30)
    const data = { project: ref(ctx.project), taskId: task.id, source, name: ctx.opts.name || path.basename(source) }
    if (!ctx.opts.apply) return preview(data)
    const file = await require('../desktop/flow.cjs').saveReport(task, text, data.name)
    return applied({ ...data, file })
  })

  function plotInput(opts) {
    const spec = path.resolve(required(opts, 'spec'))
    const { config, rows } = JSON.parse(fileText(spec, 64))
    if (!config || typeof config !== 'object' || !['line', 'bar', 'scatter', 'robust', 'tsne'].includes(config.kind) ||
        !Array.isArray(rows) || !rows.length || rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row)))
      throw usageError('绘图文件需要有效的 config 和非空 rows 数组')
    return { spec, config, rows }
  }
  write('plot render', { spec: '!绘图JSON', out: '!PNG|PDF|SVG' }, '使用本地绘图引擎生成新图文件。', async ({ opts }) => {
    const { spec, config, rows } = plotInput(opts)
    const requested = path.resolve(required(opts, 'out'))
    const format = path.extname(requested).slice(1).toLowerCase()
    if (!['png', 'pdf', 'svg'].includes(format)) throw usageError('--out 需要 .png、.pdf 或 .svg 后缀')
    const data = { spec, out: requested, format, rows: rows.length }
    if (!opts.apply) return preview(data)
    if (fs.existsSync(requested)) throw Error('输出文件已存在：' + requested)
    const bytes = await require('../desktop/plot-worker.cjs').renderPlot({ config, rows, format })
    const file = await require('../desktop/flow.cjs').writeFresh(requested, bytes, { exact: true })
    return applied({ ...data, out: file })
  }, { global: true, noDb: true })

  write('plot archive', { task: '!ID', spec: '!绘图JSON', name: '名称' }, '归档图表、配置和重绘脚本到任务的 figures 目录。', async (ctx) => {
    const task = taskOf(ctx.project, required(ctx.opts, 'task'))
    const { spec, config, rows } = plotInput(ctx.opts)
    const name = ctx.opts.name || path.basename(spec).replace(/(?:\.plot)?\.json$/i, '')
    const data = { project: ref(ctx.project), taskId: task.id, name, spec, rows: rows.length }
    if (!ctx.opts.apply) return preview(data)
    const { renderPlot } = require('../desktop/plot-worker.cjs')
    const [png, pdf] = await Promise.all(['png', 'pdf'].map((format) => renderPlot({ config, rows, format })))
    const files = await require('../desktop/flow.cjs').flow({
      id: ctx.project.id, taskId: task.id, op: 'archivePlot', name, rows, config, source: { file: spec },
      png: 'data:image/png;base64,' + png.toString('base64'), pdf: pdf.toString('base64'),
    }, { store: ctx.store })
    return applied({ ...data, files })
  })

  write('preflight', { study: 'ID', task: 'ID' }, '只读检查执行环境、脚本指纹、数据、输出、队列与权限，不写入数据库。', (ctx) => {
    const report = service.preflightProject(ctx.store, ctx.project.id, {
      studyId: ctx.opts.study || '', taskId: ctx.opts.task || '',
    })
    const lines = ['预检 ' + report.statusLabel + ' · 项目 ' + ctx.project.name]
    for (const check of report.checks) lines.push('- ' + check.name + ' [' + check.statusLabel + '] ' + check.evidence)
    return output({ project: ref(ctx.project), preflight: report }, lines.join('\n'))
  })

  write('execution plan', {
    study: '!ID', dataset: '名称', method: '名称', seed: '数字', 'retry-failed': true, limit: '数量',
  }, '只读生成执行计划预览，默认只选 1 项；确认需绑定完整计划签名。', (ctx) => {
    const options = { studyId: required(ctx.opts, 'study') }
    if (ctx.opts.dataset !== undefined) options.dataset = ctx.opts.dataset
    if (ctx.opts.method !== undefined) options.method = ctx.opts.method
    if (ctx.opts.seed !== undefined) options.seed = ctx.opts.seed
    if (ctx.opts['retry-failed'] === true) options.retryFailed = true
    if (ctx.opts.limit !== undefined) {
      if (!/^\d+$/.test(String(ctx.opts.limit))) throw usageError('--limit 需要 1 到 100 的整数')
      options.limit = Number(ctx.opts.limit)
    }
    const plan = service.planProject(ctx.store, ctx.project.id, options)
    const lines = ['执行计划 ' + plan.planId + ' · ' + plan.statusLabel + ' · 选中 ' + plan.batch.length + ' 项']
    for (const item of plan.selected) lines.push('- ' + item.dataset + ' / ' + item.method + ' / seed ' + item.seed + ' · ' + item.reason)
    for (const blocker of plan.blockers) lines.push('! ' + blocker.message)
    lines.push('有效期至 ' + plan.expiresAt + '；预览只读，确认执行请保存计划并使用 execution apply --plan <文件> --apply')
    return output({ project: ref(ctx.project), plan }, lines.join('\n'))
  })

  write('execution show', { study: '!ID', 'plan-id': 'ID', conclusions: '引用JSON文件' }, '只读查询方案的执行作业、核验结果、恢复快照与总状态；可用 --conclusions 核对结论引用变化与共同种子。', (ctx) => {
    const data = service.showExecution(ctx.store, ctx.project.id, {
      studyId: required(ctx.opts, 'study'), planId: ctx.opts['plan-id'] || '',
    })
    const lines = [
      '执行状态 ' + data.state.statusLabel + ' · ' + (data.state.reason || '') +
        ' · 作业 ' + data.jobs.length + ' · 核验 ' + data.verification.statusLabel,
    ]
    let conclusions = null
    if (ctx.opts.conclusions) {
      const file = path.resolve(required(ctx.opts, 'conclusions'))
      let parsed
      try { parsed = JSON.parse(fileText(file, 5)) } catch (error) { throw usageError('结论引用文件需要有效的 JSON：' + error.message) }
      conclusions = require('../desktop/execution-evidence.cjs').checkConclusions(ctx.project, parsed)
      lines.push('结论引用 ' + (conclusions.allFresh ? '全部有效' : '存在过期') + ' · ' + conclusions.results.length + ' 条（仅标记，不自动改稿）')
      for (const item of conclusions.results) {
        const changes = item.changed.length ? ' · 变化 ' + item.changed.map((entry) => entry.runId + ':' + entry.fields.join('/')).join('；') : ''
        const missing = item.missingRunIds.length ? ' · 缺失 ' + item.missingRunIds.join(',') : ''
        const cross = item.crossTask.length ? ' · 跨任务 ' + item.crossTask.join(',') : ''
        lines.push('- ' + (item.fresh ? '有效' : '过期') + ' · ' + item.dataset + ' / ' + item.method +
          (item.baseline ? ' vs ' + item.baseline : '') + ' · 共同种子 ' +
          (item.commonSeeds.length ? item.commonSeeds.join(',') : '无') + changes + missing + cross)
      }
    }
    return output({ project: ref(ctx.project), ...data, ...(conclusions ? { conclusions } : {}) }, lines.join('\n'))
  })

  function loadPlanFile(file) {
    const raw = JSON.parse(fileText(file, 5))
    let plan = raw
    if (raw && !raw.signature && raw.plan) plan = raw.plan
    else if (raw && raw.data && raw.data.plan) plan = raw.data.plan
    else if (raw && raw.data && raw.data.data && raw.data.data.plan) plan = raw.data.data.plan
    if (!plan || typeof plan !== 'object' || !plan.signature) {
      throw usageError('计划文件需要包含 execution plan 输出的完整计划对象')
    }
    return plan
  }

  write('execution apply', { plan: '!计划JSON文件' }, '绑定预览计划签名，重新预检后在事务内去重提交队列；默认只读预览。', async (ctx) => {
    const planFile = path.resolve(required(ctx.opts, 'plan'))
    const plan = loadPlanFile(planFile)
    if (!ctx.opts.apply) {
      const previewData = service.previewApply(ctx.store, ctx.project.id, plan)
      const lines = [
        '执行确认预览 ' + plan.planId + ' · ' + (previewData.canApply ? '可提交' : '不可提交') + (previewData.reason ? ' · ' + previewData.reason : ''),
        '选中 ' + previewData.batch.length + ' 项；添加 --apply 后重新预检、事务内防重并实际执行。',
      ]
      return preview({ project: ref(ctx.project), ...previewData }, lines.join('\n') + '\n' + JSON.stringify(previewData, null, 2))
    }
    const store = ctx.openWrite()
    store.recoverJobs(true)
    let interrupted = false
    let complete
    const finished = new Promise((resolve) => { complete = resolve })
    const queue = new Queue(store, () => {
      if (!queue.current && !queue.waiting.length) complete()
    }, { cliPid: process.pid })
    const stop = () => {
      interrupted = true
      queue.closing = true
      for (const job of [...queue.waiting]) queue.stop(job.id)
      if (queue.current) queue.stop(queue.current.job.id)
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    try {
      const result = service.applyPlan(store, ctx.project.id, plan, { queue })
      if (result.jobIds.length) await finished
      const shown = service.showExecution(store, ctx.project.id, { studyId: plan.studyId })
      const submitted = new Set(result.jobIds)
      const finalJobs = store.jobs(ctx.project.id).filter((job) => submitted.has(job.id))
      const details = {
        project: ref(ctx.project), planId: result.planId, signature: result.signature,
        status: result.status, submitted: result.submitted, duplicates: result.duplicates,
        jobIds: result.jobIds, jobs: finalJobs, allJobs: shown.jobs,
        verification: shown.verification, checkpoint: shown.checkpoint, state: shown.state,
        interrupted,
      }
      if (interrupted) throw new CliError('INTERRUPTED', '执行已中断，已保留失败证据与快照', details, 130)
      if (finalJobs.some((job) => job.status === 'failed')) {
        throw new CliError('JOB_FAILED', '部分执行失败，已保留失败证据，请核对作业与核验缺口', details)
      }
      if (finalJobs.some((job) => job.status === 'cancelled')) {
        throw new CliError('JOB_CANCELLED', '部分作业已取消', details)
      }
      return applied(details)
    } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
  })

  write('execution import', { study: '!ID', file: '!CSV|TSV|JSON|JSONL' }, '绑定实验方案的结果导入：默认只读安全预览；仅接受绑定版本与来源可证记录，冲突不覆盖，重复幂等，--apply 事务内重查写入。', (ctx) => {
    const evidence = require('../desktop/execution-evidence.cjs')
    const studyId = required(ctx.opts, 'study')
    const file = path.resolve(required(ctx.opts, 'file'))
    if (!ctx.opts.apply) {
      const { acceptedRows, ...data } = evidence.buildStudyImport(ctx.project, studyId, file)
      const lines = [
        '绑定方案结果导入预览 · ' + (data.canApply ? '可写入' : '已阻止写入') +
          ' · 方案 ' + data.studyTitle + ' [' + data.studyId + ']',
        '记录 ' + data.totalRows + ' · 接受 ' + data.acceptedCount + ' · 跳过 ' + data.skippedCount + ' · 冲突 ' + data.conflictCount,
      ]
      for (const blocker of data.blockers) lines.push('! ' + blocker.message)
      for (const conflict of data.conflicts) lines.push('! 冲突 ' + conflict.reason + ' · ' + conflict.dataset + '/' + conflict.method + '/' + conflict.seed)
      lines.push(data.canApply ? '预览只读；添加 --apply 后在事务内重查并写入。' : '未写入数据库；请修正来源、版本或冲突后重新预览。')
      return output({ applied: false, project: ref(ctx.project), ...data }, lines.join('\n'))
    }
    const store = ctx.openWrite()
    return store.transaction(() => {
      const current = store.get(ctx.project.id)
      const { acceptedRows, ...data } = evidence.buildStudyImport(current, studyId, file)
      if (!data.canApply) {
        const code = data.conflicts.length ? 'IMPORT_CONFLICT' : 'IMPORT_BLOCKED'
        const message = data.blockers.map((item) => item.message).join('；') || '导入来源未通过校验'
        throw new CliError(code, '阻止写入：' + message, { project: ref(current), applied: false, ...data })
      }
      const before = current.runs.length
      if (data.acceptedCount) store.change(current.id, { field: 'append', value: acceptedRows })
      const saved = store.get(current.id)
      const runs = saved.runs.slice(before)
      return applied({ project: ref(saved), ...data, appliedCount: runs.length, runs })
    })
  })

  write('execution cancel', { job: 'ID', action: '!cancel-pending|stop-owned', study: 'ID', task: 'ID' }, '预览或取消尚未启动项，或停止明确归属的作业；远端仅导出核查步骤。', (ctx) => {
    const request = {
      action: required(ctx.opts, 'action'), jobId: ctx.opts.job || '',
      studyId: ctx.opts.study || '', taskId: ctx.opts.task || '',
    }
    if (!ctx.opts.apply) {
      const plan = service.previewCancel(ctx.store, ctx.project.id, request)
      return preview({ project: ref(ctx.project), ...plan })
    }
    const store = ctx.openWrite()
    const result = service.cancelExecution(store, ctx.project.id, request, {})
    return applied({ project: ref(ctx.project), ...result })
  })
}
