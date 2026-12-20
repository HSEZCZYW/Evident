const { _electron } = require('playwright-core')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const work = fs.mkdtempSync(path.resolve('.local/feature-'))
const packaged = process.argv.includes('--packaged')
async function verify() {
  const app = await _electron.launch({
    executablePath: packaged ? path.resolve('release/win-unpacked/Evident.exe') : require('electron'),
    args: packaged ? [] : ['.'],
    env: { ...process.env, EVIDENT_TEST_DIR: work },
  })
  const page = await app.firstWindow()
  const errors = []
  page.on('pageerror', (e) => {
    errors.push(e.message)
    console.log(e.message)
  })
  page.setDefaultTimeout(8000)
  const text = (t) => page.getByText(t, { exact: true }).first()
  const click = (t) => text(t).click()
  const nav = (t) => page.locator('aside').getByText(t, { exact: true }).click()
  const snap = async (name) => page.screenshot({ path: '.local/' + name + '.png', scale: 'css' })
  try {
    await app.evaluate(({ dialog }, dir) => {
      dialog.showSaveDialog = async (_, opts) => ({ filePath: dir + '/' + opts.defaultPath })
      dialog.showOpenDialog = async () => ({ filePaths: [dir] })
    }, work)
    await nav('三线表速绘')
    await page.locator('.paperTable').waitFor()
    await snap('table')
    await click('导出 PNG')
    await page.waitForFunction(() => !document.querySelector('.toast'))
    await new Promise((resolve, reject) => {
      const end = Date.now() + 10000
      function check() {
        if (fs.existsSync(path.join(work, 'table.png'))) resolve()
        else if (Date.now() > end) reject(Error('PNG missing'))
        else setTimeout(check, 100)
      }
      check()
    })
    await nav('研究计划')
    await click('研究日志')
    await click('新建日志')
    await page.locator('textarea:visible').fill('# Lab journal\n\n- [x] Test')
    await click('保存日志')
    await text('Lab journal').waitFor()
    await nav('实验任务')
    await click('添加任务')
    await click('选择')
    await page.locator('dialog input').last().fill('testlab')
    await page.locator('dialog textarea').fill('## Study\n- [x] Fit models')
    await click('创建任务')
    await text('Study').waitFor()
    const csv = 'epoch,score,method,f2\n1,0.4,A,1\n2,0.6,A,2\n3,0.8,A,3\n1,0.3,B,2\n2,0.5,B,7\n3,0.7,B,8'
    fs.writeFileSync(path.join(work, 'testlab', 'results', 'data.csv'), csv)
    await page.getByTitle('重新读取').click()
    await click('分析 0')
    await click('添加 GPT 分析')
    await page.locator('textarea:visible').fill('## GPT Report')
    await click('保存到实验目录')
    await click('分析 1')
    await snap('tasks')
    await click('数据 1')
    await page.locator('.taskdetail .projectline').first().click()
    await click('送到绘图平台')
    await click('绘制图形')
    await page.locator('img.preview').waitFor({ timeout: 40000 })
    await snap('plot')
    assert.ok(
      await page
        .locator('.choices')
        .first()
        .evaluate((el) => el.clientHeight > 20),
    )
    for (const format of ['PDF', 'SVG', 'PNG']) {
      await click(format)
      await page.waitForFunction(() => !document.querySelector('fieldset').disabled, null, {
        timeout: 45000,
      })
      assert.ok(fs.statSync(path.join(work, 'figure.' + format.toLowerCase())).size > 300)
    }
    for (const kind of ['bar', 'robust', 'tsne']) {
      await page.locator('fieldset select').first().selectOption(kind)
      await click('绘制图形')
      await page.waitForFunction(() => !document.querySelector('fieldset').disabled, null, {
        timeout: 45000,
      })
      if (await page.locator('.error').count()) throw Error(await page.locator('.error').innerText())
      await snap(kind)
    }
    await nav('文件与终端')
    await page.getByTitle('双栏文件传输', { exact: true }).click()
    await click('选择目录')
    await text('testlab').waitFor()
    await snap('ssh')
    if (process.argv.includes('--zotero')) {
      await nav('文献库')
      await click('同步 Zotero')
      await text('PDF').waitFor({ timeout: 60000 })
      const opened = app.waitForEvent('window')
      await click('PDF')
      const pdf = await opened
      await pdf.waitForLoadState('domcontentloaded')
      assert.match(pdf.url(), /\.pdf$/i)
      await pdf.close()
      console.log('Zotero PDF passed')
    }
    assert.deepEqual(errors, [])
    console.log('studio OK', work)
  } catch (e) {
    if (!process.argv.includes('--zotero')) {
      console.log((await page.locator('body').innerText()).slice(-500))
      await snap('failed')
    }
    throw e
  } finally {
    await app.close()
  }
}
verify().catch((e) => {
  console.log(e.message)
  process.exitCode = 1
})
