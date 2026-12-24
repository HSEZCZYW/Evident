import { activeRuns, key } from './domain.mjs'

export const STUDY_KINDS = { ablation: '消融实验', sensitivity: '参数敏感性', custom: '自定义实验' }
export const STUDY_STATES = {
  missing: '待提交', pending: '排队中', running: '运行中', done: '已匹配并验证版本',
  recorded: '已导入，版本待核对', failed: '失败或中断', conflict: '配置冲突', review: '需人工复核',
}
const MAX_RUNS = 5000
const argumentName = /^[a-zA-Z][\w-]*$/

function text(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw Error(label + '无效或过长')
  return value.trim()
}
function paramsOf(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw Error('参数必须为 JSON 对象')
  const entries = Object.entries(value)
  if (entries.length > 100) throw Error('参数数量过多')
  for (const [name, val] of entries) {
    if (!argumentName.test(name) || name.toLowerCase() === 'seed' ||
        !['string', 'number', 'boolean'].includes(typeof val) ||
        (typeof val === 'number' && !Number.isFinite(val)) ||
        (typeof val === 'string' && val.length > 2000))
      throw Error('参数名称或取值无效：' + name)
    if (/^(api[_-]?key|password|secret|authorization|access[_-]?token|private[_-]?key)$/i.test(name) ||
        (typeof val === 'string' && /\bsk-[\w-]{16,}|\bBearer\s+\S+/i.test(val)))
      throw Error('实验方案不可保存账号凭据：' + name)
  }
  return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)))
}

export function studyParamsEqual(left, right) {
  try {
    const cli = (params) => Object.entries(paramsOf(params || {})).map(([name, value]) => [name, String(value)])
    return JSON.stringify(cli(left)) === JSON.stringify(cli(right))
  } catch {
    return false
  }
}

export function normalizeStudy(input) {
  if (!input || typeof input !== 'object') throw Error('实验方案无效')
  const title = text(input.title, 200, '方案名称')
  const taskId = text(input.taskId, 200, '关联任务')
  if (!Object.hasOwn(STUDY_KINDS, input.kind)) throw Error('实验类型无效')
  const datasetArgument = String(input.datasetArgument ?? 'dataset').trim()
  if (datasetArgument && (!argumentName.test(datasetArgument) || datasetArgument.toLowerCase() === 'seed'))
    throw Error('数据集参数名无效')
  if (!Array.isArray(input.datasets) || !input.datasets.length || input.datasets.length > 100 ||
      !Array.isArray(input.variants) || !input.variants.length || input.variants.length > 1000)
    throw Error('请提供数据集及方案变体')
  if (!datasetArgument && input.datasets.length > 1)
    throw Error('多数据集方案必须指定脚本实际接收的数据集参数名')
  const datasets = input.datasets.map((item) => {
    const name = text(item?.name, 180, '数据集名称')
    if (!Array.isArray(item.seeds) || !item.seeds.length || item.seeds.length > 1000) throw Error('请填写随机种子')
    const seeds = [...new Set(item.seeds.map((seed) => {
      const value = String(seed)
      if (!/^\d{1,9}$/.test(value)) throw Error('种子须为非负整数')
      return String(Number(value))
    }))]
    return { name, seeds }
  })
  const variants = input.variants.map((item) => {
    const method = text(item?.method, 500, '方法或配置名称')
    const params = paramsOf(item.params ?? {})
    if (datasetArgument && Object.hasOwn(params, datasetArgument)) throw Error('变体参数不可覆盖数据集参数')
    return { method, params }
  })
  if (new Set(datasets.map((item) => item.name)).size !== datasets.length) throw Error('数据集名称重复')
  if (new Set(variants.map((item) => item.method)).size !== variants.length) throw Error('不同变体必须使用唯一方法名')
  const count = datasets.reduce((sum, item) => sum + item.seeds.length, 0) * variants.length
  if (count > MAX_RUNS) throw Error('单份方案最多 ' + MAX_RUNS + ' 次运行')
  return { title, taskId, kind: input.kind, datasetArgument, datasets, variants }
}

export function expandStudy(study) {
  return study.datasets.flatMap((dataset) => study.variants.flatMap((variant) => dataset.seeds.map((seed) => ({
    taskId: study.taskId, studyId: study.id || '', dataset: dataset.name, method: variant.method, seed,
    params: { ...variant.params, ...(study.datasetArgument ? { [study.datasetArgument]: dataset.name } : {}) },
  }))))
}

export function validateStudies(value) {
  if (value === undefined) return
  if (!Array.isArray(value)) throw Error('实验方案格式无效')
  const ids = new Set()
  for (const study of value) {
    normalizeStudy(study)
    if (!study.id || typeof study.id !== 'string' || ids.has(study.id) || typeof study.at !== 'string')
      throw Error('实验方案编号无效')
    if (study.binding && (typeof study.binding.script !== 'string' || !study.binding.script ||
        !/^[a-f0-9]{64}$/i.test(study.binding.version))) throw Error('脚本绑定格式无效')
    ids.add(study.id)
  }
}

export function studyAction(project, action, record) {
  const studies = project.studies || []
  if (action?.op === 'add') {
    const study = normalizeStudy(action.study)
    if (!(project.tasks || []).some((task) => task.id === study.taskId)) throw Error('请关联一个已有实验任务')
    const existing = new Map(studies.filter((item) => item.taskId === study.taskId)
      .flatMap(expandStudy).map((row) => [key(row), row]))
    for (const row of expandStudy(study)) {
      const other = existing.get(key(row))
      if (other && !studyParamsEqual(row.params, other.params))
        throw Error('同任务中的方案存在同名不同配置，请更改方法名或另建任务：' + row.method)
    }
    return [record(study), ...studies]
  }
  const study = studies.find((item) => item.id === action?.id)
  if (!study) throw Error('找不到实验方案')
  if (action.op === 'remove') return studies.filter((item) => item.id !== study.id)
  if (action.op === 'bind') {
    const task = (project.tasks || []).find((item) => item.id === study.taskId)
    if (!task || task.remote) throw Error('只能为已关联的本地实验任务绑定本地脚本')
    const script = text(action.script, 2000, '脚本路径')
    const version = String(action.version || '')
    if (!/^[a-f0-9]{64}$/i.test(version)) throw Error('脚本版本无效')
    if (study.binding && study.binding.version !== version)
      throw Error('当前方案已绑定另一版脚本，请新建方案并使用可区分的方法名或实验任务')
    return studies.map((item) => item.id === study.id ? { ...item, binding: { script, version } } : item)
  }
  throw Error('未知实验方案操作')
}

export function studyProgress(study, project, jobs = []) {
  const planned = expandStudy(study)
  const effective = new Map(activeRuns(project.runs || []).map((run) => [key(run), run]))
  const historical = new Set((project.runs || []).filter((run) => run.excluded).map(key))
  const latest = new Map()
  const inflight = new Map()
  // Queue records are provided newest first.
  for (const job of jobs) {
    const id = key(job)
    if (!latest.has(id)) latest.set(id, job)
    if (['pending', 'running'].includes(job.status)) {
      if (!inflight.has(id)) inflight.set(id, [])
      inflight.get(id).push(job)
    }
  }
  const version = study.binding?.version
  const rows = planned.map((row) => {
    const id = key(row)
    const result = effective.get(id)
    const job = latest.get(id)
    const pending = inflight.get(id) || []
    const same = (item) => studyParamsEqual(row.params, item.params) && (!version || version === item.version)
    let status = 'missing'
    if (result && !studyParamsEqual(row.params, result.params)) status = 'conflict'
    else if (pending.length) {
      status = pending.every(same) ? (pending.some((item) => item.status === 'running') ? 'running' : 'pending') : 'conflict'
    } else if (result) {
      status = version && result.version === version ? 'done' : 'recorded'
    } else if (historical.has(id) || (job?.status === 'done')) status = 'review'
    else if (job && ['failed', 'interrupted', 'cancelled'].includes(job.status) && same(job)) status = 'failed'
    return { ...row, status, resultId: result?.id || '', jobId: (pending[0] || job)?.id || '' }
  })
  const counts = Object.fromEntries(Object.keys(STUDY_STATES).map((status) => [status, 0]))
  for (const row of rows) counts[row.status]++
  return { rows, counts, total: rows.length }
}

export function studyBatch(study, project, jobs, retryFailed = false) {
  if (!study?.binding) throw Error('请先选择并绑定 Python 脚本')
  const task = (project.tasks || []).find((item) => item.id === study.taskId)
  if (!task || task.remote) throw Error('此方案未关联可执行的本地实验任务')
  const progress = studyProgress(study, project, jobs)
  return progress.rows.filter((row) => row.status === 'missing' || (retryFailed && row.status === 'failed'))
    .slice(0, 100).map(({ taskId, studyId, dataset, method, seed, params }) => ({
      taskId, studyId, dataset, method, seed, params,
      script: study.binding.script, expectedVersion: study.binding.version,
    }))
}

export function studyManifest(study) {
  return { schema: 1, study: { id: study.id, title: study.title, taskId: study.taskId,
    kind: study.kind, datasetArgument: study.datasetArgument, version: study.binding?.version || null },
    runs: expandStudy(study) }
}

export function studyImportRows(batch, project) {
  if (!batch.some((row) => row.attemptPath || (row.row && row.studyId))) return batch
  const attempts = new Map((project.runs || []).filter((run) => run.attemptPath).map((run) => [run.attemptPath, run]))
  const studies = new Map((project.studies || []).map((study) => [study.id, study]))
  const taskIds = new Set((project.tasks || []).map((task) => task.id))
  const plans = new Map()
  const fields = (run) => JSON.stringify([
    run.studyId, key(run), run.version, run.command,
    Object.entries(run.params || {}).sort(), Object.entries(run.metrics).sort(),
  ])
  return batch.filter((row) => {
    if (!row.attemptPath && !(row.row && row.studyId)) return true
    const previous = attempts.get(row.attemptPath)
    if (previous) {
      if (fields(previous) !== fields(row)) throw Error('同一次运行尝试的任务或结果不一致')
      return false
    }
    const study = studies.get(row.studyId)
    if (!study || study.taskId !== row.taskId || !taskIds.has(row.taskId))
      throw Error('请将方案结果导入原实验任务和方案所在的项目')
    if (!plans.has(study.id)) plans.set(study.id, new Map(expandStudy(study).map((run) => [key(run), run.params])))
    const params = plans.get(study.id).get(key(row))
    if (!params || !studyParamsEqual(params, row.params)) throw Error('导入结果与原实验方案的运行范围或参数不一致')
    if (row.attemptPath) attempts.set(row.attemptPath, row)
    return true
  })
}
