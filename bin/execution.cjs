'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { Queue } = require('../desktop/queue.cjs')
const { datasets, methods } = require('../bench/clustering.cjs')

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
      const batch = ctx.modules.study.studyBatch(study, project, store.jobs(project.id), ctx.opts['retry-failed'] === true)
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
}
