const { _electron } = require('playwright-core')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
fs.mkdirSync('.local', { recursive: true })
const work = fs.mkdtempSync(path.resolve('.local/test-'))
const packaged = process.argv.includes('--packaged')
;(async () => {
  const app = await _electron.launch({
    executablePath: packaged ? path.resolve('release/win-unpacked/Evident.exe') : require('electron'),
    args: packaged ? [] : ['.'],
    env: { ...process.env, EVIDENT_TEST_DIR: work },
    timeout: 18000,
  })
  try {
    app.process().stderr.on('data', (s) => console.log(String(s).slice(-500)))
    const page = await app.firstWindow({ timeout: 15000 })
    page.setDefaultTimeout(5500)
    const errors = []
    page.on('pageerror', (e) => {
      errors.push(e.message)
      console.log(e.message)
    })
    const by = (t) => page.getByText(t, { exact: true }).first()
    const click = (t) => by(t).click()
    const snap = async (name) => page.screenshot({ path: '.local/' + name + '.png' })
    await by('新建项目').waitFor()
    await page.waitForTimeout(350)
    await snap('home')
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1050, 720))
    await page.waitForTimeout(200)
    await snap('compact')
    await click('新建项目')
    await page.locator('dialog input').fill('自动化验收')
    await click('创建项目')
    await by('自动化验收').waitFor()
    await page.locator('button.nav[aria-label="研究计划"]').click()
    await click('添加计划')
    await page.locator('dialog input').first().fill('对比模型')
    await click('保存')
    await by('对比模型').waitFor()
    await click('文献库')
    await click('添加文献')
    await page.locator('dialog input').first().fill('Test paper')
    await click('保存')
    await by('Test paper').waitFor()
    fs.writeFileSync(
      path.join(work, 'lib.bib'),
      '@inproceedings{demo, title={Imported Paper}, author={Li}, year={2026}}',
    )
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ filePaths: [dir + '/lib.bib'] })
    }, work)
    await click('导入 BibTeX')
    await by('Imported Paper').waitFor()
    fs.writeFileSync(
      path.join(work, 'runs.csv'),
      'dataset,method,seed,ACC,NMI\nCora,A,1,0.76,0.56\nCora,A,2,0.72,0.63\nCora,B,1,0.70,0.4',
    )
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ filePaths: [dir + '/runs.csv'] })
      dialog.showSaveDialog = async () => ({ filePath: dir + '/backup.evident' })
    }, work)
    await click('结果分析')
    await click('导入结果')
    await page.locator('dialog .drop').click()
    await click('确认导入')
    await click('0.740 ± 0.028')
    await click('Seed 1')
    await by('实验记录').waitFor()
    await snap('trace')
    await page.keyboard.press('Escape')
    await click('插入论文')
    await by('已核对').waitFor()
    const editor = page.locator('.editor textarea')
    await editor.fill('M 的均值为 0.74。\n' + (await editor.inputValue()))
    await by('关联原句').click()
    await page.locator('dialog textarea').fill('M 的均值为 0.74。')
    await click('确认关联')
    await by('已关联').waitFor()
    await click('实验中心')
    await page.locator('tr.click').last().click()
    await click('从统计中排除')
    await click('论文工作室')
    await by('需要复核').waitFor()
    await click('使用最新结果更新')
    await by('已核对').waitFor()
    await by('来源已变动').waitFor()
    await click('项目设置')
    await click('导出项目备份')
    await page.waitForTimeout(150)
    assert.ok(fs.existsSync(path.join(work, 'backup.evident')))
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ filePaths: [dir + '/backup.evident'] })
    }, work)
    await click('从备份恢复为新项目')
    await by('自动化验收 · 恢复').waitFor()
    await page.reload()
    await by('自动化验收 · 恢复').waitFor()
    await click('论文工作室')
    await by('已核对').waitFor()
    await click('实验中心')
    fs.writeFileSync(
      path.join(work, 'train.py'),
      'import json,sys\nprint(json.dumps({"ACC": float(sys.argv[-1])}))',
    )
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ filePaths: [dir + '/train.py'] })
      dialog.showMessageBox = async () => ({ response: 1 })
    }, work)
    await click('启动实验')
    await click('选择 Python 脚本')
    await page.getByPlaceholder('如 Baseline').fill('Training')
    await page.getByPlaceholder('如 Cora').fill('Local')
    await page.locator('dialog textarea').fill('{"lr":[0.1,0.2]}')
    await click('加入队列')
    await page.getByText('已完成', { exact: true }).nth(5).waitFor({ timeout: 18000 })
    await click('实验记录')
    assert.equal(await page.locator('tr.click').count(), 9)
    await click('工作台')
    await page.locator('.projectline').filter({ hasText: '合成数据' }).click()
    await by('指标对比').waitFor()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1390, 910))
    await page.waitForTimeout(250)
    await snap('results')
    await click('问研究助手')
    await page.getByText('本地检查').first().waitFor()
    await page.keyboard.press('Escape')
    assert.equal(
      await page.evaluate(() => document.querySelector('.top').getBoundingClientRect().top),
      0,
    )
    if (process.argv.includes('--network')) {
      const found = await page.evaluate(() =>
        window.evident.request('search', { query: 'Attention is all you need' }),
      )
      assert.ok(found.length > 0)
      console.log('Crossref', found.length)
    }
    assert.deepEqual(errors, [])
    console.log('OK', work)
  } catch (e) {
    const p = app.windows()[0]
    if (p) {
      console.log((await p.locator('body').innerText()).slice(-900))
      await p.screenshot({ path: '.local/error.png' })
    }
    throw e
  } finally {
    await app.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
