'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { DatabaseSync } = require('node:sqlite')
const { Store } = require('../desktop/store.cjs')
const budget = require('../desktop/usage-budget.cjs')

const ROOT = path.resolve(__dirname, '..')
const CLI = path.join(ROOT, 'bin', 'evident.cjs')

function run(db, args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-room-status-out-'))
  const outFile = path.join(dir, 'stdout.txt')
  const errFile = path.join(dir, 'stderr.txt')
  const outFd = fs.openSync(outFile, 'w')
  const errFd = fs.openSync(errFile, 'w')
  let result
  try {
    result = spawnSync(process.execPath, [CLI, ...args, '--db', db], {
      cwd: ROOT,
      stdio: ['ignore', outFd, errFd],
      timeout: 25000,
    })
  } finally {
    fs.closeSync(outFd)
    fs.closeSync(errFd)
  }
  const stdout = fs.readFileSync(outFile, 'utf8')
  const stderr = fs.readFileSync(errFile, 'utf8')
  fs.rmSync(dir, { recursive: true, force: true })
  result.stdout = stdout
  result.stderr = stderr
  let json = null
  try { json = JSON.parse(stdout) } catch {}
  return { ...result, json }
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function snapshot(dbPath) {
  return Object.fromEntries(
    [dbPath, dbPath + '-wal'].filter((file) => fs.existsSync(file)).map((file) => [file, sha256(file)]),
  )
}

function usageTableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'usage_%' ORDER BY name").all()
    .map((row) => row.name)
}

function fixture(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-room-status-'))
  const dbPath = path.join(dir, 'research.sqlite')
  const store = new Store(dbPath)
  t.after(() => {
    try { store.close() } catch {}
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  return { dir, dbPath, store, project: store.create(name), journal: () => {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      return db.prepare('PRAGMA journal_mode').get().journal_mode
    } finally {
      db.close()
    }
  } }
}

test('room status empty database is read-only, creates no usage tables and leaves DB/WAL bytes unchanged', (t) => {
  const { dbPath, store, project, journal } = fixture(t, '空库项目')
  store.pref('current', project.id)
  assert.deepEqual(usageTableNames(store.db), [])
  assert.equal(journal(), 'wal')
  const before = snapshot(dbPath)
  assert.ok(before[dbPath + '-wal'], '应存在真实 WAL 文件')

  const result = run(dbPath, ['room', 'status', '--json'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.json.ok, true)
  assert.equal(result.json.readOnly, true)
  assert.equal(result.json.command, 'room status')
  const data = result.json.data.budget
  assert.equal(data.configured, false)
  assert.equal(data.hasLimits, false)
  assert.equal(data.hasUsage, false)
  assert.equal(data.zeroLimit, false)
  assert.equal(data.exhausted, false)
  assert.deepEqual(data.limits, [])
  assert.equal(data.summary.api.requests, 0)
  assert.equal(data.summary.subscription.requests, 0)
  assert.equal(data.summary.api.knownCostMicros, 0)
  assert.equal(data.remainingMicros, null)
  assert.deepEqual(data.warnings, [])
  assert.match(data.label, /未配置预算限额/)
  assert.match(data.label, /API 已用 0/)
  assert.match(data.label, /预算占用 0/)
  assert.match(data.label, /在途预留 0/)
  assert.match(data.label, /订阅用量 0 次 \/ 0 tokens/)
  assert.doesNotMatch(data.label, /未接入统一预算模块|占位/)
  assert.deepEqual(usageTableNames(store.db), [], '只读查询不得创建用量表')
  assert.deepEqual(snapshot(dbPath), before, '只读查询不得改变数据库或 WAL 字节')
  assert.equal(journal(), 'wal', 'WAL 模式保持不变')

  const text = run(dbPath, ['room', 'status'])
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /预算：未配置预算限额/)
  assert.doesNotMatch(text.stdout, /未接入统一预算模块|占位/)
})

test('room status reports project/global limits, used, reserved, overage warnings and unknown subscription accurately', (t) => {
  const { dbPath, store, project, journal } = fixture(t, '项目一')
  const other = store.create('项目二')
  store.pref('current', project.id)
  const db = store.db
  budget.attach(db)
  budget.setPrice(db, {
    provider: 'custom', model: 'm', currency: 'USD', inputPerMillion: 1, outputPerMillion: 1, version: 'v1',
  })
  budget.setLimits(db, { scope: 'project', scopeId: project.id, amountMicros: 400, strict: true })
  budget.setLimits(db, { scope: 'project', scopeId: '', amountMicros: 5_000_000, strict: true })
  budget.setLimits(db, { scope: 'project', scopeId: other.id, amountMicros: 9_000_000, strict: true })

  const live = budget.reserve(db, {
    projectId: project.id, requestId: 'live', step: 0, provider: 'custom', model: 'm', upperBoundMicros: 200,
  })
  assert.equal(live.status, 'reserved')
  const over = budget.reserve(db, {
    projectId: project.id, requestId: 'over', step: 0, provider: 'custom', model: 'm', upperBoundMicros: 100,
  })
  const settled = budget.settle(db, over.id, {
    usage: { promptTokens: 200, completionTokens: 100, totalTokens: 300, estimated: false },
  })
  assert.equal(settled.costMicros, 300)
  assert.equal(settled.overageMicros, 200)
  const sub = budget.reserve(db, {
    projectId: project.id, requestId: 'sub', step: 0, provider: 'codex', model: 'gpt', upperBoundMicros: 0,
  })
  budget.settle(db, sub.id, {
    usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30, estimated: false },
  })
  const foreign = budget.reserve(db, {
    projectId: other.id, requestId: 'foreign', step: 0, provider: 'custom', model: 'm', upperBoundMicros: 1000,
  })
  budget.settle(db, foreign.id, {
    usage: { promptTokens: 200, completionTokens: 100, totalTokens: 300, estimated: false },
  })

  const before = snapshot(dbPath)
  assert.ok(before[dbPath + '-wal'], '应存在真实 WAL 文件')
  assert.equal(journal(), 'wal')
  const result = run(dbPath, ['room', 'status', '--json'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.json.readOnly, true)
  const data = result.json.data.budget
  assert.equal(data.configured, true)
  assert.equal(data.hasLimits, true)
  assert.equal(data.hasUsage, true)
  assert.equal(data.zeroLimit, false)
  assert.equal(data.exhausted, true)

  // 只包含当前项目限额与全局限额，不泄漏其他项目；全局限额计入当前项目用量。
  assert.equal(data.limits.length, 2)
  assert.deepEqual(data.limits.map((row) => row.scopeId).sort(), ['', project.id].sort())
  assert.equal(data.limits.some((row) => row.scopeId === other.id), false)
  const own = data.limits.find((row) => row.scopeId === project.id)
  assert.equal(own.amountMicros, 400)
  assert.equal(own.usedMicros, 500)
  assert.equal(own.spentMicros, 300)
  assert.equal(own.pendingMicros, 200)
  assert.equal(own.remainingMicros, -100)
  assert.equal(own.overspentMicros, 100)
  assert.equal(own.inFlight, 1)
  const global = data.limits.find((row) => row.scopeId === '')
  assert.equal(global.usedMicros, 500)
  assert.equal(global.remainingMicros, 4_999_500)

  assert.equal(data.usedMicros, 500)
  assert.equal(data.pendingMicros, 200)
  assert.equal(data.remainingMicros, -100)
  assert.equal(data.overspentMicros, 100)
  assert.equal(data.overageMicros, 200)
  assert.equal(data.heldMicros, 500)
  assert.equal(data.reservedMicros, 200)
  assert.equal(data.reservedRequests, 1)
  assert.equal(data.summary.api.requests, 2, '仅统计当前项目 API 记录')
  assert.equal(data.summary.api.knownCostMicros, 300)
  assert.equal(data.summary.api.overageMicros, 200)
  assert.equal(data.summary.api.reservedRequests, 1)
  assert.equal(data.summary.api.unknownCostRequests, 0)
  assert.equal(data.summary.heldMicros, 500)
  assert.equal(data.summary.subscription.requests, 1)
  assert.equal(data.summary.subscription.totalTokens, 30)
  assert.equal(data.summary.subscription.costMicros, null)
  assert.equal(data.summary.subscription.knownCost, null)
  assert.equal(data.summary.subscription.costStatus, 'subscription')
  assert.equal(data.subscription.requests, 1)
  assert.equal(data.subscription.totalTokens, 30)
  assert.ok(data.warnings.some((item) => /超过预留/.test(item)))
  assert.ok(data.warnings.some((item) => /已超出预算/.test(item)))

  assert.match(data.label, /上限 0\.0004 USD/)
  assert.match(data.label, /已用尽/)
  assert.match(data.label, /API 已用 0\.0003 USD/)
  assert.match(data.label, /预算占用 0\.0005 USD/)
  assert.match(data.label, /在途预留 0\.0002 USD（1 笔）/)
  assert.match(data.label, /订阅用量 1 次 \/ 30 tokens/)
  assert.match(data.label, /不折算余额/)
  assert.match(data.label, /告警：.*超过预留/)
  assert.doesNotMatch(JSON.stringify(result.json), new RegExp(other.id), '不得输出其他项目预算/用量')

  const text = run(dbPath, ['room', 'status'])
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /预算：.*API 已用 0\.0003 USD/)
  assert.match(text.stdout, /超过预留/)
  assert.match(text.stdout, /订阅用量 1 次 \/ 30 tokens/)
  assert.doesNotMatch(text.stdout, /未配置预算限额|未接入统一预算模块/)
  assert.deepEqual(usageTableNames(store.db), ['usage_limits', 'usage_prices', 'usage_records', 'usage_resources'])
  assert.deepEqual(snapshot(dbPath), before, 'room status 不得改变数据库或 WAL 字节')
  assert.equal(journal(), 'wal', 'WAL 模式保持不变')
})

test('room status distinguishes zero limit from unconfigured limit', (t) => {
  const { dbPath, store, project } = fixture(t, '零预算项目')
  store.pref('current', project.id)
  budget.attach(store.db)
  budget.setLimits(store.db, { scope: 'project', scopeId: project.id, amountMicros: 0, strict: true })

  const result = run(dbPath, ['room', 'status', '--json'])
  assert.equal(result.status, 0, result.stderr)
  const data = result.json.data.budget
  assert.equal(data.configured, true)
  assert.equal(data.hasLimits, true)
  assert.equal(data.zeroLimit, true)
  assert.equal(data.exhausted, true)
  assert.equal(data.limits.length, 1)
  assert.equal(data.limits[0].amountMicros, 0)
  assert.equal(data.limits[0].remainingMicros, 0)
  assert.equal(data.remainingMicros, 0)
  assert.equal(data.usedMicros, 0)
  assert.match(data.label, /上限 0 USD/)
  assert.match(data.label, /剩余 0 USD/)
  assert.match(data.label, /已用尽/)
  assert.doesNotMatch(data.label, /未配置预算限额/)
})
