'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { createLocalUsage, validateReport, defaultRoot } = require('../desktop/local-usage.cjs')

function fixtureReport() {
  return {
    daily: [
      {
        period: '2026-12-01',
        agent: 'all',
        inputTokens: 30,
        outputTokens: 10,
        cacheCreationTokens: 0,
        cacheReadTokens: 60,
        totalTokens: 100,
        totalCost: 1.5,
        agents: [
          {
            agent: 'codex',
            inputTokens: 20,
            outputTokens: 6,
            cacheCreationTokens: 0,
            cacheReadTokens: 40,
            totalTokens: 66,
            totalCost: 1.2,
            modelBreakdowns: [
              {
                modelName: 'demo-codex',
                inputTokens: 20,
                outputTokens: 6,
                cacheCreationTokens: 0,
                cacheReadTokens: 40,
                cost: 1.2,
              },
            ],
          },
          {
            agent: 'dsh',
            inputTokens: 10,
            outputTokens: 4,
            cacheCreationTokens: 0,
            cacheReadTokens: 20,
            totalTokens: 34,
            totalCost: 0.3,
            modelBreakdowns: [
              {
                modelName: 'demo-dsh',
                inputTokens: 10,
                outputTokens: 4,
                cacheCreationTokens: 0,
                cacheReadTokens: 20,
                cost: 0.3,
              },
            ],
          },
        ],
        metadata: { agents: ['codex', 'dsh'] },
      },
      {
        period: '2026-12-02',
        agent: 'all',
        inputTokens: 8,
        outputTokens: 2,
        cacheCreationTokens: 0,
        cacheReadTokens: 10,
        totalTokens: 20,
        totalCost: 0.4,
        agents: [
          {
            agent: 'codex',
            inputTokens: 8,
            outputTokens: 2,
            cacheCreationTokens: 0,
            cacheReadTokens: 10,
            totalTokens: 20,
            totalCost: 0.4,
            modelBreakdowns: [
              {
                modelName: 'demo-codex',
                inputTokens: 8,
                outputTokens: 2,
                cacheCreationTokens: 0,
                cacheReadTokens: 10,
                cost: 0.4,
              },
            ],
          },
        ],
        metadata: { agents: ['codex'] },
      },
    ],
    totals: {
      inputTokens: 38,
      outputTokens: 12,
      cacheCreationTokens: 0,
      cacheReadTokens: 70,
      totalTokens: 120,
      totalCost: 1.9,
    },
  }
}

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-local-usage-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true })
  fs.mkdirSync(path.join(root, 'audit'), { recursive: true })
  return root
}

test('default root prefers a candidate that already has a daily snapshot', (t) => {
  const root = tempRoot(t)
  const previous = process.env.EVIDENT_CCUSAGE_ROOT
  t.after(() => {
    if (previous == null) delete process.env.EVIDENT_CCUSAGE_ROOT
    else process.env.EVIDENT_CCUSAGE_ROOT = previous
  })
  fs.writeFileSync(path.join(root, 'reports', 'daily-latest.json'), JSON.stringify(fixtureReport()), 'utf8')
  process.env.EVIDENT_CCUSAGE_ROOT = root
  assert.equal(defaultRoot(), root)
})

test('missing snapshot is reported without inventing zero usage', (t) => {
  const root = tempRoot(t)
  const usage = createLocalUsage({ root })
  const snap = usage.snapshot()
  assert.equal(snap.status, 'missing')
  assert.equal(snap.report, null)
  assert.match(snap.warnings.join(' '), /尚未生成用量快照/)
})

test('invalid snapshot returns a readable parse error', (t) => {
  const root = tempRoot(t)
  fs.writeFileSync(path.join(root, 'reports', 'daily-latest.json'), '{bad', 'utf8')
  const snap = createLocalUsage({ root }).snapshot()
  assert.equal(snap.status, 'error')
  assert.match(snap.warnings.join(' '), /无法解析/)
})

test('ready snapshot keeps report totals and does not require summary', (t) => {
  const root = tempRoot(t)
  const report = fixtureReport()
  fs.writeFileSync(path.join(root, 'reports', 'daily-latest.json'), JSON.stringify(report), 'utf8')
  const snap = createLocalUsage({ root }).snapshot()
  assert.equal(snap.status, 'ready')
  assert.equal(snap.report.totals.totalTokens, 120)
  assert.equal(snap.report.totals.totalCost, 1.9)
  assert.equal(snap.report.daily.length, 2)
  assert.equal(snap.accountUsage, null)
  validateReport(snap.report)
})

test('account usage snapshot stays separate from local CLI totals', (t) => {
  const root = tempRoot(t)
  const report = fixtureReport()
  fs.writeFileSync(path.join(root, 'reports', 'daily-latest.json'), JSON.stringify(report), 'utf8')
  fs.writeFileSync(
    path.join(root, 'reports', 'grok-account-usage.json'),
    JSON.stringify({
      timezone: 'UTC',
      totalTokens: 92600000,
      includedTokens: 92600000,
      creditUsd: 0,
      weeklyIncludedPercent: 46,
      range: { start: '2026-12-01', end: '2026-12-27' },
      daily: [{ period: '2026-12-27', totalTokens: 30000000, product: 'Grok Build' }],
    }),
    'utf8',
  )
  const snap = createLocalUsage({ root }).snapshot()
  assert.equal(snap.report.totals.totalTokens, 120)
  assert.equal(snap.accountUsage.totalTokens, 92600000)
  assert.equal(snap.accountUsage.timezone, 'UTC')
  assert.equal(snap.accountUsage.daily[0].period, '2026-12-27')
  assert.equal(snap.accountUsage.displayTotal, '')
})

test('view helpers do not double-count daily totals and agent rows', async () => {
  const view = await import('../desktop/local-usage-view.mjs')
  const report = fixtureReport()
  const totals = view.unfilteredTotals(report)
  assert.equal(totals.totalTokens, 120)
  assert.equal(totals.totalCost, 1.9)
  const summedDays = view.sumRows(view.filterDaily(report.daily, {}))
  assert.equal(summedDays.totalTokens, 120)
  const agents = view.agentBreakdown(report.daily, {})
  const agentTokens = agents.reduce((sum, row) => sum + row.totalTokens, 0)
  const agentCost = agents.reduce((sum, row) => sum + row.totalCost, 0)
  assert.equal(agentTokens, 120)
  assert.ok(Math.abs(agentCost - 1.9) < 1e-9)
  const models = view.modelBreakdown(report.daily, { agent: 'codex' })
  assert.equal(models.length, 1)
  assert.equal(models[0].totalTokens, 86)
  const sources = view.sourceStatus(report.daily)
  assert.equal(sources.find((row) => row.id === 'gemini').status, 'missing')
  assert.equal(sources.find((row) => row.id === 'codex').present, true)
  const filtered = view.filterDaily(report.daily, { agent: 'dsh' })
  assert.equal(filtered.length, 1)
  assert.equal(view.sumRows(filtered).totalTokens, 34)
})

test('refresh uses a fixed offline script and rejects concurrent runs', async (t) => {
  const root = tempRoot(t)
  const report = fixtureReport()
  fs.writeFileSync(path.join(root, 'reports', 'daily-latest.json'), JSON.stringify(report), 'utf8')
  const script = path.join(root, 'audit', 'generate-report.mjs')
  fs.writeFileSync(script, 'export {}\n', 'utf8')
  let starts = 0
  const usage = createLocalUsage({
    root,
    timeoutMs: 1000,
    spawnImpl(bin, argv, opts) {
      starts += 1
      assert.equal(argv[0], script)
      assert.equal(opts.env.CCUSAGE_TELEMETRY_DISABLED, '1')
      assert.equal(opts.env.DO_NOT_TRACK, '1')
      assert.equal(opts.env.ELECTRON_RUN_AS_NODE, '1')
      const child = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = () => {}
      setTimeout(() => child.emit('close', 0), 40)
      return child
    },
  })
  const first = usage.refresh()
  await assert.rejects(() => usage.refresh(), /正在刷新/)
  const snap = await first
  assert.equal(starts, 1)
  assert.equal(snap.status, 'ready')
})
