'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Store } = require('../desktop/store.cjs')
const {
  createRoom, readRoom, RESULT_LIMIT, REFERENCE_LIMIT,
} = require('../desktop/model-room.cjs')
const { parseOutput } = require('../desktop/dsh-chat.cjs')
const { dshResult } = require('../desktop/room-providers.cjs')
const { main } = require('../bin/evident.cjs')
const { foldReplyText, REPLY_FOLD_THRESHOLD } = require('../src/reply-view.mjs')

async function invoke(argv) {
  const chunks = []
  const original = process.stdout.write
  process.stdout.write = (chunk, ...rest) => {
    if (typeof chunk !== 'string') return original.call(process.stdout, chunk, ...rest)
    chunks.push(chunk)
    return true
  }
  let code
  try {
    code = await main(argv)
  } finally {
    process.stdout.write = original
  }
  const text = chunks.join('')
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { code, text, json }
}

test('long replies stay complete end-to-end, are redacted, honest on limits and compatible with old rows', async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-long-reply-'))
  const dbPath = path.join(work, 'research.sqlite')
  const codexHome = path.join(work, 'codex-home')
  fs.mkdirSync(path.join(codexHome, 'skills', 'dsh-collab', 'scripts'), { recursive: true })
  fs.writeFileSync(path.join(codexHome, 'skills', 'dsh-collab', 'scripts', 'dsh.py'), '')
  const previous = {
    CODEX_HOME: process.env.CODEX_HOME,
    EVIDENT_TEST_DIR: process.env.EVIDENT_TEST_DIR,
    EVIDENT_DB: process.env.EVIDENT_DB,
  }
  process.env.CODEX_HOME = codexHome
  process.env.EVIDENT_TEST_DIR = work
  process.env.EVIDENT_DB = dbPath
  let store
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    try { store?.close() } catch {}
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 })
  })

  const tail = '尾标：长回复完整性校验-甲乙丙'
  const secretValues = [
    'sk-livelongsecret1234567890',
    'Bearer topsecret.token.abc',
    'token=my-secret-token-999',
    'password=hunter2-secret',
    'api_key: raw-key-777',
  ]
  const longReply = [
    '长回复开头。',
    '正文内容。'.repeat(5000),
    ...secretValues,
    tail,
  ].join('\n')
  assert.ok(longReply.length > 16000 && longReply.length < RESULT_LIMIT)

  const overlimitData = '头部标记|' + '超'.repeat(RESULT_LIMIT + 1234) + '|尾标：超限完整性-甲乙丙'
  const dshRow = {
    runner_completed: true,
    exit_code: 0,
    reason: 'completed',
    answer: 'D'.repeat(2400),
    answer_truncated: true,
    answer_limit: 2400,
    tool_errors: 0,
  }
  const dshParsed = parseOutput(JSON.stringify(dshRow))
  assert.equal(dshParsed.truncated, true)
  assert.equal(dshParsed.truncation.reason, 'dsh_answer_truncated')
  assert.equal(dshParsed.truncation.retainedLength, 2400)
  const dshProviderResult = dshResult({ code: 0, stdout: JSON.stringify(dshRow) })
  assert.equal(dshProviderResult.truncated, true)
  assert.equal(dshProviderResult.truncation.reason, 'dsh_answer_truncated')

  store = new Store(dbPath)
  const project = store.create('Long Reply')
  store.pref('current', project.id)
  const room = createRoom({
    db: store.db,
    userData: work,
    notify: () => {},
    providers: {
      status: () => ({ dsh: true, codex: true, grok: true, 'codex-design': true }),
      async dispatch(job) {
        if (job.text === 'long-reply') return { text: longReply }
        if (job.text === 'overlimit') return { text: overlimitData }
        if (job.text === 'dsh-truncated') {
          return { text: dshProviderResult.text, truncated: true, truncation: dshProviderResult.truncation }
        }
        if (job.text === 'complete-reference') {
          return { text: '引用完整正文|' + 'q'.repeat(500) + '|尾标：引用完整-甲乙丙' }
        }
        if (job.text === 'long-reference-source') {
          return { text: 'REF-HEAD|' + 'm'.repeat(REFERENCE_LIMIT + 2000) + '|REF-TAIL' }
        }
        return { text: '模拟回复 ' + job.target }
      },
      async review() { return { verdict: 'pass', text: '复核通过' } },
    },
  })

  async function settled(id) {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const state = await room.handle({ id: project.id, op: 'state' })
      if (!state.busyTargets.length) return state
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.fail('room did not settle')
  }

  // 1) Long reply round-trip: full tail survives, secrets are redacted, receipt id matches stored id.
  const longSend = await room.handle({ id: project.id, op: 'send', target: 'dsh', text: 'long-reply', reviewMode: 'off' })
  let state = await settled(project.id)
  const longJob = state.jobs.find((job) => job.id === longSend.jobId)
  assert.equal(longJob.id, longSend.jobId)
  assert.equal(longJob.result.truncated, false)
  assert.ok(longJob.result.text.endsWith(tail))
  assert.equal(longJob.result.text.includes('长回复开头。'), true)
  for (const secret of secretValues) assert.equal(longJob.result.text.includes(secret), false)
  assert.match(longJob.result.text, /\[redacted\]/)
  assert.equal(longJob.acceptance.reasons.some((reason) => /截断|证据不完整/.test(reason)), false)
  assert.equal(longJob.verification.gaps.some((gap) => gap.code === 'truncated'), false)

  const storedLong = readRoom(store.db, project.id).jobs.find((job) => job.id === longSend.jobId)
  assert.equal(storedLong.result.text, longJob.result.text)
  const rawLongRow = store.db.prepare('SELECT id,data FROM model_room_jobs WHERE id=?').get(longSend.jobId)
  assert.equal(rawLongRow.id, longSend.jobId)
  assert.equal(JSON.parse(rawLongRow.data).id, longSend.jobId)
  assert.ok(rawLongRow.data.endsWith('"}]') || rawLongRow.data.includes(tail))
  for (const secret of secretValues) assert.equal(rawLongRow.data.includes(secret), false)

  // 2) Complete reference is not marked incomplete; genuinely clipped reference is marked incomplete.
  const completeRefSend = await room.handle({ id: project.id, op: 'send', target: 'dsh', text: 'complete-reference', reviewMode: 'off' })
  await settled(project.id)
  const quoteComplete = await room.handle({
    id: project.id, op: 'send', target: 'grok', text: 'quote-complete',
    referenceId: completeRefSend.jobId, referencePart: 'result', reviewMode: 'off',
  })
  await settled(project.id)
  state = await room.handle({ id: project.id, op: 'state' })
  const completeQuoted = state.jobs.find((job) => job.id === quoteComplete.jobId)
  assert.equal(completeQuoted.referenceInfo.sourceIncomplete, false)
  assert.equal(completeQuoted.referenceInfo.truncated, false)
  assert.ok(completeQuoted.reference.includes('尾标：引用完整-甲乙丙'))
  assert.equal(completeQuoted.acceptance.reasons.some((reason) => /引用来源不完整|证据不完整|截断/.test(reason)), false)

  const longRefSend = await room.handle({ id: project.id, op: 'send', target: 'dsh', text: 'long-reference-source', reviewMode: 'off' })
  await settled(project.id)
  const quoteIncomplete = await room.handle({
    id: project.id, op: 'send', target: 'grok', text: 'quote-incomplete',
    referenceId: longRefSend.jobId, referencePart: 'result', reviewMode: 'off',
  })
  await settled(project.id)
  state = await room.handle({ id: project.id, op: 'state' })
  const incompleteQuoted = state.jobs.find((job) => job.id === quoteIncomplete.jobId)
  assert.equal(incompleteQuoted.referenceInfo.truncated, true)
  assert.equal(incompleteQuoted.referenceInfo.sourceIncomplete, true)
  assert.ok(incompleteQuoted.reference.length <= REFERENCE_LIMIT)
  assert.ok(incompleteQuoted.reference.endsWith('|REF-TAIL'))
  assert.ok(incompleteQuoted.acceptance.reasons.some((reason) => /引用来源不完整/.test(reason)))
  assert.match(incompleteQuoted.reference, /已保留 \d+ 字，省略 \d+ 字/)

  // 3) Folding/expanding UI is only a view concern and never changes truncation flags.
  const snapshotBeforeFold = JSON.stringify(longJob.result)
  const collapsed = foldReplyText(longJob.result.text, false)
  assert.equal(collapsed.folded, true)
  assert.equal(collapsed.foldable, true)
  assert.equal(collapsed.fullLength, longJob.result.text.length)
  assert.equal(collapsed.text.length, REPLY_FOLD_THRESHOLD)
  assert.equal('truncated' in collapsed, false)
  const expanded = foldReplyText(longJob.result.text, true)
  assert.equal(expanded.folded, false)
  assert.equal(expanded.text, longJob.result.text)
  assert.equal(longJob.result.truncated, false)
  assert.equal(JSON.stringify(longJob.result), snapshotBeforeFold)

  // 4) Over-limit replies are explicitly clipped with retained/omitted counts and marked incomplete.
  const overSend = await room.handle({ id: project.id, op: 'send', target: 'dsh', text: 'overlimit', reviewMode: 'off' })
  await settled(project.id)
  state = await room.handle({ id: project.id, op: 'state' })
  const overJob = state.jobs.find((job) => job.id === overSend.jobId)
  assert.equal(overJob.result.truncated, true)
  assert.equal(overJob.result.truncation.reason, 'result_limit')
  assert.equal(overJob.result.truncation.limit, RESULT_LIMIT)
  assert.equal(overJob.result.truncation.originalLength, overlimitData.length)
  assert.equal(
    overJob.result.truncation.retainedLength + overJob.result.truncation.omittedLength,
    overlimitData.length,
  )
  assert.ok(overJob.result.truncation.omittedLength > 0)
  assert.ok(overJob.result.text.length <= RESULT_LIMIT)
  assert.ok(overJob.result.text.startsWith('头部标记|'))
  assert.ok(overJob.result.text.endsWith('|尾标：超限完整性-甲乙丙'))
  assert.match(overJob.result.text, /已保留 \d+ 字，省略 \d+ 字/)
  assert.ok(overJob.result.text.includes(`省略 ${overJob.result.truncation.omittedLength} 字`))
  assert.ok(overJob.acceptance.reasons.some((reason) => /回复已截断，证据不完整/.test(reason) && /已保留/.test(reason) && /省略/.test(reason)))
  assert.ok(overJob.verification.gaps.some((gap) => gap.code === 'truncated' && /省略/.test(gap.message)))

  // 5) DSH self-reported truncation stays honestly marked.
  const dshSend = await room.handle({ id: project.id, op: 'send', target: 'dsh', text: 'dsh-truncated', reviewMode: 'off' })
  await settled(project.id)
  state = await room.handle({ id: project.id, op: 'state' })
  const dshJob = state.jobs.find((job) => job.id === dshSend.jobId)
  assert.equal(dshJob.result.truncated, true)
  assert.equal(dshJob.result.truncation.reason, 'dsh_answer_truncated')
  assert.match(dshJob.result.text, /DSH 上游自报/)
  assert.match(dshJob.result.text, /证据不完整/)
  assert.ok(dshJob.acceptance.reasons.some((reason) => /回复已截断，证据不完整/.test(reason)))

  // 6) Old records without full text stay untouched, remain readable, and report missing text honestly.
  const oldMissing = {
    id: 'old-missing-body',
    project: project.id,
    target: 'dsh',
    label: 'DeepSeek · DSH',
    text: '旧任务',
    status: 'completed',
    created: '2025-01-01T00:00:00.000Z',
    acceptance: { accepted: false },
  }
  const oldText = {
    id: 'old-with-body',
    project: project.id,
    target: 'dsh',
    label: 'DeepSeek · DSH',
    text: '旧任务二',
    status: 'completed',
    created: '2025-01-02T00:00:00.000Z',
    result: { text: '旧记录正文（只读）', truncated: false, toolErrors: 0 },
    acceptance: { accepted: false },
  }
  const insert = store.db.prepare('INSERT INTO model_room_jobs VALUES (?,?,?,?)')
  insert.run(oldMissing.id, project.id, 'completed', JSON.stringify(oldMissing))
  insert.run(oldText.id, project.id, 'completed', JSON.stringify(oldText))
  const rawOldBefore = store.db.prepare('SELECT id,data FROM model_room_jobs WHERE id IN (?,?) ORDER BY id')
    .all(oldMissing.id, oldText.id)

  state = await room.handle({ id: project.id, op: 'state' })
  const missingView = state.jobs.find((job) => job.id === oldMissing.id)
  assert.equal(missingView.result, undefined)
  assert.ok(missingView.acceptance.reasons.includes('缺少模型回复或结果，需核对'))
  assert.ok(missingView.verification.gaps.some((gap) => gap.code === 'missing_result'))
  const textView = state.jobs.find((job) => job.id === oldText.id)
  assert.equal(textView.result.text, '旧记录正文（只读）')
  assert.equal(textView.result.truncated, false)
  assert.equal('truncation' in textView.result, false)
  assert.equal(textView.acceptance.reasons.some((reason) => /截断|证据不完整/.test(reason)), false)

  // Read via read-only CLI (room show / history show) before closing the writable store.
  const cliRoomShow = await invoke(['room', 'show', '--db', dbPath, '--id', longSend.jobId, '--json'])
  assert.equal(cliRoomShow.code, 0)
  assert.equal(cliRoomShow.json.data.job.id, longSend.jobId)
  assert.ok(cliRoomShow.json.data.job.result.text.endsWith(tail))
  for (const secret of secretValues) assert.equal(cliRoomShow.text.includes(secret), false)
  assert.equal(cliRoomShow.json.data.job.result.truncated, false)

  const cliHistory = await invoke([
    'history', 'show', '--db', dbPath, '--source', 'room', '--project', project.id, '--id', longSend.jobId, '--json',
  ])
  assert.equal(cliHistory.code, 0)
  assert.equal(cliHistory.json.data.job.id, longSend.jobId)
  assert.ok(cliHistory.json.data.job.result.text.endsWith(tail))
  for (const secret of secretValues) assert.equal(cliHistory.text.includes(secret), false)

  const cliOver = await invoke(['room', 'show', '--db', dbPath, '--id', overSend.jobId, '--json'])
  assert.equal(cliOver.code, 0)
  assert.equal(cliOver.json.data.job.result.truncated, true)
  assert.match(cliOver.text, /已保留 \d+ 字，省略 \d+ 字/)

  const cliMissing = await invoke(['room', 'show', '--db', dbPath, '--id', oldMissing.id, '--json'])
  assert.equal(cliMissing.code, 0)
  assert.equal(cliMissing.json.data.job.result, undefined)
  assert.ok(cliMissing.json.data.job.verification.gaps.some((gap) => gap.code === 'missing_result'))
  const cliMissingHistory = await invoke([
    'history', 'show', '--db', dbPath, '--source', 'room', '--project', project.id, '--id', oldMissing.id, '--json',
  ])
  assert.equal(cliMissingHistory.code, 0)
  assert.equal(cliMissingHistory.json.data.job.result, undefined)

  const rawOldAfter = store.db.prepare('SELECT id,data FROM model_room_jobs WHERE id IN (?,?) ORDER BY id')
    .all(oldMissing.id, oldText.id)
  assert.deepEqual(rawOldAfter, rawOldBefore)
  room.dispose()
  store.close()
  store = null
})
