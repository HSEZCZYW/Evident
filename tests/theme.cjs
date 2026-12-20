const { _electron } = require('playwright-core')
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
fs.mkdirSync('.local', { recursive: true })
const dir = fs.mkdtempSync(path.resolve('.local/theme-'))
const exe = process.argv[2]
;(async () => {
  const app = await _electron.launch({
    executablePath: exe ? path.resolve(exe) : require('electron'),
    args: exe ? [] : ['.'],
    env: { ...process.env, EVIDENT_TEST_DIR: dir },
  })
  try {
    const page = await app.firstWindow()
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(6000)
    const resize = (w, h) =>
      app.evaluate(
        ({ BrowserWindow }, [x, y]) => BrowserWindow.getAllWindows()[0].setContentSize(x, y),
        [w, h],
      )
    const snap = (name) => page.screenshot({ path: '.local/theme-' + name + '.png', scale: 'css' })
    const nav = page.locator('aside button.nav')
    await nav.first().waitFor()
    await resize(1260, 790)
    await page.waitForTimeout(500)
    await snap('home')
    await page.keyboard.press('Control+k')
    await page.locator('dialog').waitFor()
    await snap('search')
    await page.keyboard.press('Escape')
    for (const size of [
      [1000, 690],
      [1440, 890],
    ]) {
      await resize(...size)
      for (let i = 0; i < 10; i++) {
        await nav.nth(i).click()
        if (i === 4) await page.locator('.ide-frame').waitFor()
        else await page.locator('.research-view .inner:visible').waitFor()
        await page.waitForTimeout(180)
        const audit = await page.evaluate(() => {
          const el = document.querySelector('.research-view')
          const light = [
            ...document.querySelectorAll(
              '.inner :is(input,textarea,button,section,.box,th,select),.top,.project-pane,aside,.research-view',
            ),
          ].filter(
            (n) =>
              n.clientWidth &&
              getComputedStyle(n).backgroundColor.match(/^rgb\(2[0-5]\d, 2[0-5]\d, 2[0-5]\d/),
          )
          return [
            el.scrollWidth - el.clientWidth,
            light.length,
            document.querySelector('aside .active').title,
          ]
        })
        if (audit[0] > 1 || audit[1]) errors.push(size[0] + ' ' + audit.join(' '))
        await snap(size[0] + '-' + i)
      }
    }
    await nav.nth(10).click()
    await page.locator('dialog').waitFor()
    await snap('settings')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Alt+1')
    await page.locator('.project-pane').waitFor({ state: 'hidden' })
    console.log('theme checks', errors)
    assert.deepEqual(errors, [])
  } finally {
    await app.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
