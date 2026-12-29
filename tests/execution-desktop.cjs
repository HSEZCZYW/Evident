'use strict'

// 1.0 桌面执行链路隔离联调：临时库、合成脚本、真实服务、真实队列，
// 通过 main/preload 的 IPC 入口走 plan/apply/show/cancel 与错误传播。
// 不读取用户库、凭据或私有材料，不联网，不启动真实 Electron 窗口。
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const ESBUILD = path.join(ROOT, 'node_modules', '@esbuild', 'win32-x64', 'esbuild.exe')
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')

fs.mkdirSync(path.join(ROOT, '.local'), { recursive: true })
const work = fs.mkdtempSync(path.join(ROOT, '.local', 'execution-desktop-'))
process.env.EVIDENT_TEST_DIR = work
process.env.EVIDENT_HEADLESS = '1'

const tempFiles = []
function compile(relativeFile, name) {
  assert.ok(fs.existsSync(ESBUILD), '缺少本地 esbuild 可执行文件')
  const outfile = path.join(__dirname, '.tmp-execdesk-' + process.pid + '-' + name + '.cjs')
  const result = spawnSync(ESBUILD, [
    path.join(ROOT, relativeFile),
    '--loader:.jsx=jsx',
    '--format=cjs',
    '--log-level=error',
    '--outfile=' + outfile,
  ], { stdio: 'ignore', timeout: 30000 })
  assert.equal(result.status, 0, 'esbuild 编译失败：' + relativeFile + (result.error ? ' · ' + result.error.message : ''))
  tempFiles.push(outfile)
  return outfile
}

function loadCompiled(relativeFile, name, stubs) {
  const outfile = compile(relativeFile, name)
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (Object.hasOwn(stubs, request)) return stubs[request]
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    delete require.cache[outfile]
    return require(outfile)
  } finally {
    Module._load = originalLoad
  }
}

const ReactStub = {
  useCallback: (fn) => fn,
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useRef: (value) => ({ current: value }),
  useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
  Fragment: Symbol('Fragment'),
}

function panelStubs(extra = {}) {
  return {
    react: ReactStub,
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
    '../desktop/study.mjs': {
      STUDY_STATES: { missing: '待提交', pending: '排队中', running: '运行中', done: '已匹配并验证版本', recorded: '待核对', failed: '失败或中断', conflict: '配置冲突', review: '需人工复核' },
    },
    './execution.css': {},
    ...extra,
  }
}

const panel = loadCompiled('src/ExecutionPanel.jsx', 'panel', panelStubs())
const workbench = loadCompiled('src/Workbench.jsx', 'workbench', panelStubs({
  './ExecutionPanel': {
    PLAN_INTENT_KEY: panel.PLAN_INTENT_KEY,
    buildPlanIntent: panel.buildPlanIntent,
  },
}))
const sidechat = loadCompiled('src/agent/SideChat.jsx', 'sidechat', {
  react: ReactStub,
  'lucide-react': {},
  '../ui': { Button: () => null, Field: () => null, invoke: async () => null, useApp: () => ({}) },
  '../../desktop/domain.mjs': { checks: () => [], latex: () => '', scopedRuns: () => [], summarize: () => ({ rows: [], metrics: [], dataset: '' }) },
  './MarkdownMessage': { MarkdownMessage: () => null },
  '../ChatIdentity': { ChatIdentity: () => null },
  './UsageBudget': { UsageBudget: () => null },
  '../ExecutionPanel': {
    PLAN_INTENT_EVENT: panel.PLAN_INTENT_EVENT,
    selectExecutionStudy: panel.selectExecutionStudy,
    requestExecutionPlan: panel.requestExecutionPlan,
  },
  '../../desktop/chat-scope.json': { id: 'general', name: '通用' },
  './agent.css': {},
})

for (const [file, name] of [
  ['src/ExecutionPanel.jsx', 'syntax-panel'],
  ['src/Study.jsx', 'syntax-study'],
  ['src/Workbench.jsx', 'syntax-workbench'],
  ['src/agent/SideChat.jsx', 'syntax-agent-sidechat'],
  ['src/main.jsx', 'syntax-main'],
]) {
  const out = compile(file, name)
  try { tempFiles.splice(tempFiles.indexOf(out), 1); fs.unlinkSync(out) } catch {}
}

const { Store, record } = require('../desktop/store.cjs')
const executionService = require('../desktop/execution-service.cjs')
const dbPath = path.join(work, 'research.sqlite')
const lab = path.join(work, 'lab')
fs.mkdirSync(lab, { recursive: true })
const scriptPath = path.join(lab, 'train.py')
const scriptSource = [
  'import argparse, json, time',
  'p = argparse.ArgumentParser()',
  'p.add_argument("--seed", type=int, required=True)',
  'p.add_argument("--dataset", required=True)',
  'p.add_argument("--weight", type=float, required=True)',
  'a = p.parse_args()',
  'if a.weight >= 2:',
  '    time.sleep(1.2)',
  'print(json.dumps({"score": 0.5 + a.weight / 10 + a.seed / 100}))',
].join('\n')
fs.writeFileSync(scriptPath, scriptSource)
const version = sha(fs.readFileSync(scriptPath))

// 模拟 Electron 主进程入口；调用 launch 后通过捕获的 ipcMain/contextBridge 走真实 IPC 逻辑。
const handlers = new Map()
const windows = []
let readyCallback = null
const electronMainStub = {
  app: {
    userData: '',
    setPath(name, value) { if (name === 'userData') this.userData = value },
    getPath(name) { return name === 'userData' ? this.userData : work },
    requestSingleInstanceLock() { return true },
    whenReady() {
      return {
        then(fn) { readyCallback = fn; return Promise.resolve() },
      }
    },
    on() {},
    quit() {},
    getAppPath() { return ROOT },
  },
  BrowserWindow: class FakeWindow {
    constructor() {
      this.webContents = {
        send() {},
        setWindowOpenHandler() {},
        on() {},
        mainFrame: {},
      }
      this.events = {}
      windows.push(this)
    }
    on() {}
    once() {}
    loadFile() {}
    isDestroyed() { return false }
    restore() {}
    focus() {}
    minimize() {}
    maximize() {}
    unmaximize() {}
    isMaximized() { return false }
    close() {}
  },
  ipcMain: {
    handle(channel, fn) { handlers.set(channel, fn) },
  },
  dialog: { showOpenDialog: async () => ({ filePaths: [] }), showSaveDialog: async () => ({ filePath: '' }), showMessageBox: async () => ({ response: 0 }) },
  shell: { openExternal: async () => {}, openPath: async () => '' },
  Menu: { setApplicationMenu() {} },
  net: { fetch: async () => { throw Error('测试禁止网络') } },
  nativeTheme: { themeSource: '' },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => '' },
}

function withModuleLoad(stubs, run) {
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (Object.hasOwn(stubs, request)) return stubs[request]
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    return run()
  } finally {
    Module._load = originalLoad
  }
}

withModuleLoad({ electron: electronMainStub }, () => {
  const mainPath = require.resolve('../desktop/main.cjs')
  delete require.cache[mainPath]
  require(mainPath)
})
assert.equal(typeof readyCallback, 'function', 'main.cjs 未注册 app.whenReady')
withModuleLoad({ electron: electronMainStub }, () => readyCallback())
assert.ok(handlers.has('execution'), 'main.cjs 未注册 execution IPC')
assert.ok(handlers.has('request'), 'main.cjs 未注册 request IPC')
assert.equal(windows.length, 1, '测试只应创建隔离窗口')
const mainWindow = windows[0]
const senderEvent = { sender: mainWindow.webContents, senderFrame: mainWindow.webContents.mainFrame }

// 通过真实 preload.cjs 暴露 API，ipcRenderer.invoke 转发到真实 main handler。
let exposed = null
const preloadElectronStub = {
  contextBridge: { exposeInMainWorld(name, api) { if (name === 'evident') exposed = api } },
  ipcRenderer: {
    invoke: async (channel, ...args) => {
      assert.ok(handlers.has(channel), '未注册的 IPC 通道：' + channel)
      return handlers.get(channel)(senderEvent, ...args)
    },
    on() {},
    removeListener() {},
  },
}
withModuleLoad({ electron: preloadElectronStub }, () => {
  const preloadPath = require.resolve('../desktop/preload.cjs')
  delete require.cache[preloadPath]
  require(preloadPath)
})
assert.ok(exposed && typeof exposed.execution === 'function' && typeof exposed.request === 'function', 'preload 未暴露 execution/request')

// 进程内最小 sessionStorage/window，供前端意图与事件联调。
const storage = new Map()
global.sessionStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => { storage.set(key, String(value)) },
  removeItem: (key) => { storage.delete(key) },
}
const dispatched = []
global.window = {
  evident: exposed,
  CustomEvent: global.CustomEvent || class FakeCustomEvent {
    constructor(type, init) { this.type = type; this.detail = init && init.detail }
  },
  dispatchEvent(event) { dispatched.push(event); return true },
  addEventListener() {},
  removeEventListener() {},
}

const cleanup = () => {
  for (const file of tempFiles) {
    try { fs.unlinkSync(file) } catch {}
  }
}

;(async () => {
  try {
    assert.equal(panel.errorText(new Error("Error invoking remote method 'execution': Error: 计划已过期")), '计划已过期')
    // 预置隔离合成项目；数据库只位于临时目录。
    const store = new Store(dbPath)
    const project = store.create('桌面执行合成')
    store.change(project.id, { field: 'tasks', value: [{ id: 't1', title: '合成任务', path: lab, remote: false }] })
    const design = {
      title: '合成方案', taskId: 't1', kind: 'ablation', datasetArgument: 'dataset',
      datasets: [{ name: 'D1', seeds: ['1', '2'] }],
      variants: [{ method: 'Full', params: { weight: 1 } }],
    }
    const saved = store.change(project.id, { field: 'study', value: { op: 'add', study: design } }).studies[0]
    store.change(project.id, {
      field: 'study', value: { op: 'bind', id: saved.id, script: scriptPath, version },
    })

    // 权限：非主窗口来源调用 execution handler 必须被拒绝。
    await assert.rejects(
      () => handlers.get('execution')({ sender: {}, senderFrame: {} }, { id: project.id, op: 'show', studyId: saved.id }),
      /请求来源无效/,
    )

    // plan：通过 preload 的 execution 入口调用真实服务。
    const planPayload = panel.buildPlanPayload(project.id, { studyId: saved.id, limit: 1 })
    assert.deepEqual(planPayload, { id: project.id, op: 'plan', options: { studyId: saved.id, limit: 1 } })
    const plan = await exposed.execution(planPayload)
    assert.match(plan.planId, /^plan_[a-f0-9]{24}$/)
    assert.equal(plan.status, 'ready')
    assert.equal(plan.options.limit, 1)
    assert.equal(plan.batch.length, 1)
    assert.equal(plan.batch[0].seed, '1')
    assert.equal(plan.execution.mode, 'queue')
    assert.equal(plan.exportOnly, false)
    assert.equal(plan.capabilities.disabled.shell, false)
    assert.ok(Array.isArray(plan.preflight.checks) && plan.preflight.checks.some((check) => check.name === 'script'))
    assert.ok(Array.isArray(plan.entries) && plan.entries.some((entry) => entry.selected && entry.status === 'missing'))
    assert.equal(panel.assertConfirmable(plan), true)
    assert.doesNotThrow(() => panel.exportChecklistMarkdown(plan))

    // plan 只读：show 中没有作业。
    const beforeShow = await exposed.request('execution', panel.buildShowPayload(project.id, saved.id))
    assert.equal(beforeShow.jobs.length, 0)
    assert.equal(beforeShow.persisted, false)

    // 错误传播：脚本变化导致计划失效，IPC 必须保留 code/changes；前端提示可定位。
    fs.writeFileSync(scriptPath, scriptSource + '\n# changed\n')
    await assert.rejects(
      () => exposed.execution(panel.buildApplyPayload(project.id, plan)),
      (error) => {
        assert.equal(error.code, 'PLAN_STALE')
        assert.ok(Array.isArray(error.changes) && error.changes.some((item) => item.part === 'script'), '缺少 script 差异：' + JSON.stringify(error.changes))
        assert.match(panel.errorText(error), /计划关键条件已变化|脚本/)
        return true
      },
    )
    const noJobs = await exposed.execution(panel.buildShowPayload(project.id, saved.id))
    assert.equal(noJobs.jobs.length, 0, '失效计划不得新增作业')
    fs.writeFileSync(scriptPath, scriptSource)

    // 篡改签名拒绝。
    const forged = JSON.parse(JSON.stringify(plan))
    forged.signature = '0'.repeat(64)
    await assert.rejects(
      () => exposed.execution(panel.buildApplyPayload(project.id, forged)),
      (error) => {
        assert.equal(error.code, 'PLAN_INVALID')
        assert.match(panel.errorText(error), /签名/)
        return true
      },
    )

    // 篡改有效期必须按签名无效拒绝；真正过期的服务端签发计划按过期拒绝。
    const tampered = JSON.parse(JSON.stringify(plan))
    tampered.expiresAt = '2020-01-01T00:00:00.000Z'
    await assert.rejects(
      () => exposed.execution({ id: project.id, op: 'apply', plan: tampered }),
      (error) => error.code === 'PLAN_INVALID',
    )
    const expired = executionService.planProject(
      store, project.id, { studyId: saved.id, limit: 1 }, { now: Date.now() - 10 * 60 * 1000 },
    )
    assert.equal(expired.status, 'ready')
    assert.ok(Date.parse(expired.expiresAt) < Date.now())
    await assert.rejects(
      () => exposed.execution({ id: project.id, op: 'apply', plan: expired }),
      (error) => error.code === 'PLAN_EXPIRED',
    )
    const afterInvalid = await exposed.execution(panel.buildShowPayload(project.id, saved.id))
    assert.equal(afterInvalid.jobs.length, 0, '过期或被篡改计划不得新增作业')

    // 重新生成计划并通过 request('execution') 兼容入口调用。
    const fresh = await exposed.request('execution', panel.buildPlanPayload(project.id, { studyId: saved.id, limit: 1 }))
    assert.equal(fresh.status, 'ready')
    const applied = await exposed.execution(panel.buildApplyPayload(project.id, fresh))
    assert.equal(applied.status, 'confirmed')
    assert.equal(applied.submitted, 1)
    assert.equal(applied.jobIds.length, 1)

    // 等待真实队列执行 Python 合成脚本并核验结果。
    const deadline = Date.now() + 15000
    let shown = null
    while (Date.now() < deadline) {
      shown = await exposed.execution(panel.buildShowPayload(project.id, saved.id))
      if (shown.jobs.length && ['done', 'failed', 'interrupted', 'cancelled'].includes(shown.jobs[0].status)) break
      await new Promise((resolve) => setTimeout(resolve, 120))
    }
    assert.ok(shown && shown.jobs.length === 1, 'show 未返回作业')
    assert.equal(shown.jobs[0].status, 'done', '合成脚本执行失败：' + JSON.stringify(shown.jobs[0]))
    assert.equal(shown.jobs[0].exitCode, 0)
    assert.equal(shown.persisted, true)
    assert.equal(shown.verification.rows.find((row) => row.seed === '1').status, 'passed')
    assert.equal(shown.verification.rows.find((row) => row.seed === '1').passed, true)
    assert.ok(shown.verification.rows.find((row) => row.seed === '1').runId)
    assert.equal(shown.verification.rows.find((row) => row.seed === '2').status, 'missing')
    assert.equal(shown.state.modelCompletedIsNotPassed, true)
    assert.equal(panel.EXECUTION_LABELS[shown.state.status], shown.state.statusLabel)
    assert.ok(shown.checkpoint && shown.checkpoint.evidence && Array.isArray(shown.checkpoint.next))
    const snapshot = panel.snapshotFromShow(shown)
    assert.ok(snapshot.evidence && Object.keys(snapshot.evidence).length >= 2)

    // 重复提交不新增作业。
    const duplicate = await exposed.execution(panel.buildApplyPayload(project.id, fresh))
    assert.equal(duplicate.status, 'duplicate')
    assert.equal(duplicate.submitted, 0)
    assert.equal(duplicate.jobIds.length, 0)
    const afterDuplicate = await exposed.execution(panel.buildShowPayload(project.id, saved.id))
    assert.equal(afterDuplicate.jobs.length, 1, '重复确认不得新增作业')

    // 取消尚未启动项与停止明确归属作业/远端仅导出，全部走真实 IPC。
    const store2 = new Store(dbPath)
    store2.change(project.id, { field: 'tasks', value: [
      { id: 't1', title: '合成任务', path: lab, remote: false },
      { id: 't2', title: '慢任务', path: lab, remote: false },
    ] })
    const slowStudy = store2.change(project.id, {
      field: 'study',
      value: { op: 'add', study: {
        title: '慢方案', taskId: 't2', kind: 'ablation', datasetArgument: 'dataset',
        datasets: [{ name: 'D1', seeds: ['1', '2'] }],
        variants: [{ method: 'Slow', params: { weight: 2 } }],
      } },
    }).studies.find((item) => item.title === '慢方案')
    store2.change(project.id, {
      field: 'study', value: { op: 'bind', id: slowStudy.id, script: scriptPath, version },
    })
    const slowPlan = await exposed.execution(panel.buildPlanPayload(project.id, { studyId: slowStudy.id, limit: 2 }))
    assert.equal(slowPlan.batch.length, 2)
    const slowApplied = await exposed.execution(panel.buildApplyPayload(project.id, slowPlan))
    assert.equal(slowApplied.jobIds.length, 2)
    const cancelled = await exposed.execution(
      panel.buildCancelPayload(project.id, slowApplied.jobIds[1], 'cancel-pending', slowStudy.id),
    )
    assert.deepEqual(cancelled.jobIds, [slowApplied.jobIds[1]])
    assert.equal(cancelled.cancelled[0], slowApplied.jobIds[1])
    const deadline2 = Date.now() + 15000
    let slowShown = null
    while (Date.now() < deadline2) {
      slowShown = await exposed.execution(panel.buildShowPayload(project.id, slowStudy.id))
      if (slowShown.jobs.length === 2 && slowShown.jobs.every((job) => ['done', 'failed', 'cancelled', 'interrupted'].includes(job.status))) break
      await new Promise((resolve) => setTimeout(resolve, 120))
    }
    assert.ok(slowShown && slowShown.jobs.length === 2, '慢方案应返回两个作业')
    assert.equal(slowShown.jobs.find((job) => job.id === slowApplied.jobIds[1]).status, 'cancelled')
    assert.equal(slowShown.jobs.find((job) => job.id === slowApplied.jobIds[0]).status, 'done')

    // 远端作业停止只能返回导出核查步骤，不能假称已停止；且错误字段跨 IPC 保留。
    const remoteJob = record({
      project: project.id, script: scriptPath, method: 'Slow', dataset: 'D1', seed: '3', params: { dataset: 'D1', weight: 2 },
      version, taskId: 't2', studyId: slowStudy.id, status: 'running', remote: true, log: '',
    })
    store2.job(remoteJob)
    await assert.rejects(
      () => exposed.execution(panel.buildCancelPayload(project.id, remoteJob.id, 'stop-owned', slowStudy.id)),
      (error) => {
        assert.equal(error.code, 'REMOTE_EXPORT_ONLY')
        assert.equal(error.export.exportOnly, true)
        assert.ok(Array.isArray(error.checklist) && error.checklist.length >= 3)
        assert.match(panel.errorText(error), /仅可导出|远端/)
        return true
      },
    )
    // 跨项目作业归属拒绝。
    const foreign = record({
      project: 'other-project', script: scriptPath, method: 'Slow', dataset: 'D1', seed: '4', params: { dataset: 'D1', weight: 2 },
      version, taskId: 't2', studyId: slowStudy.id, status: 'running', log: '',
    })
    store2.job(foreign)
    await assert.rejects(
      () => exposed.execution(panel.buildCancelPayload(project.id, foreign.id, 'stop-owned', slowStudy.id)),
      (error) => {
        assert.match(panel.errorText(error), /找不到指定作业|不属于当前项目|拒绝停止/)
        return true
      },
    )

    // 工作台摘要与真实刷新字段一致。
    const refreshed = await exposed.request('refresh', { id: project.id })
    const overview = workbench.workbenchExecutionOverview(refreshed.project, refreshed.jobs, refreshed.project.runs)
    assert.equal(overview.totalStudies, 2)
    assert.equal(typeof overview.nextStep, 'string')
    assert.ok(overview.nextStep.length > 0)
    assert.ok(refreshed.project.runs.length >= 1)

    // 侧栏发起只读计划：写入意图、触发事件并跳转方案页确认；不自动提交。
    dispatched.length = 0
    storage.clear()
    const navigations = []
    const toasts = []
    const target = sidechat.openExecutionPlan({
      project: {
        id: project.id,
        studies: [
          { id: slowStudy.id, title: '慢方案', taskId: 't2' },
          { id: saved.id, title: '合成方案', taskId: 't1' },
        ],
      },
      taskId: 't1',
      navigate: (value) => navigations.push(value),
      toast: (value) => toasts.push(value),
    })
    assert.deepEqual(target, { page: 'study', taskId: 't1', studyId: saved.id })
    assert.deepEqual(navigations, [target])
    assert.equal(toasts.length, 1)
    const stored = panel.peekPlanIntent()
    assert.equal(stored.projectId, project.id)
    assert.equal(stored.studyId, saved.id)
    assert.equal(stored.limit, 1)
    assert.ok(dispatched.some((event) => event.type === panel.PLAN_INTENT_EVENT && event.detail.studyId === saved.id))
    const consumed = panel.readPlanIntent()
    assert.equal(consumed.studyId, saved.id)
    assert.equal(panel.peekPlanIntent(), null)

    // 无方案时只跳转，不写入旧意图；非项目聊天不触发。
    storage.clear()
    const emptyNav = []
    assert.equal(sidechat.openExecutionPlan({ project: { id: project.id, studies: [] }, taskId: '', navigate: (value) => emptyNav.push(value) }), null)
    assert.deepEqual(emptyNav, [{ page: 'study', taskId: '' }])
    assert.equal(panel.peekPlanIntent(), null)
    assert.equal(sidechat.openExecutionPlan({ project: { id: project.id, studies: [{ id: saved.id, taskId: 't1' }] }, standalone: true }), null)
    assert.equal(panel.selectExecutionStudy({ studies: [{ id: 'a', taskId: 'x' }, { id: 'b', taskId: 'y' }] }, 'y').id, 'b')
    assert.equal(panel.selectExecutionStudy({ studies: [] }, 'x'), null)

    store2.close()
    store.close()
    console.log('OK execution-desktop', work)
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  } finally {
    cleanup()
  }
  process.exit(process.exitCode || 0)
})()
