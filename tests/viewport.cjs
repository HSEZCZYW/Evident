const { _electron } = require('playwright-core')
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
fs.mkdirSync('.local', { recursive: true })
const work = fs.mkdtempSync(path.resolve('.local/view-'))
const packaged = process.argv[2]
;(async () => {
  const app = await _electron.launch({
    executablePath: packaged ? path.resolve(packaged) : require('electron'),
    args: packaged ? [] : ['.'],
    env: { ...process.env, EVIDENT_TEST_DIR: work },
  })
  try {
    const page = await app.firstWindow()
    page.on('pageerror', (e) => console.error(String(e)))
    page.setDefaultTimeout(9000)
    const resize = async (w, h) => {
      await app.evaluate(
        ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size),
        [w, h],
      )
      await page.waitForTimeout(600)
    }
    await resize(1100, 730)
    await page.locator('.nav[title="文件与终端"]').click()
    const screen = page.locator('.evr-term .xterm-screen:visible').first()
    await screen.waitFor()
    await page.waitForTimeout(1400)
    await screen.click()
    await page.keyboard.type('1..150 | % { "LINE_$_" }')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(1000)
    const stats = async () =>
      page.evaluate(() => {
        const rect = (s) => document.querySelector(s)?.getBoundingClientRect()
        const r = rect('.xterm-screen'),
          b = rect('.evr-panebody')
        const rows = [...document.querySelectorAll('.xterm-rows>div')]
          .map((el) => el.textContent.trim())
          .filter(Boolean)
        return {
          screen: [r.height, r.bottom],
          host: [b.height, b.bottom],
          win: innerHeight,
          first: rows[0],
          last: rows.slice(-2),
          ok: r.bottom <= b.bottom + 0.5 && b.bottom <= innerHeight + 0.5,
        }
      })
    console.log('init', await stats())
    await screen.hover()
    await page.mouse.wheel(0, -520)
    await page.waitForTimeout(500)
    const up = await stats()
    console.log('up', up.first)
    await page.mouse.wheel(0, 5200)
    await page.waitForTimeout(500)
    const bottom = await stats()
    console.log('down', bottom)
    await resize(1290, 847)
    const final = await stats()
    console.log('resize', final)
    await page.screenshot({ path: '.local/viewport.png', scale: 'css' })
    if (process.env.TEST_BASELINE) return
    assert.ok(!up.last.includes('LINE_150') && bottom.last.includes('LINE_150') && bottom.ok && final.ok)
    await screen.hover()
    await page.mouse.wheel(0, -900)
    const jump = page.getByTitle('滚动到底部 (Ctrl+End)').first()
    await jump.click()
    await page.waitForTimeout(300)
    assert.ok((await stats()).last.includes('LINE_150'))
    console.log('PASS last line')
  } finally {
    await app.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
