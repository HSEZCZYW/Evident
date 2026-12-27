'use strict'

const path = require('node:path')
const { app } = require('electron')
const secrets = require('./secrets.cjs')

async function run({ op, userData, provider, key }) {
  if (!path.isAbsolute(userData)) throw Error('用户目录无效')
  if (path.resolve(app.getPath('userData')) !== path.resolve(userData)) throw Error('用户目录不匹配')
  await app.whenReady()
  if (op === 'read') return secrets.readKey(userData, provider)
  if (op === 'save') return secrets.saveKey(userData, provider, key)
  if (op === 'legacy-read') return require('../studio.cjs').secret()
  if (op === 'legacy-clear') return require('../studio.cjs').clearKey()
  throw Error('无效的密钥操作')
}

function finish(payload, code) {
  process.send(payload, () => app.exit(code))
}
if (!process.send) app.exit(1)
else process.once('message', (input) =>
  run(input).then((value) => finish({ ok: true, value }, 0), () => finish({ ok: false }, 1)))
