const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { redact, parseOutput, ask } = require('../desktop/dsh-chat.cjs')

test('研究助手上下文会去掉密钥形态字符串', () => {
  assert.equal(redact('token sk-abcdefghijklmnopqrstuvwxyz and Bearer abc.def'), 'token [redacted] and [redacted]')
})

test('解析旧输出只保留会话和回答', () => {
  const parsed = parseOutput(
    [
      '{"session":"session-abc","mode":"read-only"}',
      '{"session":"session-abc","answer":"均差为 -0.10","answer_truncated":false,"runner_completed":true,"reason":"completed"}',
    ].join('\n'),
  )
  assert.equal(parsed.session, 'session-abc')
  assert.equal(parsed.answer, '均差为 -0.10')
})

test('研究助手只靠已配置的模型接口回答，不依赖本机 DSH', async () => {
  const result = await ask({
    message: '请确认模拟回复',
    context: '数据集：Demo',
    settings: { provider: 'mock', stream: false },
  })
  assert.match(result.answer, /模拟模型已收到：/)
  assert.equal(result.answer.includes('DSH'), false)
})

test('助手实现不再查找本机 DSH 脚本', () => {
  const source = fs.readFileSync(require.resolve('../desktop/dsh-chat.cjs'), 'utf8')
  assert.equal(source.includes('dsh.py'), false)
  assert.equal(source.includes('CODEX_HOME'), false)
  assert.equal(source.includes('.codex'), false)
})
