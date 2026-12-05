const assert = require('node:assert/strict')
const path = require('node:path')
const { test } = require('node:test')
const { launch, route, settled, seedTrack, showDetail } = require('./helpers/motion-fixture.cjs')

// The playback detail paints the shared background with its own dark surface. While it
// is open, a new cover must not decide the library palette from that surface: the
// reported bug left the library page with white controls on a light background.
const options = { rendererPath: path.resolve('dist/index.html'), disableHardwareAcceleration: false, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-backgrounding-occluded-windows'] }
const background = '[data-ambient-background="shared"]'
const update = async(page, values) => {
  await page.evaluate(values => window.lxData.updateSetting(values), values)
  await page.waitForFunction(values => Object.entries(values).every(([key, value]) => window.lxData.appSetting[key] === value), values)
}
const setPlay = (page, value) => page.evaluate(value => {
  const bar = window.__motionComponents().find(component => component.setupState && 'isPlay' in component.setupState)
  if (!bar) throw new Error('no playback component exposes isPlay')
  bar.setupState.isPlay = value
}, value)
const setCover = async(page, color) => {
  await page.evaluate(color => {
    const image = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="${color}"/><circle cx="300" cy="300" r="170" fill="#3a3a3a"/></svg>`
    window.lxData.musicInfo.pic = 'data:image/svg+xml,' + encodeURIComponent(image)
  }, color)
}
// Library palette as the user sees it: the contrast mode plus the tokens that colour
// the sidebar, list text and playback controls.
const palette = page => page.evaluate(() => {
  const root = document.querySelector('#root')
  const background = document.querySelector('[data-ambient-background="shared"]')
  const style = getComputedStyle(root)
  return {
    mode: root.dataset.ambientControls ?? '',
    text: style.getPropertyValue('--color-font').trim(),
    control: style.getPropertyValue('--color-button-font').trim(),
    reading: style.getPropertyValue('--ambient-reading-surface').trim(),
    shade: getComputedStyle(background).getPropertyValue('--ambient-shade-color').trim(),
  }
})
const waitForPalette = async page => {
  await settled(page)
  await page.waitForTimeout(1200)
}

test('returning from the playback detail restores the library palette for a cover that arrived underneath it', { timeout: 240000 }, async() => {
  const fixture = await launch(options)
  const { app, page, errors } = fixture
  page.setDefaultTimeout(15000)
  try {
    await route(page, '/setting')
    await settled(page)
    await seedTrack(page)
    await update(page, { 'ui.ambientBackground': true, 'ui.ambientBackgroundQuality': 'gentle', 'ui.ambientBackgroundAutoContrast': true })
    await page.waitForTimeout(1500)

    // Reference palette for a cover while the library owns the shared background.
    const reference = new Map()
    for (const color of ['#141414', '#232323']) {
      await setCover(page, color)
      await waitForPalette(page)
      const value = await palette(page)
      assert.ok(value.mode, 'the library uses an adaptive palette: ' + color)
      reference.set(color, value)
    }

    for (const [label, playing] of [['animating', true], ['paused', false]]) {
      await setPlay(page, playing)
      if (playing) await page.waitForFunction(() => document.querySelector('[data-ambient-background]').dataset.ambientState === 'playing', null, { timeout: 10000 })
      else await page.waitForFunction(() => document.querySelector('[data-ambient-background]').dataset.ambientState === 'static', null, { timeout: 10000 })

      for (const color of ['#141414', '#232323']) {
        // Start from a bright cover so a wrong palette is unmistakable.
        await setCover(page, '#efefef')
        await waitForPalette(page)
        const before = await palette(page)
        assert.equal(before.mode, 'light', `bright cover starts on dark text (${label}, ${color})`)

        // The reported flow: press play, open the detail while the new cover is still
        // fading in, and let the dark cover settle underneath the detail.
        await setCover(page, color)
        await page.waitForTimeout(120)
        await showDetail(page, true)
        await settled(page)
        await page.waitForTimeout(1600)
        const open = await page.evaluate(() => {
          const detail = document.querySelector('[data-player-detail]')
          return { mode: detail?.dataset.ambientControls ?? '', visible: !!detail && getComputedStyle(detail).display !== 'none' }
        })
        assert.equal(open.visible, true, 'the detail page is open')
        assert.equal(open.mode, 'dark', 'the detail keeps its own light-on-dark palette')
        const duringDetail = await palette(page)
        assert.equal(duringDetail.mode, 'light', `the library palette is not recomputed from the detail backdrop (${label}, ${color})`)

        await showDetail(page, false)
        await waitForPalette(page)
        const after = await palette(page)
        const expected = reference.get(color)
        assert.equal(after.mode, expected.mode, `library contrast mode is restored (${label}, ${color})`)
        assert.equal(after.text, expected.text, `library text colour is restored (${label}, ${color})`)
        assert.equal(after.control, expected.control, `library control colour is restored (${label}, ${color})`)
        assert.equal(after.reading, expected.reading, `library reading surface is restored (${label}, ${color})`)
        assert.equal(after.shade, expected.shade, `background shading is restored (${label}, ${color})`)
      }
    }

    assert.deepEqual(errors, [])
  } finally {
    await app.close()
  }
})
