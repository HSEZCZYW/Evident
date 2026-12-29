'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { _electron } = require('playwright-core')
const { Store } = require('../desktop/store.cjs')
const { createRoom } = require('../desktop/model-room.cjs')
const secrets = require('../desktop/agent/secrets.cjs')

async function run() {
  const providedWork = process.env.EVIDENT_TEST_DIR
  const work = providedWork
    ? path.resolve(providedWork)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'evident-room-desktop-'))
  fs.mkdirSync(work, { recursive: true })
  const childTmp = path.join(work, 'tmp')
  fs.mkdirSync(childTmp, { recursive: true })
  const calls = []
  const token = 'synthetic-room-credential'
  const server = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    calls.push({ authorized: req.headers.authorization === 'Bearer ' + token, body })
    const content = calls.length === 1 ? 'START ' + 'x'.repeat(5100) + ' END' : '接收完成'
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 123 } }))
  })
  let app
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const store = new Store(path.join(work, 'research.sqlite'))
    const id = store.list()[0].id
    const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1'
    let target
    try {
      const room = createRoom({ db: store.db, userData: work, providers: { status: () => ({}) } })
      const state = await room.handle({ op: 'saveConnection', id, name: 'Local fixture',
        baseUrl, model: 'demo', key: token })
      target = state.connections[0].id
      assert.ok(!fs.readFileSync(path.join(work, 'agent-keys', target + '.bin')).includes(token))
    } finally {
      store.close()
    }
    const packaged = process.env.EVIDENT_TEST_EXE
    app = await _electron.launch({
      executablePath: packaged || require('electron'), args: packaged ? [] : ['.'],
      env: {
        ...process.env,
        EVIDENT_TEST_DIR: work,
        EVIDENT_DB: process.env.EVIDENT_DB || path.join(work, 'research.sqlite'),
        TMP: childTmp,
        TEMP: childTmp,
        EVIDENT_HEADLESS: process.env.EVIDENT_HEADLESS || '1',
      }, timeout: 25000,
    })
    const page = await app.firstWindow()
    page.setDefaultTimeout(12000)
    // This acceptance driver targets the retained legacy ModelRoom UI.
    await page.addInitScript(() => { try { localStorage.setItem('evidentChatRoom', 'legacy') } catch {} })
    await page.reload()
    await page.locator('.project-tree [data-page="model-room"]').click()
    const panel = page.locator('section.model-room')
    const select = panel.getByLabel('发送给', { exact: true })
    await select.selectOption(target)
    const send = async text => {
      assert.equal(await select.inputValue(), target)
      await panel.getByLabel('任务内容').fill(text)
      await panel.getByRole('button', { name: '发送', exact: true }).click()
    }
    await send('first-task-only')
    const first = panel.locator('article').first()
    await first.getByText(/合计 123/).waitFor()
    await first.getByRole('button', { name: '确认验收', exact: true }).click()
    await first.getByRole('button', { name: '撤销验收' }).click()
    await first.getByRole('button', { name: '确认验收', exact: true }).waitFor()
    await first.getByRole('button', { name: '引用', exact: true }).click()
    await send('continue')
    const last = panel.locator('article').nth(1)
    await last.getByText('接收完成', { exact: true }).waitFor()
    await last.getByRole('button', { name: '核对后确认验收' }).waitFor()
    assert.equal(calls.length, 2)
    assert.ok(calls.every(call => call.authorized))
    assert.match(calls[1].body, /START.*截断.*END/s)
    assert.doesNotMatch(calls[1].body, /first-task-only/)
    // Write through desktop safeStorage and read back using the CLI.
    const keyId = await page.evaluate(async ({ id, baseUrl }) => {
      const result = await window.evident.request('modelRoom', { id, op: 'saveConnection',
        baseUrl, model: 'demo', name: 'Desktop fixture', key: 'synthetic-desktop-key' })
      return result.connections.find(c => c.name === 'Desktop fixture').id
    }, { id, baseUrl })
    await app.close()
    app = null
    assert.equal(await secrets.readKey(work, keyId), 'synthetic-desktop-key')
    console.log('OK room desktop, CLI key interop, usage, manual acceptance, truncated reference')
  } finally {
    if (app) await app.close()
    server.closeAllConnections()
    server.close()
    if (!providedWork) fs.rmSync(work, { recursive: true, force: true, maxRetries: 4 })
  }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
