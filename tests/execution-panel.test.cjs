'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const { spawnSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const ESBUILD = path.join(ROOT, 'node_modules', '@esbuild', 'win32-x64', 'esbuild.exe')

function compile(relativeFile, name) {
  assert.ok(fs.existsSync(ESBUILD), '缺少本地 esbuild 可执行文件')
  const outfile = path.join(__dirname, '.tmp-' + process.pid + '-' + name + '.cjs')
  const result = spawnSync(ESBUILD, [
    path.join(ROOT, relativeFile),
    '--loader:.jsx=jsx',
    '--format=cjs',
    '--log-level=error',
    '--outfile=' + outfile,
  ], { stdio: 'ignore', timeout: 30000 })
  assert.equal(result.status, 0, 'esbuild 编译失败：' + relativeFile + (result.error ? ' · ' + result.error.message : ''))
  return outfile
}

function loadWithStubs(relativeFile, name, extraStubs = {}) {
  const outfile = compile(relativeFile, name)
  const originalLoad = Module._load
  const stubs = {
    react: {
      useCallback: () => () => {},
      useEffect: () => {},
      useMemo: (fn) => fn(),
      useRef: () => ({ current: null }),
      useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
      Fragment: Symbol('Fragment'),
    },
    'lucide-react': {},
    './ui': {
      Button: () => null,
      Empty: () => null,
      Field: () => null,
      Select: () => null,
      date: (value) => String(value || ''),
      invoke: async () => null,
      useApp: () => ({}),
    },
    '../desktop/study.mjs': { STUDY_STATES: { missing: '待提交', failed: '失败', done: '已完成' } },
    './execution.css': {},
    ...extraStubs,
  }
  Module._load = function patchedLoad(request, parent, isMain) {
    if (Object.hasOwn(stubs, request)) return stubs[request]
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    delete require.cache[outfile]
    return require(outfile)
  } finally {
    Module._load = originalLoad
    try { fs.unlinkSync(outfile) } catch {}
  }
}

const panel = loadWithStubs('src/ExecutionPanel.jsx', 'execution-panel')
const workbench = loadWithStubs('src/Workbench.jsx', 'workbench', {
  './ExecutionPanel': {
    PLAN_INTENT_KEY: 'evident.execution.intent',
    buildPlanIntent: (projectId, studyId, limit) => ({ projectId, studyId, limit }),
  },
})

test('esbuild 语法检查：ExecutionPanel、Study、Workbench、main', () => {
  for (const [file, name] of [
    ['src/ExecutionPanel.jsx', 'syntax-panel'],
    ['src/Study.jsx', 'syntax-study'],
    ['src/Workbench.jsx', 'syntax-workbench'],
    ['src/main.jsx', 'syntax-main'],
  ]) {
    const outfile = compile(file, name)
    try {
      assert.ok(fs.statSync(outfile).size > 0)
    } finally {
      try { fs.unlinkSync(outfile) } catch {}
    }
  }
})

test('plan 约定：默认上限 1，包含/省略可选筛选，拒绝无效参数', () => {
  assert.deepEqual(panel.buildPlanPayload('p1', { studyId: 's1' }), {
    id: 'p1', op: 'plan', options: { studyId: 's1', limit: 1 },
  })
  assert.deepEqual(panel.buildPlanPayload('p1', {
    studyId: ' s1 ', dataset: 'D1', method: 'M1', seed: '2', retryFailed: true, limit: 3,
  }), {
    id: 'p1', op: 'plan',
    options: { studyId: 's1', limit: 3, dataset: 'D1', method: 'M1', seed: '2', retryFailed: true },
  })
  const defaults = panel.buildPlanPayload('p1', { studyId: 's1', limit: '', retryFailed: false, dataset: '' })
  assert.deepEqual(defaults.options, { studyId: 's1', limit: 1 })
  assert.throws(() => panel.buildPlanPayload('p1', { studyId: '' }), /请先选择实验方案/)
  assert.throws(() => panel.buildPlanPayload('', { studyId: 's1' }), /缺少项目编号/)
  assert.throws(() => panel.buildPlanPayload('p1', { studyId: 's1', limit: 0 }), /批次上限/)
  assert.throws(() => panel.buildPlanPayload('p1', { studyId: 's1', limit: 101 }), /批次上限/)
  assert.throws(() => panel.buildPlanPayload('p1', { studyId: 's1', limit: 1.5 }), /批次上限/)
  assert.throws(() => panel.buildPlanPayload('p1', { studyId: 's1', retryFailed: 'yes' }), /重试失败项/)
})

function readyPlan(overrides = {}) {
  return {
    planId: 'plan_abc',
    signature: 'a'.repeat(64),
    definitionSignature: 'b'.repeat(64),
    status: 'ready',
    remote: false,
    exportOnly: false,
    execution: { mode: 'queue' },
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    batch: [{ dataset: 'D1', method: 'M1', seed: '1' }],
    entries: [{ dataset: 'D1', method: 'M1', seed: '1', selected: true, status: 'missing', reason: '缺失，待执行' }],
    ...overrides,
  }
}

test('apply 约定：提交来自 plan 的完整原对象，阻断/过期/远端拒绝且中文错误清晰', () => {
  const plan = readyPlan()
  const payload = panel.buildApplyPayload('p1', plan)
  assert.equal(payload.id, 'p1')
  assert.equal(payload.op, 'apply')
  assert.equal(payload.plan, plan)
  assert.equal(payload.plan.entries[0].reason, '缺失，待执行')
  assert.throws(() => panel.buildApplyPayload('p1', null), /请先生成并核对执行计划/)
  assert.throws(() => panel.buildApplyPayload('p1', readyPlan({ remote: true })), /远端任务.*仅可导出/)
  assert.throws(() => panel.buildApplyPayload('p1', readyPlan({ exportOnly: true })), /仅导出/)
  assert.throws(() => panel.buildApplyPayload('p1', readyPlan({ execution: { mode: 'runner' } })), /仅导出/)
  assert.throws(() => panel.buildApplyPayload('p1', readyPlan({ status: 'blocked', reasons: ['规则阻断', '数据缺失'] })), /计划受阻.*规则阻断；数据缺失/)
  assert.throws(() => panel.buildApplyPayload('p1', readyPlan({ status: 'empty', batch: [] })), /没有可执行项/)
  assert.throws(() => panel.buildApplyPayload('p1', readyPlan({ batch: [] })), /没有可提交的运行项/)
  assert.throws(() => panel.buildApplyPayload('p1', readyPlan({ expiresAt: '2020-01-01T00:00:00.000Z' })), /已过期/)
  assert.throws(() => panel.buildApplyPayload('p1', readyPlan({ signature: '' })), /计划不完整/)
})

test('show/cancel 约定：show 带 studyId 与可选 planId；cancel 仅两种明确动作', () => {
  assert.deepEqual(panel.buildShowPayload('p1', 's1'), { id: 'p1', op: 'show', studyId: 's1' })
  assert.deepEqual(panel.buildShowPayload('p1', 's1', 'plan_1'), { id: 'p1', op: 'show', studyId: 's1', planId: 'plan_1' })
  assert.throws(() => panel.buildShowPayload('p1', ''), /请先选择实验方案/)
  assert.deepEqual(panel.buildCancelPayload('p1', 'job1', 'cancel-pending'), {
    id: 'p1', op: 'cancel', jobId: 'job1', action: 'cancel-pending',
  })
  assert.deepEqual(panel.buildCancelPayload('p1', 'job2', 'stop-owned'), {
    id: 'p1', op: 'cancel', jobId: 'job2', action: 'stop-owned',
  })
  assert.throws(() => panel.buildCancelPayload('p1', 'job1', 'explode'), /取消操作无效/)
  assert.throws(() => panel.buildCancelPayload('p1', '', 'stop-owned'), /作业编号/)
})

test('有效期与恢复比对：过期提示、完成/变化/仍未知/安全下一步', () => {
  const now = Date.parse('2026-01-01T00:00:00.000Z')
  assert.equal(panel.expiryState({ expiresAt: '2026-01-01T00:05:00.000Z' }, now).expired, false)
  assert.match(panel.expiryState({ expiresAt: '2026-01-01T00:05:00.000Z' }, now).label, /5分00秒/)
  assert.equal(panel.expiryState({ expiresAt: '2025-12-31T23:59:00.000Z' }, now).expired, true)
  assert.equal(panel.expiryState({}, now).label, '未提供有效期')

  const rowMissing = {
    key: 'k1', dataset: 'D1', method: 'M1', seed: '1', status: 'missing', passed: false,
    runId: '', jobId: 'j1', version: null, expectedVersion: 'v1', gaps: [{ code: 'missing-result', message: '缺失结果' }],
  }
  const rowOld = {
    key: 'k2', dataset: 'D1', method: 'M2', seed: '1', status: 'old-version', passed: false,
    runId: 'r2', jobId: 'j2', version: 'v0', expectedVersion: 'v1', gaps: [{ code: 'version-mismatch', message: '旧版' }],
  }
  const previous = panel.snapshotFromShow({
    verification: { checkedAt: '2026-01-01T00:00:00.000Z', rows: [rowMissing, rowOld] },
    checkpoint: { at: '2026-01-01T00:00:00.000Z', next: ['核对缺口后再决定是否显式重试'] },
  })
  assert.equal(panel.snapshotFromShow({}).at, '')
  const current = panel.snapshotFromShow({
    verification: {
      checkedAt: '2026-01-01T00:10:00.000Z',
      rows: [
        { ...rowMissing, status: 'passed', passed: true, runId: 'r1', metrics: { acc: 0.9 }, gaps: [] },
        { ...rowOld, status: 'failed', gaps: [{ code: 'exit-code', message: '退出码非零' }] },
      ],
    },
    checkpoint: { at: '2026-01-01T00:10:00.000Z', next: ['失败项仅显式允许后重试'], remoteUnknown: true },
  })
  const diff = panel.compareSnapshots(previous, current)
  assert.equal(diff.completed.length, 1)
  assert.equal(diff.completed[0].key, 'k1')
  assert.ok(diff.changed.some((item) => item.key === 'k2' && item.fields.includes('status')))
  assert.ok(diff.stillUnknown.some((item) => item.key === 'k2' && item.status === 'failed'))
  assert.ok(diff.safeNext.includes('失败项仅显式允许后重试'))
  assert.ok(diff.safeNext.some((text) => /远端观测未知/.test(text)))
  assert.equal(panel.recoveryStorageKey('p1', 's1'), 'evident.execution.recovery.v1:p1:s1')
  assert.match(panel.errorText(new Error('Error: 计划关键条件已变化')), /^计划关键条件已变化$/)
  assert.equal(panel.errorText(null), '执行请求失败，请重试')
})

test('导出核查步骤：包含计划、检查项、验收说明且不声称已启动/完成', () => {
  const plan = {
    planId: 'plan_x', projectId: 'p1', taskId: 't1', taskTitle: '任务', studyId: 's1', studyTitle: '方案',
    createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T00:05:00.000Z', statusLabel: '受阻',
    script: { path: 'C:/lab/train.py', bindingVersion: 'a'.repeat(64) },
    rules: { version: 'r1' }, remote: true, exportOnly: true,
    execution: { mode: 'export-only', reason: '远端无可靠执行回执，仅导出清单、运行器与核查步骤' },
    runner: { command: 'python', args: ['-u', 'study_runner.py', '--manifest', 'manifest with space.json'] },
    checklist: ['核对远端主机身份', '回收日志与产物'],
    acceptance: { requiredMetrics: ['accuracy'] },
  }
  const text = panel.exportChecklistMarkdown(plan)
  assert.match(text, /plan_x/)
  assert.match(text, /不代表任务已在本地或远端启动或完成/)
  assert.match(text, /核对远端主机身份/)
  assert.match(text, /accuracy/)
  assert.match(text, /manifest with space\.json/)
  assert.match(text, /远端无可靠执行回执/)
  assert.match(panel.exportChecklistMarkdown(null), /未提供/)
})

test('工作台状态：受阻任务、下一步与空项目引导', () => {
  const project = {
    tasks: [{ id: 't1', title: '任务一' }],
    studies: [{ id: 's1', title: '方案一', taskId: 't1', binding: { script: 'a.py', version: 'v1' } }],
    continuity: { rules: [], checkpoints: [] },
  }
  const ready = workbench.workbenchExecutionOverview(project, [], [])
  assert.equal(ready.blocked, false)
  assert.match(ready.nextStep, /生成只读执行计划/)

  const blockedRule = workbench.workbenchExecutionOverview({
    ...project,
    continuity: { rules: [{ id: 'r1', taskId: 't1', kind: 'block', action: 'resume', text: '暂停' }], checkpoints: [] },
  }, [], [])
  assert.equal(blockedRule.blocked, true)
  assert.equal(blockedRule.blockedTasks[0].kind, 'rules')
  assert.match(blockedRule.nextStep, /记忆与续接/)

  const failed = workbench.workbenchExecutionOverview(project, [{ id: 'j1', studyId: 's1', taskId: 't1', status: 'failed' }], [])
  assert.equal(failed.blocked, true)
  assert.equal(failed.blockedTasks[0].kind, 'job')
  assert.match(failed.nextStep, /失败日志/)

  const active = workbench.workbenchExecutionOverview(project, [{ id: 'j2', studyId: 's1', taskId: 't1', status: 'running' }], [])
  assert.equal(active.blocked, true)
  assert.equal(active.blockedTasks[0].kind, 'inflight')
  assert.match(active.nextStep, /等待完成/)

  const unbound = workbench.workbenchExecutionOverview({
    tasks: [{ id: 't1', title: '任务一' }],
    studies: [{ id: 's1', title: '方案一', taskId: 't1' }],
    continuity: { rules: [], checkpoints: [] },
  }, [], [])
  assert.equal(unbound.blocked, true)
  assert.equal(unbound.blockedTasks[0].kind, 'script')
  assert.match(unbound.nextStep, /选择并确认脚本/)

  const remote = workbench.workbenchExecutionOverview({
    tasks: [{ id: 't1', title: '远端任务', remote: 'ssh host' }],
    studies: [{ id: 's1', title: '远端方案', taskId: 't1', binding: { script: 'a.py', version: 'v1' } }],
    continuity: { rules: [], checkpoints: [] },
  }, [], [])
  assert.equal(remote.blocked, true)
  assert.equal(remote.blockedTasks[0].kind, 'remote')
  assert.match(remote.nextStep, /仅导出清单/)

  const empty = workbench.workbenchExecutionOverview({}, [], [])
  assert.equal(empty.blocked, false)
  assert.match(empty.nextStep, /先创建实验任务/)
})

test('前端接入：方案页渲染执行面板，侧栏发起只读计划，工作台显示受阻与下一步', () => {
  const study = fs.readFileSync(path.join(ROOT, 'src', 'Study.jsx'), 'utf8')
  assert.match(study, /import \{ ExecutionPanel \} from '\.\/ExecutionPanel'/)
  assert.match(study, /<ExecutionPanel[\s\S]*?studyId=\{study\.id\}/)
  const workbenchSource = fs.readFileSync(path.join(ROOT, 'src', 'Workbench.jsx'), 'utf8')
  assert.match(workbenchSource, /预检并生成执行计划/)
  assert.match(workbenchSource, /PLAN_INTENT_KEY/)
  assert.match(workbenchSource, /workbenchExecutionOverview/)
  assert.match(workbenchSource, /项受阻/)
  const main = fs.readFileSync(path.join(ROOT, 'src', 'main.jsx'), 'utf8')
  assert.match(main, /workbenchExecutionOverview/)
  assert.match(main, /执行状态与下一步/)
  assert.match(main, /下一步：/)
  const execution = fs.readFileSync(path.join(ROOT, 'src', 'ExecutionPanel.jsx'), 'utf8')
  for (const text of ['生成执行计划（只读）', '环境预检与能力记录', '能力记录', '每项运行清单', '确认并提交队列', '核对并准备确认', '停止等待（仅暂停刷新）', '取消尚未启动项', '停止此作业', '结果核验', '检查点与重载恢复比对', '不自动等于科研通过', '仅导出清单与核查步骤']) {
    assert.ok(execution.includes(text), '缺少界面文案：' + text)
  }
})
