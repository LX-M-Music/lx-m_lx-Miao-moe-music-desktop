const assert = require('node:assert/strict')
const { test } = require('node:test')
const loadSearchSdk = require('./helpers/load-search-sdk.cjs')

const track = id => ({ id, name: 'Song ' + id, ar: [{ name: 'Singer' }], al: { id: 9, name: 'Album', picUrl: 'https://cover.test/' + id }, dt: 180000 })
const privilege = id => ({ id, maxbr: 128000 })
const detailBody = (ids = [1, 2]) => ({
  code: 200,
  playlist: {
    name: 'Fixture playlist',
    playCount: 12,
    coverImgUrl: 'https://cover.test/list',
    description: 'Fixture description',
    creator: { nickname: 'Author' },
    tracks: ids.map(track),
    trackIds: ids.map(id => ({ id })),
  },
  privileges: ids.map(privilege),
})

test('NetEase playlist details use the eapi channel instead of the retired Linux forwarding endpoint', async() => {
  const f = loadSearchSdk(() => ({ statusCode: 200, body: detailBody() }))
  const sdk = f.load('musicSdk/wy/songList.js').default

  const result = await sdk.getListDetail('3778678', 1)

  assert.deepEqual(f.calls.map(call => call.url), ['/api/v3/playlist/detail'])
  assert.equal(f.calls[0].data.id, '3778678')
  assert.equal(f.calls[0].data.n, 100000)
  assert.equal(f.calls.some(call => call.url.includes('linux/forward')), false)
  assert.deepEqual(Array.from(result.list, song => song.songmid), [1, 2])
  assert.equal(result.page, 1)
  assert.equal(result.limit, 1000)
  assert.equal(result.total, 2)
  assert.equal(result.source, 'wy')
  assert.equal(result.info.play_count, '12')
  assert.equal(result.info.name, 'Fixture playlist')
  assert.equal(result.info.img, 'https://cover.test/list')
  assert.equal(result.info.desc, 'Fixture description')
  assert.equal(result.info.author, 'Author')
})

test('NetEase playlist details send the client cookie to the eapi channel', async() => {
  const f = loadSearchSdk(() => ({ statusCode: 200, body: detailBody() }))
  const sdk = f.load('musicSdk/wy/songList.js').default

  await sdk.getListDetail('1###account-token', 1)

  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].url, '/api/v3/playlist/detail')
  assert.equal(f.calls[0].data.id, '1')
  assert.equal(f.calls[0].headers.Cookie, 'MUSIC_U=account-token')
})

test('NetEase playlist permission errors surface as permission failures instead of empty lists', async() => {
  const f = loadSearchSdk(() => ({ statusCode: 200, body: { code: 301 } }))
  const sdk = f.load('musicSdk/wy/songList.js').default

  await assert.rejects(sdk.getListDetail('private-list', 1), error => error.source === 'wy' && error.kind === 'permission')
  assert.equal(f.calls.length, 1)
})

test('NetEase playlist pages fall back to song details when privileges are missing', async() => {
  const body = detailBody([1, 2, 3])
  body.privileges = [privilege(1)]
  const f = loadSearchSdk(({ url }) => {
    if (url === '/api/v3/playlist/detail') return { statusCode: 200, body }
    assert.equal(url, 'https://music.163.com/weapi/v3/song/detail')
    return { statusCode: 200, body: { code: 200, songs: [1, 2, 3].map(track), privileges: [1, 2, 3].map(privilege) } }
  })
  const sdk = f.load('musicSdk/wy/songList.js').default

  const result = await sdk.getListDetail('partial-privileges', 1)

  assert.equal(f.calls.length, 2)
  assert.deepEqual(Array.from(result.list, song => song.songmid), [1, 2, 3])
})
