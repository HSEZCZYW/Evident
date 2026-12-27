'use strict'

const path = require('node:path')
const workspace = require('../desktop/workspace.cjs')

function sshDetails(store, remote, opts) {
  const parts = /^([^@\s]+)@([^\s]+):(\d+)$/.exec(remote)
  if (!parts || Number(parts[3]) < 1 || Number(parts[3]) > 65535)
    throw Error('SSH 连接应为 用户@主机:端口')
  const [, username, host, port] = parts
  const known = store.pref('host:' + JSON.stringify([host, Number(port)]))
  const fingerprint = opts.fingerprint?.replace(/=+$/, '') || known
  if (known && fingerprint !== known) throw Error('提供的指纹与桌面已信任的主机指纹不一致')
  const identity = opts.identity ? path.resolve(opts.identity) : undefined
  return { remote, username, host, port, fingerprint, identity }
}

async function openSsh(store, id, details, signal) {
  const { remote, username, host, port, fingerprint, identity } = details
  if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint || '')) throw Error('请提供已核验的 SSH SHA256 主机指纹')
  const password = identity ? undefined : process.env.EVIDENT_SSH_PASSWORD
  const passphrase = identity ? process.env.EVIDENT_SSH_PASSPHRASE : undefined
  if (!identity && !password) throw Error('请使用 --identity，或设置 EVIDENT_SSH_PASSWORD')
  await workspace.connect({ id, host, port, username, identity, password, passphrase },
    store, null, () => {}, { sftpOnly: true, fingerprint, signal })
  const session = workspace.sessions.get(id)
  if (!session || session.name !== remote) {
    workspace.stop(id)
    throw Error('SSH 连接标识不一致')
  }
  return session
}

module.exports = { sshDetails, openSsh }
