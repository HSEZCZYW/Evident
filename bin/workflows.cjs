'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { record, sha, validateProject } = require('../desktop/store.cjs')
const general = require('../desktop/chat-scope.json')

const items = (project, key) => project[key] || []
const ref = ({ id, name }) => ({ id, name })
const output = (data, text = JSON.stringify(data, null, 2)) => ({ data, text })
const preview = (data) => output({ applied: false, ...data }, '预览（添加 --apply 后执行）\n' + JSON.stringify(data, null, 2))
const applied = (data) => output({ applied: true, ...data })

function fileBytes(file, maxMb) {
  const info = fs.statSync(file)
  if (!info.isFile() || info.size > maxMb * 1024 ** 2) throw Error('需要不超过 ' + maxMb + ' MiB 的普通文件：' + file)
  const bytes = fs.readFileSync(file)
  if (bytes.length > maxMb * 1024 ** 2) throw Error('文件超过 ' + maxMb + ' MiB：' + file)
  return bytes
}

function fileText(file, maxMb = 5) {
  return fileBytes(file, maxMb).toString('utf8').replace(/^\uFEFF/, '')
}

function scriptInfo(file) {
  const script = fs.realpathSync(file)
  if (!/\.py$/i.test(script)) throw Error('请选择 Python 脚本（.py）')
  return { script, version: sha(fileBytes(script, 30)) }
}

module.exports = ({ CliError, requireOption, resolveProject }) => {
  const commands = []
  const usageError = (message) => new CliError('USAGE', message, null, 2)
  const notFound = (label, id) => new CliError('NOT_FOUND', '找不到' + label + '：' + id)
  const find = (rows, id, label) => {
    const row = rows.find((item) => item.id === id)
    if (!row) throw notFound(label, id)
    return row
  }
  const required = (opts, name) => {
    const value = requireOption(opts, name).trim()
    if (!value) throw usageError('--' + name + ' 不能为空')
    return value
  }
  const valuesOf = (flags) => Object.fromEntries(Object.keys(flags).map((name) => [
    name, flags[name] === true ? 'boolean' : 'value',
  ]))

  function add(name, flags, summary, handle, { mutates = false, optionalDb = false, noDb = false, global = false } = {}) {
    if (!global && /^(chat|room) /.test(name)) flags = { ...flags, 'no-project': true }
    const options = { ...valuesOf(flags), ...(mutates ? { apply: 'boolean' } : {}) }
    const usage = ['evident ' + name, ...(!global ? ['[项目名或ID]'] : []), ...Object.entries(flags).map(([key, value]) => (
      value === true ? '[--' + key + ']' : value.startsWith('!') ? '--' + key + ' ' + value.slice(1) : '[--' + key + ' ' + value + ']'
    )), ...(mutates ? ['[--apply]'] : []), '[--json]'].join(' ')
    commands.push({
      name, summary, usage, options, mutates, optionalDb, noDb, maxPositionals: global ? 0 : 1,
      run(ctx) {
        const opts = ctx.parsed.values
        if (opts['no-project'] && ctx.parsed.positionals.length) throw usageError('--no-project 不能与项目名或 ID 同用')
        const project = global ? null : opts['no-project'] ? general : resolveProject(ctx.store, ctx.parsed.positionals[0])
        const update = (fn) => {
          const write = ctx.openWrite()
          return write.transaction(() => fn(write, project && write.get(project.id)))
        }
        return handle({ ...ctx, opts, project, update })
      },
    })
  }

  const write = (name, flags, summary, handle, settings = {}) =>
    add(name, flags, summary, handle, { ...settings, mutates: true })

  function change(ctx, field, plan) {
    if (!ctx.opts.apply) return preview({ project: ref(ctx.project), ...plan(ctx.project).data })
    return ctx.update((store, current) => {
      const { value, data, select } = plan(current)
      const saved = value === undefined ? current : store.change(current.id, { field, value })
      return applied({ project: ref(saved), ...data, ...(select ? select(saved) : {}) })
    })
  }

  function taskOf(project, id) {
    return find(items(project, 'tasks'), id, '任务')
  }

  function collection(group, field, label, removeCheck) {
    add(group + ' list', {}, '列出' + label + '。', ({ project }) => output({ project: ref(project), [field]: items(project, field) }))
    write(group + ' remove', { id: '!ID' }, '删除' + label + '记录。', (ctx) => change(ctx, field, (project) => {
      const id = required(ctx.opts, 'id')
      const row = find(items(project, field), id, label)
      removeCheck?.(project, row)
      return { value: items(project, field).filter((item) => item.id !== id), data: { removed: row } }
    }))
  }

  write('project create', { name: '!名称', example: true }, '创建空项目或内置示例，并将其设为当前项目。', (ctx) => {
    const data = { db: ctx.db, name: required(ctx.opts, 'name'), example: Boolean(ctx.opts.example) }
    if (!ctx.opts.apply) return preview(data)
    return ctx.update((store) => {
      const project = store.create(data.name, data.example)
      store.pref('current', project.id)
      return applied({ ...data, project: ref(project) })
    })
  }, { global: true, optionalDb: true })

  write('project rename', { name: '!名称' }, '修改项目名称。', (ctx) => {
    const name = required(ctx.opts, 'name')
    return change(ctx, 'name', () => ({ value: name, data: { name } }))
  })

  write('project use', {}, '切换当前项目。', (ctx) => {
    if (!ctx.opts.apply) return preview({ project: ref(ctx.project) })
    return ctx.update((store, project) => {
      store.pref('current', project.id)
      return applied({ project: ref(project) })
    })
  })

  add('project backup', {}, '将项目备份输出到标准输出。', ({ project }) => output({ schema: 1, data: project }))

  write('project restore', { file: '!路径' }, '从 Evident 备份恢复为新项目。', (ctx) => {
    const file = path.resolve(required(ctx.opts, 'file'))
    const text = fileText(file, 200)
    const backup = JSON.parse(text)
    if (backup.schema !== 1) throw Error('不支持此备份版本')
    validateProject(backup.data)
    if (!ctx.opts.apply) return preview({ db: ctx.db, file, name: backup.data.name + ' · 恢复' })
    return ctx.update((store) => {
      const project = store.restore(text)
      store.pref('current', project.id)
      return applied({ file, project: ref(project) })
    })
  }, { global: true, optionalDb: true })

  collection('task', 'tasks', '实验任务', (project, task) => {
    if (items(project, 'studies').some((study) => study.taskId === task.id))
      throw Error('该任务仍有关联实验方案')
  })
  add('task show', { task: '!ID', inspect: true }, '查看任务和状态，或检查本地目录及已同步的镜像。', async (ctx) => {
    const { project, opts, modules, store } = ctx
    const task = taskOf(project, required(opts, 'task'))
    const summary = opts.inspect ? await require('../desktop/flow.cjs').flow({
      op: 'inspectTask', id: project.id, taskId: task.id,
    }, { store }) : null
    return output({ project: ref(project), task, status: modules.domain.taskStatus(task, summary, store.jobs(project.id)), summary })
  })
  add('task scan', { path: '!目录' }, '扫描本地目录中的实验候选。', async ({ opts }) =>
    output(await require('../desktop/flow.cjs').scanRoot(path.resolve(required(opts, 'path')))), { noDb: true, global: true })

  write('task add', { path: '!目录', title: '名称', remote: '用户@主机:端口' }, '登记现有本地目录或远程任务目录。', (ctx) => {
    const directory = required(ctx.opts, 'path')
    const remote = ctx.opts.remote || ''
    if (remote && (!/^[^@\s]+@[^\s]+:\d+$/.test(remote) || !path.posix.isAbsolute(directory) || /[\0\r\n]/.test(directory)))
      throw usageError('远程任务需要 SSH 连接标识及 POSIX 绝对路径')
    const target = remote ? path.posix.normalize(directory) : fs.realpathSync(directory)
    if (!remote && !fs.statSync(target).isDirectory()) throw Error('请选择本地目录')
    const paths = remote ? path.posix : path
    const row = { title: ctx.opts.title?.trim() || paths.basename(target) || target, path: target, remote }
    return change(ctx, 'tasks', (project) => {
      const existing = items(project, 'tasks')
      if (existing.some((task) => (task.remote || '') === remote && (process.platform === 'win32' && !remote
        ? path.resolve(task.path).toLowerCase() === target.toLowerCase() : task.path === target)))
        throw Error('该目录已登记为实验任务')
      return { value: [record(row), ...existing], data: { task: row }, select: (saved) => ({ task: saved.tasks[0] }) }
    })
  })

  collection('plan', 'plans', '研究计划')
  write('plan add', { title: '!标题', note: '备注', due: 'YYYY-MM-DD' }, '添加研究计划。', (ctx) => {
    const due = ctx.opts.due || ''
    if (due && (!/^\d{4}-\d{2}-\d{2}$/.test(due) || !Number.isFinite(Date.parse(due)) ||
        new Date(due).toISOString().slice(0, 10) !== due)) throw usageError('--due 必须是有效日期 YYYY-MM-DD')
    const row = { title: required(ctx.opts, 'title'), note: ctx.opts.note || '', due, done: false }
    return change(ctx, 'plans', (project) => ({ value: [record(row), ...items(project, 'plans')], data: { plan: row }, select: (saved) => ({ plan: saved.plans[0] }) }))
  })
  write('plan set', { id: '!ID', status: '!done|pending' }, '完成或重新打开研究计划。', (ctx) => {
    const id = required(ctx.opts, 'id')
    const status = required(ctx.opts, 'status')
    if (!['done', 'pending'].includes(status)) throw usageError('--status 必须是 done 或 pending')
    return change(ctx, 'plans', (project) => {
      const plan = { ...find(items(project, 'plans'), id, '研究计划'), done: status === 'done' }
      return { value: items(project, 'plans').map((row) => row.id === id ? plan : row), data: { plan } }
    })
  })

  collection('journal', 'journals', '研究日志')
  write('journal add', { title: '!标题', file: '!Markdown' }, '从 Markdown 文件添加研究日志。', (ctx) => {
    const row = { title: required(ctx.opts, 'title'), text: fileText(required(ctx.opts, 'file'), 3) }
    return change(ctx, 'journals', (project) => ({ value: [record(row), ...items(project, 'journals')], data: { journal: row }, select: (saved) => ({ journal: saved.journals[0] }) }))
  })

  collection('paper', 'papers', '文献')
  const { bibEntry, parseBib, newPapers } = require('../desktop/bibliography.mjs')
  add('paper export', {}, '导出项目的 BibTeX。', ({ project }) => {
    const bibtex = items(project, 'papers').map(bibEntry).join('\n\n')
    return output({ project: ref(project), bibtex }, bibtex)
  })
  function addPapers(ctx, rows) {
    return change(ctx, 'papers', (project) => {
      const existing = items(project, 'papers')
      const fresh = newPapers(existing, rows)
      return {
        value: fresh.length ? [...fresh.map(record), ...existing] : undefined,
        data: { added: fresh, skipped: rows.length - fresh.length },
        select: (saved) => ({ added: saved.papers.slice(0, fresh.length) }),
      }
    })
  }
  write('paper import', { file: '!BibTeX' }, '导入 BibTeX，按 DOI 或标题跳过重复条目。', (ctx) =>
    addPapers(ctx, parseBib(fileText(required(ctx.opts, 'file')))))
  write('paper add', { title: '!标题', authors: '作者', year: '年份', doi: 'DOI', cite: '引用键', notes: '笔记' }, '添加文献。', (ctx) =>
    addPapers(ctx, [{
      title: required(ctx.opts, 'title'), authors: ctx.opts.authors || '', year: ctx.opts.year || '',
      doi: ctx.opts.doi || '', cite: ctx.opts.cite || '', notes: ctx.opts.notes || '',
    }]))
  write('paper sync', {}, '从本机 Zotero 同步文献并保留已有笔记。', async (ctx) => {
    const data = { project: ref(ctx.project), source: 'Zotero (127.0.0.1:23119)' }
    if (!ctx.opts.apply) return preview(data)
    const { loadLibrary, mergeLibrary } = require('../desktop/zotero.cjs')
    const library = await loadLibrary()
    return ctx.update((store, project) => {
      const { papers, total } = mergeLibrary(items(project, 'papers'), library)
      store.change(project.id, { field: 'papers', value: papers })
      return applied({ ...data, total })
    })
  })

  add('manuscript export', {}, '导出当前论文 LaTeX 源码。', ({ project }) =>
    output({ project: ref(project), tex: project.manuscript }, project.manuscript))
  write('manuscript set', { file: '!TeX' }, '从文件设置论文 LaTeX 源码。', (ctx) => {
    const file = path.resolve(required(ctx.opts, 'file'))
    const tex = fileText(file, 30)
    return change(ctx, 'manuscript', () => ({ value: tex, data: { file, characters: tex.length } }))
  })

  add('results runs', { task: 'ID', dataset: '名称', method: '名称', history: true }, '查询实验运行及来源，或包含历史与排除记录。', ({ project, opts, modules }) => {
    if (opts.task) taskOf(project, opts.task)
    const all = items(project, 'runs')
    const active = new Set(modules.domain.activeRuns(all).map((run) => run.id))
    const runs = modules.domain.scopedRuns(all, opts.task).filter((run) =>
      (opts.history || active.has(run.id)) && (!opts.dataset || run.dataset === opts.dataset) && (!opts.method || run.method === opts.method))
      .map((run) => ({ ...run, active: active.has(run.id) }))
    return output({ project: ref(project), runs })
  })
  add('results latex', { dataset: '!名称', task: 'ID', precision: '位数' }, '生成与结果页一致的三线表 LaTeX。', ({ project, opts, modules }) => {
    if (opts.task) taskOf(project, opts.task)
    const dataset = required(opts, 'dataset')
    if (opts.precision !== undefined && !/^(?:[0-9]|10)$/.test(opts.precision)) throw usageError('--precision 需要 0 至 10 的整数')
    const runs = modules.domain.scopedRuns(modules.domain.activeRuns(items(project, 'runs')), opts.task)
    if (!runs.some((run) => run.dataset === dataset)) throw notFound('数据集', dataset)
    const tex = modules.domain.latex(modules.domain.summarize(runs, dataset), project.directions, Number(opts.precision ?? 3))
    return output({ project: ref(project), dataset, tex }, tex)
  })
  write('results import', { file: '!CSV|TSV|JSON|JSONL', task: 'ID' }, '导入实验结果并记录来源文件、内容摘要和任务。', (ctx) => {
    const file = fs.realpathSync(required(ctx.opts, 'file'))
    if (!/\.(csv|tsv|json|jsonl)$/i.test(file) || /\.plot\.json$/i.test(file)) throw usageError('请选择实验结果文件')
    const bytes = fileBytes(file, 30)
    const { domain, study } = ctx.modules
    const batch = domain.parseRuns(bytes.toString('utf8'), path.basename(file))
    const sourceHash = sha(bytes)
    const importedAt = new Date().toISOString()
    return change(ctx, 'append', (project) => {
      if (ctx.opts.task) taskOf(project, ctx.opts.task)
      const binding = ctx.opts.task || null
      const { tagged, conflict } = domain.prepareImport(batch, binding, project.runs)
      if (conflict) throw Error('实验结果有重复或重新绑定后的冲突')
      for (const taskId of new Set(tagged.map((run) => run.taskId).filter(Boolean))) taskOf(project, taskId)
      const { resultSource } = require('../desktop/mirror.cjs')
      const value = tagged.map((run) => {
        const task = items(project, 'tasks').find((entry) => entry.id === run.taskId)
        const sourcePath = task?.remote ? resultSource(task, file) : file
        return { ...run, source: (sourcePath !== file ? task.remote : '') + sourcePath, sourcePath, sourceHash, importedAt }
      })
      const count = study.studyImportRows(value, project).length
      return { value: count ? value : undefined, data: {
        file, sourceHash, rows: batch.length, importCount: count, tasks: [...new Set(tagged.map((run) => run.taskId))],
        datasets: [...new Set(tagged.map((run) => run.dataset))], methods: [...new Set(tagged.map((run) => run.method))],
      } }
    })
  })
  write('results exclude', { id: '!运行ID', status: '!excluded|included' }, '排除或恢复某条运行记录。', (ctx) => {
    const id = required(ctx.opts, 'id')
    const status = required(ctx.opts, 'status')
    if (!['excluded', 'included'].includes(status)) throw usageError('--status 必须是 excluded 或 included')
    return change(ctx, 'exclude', (project) => {
      const run = find(items(project, 'runs'), id, '运行记录')
      const excluded = status === 'excluded'
      return { value: Boolean(run.excluded) === excluded ? undefined : id, data: { id, excluded } }
    })
  })

  function mentorChange(ctx, action) {
    return change(ctx, 'mentor', (project) => {
      const state = ctx.modules.mentor.applyMentorAction(project, action, (entry) => entry)
      return { value: action, data: { action, ...(action.op === 'add' ? { entry: state.entries[0] } : {}) },
        select: action.op === 'add' ? (saved) => ({ entry: saved.mentor.entries[0] }) : null }
    })
  }
  write('mentor add', { kind: '!decision|principle|review', title: '标题', file: 'Markdown', task: 'ID', dataset: '名称' }, '保存科研决策、原则或本地证据复核。', (ctx) => {
    const kind = required(ctx.opts, 'kind')
    const content = kind === 'review' ? {} : {
      title: required(ctx.opts, 'title'), text: fileText(required(ctx.opts, 'file'), 1),
    }
    return mentorChange(ctx, { op: 'add', kind, owner: 'researcher', taskId: ctx.opts.task, dataset: ctx.opts.dataset, ...content })
  })
  write('mentor mode', { mode: '!off|guide|quiet' }, '设置科研导师模式。', (ctx) =>
    mentorChange(ctx, { op: 'mode', mode: required(ctx.opts, 'mode') }))
  write('mentor remove', { id: '!ID' }, '删除导师记录。', (ctx) =>
    mentorChange(ctx, { op: 'remove', id: required(ctx.opts, 'id') }))

  const studyOf = (project, id) => find(items(project, 'studies'), id, '实验方案')
  const RULE_ACTIONS = ['all', 'resume', 'handoff', 'report']
  const RULE_KINDS = ['note', 'block']
  const limited = (value, max, flag) => {
    if (value.length > max) throw usageError('--' + flag + ' 不能超过 ' + max + ' 个字符')
    return value
  }
  const sameTaskStudy = (project, taskId, studyId) => {
    taskOf(project, taskId)
    const study = studyOf(project, studyId)
    if (study.taskId !== taskId) throw usageError('--study 必须属于 --task 指定的实验任务')
    return study
  }

  add('memory list', { task: 'ID', action: 'all|resume|handoff|report' }, '列出项目记忆规则与检查点，可按任务和动作查看适用规则。', ({ project, opts }) => {
    const continuity = require('../desktop/continuity.mjs')
    const state = continuity.continuityState(project)
    const data = { project: ref(project), rules: state.rules, checkpoints: state.checkpoints }
    if (opts.task !== undefined || opts.action !== undefined) {
      const taskId = opts.task === undefined ? '' : String(opts.task).trim()
      if (taskId) taskOf(project, taskId)
      const action = opts.action === undefined ? 'resume' : String(opts.action).trim()
      if (!RULE_ACTIONS.includes(action)) throw usageError('--action 必须是 all、resume、handoff 或 report')
      data.active = { taskId, action, rules: continuity.activeRules(project, taskId, action) }
    }
    const lines = ['项目记忆：规则 ' + data.rules.length + ' 条，检查点 ' + data.checkpoints.length + ' 个']
    for (const rule of data.rules) {
      lines.push('- [' + rule.action + ' · ' + rule.kind + '] ' + rule.text + ' · ' +
        (rule.taskId ? '任务 ' + rule.taskId : '全项目') + ' · ' + rule.id + ' · ' + rule.at)
    }
    for (const checkpoint of data.checkpoints) {
      lines.push('- 检查点：任务 ' + checkpoint.taskId + ' / 方案 ' + checkpoint.studyId +
        ' · 目标 ' + checkpoint.goal + ' · 下一步 ' + checkpoint.next +
        (checkpoint.reason ? ' · 原因 ' + checkpoint.reason : '') + ' · ' + checkpoint.id + ' · ' + checkpoint.at)
    }
    if (data.active) {
      lines.push('', '适用规则（任务 ' + (data.active.taskId || '全项目') + ' / 动作 ' + data.active.action + '）：' + data.active.rules.length + ' 条')
      for (const rule of data.active.rules) lines.push('- [' + rule.action + ' · ' + rule.kind + '] ' + rule.text + ' · ' + rule.id)
    }
    return output(data, lines.join('\n'))
  })
  write('memory add', { text: '!文本', task: 'ID', action: '!all|resume|handoff|report', kind: '!note|block' }, '添加项目级或任务级记忆规则；写入需预览后再加 --apply。', (ctx) => {
    const text = limited(required(ctx.opts, 'text'), 500, 'text')
    const action = required(ctx.opts, 'action')
    const kind = required(ctx.opts, 'kind')
    if (!RULE_ACTIONS.includes(action)) throw usageError('--action 必须是 all、resume、handoff 或 report')
    if (!RULE_KINDS.includes(kind)) throw usageError('--kind 必须是 note 或 block')
    const taskId = ctx.opts.task === undefined ? '' : String(ctx.opts.task).trim()
    return change(ctx, 'continuity', (project) => {
      if (taskId) taskOf(project, taskId)
      const continuity = require('../desktop/continuity.mjs')
      const value = { op: 'addRule', taskId, text, action, kind }
      const next = continuity.applyContinuityAction(project, value, record)
      return {
        value, data: { action: value, rule: next.rules[0] },
        select: (saved) => ({ rule: continuity.continuityState(saved).rules[0] }),
      }
    })
  })
  write('memory remove', { id: '!ID' }, '删除记忆规则。', (ctx) => {
    const id = required(ctx.opts, 'id')
    return change(ctx, 'continuity', (project) => {
      const continuity = require('../desktop/continuity.mjs')
      const state = continuity.continuityState(project)
      const rule = state.rules.find((item) => item.id === id)
      if (!rule) throw notFound('记忆规则', id)
      const value = { op: 'removeRule', id }
      continuity.applyContinuityAction(project, value, record)
      return { value, data: { action: value, removed: rule } }
    })
  })
  write('checkpoint save', { task: '!ID', study: '!ID', goal: '!目标', next: '!下一步', reason: '说明' }, '保存某实验方案的续接检查点及用户说明。', (ctx) => {
    const taskId = required(ctx.opts, 'task')
    const studyId = required(ctx.opts, 'study')
    const goal = limited(required(ctx.opts, 'goal'), 300, 'goal')
    const next = limited(required(ctx.opts, 'next'), 300, 'next')
    const reason = limited(ctx.opts.reason === undefined ? '' : String(ctx.opts.reason).trim(), 200, 'reason')
    return change(ctx, 'continuity', (project) => {
      sameTaskStudy(project, taskId, studyId)
      const continuity = require('../desktop/continuity.mjs')
      const value = { op: 'checkpoint', taskId, studyId, goal, next, reason }
      const state = continuity.applyContinuityAction(project, value, record)
      return {
        value, data: { action: value, checkpoint: state.checkpoints[0] },
        select: (saved) => ({ checkpoint: continuity.continuityState(saved).checkpoints[0] }),
      }
    })
  })
  write('checkpoint remove', { id: '!ID' }, '删除检查点。', (ctx) => {
    const id = required(ctx.opts, 'id')
    return change(ctx, 'continuity', (project) => {
      const continuity = require('../desktop/continuity.mjs')
      const state = continuity.continuityState(project)
      const checkpoint = state.checkpoints.find((item) => item.id === id)
      if (!checkpoint) throw notFound('检查点', id)
      const value = { op: 'removeCheckpoint', id }
      continuity.applyContinuityAction(project, value, record)
      return { value, data: { action: value, removed: checkpoint } }
    })
  })
  add('handoff show', { task: '!ID', study: '!ID' }, '只读查看匹配任务和方案的逐项进度、适用规则与安全交接卡。', ({ project, opts, store }) => {
    const taskId = required(opts, 'task')
    const studyId = required(opts, 'study')
    sameTaskStudy(project, taskId, studyId)
    const continuity = require('../desktop/continuity.mjs')
    const handoff = continuity.buildHandoff(project, store.jobs(project.id), { taskId, studyId })
    if (handoff.canShare !== true) {
      const blocked = Array.isArray(handoff.blocked) ? handoff.blocked.map(String) : []
      throw new CliError('HANDOFF_BLOCKED', '当前续接被阻止，不能输出交接卡：' + (blocked.join('；') || '存在续跑限制'),
        { blocked, canShare: false })
    }
    return output(handoff, handoff.markdown)
  })
  add('study show', { id: '!ID' }, '查看方案设置和逐项进度。', ({ project, opts, store, modules }) => {
    const study = studyOf(project, required(opts, 'id'))
    return output({ project: ref(project), study, progress: modules.study.studyProgress(study, project, store.jobs(project.id)) })
  })
  add('study manifest', { id: '!ID' }, '导出可用于批量脚本的方案清单。', ({ project, opts, modules }) =>
    output(modules.study.studyManifest(studyOf(project, required(opts, 'id')))))
  add('study runner', {}, '输出独立运行实验清单的 Python 脚本。', () => {
    const script = fileText(path.join(__dirname, '..', 'desktop', 'study_runner.py'))
    return output({ script }, script)
  }, { global: true, noDb: true })

  function studyChange(ctx, action) {
    return change(ctx, 'study', (project) => {
      const next = ctx.modules.study.studyAction(project, action, (row) => row)
      if (action.op === 'remove') {
        if ((ctx.opts.apply ? ctx.openWrite() : ctx.store).jobs(project.id).some((job) =>
          job.studyId === action.id && ['pending', 'running'].includes(job.status))) throw Error('该方案还有在途实验')
        return { value: action, data: { removed: studyOf(project, action.id) } }
      }
      const index = action.op === 'add' ? 0 : next.findIndex((row) => row.id === action.id)
      return { value: action, data: { study: next[index] }, select: (saved) => ({ study: saved.studies[index] }) }
    })
  }
  write('study add', { file: '!方案JSON', task: 'ID' }, '保存 JSON 方案并验证范围、任务和参数。', (ctx) => {
    const input = JSON.parse(fileText(required(ctx.opts, 'file')))
    if (!input || Array.isArray(input) || typeof input !== 'object') throw usageError('方案文件需要包含 JSON 对象')
    return studyChange(ctx, { op: 'add', study: { ...input, taskId: ctx.opts.task || input.taskId } })
  })
  write('study bind', { id: '!ID', script: '!Python' }, '绑定本地 Python 脚本和 SHA-256。', (ctx) =>
    studyChange(ctx, { op: 'bind', id: required(ctx.opts, 'id'), ...scriptInfo(required(ctx.opts, 'script')) }))
  write('study remove', { id: '!ID' }, '移除实验方案，保留已登记的运行。', (ctx) =>
    studyChange(ctx, { op: 'remove', id: required(ctx.opts, 'id') }))

  add('jobs show', { id: '!ID' }, '查看具体作业的参数、状态和日志。', ({ project, opts, store }) =>
    output({ project: ref(project), job: find(store.jobs(project.id), required(opts, 'id'), '作业') }))
  write('jobs cancel', { id: '!ID' }, '请求停止排队中或运行中的作业。', (ctx) => {
    const id = required(ctx.opts, 'id')
    const cancel = (store, project) => {
      const job = find(store.jobs(project.id), id, '作业')
      return { project: ref(project), jobId: id, status: job.status, cancellable: ['pending', 'running'].includes(job.status) }
    }
    if (!ctx.opts.apply) return preview(cancel(ctx.store, ctx.project))
    return ctx.update((store, project) => {
      const data = cancel(store, project)
      if (!data.cancellable) throw Error('该作业已结束')
      store.requestJobCancel(id)
      return applied({ ...data, cancelRequested: true })
    })
  })
  require('./execution.cjs')({ write, CliError, required, usageError, taskOf, studyOf, fileText, scriptInfo, ref, preview, applied })
  const api = { add, write, CliError, required, usageError, find, taskOf, fileText, ref, output, preview, applied }
  require('./model-commands.cjs')(api)
  require('./terminal-commands.cjs')(api)
  return commands
}
