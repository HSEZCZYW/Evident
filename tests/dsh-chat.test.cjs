const test = require('node:test')
const assert = require('node:assert/strict')
const { redact, parseOutput, workerPath } = require('../desktop/dsh-chat.cjs')

test('研究助手上下文会去掉密钥形态字符串', () => {
  assert.equal(redact('token sk-abcdefghijklmnopqrstuvwxyz and Bearer abc.def'), 'token [redacted] and [redacted]')
})

test('解析 DSH 输出只保留会话和回答', () => {
  const parsed = parseOutput(
    [
      '{"session":"session-abc","mode":"read-only"}',
      '{"session":"session-abc","answer":"均差为 -0.10","answer_truncated":false,"runner_completed":true,"reason":"completed"}',
    ].join('\n'),
  )
  assert.equal(parsed.session, 'session-abc')
  assert.equal(parsed.answer, '均差为 -0.10')
})

test('DSH 脚本路径落在用户技能目录', () => {
  assert.match(workerPath().replace(/\\/g, '/'), /skills\/dsh-collab\/scripts\/dsh\.py$/)
})
