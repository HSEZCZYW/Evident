const { _electron } = require('playwright-core')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
fs.mkdirSync('.local', { recursive: true })
const work = fs.mkdtempSync(path.resolve('.local/sidechat-'))
const packaged = process.argv.includes('--packaged')
;(async () => {
  const app = await _electron.launch({
    executablePath: packaged ? path.resolve('release/win-unpacked/Evident.exe') : require('electron'),
    args: packaged ? [] : ['.'],
    env: { ...process.env, EVIDENT_TEST_DIR: work, EVIDENT_HEADLESS: '1' },
    timeout: 20000,
  })
  try {
    const page = await app.firstWindow({ timeout: 15000 })
    page.setDefaultTimeout(8000)
    await page.getByText('新建项目').first().waitFor()
    await page.keyboard.press('Control+L')
    const panel = page.getByLabel('研究助手')
    await panel.waitFor()
    await page.getByPlaceholder('Enter 发送，Shift+Enter 换行').fill('页面切换后应保留这段输入')
    await page.locator('button.nav[aria-label="实验任务"]').click()
    await panel.waitFor()
    assert.equal(await page.getByPlaceholder('Enter 发送，Shift+Enter 换行').inputValue(), '页面切换后应保留这段输入')
    await page.locator('button.nav[aria-label="文件与终端"]').click()
    await panel.waitFor()
    const box = await panel.boundingBox()
    assert.ok(box && box.width >= 320, 'SideChat 默认宽度应可用')
    await page.getByTitle('模型设置').click()
    await page.locator('select[name="provider"]').selectOption('mock')
    await page.getByRole('button', { name: '保存设置', exact: true }).click()
    await page.getByPlaceholder('Enter 发送，Shift+Enter 换行').fill('请确认模拟回复')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await page.getByText('模拟模型已收到：请确认模拟回复').waitFor({ timeout: 10000 })
    await page.getByTitle('关闭研究助手').click()
    await panel.waitFor({ state: 'hidden' })
    await page.keyboard.press('Control+L')
    await panel.waitFor()
    await page.getByText('模拟模型已收到：请确认模拟回复').waitFor()
    console.log('OK sidechat', work)
  } finally {
    await app.close()
  }
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
