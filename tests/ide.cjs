const { _electron } = require('playwright-core')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
fs.mkdirSync('.local', { recursive: true })
const work = fs.mkdtempSync(path.resolve('.local/ide-test-'))
const folder = path.join(work, '科研项目')
fs.mkdirSync(folder)
const file = path.join(folder, 'hello.py')
fs.writeFileSync(file, 'print("hello")\n')
fs.writeFileSync(path.join(folder, 'study.csv'), 'x,y\n1,2\n')
const packaged = process.argv.includes('--packaged')
;(async () => {
  const app = await _electron.launch({
    executablePath: packaged ? path.resolve(process.env.EVIDENT_BUILD || 'release/win-unpacked/Evident.exe') : require('electron'),
    args: packaged ? [] : ['.'],
    env: { ...process.env, EVIDENT_TEST_DIR: work },
  })
  const page = await app.firstWindow()
  const errors = []
  page.on('pageerror', (err) => {
    errors.push(err.message)
    console.log('ERROR', err.stack?.slice(0, 400))
  })
  page.on('console', (m) => {
    if (['error', 'warning'].includes(m.type())) console.log(m.type(), m.text().slice(0, 150))
  })
  page.setDefaultTimeout(7000)
  const snap = async () => page.screenshot({ path: '.local/ide-test.png' })
  try {
    await app.evaluate(({ BrowserWindow, dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ filePaths: [folder] })
      BrowserWindow.getAllWindows()[0].setContentSize(1210, 800)
    }, folder)
    await page.locator('.nav[title="文件与终端"]').click()
    await page.getByTitle('打开本地项目', { exact: true }).click()
    await page.getByText('hello.py', { exact: true }).first().click()
    await page.locator('.monaco-editor .view-lines').first().waitFor()
    await page.waitForTimeout(950)
    await snap()
    console.log(
      'loaded',
      await page
        .locator('.ide-frame')
        .innerText()
        .then((t) => t.slice(-400)),
    )
    await page.locator('.monaco-editor .view-lines').first().click()
    await page.keyboard.press('Control+a')
    await page.keyboard.insertText('from pathlib import Path\nPath("success.txt").write_text("ok-test")\nprint("ok-test")')
    await page.keyboard.press('Control+s')
    await page.waitForTimeout(800)
    assert.match(fs.readFileSync(file, 'utf8'), /ok-test/)
    console.log('saved')
    await page.locator('.ide-frame .xterm-screen:visible').first().click()
    await page.keyboard.type('echo EVIDENT_TERMINAL_42')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(900)
    assert.ok((await page.locator('.ide-frame').innerText()).includes('EVIDENT_TERMINAL_42'))
    await page.getByTitle('运行当前 Python 文件（Shift+F10，运行前自动保存）').click()
    const result=path.join(folder,'success.txt')
    for(let i=0; i<50&&!fs.existsSync(result); i++) await page.waitForTimeout(500)
    console.log('python', (await page.locator('body').innerText()).slice(-340))
    assert.equal(fs.readFileSync(result,'utf8'),'ok-test')
    await page.waitForTimeout(600)
    await snap()
    assert.deepEqual(errors, [])
  } catch (e) {
    await snap()
    throw e
  } finally {
    await app.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
