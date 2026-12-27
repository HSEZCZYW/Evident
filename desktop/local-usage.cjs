'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

const MAX_REPORT_BYTES = 8 * 1024 * 1024
const REFRESH_TIMEOUT_MS = 180000
const TOOL_LABEL = 'ccusage 20.1.4（离线加固封装）'

function defaultRoot() {
  return path.join(__dirname, '..', '.local', 'ccusage-local')
}

function readJsonFile(file, limit = MAX_REPORT_BYTES) {
  const stat = fs.statSync(file)
  if (!stat.isFile()) throw Error('快照不是文件')
  if (stat.size > limit) throw Error('快照超过 ' + Math.round(limit / 1024 / 1024) + ' MB')
  const text = fs.readFileSync(file, 'utf8')
  try {
    return { data: JSON.parse(text), mtime: stat.mtime.toISOString(), bytes: stat.size }
  } catch (error) {
    throw Error('快照 JSON 无法解析：' + error.message)
  }
}

function validateReport(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) throw Error('日报顶层必须是对象')
  if (!Array.isArray(report.daily)) throw Error('日报缺少 daily 数组')
  if (!report.totals || typeof report.totals !== 'object' || Array.isArray(report.totals)) throw Error('日报缺少 totals')
  for (const key of ['inputTokens', 'outputTokens', 'cacheCreationTokens', 'cacheReadTokens', 'totalTokens', 'totalCost']) {
    if (typeof report.totals[key] !== 'number' || !Number.isFinite(report.totals[key])) {
      throw Error('totals.' + key + ' 不是有效数字')
    }
  }
  for (const [index, day] of report.daily.entries()) {
    if (!day || typeof day !== 'object') throw Error('daily[' + index + '] 无效')
    if (typeof day.period !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day.period)) {
      throw Error('daily[' + index + '] 缺少有效 period')
    }
  }
  return report
}

function validateSummary(summary) {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null
  return {
    generatedAt: typeof summary.generatedAt === 'string' ? summary.generatedAt : '',
    tool: typeof summary.tool === 'string' ? summary.tool : TOOL_LABEL,
    priceBasis: typeof summary.priceBasis === 'string' ? summary.priceBasis : '',
    dateRange: summary.dateRange && typeof summary.dateRange === 'object' ? summary.dateRange : null,
  }
}

function missingPayload(reason) {
  return {
    status: 'missing',
    report: null,
    summary: null,
    generatedAt: '',
    tool: TOOL_LABEL,
    warnings: [reason],
    sourcesHint: '开发工作区默认读取 .local/ccusage-local/reports 下的离线快照。打包版不会内置该目录。',
  }
}

function createLocalUsage(options = {}) {
  const root = options.root || defaultRoot()
  const reportsDir = options.reportsDir || path.join(root, 'reports')
  const generateScript = options.generateScript || path.join(root, 'audit', 'generate-report.mjs')
  const spawnImpl = options.spawnImpl || spawn
  let refreshing = null

  function snapshot() {
    const dailyFile = path.join(reportsDir, 'daily-latest.json')
    const summaryFile = path.join(reportsDir, 'summary.json')
    if (!fs.existsSync(dailyFile)) {
      return missingPayload('尚未生成用量快照，或当前安装未部署本机 ccusage 报告目录。')
    }
    let parsed
    try {
      parsed = readJsonFile(dailyFile)
      validateReport(parsed.data)
    } catch (error) {
      return {
        status: 'error',
        report: null,
        summary: null,
        generatedAt: '',
        tool: TOOL_LABEL,
        warnings: [error.message],
        sourcesHint: '只读取离线聚合 JSON，不会扫描 Agent 原始日志。',
      }
    }
    let summary = null
    const warnings = []
    if (fs.existsSync(summaryFile)) {
      try {
        summary = validateSummary(readJsonFile(summaryFile).data)
      } catch (error) {
        warnings.push('summary.json 无法读取：' + error.message)
      }
    } else {
      warnings.push('未找到 summary.json，页面改用 daily-latest.json。')
    }
    if (!parsed.data.daily.length) {
      return {
        status: 'empty',
        report: parsed.data,
        summary,
        generatedAt: summary?.generatedAt || parsed.mtime,
        tool: summary?.tool || TOOL_LABEL,
        warnings: [...warnings, '快照中没有任何日报记录。'],
        sourcesHint: '空报告不等于各 Agent 消耗为 0。',
      }
    }
    return {
      status: 'ready',
      report: parsed.data,
      summary,
      generatedAt: summary?.generatedAt || parsed.mtime,
      tool: summary?.tool || TOOL_LABEL,
      warnings,
      sourcesHint: '金额是 API 标价估算，不是订阅扣费或 Evident 自身账单。',
    }
  }

  function refresh() {
    if (refreshing) return Promise.reject(Error('正在刷新用量快照，请稍候'))
    if (!fs.existsSync(generateScript)) {
      return Promise.reject(Error('未找到离线报告生成脚本，无法刷新。仍可继续阅读现有快照。'))
    }
    refreshing = new Promise((resolve, reject) => {
      const child = spawnImpl(process.execPath, [generateScript], {
        cwd: root,
        windowsHide: true,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          CCUSAGE_TELEMETRY_DISABLED: '1',
          DO_NOT_TRACK: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stderr = ''
      const timer = setTimeout(() => {
        child.kill()
        reject(Error('离线刷新超时'))
      }, options.timeoutMs || REFRESH_TIMEOUT_MS)
      child.stderr?.on('data', (chunk) => {
        stderr += String(chunk)
        if (stderr.length > 4000) stderr = stderr.slice(-4000)
      })
      child.on('error', (error) => {
        clearTimeout(timer)
        reject(Error('无法启动离线刷新：' + error.message))
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (code !== 0) {
          reject(Error('离线刷新失败' + (stderr.trim() ? '：' + stderr.trim().slice(0, 300) : '（退出码 ' + code + '）')))
          return
        }
        resolve(snapshot())
      })
    }).finally(() => {
      refreshing = null
    })
    return refreshing
  }

  return { snapshot, refresh, reportsDir, generateScript }
}

const localUsage = createLocalUsage()

module.exports = {
  createLocalUsage,
  snapshot: () => localUsage.snapshot(),
  refresh: () => localUsage.refresh(),
  validateReport,
  TOOL_LABEL,
}
