const { _electron } = require('playwright-core')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
fs.mkdirSync('.local', { recursive: true })
const work = fs.mkdtempSync(path.resolve('.local/assistant-'))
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
    await page.locator('.side-rail button[aria-label="研究助手"]').click()
    const panel = page.getByRole('complementary', { name: '研究助手' })
    await panel.waitFor()
    await page.getByText('本地检查').waitFor()
    await page.getByPlaceholder('规划、分析，/ 技能，@ 上下文').fill('只检查界面，不发送')
    await page.getByTitle('关闭研究助手').click()
    await panel.waitFor({ state: 'hidden' })
    console.log('OK assistant-side', work)
  } finally {
    await app.close()
  }
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
