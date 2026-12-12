const assert = require('node:assert/strict')
const http = require('node:http')
const path = require('node:path')
const { test } = require('node:test')
const { launch, route, settled } = require('./helpers/motion-fixture.cjs')

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="96" height="96" fill="#297c88"/></svg>'
const tracks = [
  { id: 11, name: 'Fixture song one', ar: [{ name: 'Fixture singer' }], al: { id: 1, name: 'Fixture album', picUrl: '/cover-11.svg' }, dt: 180000 },
  { id: 12, name: 'Fixture song two', ar: [{ name: 'Fixture singer' }], al: { id: 1, name: 'Fixture album', picUrl: '/cover-12.svg' }, dt: 200000 },
]
const playlistDetail = base => ({
  code: 200,
  playlist: {
    name: 'Fixture online list',
    playCount: 1234,
    coverImgUrl: `${base}/list-cover.svg`,
    description: 'Fixture description',
    creator: { nickname: 'Fixture author' },
    tracks: tracks.map(track => ({ ...track, al: { ...track.al, picUrl: base + track.al.picUrl } })),
    trackIds: tracks.map(({ id }) => ({ id })),
  },
  privileges: tracks.map(({ id }) => ({ id, maxbr: 128000 })),
})

test('NetEase playlist details render through the eapi channel instead of the retired Linux endpoint', { timeout: 65000 }, async() => {
  const requests = []
  let base
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, base).pathname
    requests.push(pathname)
    if (pathname === '/eapi/batch') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(playlistDetail(base)))
      return
    }
    if (pathname.endsWith('.svg')) {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' })
      res.end(svg)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
  const fixture = await launch({ initializeMotion: false, rendererPath: path.resolve('dist/index.html') })
  const { page } = fixture
  try {
    page.setDefaultTimeout(10000)
    await page.evaluate(port => {
      const http = require('http')
      const original = http.request
      http.request = function(options, callback) {
        if (['interface.music.163.com', 'music.163.com'].includes(options.hostname ?? options.host)) {
          return original.call(this, { ...options, protocol: 'http:', hostname: '127.0.0.1', host: '127.0.0.1', port, agent: undefined }, callback)
        }
        return original.apply(this, arguments)
      }
    }, server.address().port)
    await route(page, '/songList/detail?source=wy&id=fixture-list')
    await settled(page)

    const rows = page.locator('#view .list-item')
    await rows.first().waitFor()
    assert.equal(await rows.count(), 2)
    assert.match(await rows.first().innerText(), /Fixture song one/)
    assert.match(await rows.nth(1).innerText(), /Fixture song two/)
    assert.equal(await page.getByText('Fixture online list', { exact: true }).isVisible(), true)
    assert.equal(await page.getByText(await page.evaluate(() => window.i18n.t('list__load_failed')), { exact: true }).count(), 0)
    assert.ok(requests.includes('/eapi/batch'))
    assert.equal(requests.some(pathname => pathname.includes('/api/linux/forward')), false)
    assert.deepEqual(fixture.errors, [])
  } finally {
    await fixture.app.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('NetEase playlist detail retries a failed eapi request and recovers', { timeout: 65000 }, async() => {
  let failures = 1
  const requests = []
  let base
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, base).pathname
    requests.push(pathname)
    if (pathname === '/eapi/batch') {
      if (failures-- > 0) {
        res.writeHead(502, { 'Content-Type': 'text/html' })
        res.end('<html>502 Bad Gateway</html>')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(playlistDetail(base)))
      return
    }
    if (pathname.endsWith('.svg')) {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' })
      res.end(svg)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
  const fixture = await launch({ initializeMotion: false, rendererPath: path.resolve('dist/index.html') })
  const { page } = fixture
  try {
    page.setDefaultTimeout(10000)
    await page.evaluate(port => {
      const http = require('http')
      const original = http.request
      http.request = function(options, callback) {
        if (['interface.music.163.com', 'music.163.com'].includes(options.hostname ?? options.host)) {
          return original.call(this, { ...options, protocol: 'http:', hostname: '127.0.0.1', host: '127.0.0.1', port, agent: undefined }, callback)
        }
        return original.apply(this, arguments)
      }
    }, server.address().port)
    await route(page, '/songList/detail?source=wy&id=retry-list')
    await settled(page)

    const rows = page.locator('#view .list-item')
    await rows.first().waitFor()
    assert.equal(await rows.count(), 2)
    assert.equal(requests.filter(pathname => pathname === '/eapi/batch').length, 2)
    assert.deepEqual(fixture.errors, [])
  } finally {
    await fixture.app.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})
