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
    await page.getByRole('button', { name: '研究助手' }).click()
    await page.getByLabel('研究助手').waitFor()
    await page.getByText('通过本机 DSH 调用 DeepSeek').waitFor()
    await page.getByPlaceholder('例如：这两个方法的配对差异说明什么？').fill('只检查界面，不发送')
    await page.getByTitle('关闭研究助手').click()
    await page.getByLabel('研究助手').waitFor({ state: 'hidden' })
    console.log('OK assistant-side', work)
  } finally {
    await app.close()
  }
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
