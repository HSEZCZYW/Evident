const { _electron } = require('playwright-core')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')

fs.mkdirSync('.local', { recursive: true })
const work = fs.mkdtempSync(path.resolve('.local/mentor-'))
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
    page.setDefaultTimeout(10000)
    await page.getByRole('button', { name: '打开示例项目' }).click()
    await page.locator('button.nav[aria-label="结果分析"][aria-current="page"]').waitFor()
    await page.locator('button.nav[aria-label="科研导师"]').click()
    await page.getByRole('heading', { name: '科研导师' }).waitFor()
    assert.ok(await page.locator('.mentor-issue').count() > 0, '示例未绑定项目记录应产生提示')
    await page.getByLabel('导师模式', { exact: false }).selectOption('guide')
    await page.getByRole('button', { name: '记录决策', exact: true }).click()
    await page.locator('.mentor-entry-form').getByLabel('标题', { exact: true }).fill('合成项目 · 固定随机种子')
    await page.locator('.mentor-entry-form').getByLabel('选择、理由和待核实的证据').fill('匹配共同种子并核对数据划分。')
    await page.getByRole('button', { name: '保存记录', exact: true }).click()
    await page.getByRole('heading', { name: '合成项目 · 固定随机种子' }).waitFor()
    await page.getByRole('button', { name: '证据检查', exact: true }).click()
    await page.getByRole('button', { name: '保存复核记录' }).click()
    await page.getByRole('heading', { name: '本地证据复核' }).waitFor()
    await page.getByText('与当前检查一致', { exact: true }).waitFor()
    await page.locator('button.nav[aria-label="工作台"]').click()
    await page.locator('button.nav[aria-label="科研导师"]').click()
    assert.equal(await page.getByLabel('导师模式', { exact: false }).inputValue(), 'guide')
    await page.getByRole('button', { name: '决策与原则 · 2' }).click()
    await page.getByRole('heading', { name: '合成项目 · 固定随机种子' }).waitFor()
    await page.getByRole('button', { name: '与研究助手讨论' }).click()
    await page.getByRole('complementary', { name: '研究助手' }).waitFor()
    await page.getByPlaceholder('规划、分析，/ 技能，@ 上下文').fill('/')
    await page.getByRole('listbox', { name: '技能' }).getByText('研究证据复核', { exact: true }).waitFor()
    console.log('OK mentor', work)
  } finally {
    await app.close()
  }
})().catch((err) => {
  console.error(err)
  process.exit(1)
})
