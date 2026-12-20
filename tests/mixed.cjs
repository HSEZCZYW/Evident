// Uses an ephemeral loopback SFTP server. Run with Python asyncssh installed.
const { _electron } = require('playwright-core')
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
fs.mkdirSync('.local', { recursive: true })
const work = fs.mkdtempSync(path.resolve('.local/mixed-'))
const root = path.join(work, 'Research')
fs.mkdirSync(root)
const local = path.join(root, 'same.py'),
  extra = path.join(work, 'new.py')
fs.writeFileSync(local, 'print("local-file")')
fs.writeFileSync(extra, 'print("standalone")')
const source = path.join(work, 'same.py')
fs.writeFileSync(source, 'print("remote-file")')
const server = spawn('python', ['tests/fixture.py'], { stdio: ['ignore', 'pipe', 'inherit'] })
const exe = process.argv[2]
;(async () => {
  let app, page
  const errors = []
  try {
    const port = Number((await once(server.stdout, 'data'))[0])
    app = await _electron.launch({
      executablePath: exe ? path.resolve(exe) : require('electron'),
      args: exe ? [] : ['.'],
      env: { ...process.env, EVIDENT_TEST_DIR: work },
    })
    page = await app.firstWindow()
    page.setDefaultTimeout(7000)
    page.on('pageerror', (err) => {
      errors.push(err.message)
      console.log('error', err.message)
    })
    await app.evaluate(({ BrowserWindow, dialog }, file) => {
      dialog.showMessageBox = async () => ({ response: 1 })
      dialog.showOpenDialog = async () => ({ filePaths: [file] })
      BrowserWindow.getAllWindows()[0].setContentSize(1280, 800)
    }, extra)
    await page.locator('.nav[title="文件与终端"]').waitFor()
    const data = await page.evaluate(
      async ({ port, source, root }) => {
        const req = window.evident.request
        const {
          project: { id },
        } = await req('state')
        localStorage.setItem('dir' + id, root)
        const { name: remote, home } = await req('workspace', {
          id,
          op: 'connect',
          host: '127.0.0.1',
          port,
          username: 'tester',
          password: 'fixture',
        })
        const file = await req('workspace', {
          id,
          op: 'transfer',
          file: source,
          dest: home,
          upload: true,
          remote,
        })
        return { id, file, remote }
      },
      { port, source, root },
    )
    await page.locator('.nav[title="文件与终端"]').click()
    await page.getByTitle('双树模式：拖拽传输文件').click()
    const tree = page.locator('.desk-tree-name').filter({ hasText: 'same.py' })
    await tree.nth(1).waitFor()
    const check = async (str) =>
      page.locator('.monaco-editor .view-lines:visible').filter({ hasText: str }).first().waitFor()
    const edit = async (str) => {
      await page.locator('.monaco-editor .view-lines:visible').first().click()
      await page.keyboard.press('Control+a')
      await page.keyboard.insertText('print("' + str + '")')
      await page.keyboard.press('Control+s')
      await page.waitForTimeout(700)
    }
    const remoteText = () =>
      page.evaluate((data) => window.evident.request('workspace', { ...data, op: 'text' }), data)
    await tree.first().click()
    await check('local-file')
    await edit('LOCAL_UPDATED')
    assert.match(fs.readFileSync(local, 'utf8'), /LOCAL_UPDATED/)
    assert.match(await remoteText(), /remote-file/)
    await tree.nth(1).click()
    await check('remote-file')
    await edit('REMOTE_UPDATED')
    assert.match(await remoteText(), /REMOTE_UPDATED/)
    assert.match(fs.readFileSync(local, 'utf8'), /LOCAL_UPDATED/)
    await page.keyboard.press('Control+o')
    await check('standalone')
    assert.equal(await page.locator('.desk-tab').count(), 3)
    await page.locator('.desk-tab[data-source="local"]').first().click()
    await check('LOCAL_UPDATED')
    await page.waitForTimeout(400)
    const term = page.locator('.evr-term .xterm-screen:visible').first()
    await term.click()
    await page.keyboard.type('CHECK_LAST_LINE')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(450)
    assert.match(await page.locator('.evr-term .xterm-rows').first().innerText(), /echo:CHECK_LAST_LINE/)
    await page.screenshot({ path: '.local/mixed.png', scale: 'css' })
    await page.locator('.evsync-ssh').click()
    await page.locator('.evsync-panel').first().waitFor()
    await page.locator('.evsync-panel .evsync-icon[title="关闭"]').first().click()
    await page.getByTitle('最大化终端', { exact: true }).click()
    await page.getByTitle('还原终端', { exact: true }).click()
    await page.getByTitle('收起终端', { exact: true }).click()
    await page.keyboard.press('Alt+F12')
    await term.waitFor()
    assert.deepEqual(errors, [])
    console.log('PASS mixed tabs, local & remote writes and Ctrl+O')
  } catch (e) {
    if (page) {
      await page.screenshot({ path: '.local/mixed.png', scale: 'css' })
      console.log((await page.locator('body').innerText()).slice(0, 600))
    }
    throw e
  } finally {
    if (app) await app.close()
    server.kill()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
