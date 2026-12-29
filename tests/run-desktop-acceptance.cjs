'use strict'

// 主机桌面验收启动器：隔离 TMP/TEMP、userData、sessionData、日志与临时库。
// 每个场景最多启动一次；遇到受限环境特征（EPERM/管道失败/Mojo 0x5/
// 2147483651/STATUS_BREAKPOINT）立即停止后续场景并写入证据，不循环重试。
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const explicitRoot = process.env.EVIDENT_ACCEPTANCE_ROOT
  || (process.env.EVIDENT_TEST_DIR ? path.dirname(path.resolve(process.env.EVIDENT_TEST_DIR)) : '')
const runRoot = explicitRoot
  ? path.resolve(explicitRoot)
  : path.join(ROOT, '.local', 'desktop-acceptance-' + stamp + '-' + process.pid)
fs.mkdirSync(runRoot, { recursive: true })

const envFailurePattern = new RegExp([
  'Process failed to launch',
  'spawn EPERM',
  '\\bEPERM\\b',
  'Mojo',
  'ERROR_ACCESS_DENIED',
  '2147483651',
  '0x80000003',
  'STATUS_BREAKPOINT',
  'spawn UNKNOWN',
  'EACCES',
].join('|'), 'i')

const scenarios = [
  {
    name: 'study',
    script: 'tests/study.cjs',
    covers: '真实窗口、Playwright 真实渲染、实验方案、结果回收',
  },
  {
    name: 'execution',
    script: 'tests/execution-window.cjs',
    covers: '真实窗口预检、单项确认试跑、结果回收、重启、预算面板',
  },
  {
    name: 'room',
    script: 'tests/room-desktop.cjs',
    covers: '真实窗口聊天室、本地模拟模型、人工验收、截断引用、密钥互操作',
  },
]

const results = []
let stoppedByEnvironment = false

function summary(text, limit = 4000) {
  const value = String(text || '')
  return value.length <= limit ? value : value.slice(0, limit) + '\n... [截断，共 ' + value.length + ' 字符]'
}

for (const scenario of scenarios) {
  if (stoppedByEnvironment) {
    results.push({ ...scenario, status: 'not-run', reason: '前序场景触发环境受限特征，按要求停止' })
    continue
  }
  const base = path.join(runRoot, scenario.name)
  const dirs = {
    userData: path.join(base, 'userData'),
    sessionData: path.join(base, 'sessionData'),
    logs: path.join(base, 'logs'),
    tmp: path.join(base, 'tmp'),
  }
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true })
  const db = path.join(dirs.userData, 'research.sqlite')
  const env = {
    ...process.env,
    TMP: dirs.tmp,
    TEMP: dirs.tmp,
    EVIDENT_TEST_DIR: dirs.userData,
    EVIDENT_DB: db,
    EVIDENT_TEST_SESSION_DATA: dirs.sessionData,
    EVIDENT_TEST_LOG_DIR: dirs.logs,
    EVIDENT_HEADLESS: process.env.EVIDENT_HEADLESS || '0',
  }
  const started = Date.now()
  const child = spawnSync(process.execPath, [path.join(ROOT, scenario.script)], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120000,
    windowsHide: true,
  })
  const stdout = child.stdout || ''
  const stderr = child.stderr || ''
  const stdoutPath = path.join(base, 'stdout.log')
  const stderrPath = path.join(base, 'stderr.log')
  fs.writeFileSync(stdoutPath, stdout, 'utf8')
  fs.writeFileSync(stderrPath, stderr, 'utf8')
  const errorText = child.error ? String(child.error.stack || child.error.message || child.error) : ''
  const combined = [child.error && child.error.code, errorText, stdout, stderr].join('\n')
  const environmentFailure = envFailurePattern.test(combined)
  const result = {
    ...scenario,
    status: child.status === 0 && !child.error ? 'passed' : 'failed',
    exitCode: child.status,
    signal: child.signal || null,
    durationMs: Date.now() - started,
    environmentFailure,
    error: child.error ? { code: child.error.code, message: child.error.message } : null,
    dirs,
    db,
    stdoutPath,
    stderrPath,
    stdoutSummary: summary(stdout),
    stderrSummary: summary(stderr),
  }
  results.push(result)
  console.log('[' + scenario.name + '] ' + result.status + ' exit=' + result.exitCode
    + ' durationMs=' + result.durationMs + ' output=' + stdoutPath + ' / ' + stderrPath)
  if (result.status !== 'passed' && environmentFailure) stoppedByEnvironment = true
  if (result.status !== 'passed' && !environmentFailure) break
}

const report = {
  runRoot,
  startedAt: stamp,
  node: process.version,
  electron: require('electron'),
  allPassed: results.every((item) => item.status === 'passed'),
  stoppedByEnvironment,
  results,
}
fs.writeFileSync(path.join(runRoot, 'report.json'), JSON.stringify(report, null, 2), 'utf8')

const failed = results.find((item) => item.status === 'failed')
if (failed) {
  const lines = [
    '# 桌面验收失败证据',
    '',
    '- 运行目录（相对项目）：`' + path.relative(ROOT, runRoot).replace(/\\/g, '/') + '`',
    '- 场景：`' + failed.name + '`',
    '- 退出码：`' + failed.exitCode + '`' + (failed.signal ? ' 信号：`' + failed.signal + '`' : ''),
    '- 环境受限特征匹配：`' + failed.environmentFailure + '`',
    '- 隔离 userData：`' + failed.dirs.userData + '`',
    '- 隔离 sessionData：`' + failed.dirs.sessionData + '`',
    '- 隔离日志目录：`' + failed.dirs.logs + '`',
    '- 隔离临时目录：`' + failed.dirs.tmp + '`',
    '- 隔离数据库：`' + failed.db + '`',
    '- stdout 日志：`' + failed.stdoutPath + '`',
    '- stderr 日志：`' + failed.stderrPath + '`',
    '- 完整报告：`' + path.join(runRoot, 'report.json') + '`',
    '',
    '## stdout 摘要',
    '```text',
    failed.stdoutSummary || '(空)',
    '```',
    '',
    '## stderr 摘要',
    '```text',
    failed.stderrSummary || '(空)',
    '```',
  ]
  if (failed.error) lines.push('', '## spawn 错误', '```text', JSON.stringify(failed.error), '```')
  const evidencePath = path.join(runRoot, 'failure-evidence.md')
  fs.writeFileSync(evidencePath, lines.join('\n') + '\n', 'utf8')
  console.error('FAILED ' + failed.name + ' exit=' + failed.exitCode + ' evidence=' + evidencePath)
}
console.log('REPORT ' + path.join(runRoot, 'report.json'))
if (!report.allPassed) process.exitCode = 1
if (stoppedByEnvironment) process.exitCode = 2
