const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { Store } = require('../desktop/store.cjs')
const budget = require('../desktop/usage-budget.cjs')

const ROOT = path.resolve(__dirname, '..')
const CLI = path.join(ROOT, 'bin', 'evident.cjs')

function run(db, args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-budget-cli-out-'))
  const outFile = path.join(dir, 'stdout.txt')
  const errFile = path.join(dir, 'stderr.txt')
  const outFd = fs.openSync(outFile, 'w')
  const errFd = fs.openSync(errFile, 'w')
  let result
  try {
    // 用文件描述符重定向而非管道，兼容受限沙箱对命名管道的限制。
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

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-budget-cli-'))
  return { dir, db: path.join(dir, 'research.sqlite') }
}

function usageTables(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'usage_%' ORDER BY name").all()
      .map((row) => row.name)
  } finally {
    db.close()
  }
}

test('CLI 查询只读，不初始化真实库里的用量表', () => {
  const { db } = tempDb()
  const store = new Store(db)
  const project = store.create('只读查询项目')
  store.pref('current', project.id)
  store.close()
  assert.deepEqual(usageTables(db), [])

  for (const args of [
    ['usage', 'summary', '--json'],
    ['budget', 'show', '--json'],
    ['price', 'list', '--json'],
  ]) {
    const result = run(db, args)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.json.ok, true)
    assert.equal(result.json.readOnly, true)
  }
  assert.equal(run(db, ['usage', 'summary', '--json']).json.data.api.requests, 0)
  assert.equal(run(db, ['budget', 'show', '--json']).json.data.budgets.length, 0)
  assert.equal(run(db, ['price', 'list', '--json']).json.data.prices.length, 0)
  assert.deepEqual(usageTables(db), [], '只读查询不应创建用量表')
})

test('CLI 价格与预算增改删默认预览，显式 --apply 才写入', () => {
  const { db } = tempDb()
  let store = new Store(db)
  const project = store.create('预算项目')
  store.pref('current', project.id)
  store.close()

  const priceArgs = ['price', 'set', '--provider', 'deepseek', '--model', 'deepseek-flash',
    '--currency', 'USD', '--input-per-million', '2', '--output-per-million', '4',
    '--cache-read-per-million', '0.5', '--version', 'v1', '--json']

  let result = run(db, priceArgs)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.json.data.applied, false)
  assert.equal(result.json.readOnly, true)
  assert.equal(run(db, ['price', 'list', '--json']).json.data.prices.length, 0)
  assert.deepEqual(usageTables(db), [])

  result = run(db, [...priceArgs, '--apply'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.json.readOnly, false)
  assert.equal(result.json.data.applied, true)
  assert.equal(result.json.data.price.inputPerMillion, 2)
  assert.equal(result.json.data.price.cacheReadPerMillion, 0.5)
  assert.equal(result.json.data.created, true)

  let listed = run(db, ['price', 'list', '--provider', 'deepseek', '--json'])
  assert.equal(listed.json.data.prices.length, 1)
  assert.equal(listed.json.data.prices[0].version, 'v1')

  const updateArgs = ['price', 'set', '--provider', 'deepseek', '--model', 'deepseek-flash',
    '--input-per-million', '3', '--output-per-million', '5', '--version', 'v2', '--json']
  result = run(db, updateArgs)
  assert.equal(result.json.data.applied, false)
  assert.equal(result.json.data.previous.version, 'v1')
  assert.equal(run(db, ['price', 'list', '--json']).json.data.prices[0].version, 'v1')
  result = run(db, [...updateArgs, '--apply'])
  assert.equal(result.json.data.created, false)
  assert.equal(run(db, ['price', 'list', '--json']).json.data.prices[0].version, 'v2')

  result = run(db, ['price', 'remove', '--provider', 'deepseek', '--model', 'deepseek-flash', '--json'])
  assert.equal(result.json.data.applied, false)
  assert.equal(run(db, ['price', 'list', '--json']).json.data.prices.length, 1)
  result = run(db, ['price', 'remove', '--provider', 'deepseek', '--model', 'deepseek-flash', '--apply', '--json'])
  assert.equal(result.json.data.removed, true)
  assert.equal(run(db, ['price', 'list', '--json']).json.data.prices.length, 0)
  assert.equal(run(db, ['price', 'remove', '--provider', 'deepseek', '--model', 'deepseek-flash', '--json']).status, 1)

  const limitArgs = ['budget', 'set', '--scope', 'project', '--amount', '1.5', '--currency', 'USD',
    '--max-requests', '10', '--max-steps', '4', '--max-retries', '1', '--strict', 'false', '--json']
  result = run(db, limitArgs)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.json.data.applied, false)
  assert.equal(result.json.data.limit.scopeId, project.id)
  assert.equal(run(db, ['budget', 'show', '--json']).json.data.budgets.length, 0)

  result = run(db, [...limitArgs, '--apply'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.json.data.applied, true)
  assert.equal(result.json.data.limit.amountMicros, 1_500_000)
  assert.equal(result.json.data.limit.maxRequests, 10)
  assert.equal(result.json.data.limit.maxSteps, 4)
  assert.equal(result.json.data.limit.maxRetries, 1)
  assert.equal(result.json.data.limit.strict, false)

  const show = run(db, ['budget', 'show', '--json'])
  assert.equal(show.json.readOnly, true)
  assert.equal(show.json.data.budgets.length, 1)
  assert.equal(show.json.data.budgets[0].scopeId, project.id)
  assert.equal(show.json.data.budgets[0].amountMicros, 1_500_000)

  result = run(db, ['budget', 'remove', '--scope', 'project', '--json'])
  assert.equal(result.json.data.applied, false)
  assert.equal(run(db, ['budget', 'show', '--json']).json.data.budgets.length, 1)
  result = run(db, ['budget', 'remove', '--scope', 'project', '--apply', '--json'])
  assert.equal(result.json.data.removed, true)
  assert.equal(run(db, ['budget', 'show', '--json']).json.data.budgets.length, 0)

  result = run(db, ['budget', 'set', '--scope', 'task', '--amount', '1', '--json'])
  assert.equal(result.status, 2)
  assert.equal(result.json.ok, false)
})

test('CLI usage summary 分别汇总 API 费用、订阅、本地与 GPU，未知不写成零', () => {
  const { db } = tempDb()
  let store = new Store(db)
  const project = store.create('用量项目')
  store.pref('current', project.id)
  store.close()

  store = new Store(db)
  budget.attach(store.db)
  budget.setPrice(store.db, {
    provider: 'deepseek', model: 'deepseek-flash', inputPerMillion: 2, outputPerMillion: 4, version: 'v1',
  })
  budget.setPrice(store.db, {
    provider: 'custom', model: 'unknown-price', inputPerMillion: 1, outputPerMillion: 1, version: 'v1',
  })
  const api = budget.reserve(store.db, {
    requestId: 'assist-1', step: 0, projectId: project.id, taskId: 'task-a', stage: 'analysis',
    provider: 'deepseek', model: 'deepseek-flash', upperBoundMicros: 500,
  })
  budget.settle(store.db, api.id, {
    usage: { promptTokens: 60, completionTokens: 40, totalTokens: 100, estimated: false },
    reportedModel: 'deepseek-flash',
  })
  const local = budget.reserve(store.db, {
    requestId: 'local-1', step: 0, projectId: project.id, stage: 'assistant',
    provider: 'mock', model: 'mock-research', upperBoundMicros: 0,
  })
  budget.settle(store.db, local.id, { usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, estimated: false } })
  const subscription = budget.reserve(store.db, {
    requestId: 'sub-1', step: 0, projectId: project.id, stage: 'review',
    provider: 'codex', model: 'gpt', upperBoundMicros: 0,
  })
  budget.settle(store.db, subscription.id, { usage: { promptTokens: 20, completionTokens: 5, totalTokens: 25, estimated: false } })
  const unknown = budget.reserve(store.db, {
    requestId: 'api-unknown', step: 0, projectId: project.id, stage: 'plot',
    provider: 'custom', model: 'missing-price', upperBoundMicros: 100,
  })
  budget.settle(store.db, unknown.id, { status: 'failed', errorCode: 'http_429' })
  budget.recordResource(store.db, {
    projectId: project.id, kind: 'gpu', device: 'cuda:0', seconds: 120, cost: 0.5,
  })
  store.close()

  const result = run(db, ['usage', 'summary', '--json'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.json.ok, true)
  assert.equal(result.json.readOnly, true)
  const data = result.json.data
  assert.equal(data.api.requests, 2)
  assert.equal(data.api.totalTokens, 100)
  assert.equal(data.api.knownCostMicros, 280)
  assert.equal(data.api.unknownCostRequests, 1)
  assert.equal(data.api.unknownUsageRequests, 1)
  assert.equal(data.api.knownCost, 0.00028)
  assert.equal(data.local.requests, 1)
  assert.equal(data.local.totalTokens, 15)
  assert.equal(data.subscription.requests, 1)
  assert.equal(data.subscription.totalTokens, 25)
  // 订阅只记录 token 用量，未知订阅额度不能写成本地/零费用。
  assert.equal(data.subscription.knownCostMicros, null)
  assert.equal(data.subscription.knownCost, null)
  assert.equal(data.subscription.costMicros, null)
  assert.equal(data.subscription.costStatus, 'subscription')
  assert.equal(data.gpu.count, 1)
  assert.equal(data.gpu.seconds, 120)
  assert.equal(data.gpu.costMicros, 500000)
  assert.equal(data.byStage.analysis.api.costMicros, 280)
  assert.equal(data.summary.api.knownCostMicros, 280)

  const task = run(db, ['usage', 'summary', '--task', 'task-a', '--json'])
  assert.equal(task.json.data.api.requests, 1)
  assert.equal(task.json.data.api.totalTokens, 100)

  const text = run(db, ['usage', 'summary'])
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /API/)
  assert.match(text.stdout, /未知费用 1 笔/)
  assert.match(text.stdout, /GPU/)
  assert.equal(usageTables(db).includes('usage_records'), true)
})
