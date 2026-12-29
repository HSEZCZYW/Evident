'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { parseOutput } = require('../desktop/dsh-chat.cjs')
const { dshResult, createProviders } = require('../desktop/room-providers.cjs')
const { createRoom, REFERENCE_LIMIT } = require('../desktop/model-room.cjs')

test('DSH new protocol original length wins and old script fields stay compatible', () => {
  const newProtocol = parseOutput(JSON.stringify({
    runner_completed: true,
    answer: '新'.repeat(120),
    answer_truncated: true,
    answer_limit: 200000,
    answer_original_length: 345,
  }))
  assert.equal(newProtocol.truncated, true)
  assert.equal(newProtocol.truncation.reason, 'dsh_answer_truncated')
  assert.equal(newProtocol.truncation.limit, 200000)
  assert.equal(newProtocol.truncation.originalLength, 345)
  assert.equal(newProtocol.truncation.retainedLength, 120)
  assert.equal(newProtocol.truncation.omittedLength, 225)

  const complete = parseOutput(JSON.stringify({
    runner_completed: true,
    answer: '完整长回复',
    answer_truncated: false,
    answer_limit: 200000,
    answer_original_length: 100000,
  }))
  assert.equal(complete.truncated, false)
  assert.equal('truncation' in complete, false)

  const legacyFields = parseOutput(JSON.stringify({
    runner_completed: true,
    answer: '旧'.repeat(100),
    answer_truncated: true,
    answer_limit: 2400,
    answer_length: 2600,
    answer_omitted: 300,
  }))
  assert.equal(legacyFields.truncation.limit, 2400)
  assert.equal(legacyFields.truncation.originalLength, 2600)
  assert.equal(legacyFields.truncation.omittedLength, 300)

  const legacyWithoutOmitted = parseOutput(JSON.stringify({
    runner_completed: true,
    answer: '旧'.repeat(100),
    answer_truncated: true,
    answer_length: 2600,
  }))
  assert.equal(legacyWithoutOmitted.truncation.limit, 2400)
  assert.equal(legacyWithoutOmitted.truncation.originalLength, 2600)
  assert.equal(legacyWithoutOmitted.truncation.omittedLength, 2500)

  const legacyMinimal = parseOutput(JSON.stringify({
    runner_completed: true,
    answer: '短',
    answer_truncated: true,
  }))
  assert.equal(legacyMinimal.truncation.limit, 2400)
  assert.equal(legacyMinimal.truncation.originalLength, null)
  assert.equal(legacyMinimal.truncation.omittedLength, null)

  const providerResult = dshResult({
    code: 0,
    stdout: JSON.stringify({
      runner_completed: true,
      exit_code: 0,
      reason: 'completed',
      answer: '位'.repeat(150),
      answer_truncated: true,
      answer_limit: 200000,
      answer_original_length: 200000,
      tool_errors: 0,
    }),
  })
  assert.equal(providerResult.truncated, true)
  assert.equal(providerResult.truncation.originalLength, 200000)
  assert.equal(providerResult.truncation.omittedLength, 199850)
})

test('DSH child gets long-reply env and carries 200k Chinese chars through stdout', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-dsh-adapter-'))
  const codexHome = path.join(root, 'codex-home')
  const scripts = path.join(codexHome, 'skills', 'dsh-collab', 'scripts')
  fs.mkdirSync(scripts, { recursive: true })
  fs.writeFileSync(path.join(scripts, 'dsh.py'), '')
  const previous = {
    CODEX_HOME: process.env.CODEX_HOME,
    EVIDENT_DSH_LONG_REPLY: process.env.EVIDENT_DSH_LONG_REPLY,
  }
  process.env.CODEX_HOME = codexHome
  process.env.EVIDENT_DSH_LONG_REPLY = 'parent-value'
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })

  const answer = '中'.repeat(200000)
  let seen = null
  const providers = createProviders({
    userData: root,
    async runDsh(file, args, options) {
      seen = { file, args, options }
      const row = {
        runner_completed: true,
        exit_code: 0,
        reason: 'completed',
        answer,
        answer_truncated: false,
        answer_limit: 200000,
        answer_original_length: answer.length,
        tool_errors: 0,
      }
      return { code: 0, stdout: JSON.stringify(row) + '\n', stderr: '' }
    },
  })
  const result = await providers.dispatch(
    { target: 'dsh', text: '离线长回复适配测试', write: false },
    { signal: new AbortController().signal },
  )
  assert.ok(seen)
  assert.equal(seen.file.toLowerCase().includes('python'), true)
  assert.ok(seen.args.some((arg) => arg.endsWith('dsh.py')))
  assert.equal(seen.options.env.EVIDENT_DSH_LONG_REPLY, '1')
  assert.ok(seen.options.maxOutput >= 200000 * 6)
  assert.equal(seen.options.input.trim(), '离线长回复适配测试')
  assert.equal(result.text.length, 200000)
  assert.equal(result.text, answer)
  assert.equal(result.truncated, false)
  assert.equal('truncation' in result, false)
  assert.equal(process.env.EVIDENT_DSH_LONG_REPLY, 'parent-value')
})

test('non-DSH child environments do not receive the DSH long-reply flag', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-dsh-env-'))
  const grokFile = path.join(root, process.platform === 'win32' ? 'grok.exe' : 'grok')
  fs.writeFileSync(grokFile, '')
  const previous = process.env.EVIDENT_DSH_LONG_REPLY
  process.env.EVIDENT_DSH_LONG_REPLY = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.EVIDENT_DSH_LONG_REPLY
    else process.env.EVIDENT_DSH_LONG_REPLY = previous
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  let seenEnv = null
  const providers = createProviders({
    userData: root,
    runGrok: async (_bin, _args, options) => {
      seenEnv = options.env
      return {
        code: 0,
        stdout: JSON.stringify({ text: 'grok ok', sessionId: 'session-g' }),
        stderr: '',
      }
    },
  })
  const result = await providers.dispatch(
    { target: 'grok', text: 'env check', write: false },
    { signal: new AbortController().signal, grokPath: grokFile },
  )
  assert.equal(result.text, 'grok ok')
  assert.ok(seenEnv)
  assert.equal('EVIDENT_DSH_LONG_REPLY' in seenEnv, false)
})

test('lossy reference warning still fires without raising the reference safety limit', async (t) => {
  assert.equal(REFERENCE_LIMIT, 4000)
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE prefs(key TEXT PRIMARY KEY, value TEXT)')
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'evident-ref-warning-'))
  const longText = '头' + '中'.repeat(199998) + '尾'
  const room = createRoom({
    db,
    userData,
    notify: () => {},
    providers: {
      status: () => ({ dsh: true, codex: true, grok: true, 'codex-design': true }),
      async dispatch(job) {
        if (job.text === 'long-complete') return { text: longText }
        return { text: '短回复完整' }
      },
      async review() { return { verdict: 'pass', text: '复核通过' } },
    },
  })
  t.after(() => {
    room.dispose()
    try { db.close() } catch {}
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 3 })
  })

  const source = await room.handle({ id: 'P1', op: 'send', target: 'dsh', text: 'long-complete', reviewMode: 'off' })
  const sourceJob = await room.wait('P1', source.jobId)
  assert.equal(sourceJob.status, 'completed')
  assert.equal(sourceJob.result.truncated, false)
  assert.equal(sourceJob.result.text.length, 200000)

  const quoted = await room.handle({
    id: 'P1', op: 'send', target: 'grok', text: 'quote-long', referenceId: sourceJob.id,
    referencePart: 'result', reviewMode: 'off',
  })
  const quotedJob = await room.wait('P1', quoted.jobId)
  assert.equal(quotedJob.referenceInfo.sourceTruncated, false)
  assert.equal(quotedJob.referenceInfo.truncated, true)
  assert.equal(quotedJob.referenceInfo.sourceIncomplete, true)
  assert.ok(quotedJob.reference.length <= REFERENCE_LIMIT)
  assert.ok(quotedJob.acceptance.reasons.includes('引用来源不完整，需核对'))

  const short = await room.handle({ id: 'P1', op: 'send', target: 'dsh', text: 'short', reviewMode: 'off' })
  const shortJob = await room.wait('P1', short.jobId)
  const shortQuoted = await room.handle({
    id: 'P1', op: 'send', target: 'grok', text: 'quote-short', referenceId: shortJob.id,
    referencePart: 'result', reviewMode: 'off',
  })
  const shortQuotedJob = await room.wait('P1', shortQuoted.jobId)
  assert.equal(shortQuotedJob.referenceInfo.truncated, false)
  assert.equal(shortQuotedJob.referenceInfo.sourceIncomplete, false)
  assert.equal(shortQuotedJob.acceptance.reasons.includes('引用来源不完整，需核对'), false)
})
