'use strict'

// E. CLI 接线：结论引用核验与绑定方案结果导入（复用 execution-proof 领域层）。
const fs = require('node:fs')
const path = require('node:path')
const { sha } = require('./store.cjs')
const { parseRuns, prepareImport, key } = require('./domain.mjs')
const { expandStudy, studyParamsEqual, studyImportRows } = require('./study.mjs')
const {
  reconcileResultImport, buildConclusionReference, checkConclusionReferences,
} = require('./execution-proof.cjs')

const MAX_IMPORT_MB = 30
const sha256 = (bytes) => sha(bytes)

function readResultFile(file) {
  const real = fs.realpathSync(file)
  if (!/\.(csv|tsv|json|jsonl)$/i.test(real) || /\.plot\.json$/i.test(real)) throw Error('请选择实验结果文件')
  const info = fs.statSync(real)
  if (!info.isFile() || info.size > MAX_IMPORT_MB * 1024 ** 2) throw Error('需要不超过 ' + MAX_IMPORT_MB + ' MiB 的普通文件：' + real)
  const bytes = fs.readFileSync(real)
  if (bytes.length > MAX_IMPORT_MB * 1024 ** 2) throw Error('文件超过 ' + MAX_IMPORT_MB + ' MiB：' + real)
  return { file: real, bytes, sha: sha256(bytes) }
}

function conclusionItems(input) {
  if (!input || typeof input !== 'object') throw Error('结论引用文件需要 JSON 对象或数组')
  const items = Array.isArray(input) ? input : Array.isArray(input.references) ? input.references
    : Array.isArray(input.conclusions) ? input.conclusions : [input]
  if (!items.length) throw Error('结论引用文件为空')
  if (items.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) throw Error('结论引用格式无效')
  return items
}

function checkConclusions(project, input) {
  const items = conclusionItems(input)
  let builtCount = 0
  const references = items.map((item) => {
    if (Array.isArray(item.evidence) && Array.isArray(item.runIds)) return item
    builtCount++
    return buildConclusionReference(project, item)
  })
  const check = checkConclusionReferences(project, references)
  return {
    ...check,
    builtCount,
    references,
  }
}

// 仅接受已绑定方案、绑定版本且来源可证的记录；任何缺口只预览并阻止写入。
function buildStudyImport(project, studyId, file, options = {}) {
  if (!project || typeof project !== 'object') throw Error('项目无效')
  const sid = typeof studyId === 'string' ? studyId.trim() : ''
  if (!sid) throw Error('导入结果需要指定实验方案 studyId')
  const study = (Array.isArray(project.studies) ? project.studies : []).find((item) => item && item.id === sid)
  if (!study) throw Error('找不到实验方案')
  const binding = study.binding
  const bindingValid = Boolean(binding && typeof binding.script === 'string' && binding.script &&
    /^[a-f0-9]{64}$/i.test(binding.version || ''))
  const task = (Array.isArray(project.tasks) ? project.tasks : []).find((item) => item && item.id === study.taskId)
  const info = readResultFile(file)
  const rows = parseRuns(info.bytes.toString('utf8'), path.basename(info.file))
  const blockers = []
  if (!bindingValid) blockers.push({ code: 'study-unbound', message: '实验方案尚未绑定有效脚本版本' })
  if (!task) blockers.push({ code: 'task-missing', message: '实验方案关联的任务不存在' })
  const planned = expandStudy(study)
  const normalized = rows.map((row) => {
    const next = { ...row, taskId: row.taskId || study.taskId, studyId: row.studyId || study.id }
    const where = { dataset: next.dataset, method: next.method, seed: String(next.seed) }
    if (next.taskId !== study.taskId) blockers.push({ code: 'task-mismatch', message: '结果不属于绑定任务：' + next.taskId, ...where })
    if (next.studyId !== study.id) blockers.push({ code: 'study-mismatch', message: '结果不属于绑定方案：' + next.studyId, ...where })
    if (bindingValid && next.version !== binding.version) {
      blockers.push({
        code: next.version ? 'version-mismatch' : 'version-unverified',
        message: next.version ? '结果版本与方案绑定版本不一致' : '结果缺少绑定版本，无法证明来源',
        ...where,
      })
    }
    const expected = planned.find((item) => key(item) === key(next))
    if (!expected) blockers.push({ code: 'outside-study', message: '结果不在方案运行范围内', ...where })
    else if (!studyParamsEqual(expected.params, next.params)) blockers.push({ code: 'params-mismatch', message: '有效参数与方案不一致', ...where })
    const raw = next.raw && typeof next.raw === 'object' ? next.raw : {}
    const sourceMark = next.attemptPath || next.command || next.builtin || next.provenance ||
      (typeof raw.source === 'string' && raw.source.trim()) || (typeof raw.provenance === 'string' && raw.provenance.trim())
    if (!sourceMark) blockers.push({ code: 'missing-provenance', message: '结果缺少运行命令、尝试路径或来源证据', ...where })
    return next
  })
  const prepared = prepareImport(normalized, study.taskId, project.runs)
  if (prepared.conflict) blockers.push({ code: 'prepare-conflict', message: '导入批次存在重复或重新绑定冲突' })
  try {
    studyImportRows(prepared.tagged, project)
  } catch (error) {
    blockers.push({ code: 'study-scope', message: error.message })
  }
  const sourcePath = task?.remote ? require('./mirror.cjs').resultSource(task, info.file) : info.file
  const source = (sourcePath !== info.file && task?.remote ? task.remote : '') + sourcePath
  const importedAt = new Date(options.now !== undefined ? options.now : Date.now()).toISOString()
  const enriched = prepared.tagged.map((run) => ({
    ...run, source, sourcePath, sourceHash: info.sha, importedAt,
  }))
  const reconciled = reconcileResultImport(project, enriched)
  if (reconciled.conflicts.length) {
    blockers.push({ code: 'import-conflict', message: '导入与已有结果冲突，不覆盖旧结果' })
  }
  const accepted = reconciled.accepted.map(({ raw, ...run }) => ({
    taskId: run.taskId || '', studyId: run.studyId || '', dataset: run.dataset, method: run.method,
    seed: String(run.seed), version: run.version || '', params: run.params || {}, metrics: run.metrics || {},
    attemptPath: run.attemptPath || '', sourcePath: run.sourcePath || '', sourceHash: run.sourceHash || '',
  }))
  return {
    schema: 1,
    studyId: study.id,
    taskId: study.taskId,
    studyTitle: study.title,
    binding: bindingValid ? { script: binding.script, version: binding.version } : null,
    file: info.file,
    sourceHash: info.sha,
    totalRows: rows.length,
    acceptedCount: reconciled.accepted.length,
    skippedCount: reconciled.skipped.length,
    conflictCount: reconciled.conflicts.length,
    accepted,
    skipped: reconciled.skipped,
    conflicts: reconciled.conflicts,
    blockers,
    canApply: blockers.length === 0,
    note: '仅绑定方案与绑定版本可写入；重复幂等，冲突不覆盖；写入前在事务内重查。',
    acceptedRows: reconciled.accepted,
  }
}

module.exports = { checkConclusions, buildStudyImport, readResultFile }
