import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import ts from 'typescript'
import * as vue from 'vue'

function load(file, mocks = {}) {
  const source = readFileSync(new URL(`../src/renderer/utils/${file}`, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const exports = {}
  compileFunction(outputText, ['require', 'exports'])(id => mocks[id] ?? {}, exports)
  return exports
}
const cover = load('musicSdk/mg/coverUrl.js')
const mg = load('musicSdk/mg/musicInfo.js', {
  './coverUrl': cover, '../requestCache': { createRequestCache: () => {} },
  '../../index': { formatPlayTime: String, sizeFormate: String }, '../utils': { formatSingerName: String },
})
const kwQuality = load('musicSdk/kw/qualityMap.js')
const kw = load('musicSdk/kw/songList.js', {
  '../../index': { formatPlayTime: String, decodeName: String }, './util': { formatSinger: String }, './qualityMap': kwQuality,
}).default
const { getCoverThumbnail } = load('coverThumbnail.ts')

test('Migu playlist paths, alternate sizes and existing favorites resolve to HTTPS', async() => {
  const path = '/data/oss/resource/00/24/z9/fz'
  const url = `https://d.musicapp.migu.cn${path}`
  const songs = mg.filterMusicInfoListV5([{ songId: 1, img3: path }, { songId: 2, img3: ' ', img2: '//example.com/2' }, { songId: 3 }])
  assert.deepEqual(songs.map(song => song.img), [url, 'https://example.com/2', null])
  assert.equal(mg.filterMusicInfoList([{ songId: 4, albumImgs: [{ img: url }] }])[0].img, url)
  const cache = load('musicCover.js', {
    './musicSdk/mg/coverUrl': cover, '@common/utils/vueTools': vue,
    './artworkStorage': { onArtworkCacheCleared: () => {} },
    './requestContext': { getRequestSignal: () => {}, withRequestScope: (_, fn) => fn() },
  })
  const favorite = { source: 'mg', id: 'old', meta: { picUrl: path } }
  assert.equal(cache.getCachedCoverUrl(favorite), url)
  assert.equal(await cache.getMusicCoverUrl(favorite), url)
})

test('Kuwo keeps song artwork, falls back to the album and preserves signed links', () => {
  const song = 'http://img3.kuwo.cn/pic_music/120/a.jpg'
  const album = 'http://img2.kuwo.cn/star/albumcover/120/b.jpg'
  const rows = kw.filterListDetail([{ N_MINFO: '', musicPic: song, albumpic: album }, { N_MINFO: '', albumpic: album }])
  assert.deepEqual(rows.map(row => row.img), [song, album])
  assert.equal(getCoverThumbnail(song, 640), 'https://img3.kuwo.cn/pic_music/500/a.jpg')
  assert.equal(getCoverThumbnail(album, 640), 'https://img2.kuwo.cn/star/albumcover/500/b.jpg')
  assert.equal(getCoverThumbnail(`${song}?sign=abc`, 640), `${song}?sign=abc`)
})

test('old Kuwo favorites can still fetch artwork after an expired login', async() => {
  const requests = []
  const pic = load('musicSdk/kw/pic.js', {
    '../../cookieManager': { getCookie: () => 'expired', getCookieValue: () => 'expired' },
    '../../request': { httpFetch: url => {
      requests.push(url)
      return { promise: Promise.resolve({ body: requests.length === 1 ? { code: 403 } : 'https://img1.kuwo.cn/a.jpg' }) }
    } },
  }).default
  assert.equal(await pic.getPic({ songmid: '123' }), 'https://img1.kuwo.cn/a.jpg')
  assert.equal(requests.length, 2)
  assert.match(requests[1], /rid=123$/)
})

test('toggling the cover column reclaims width and preserves custom layouts', async() => {
  const appSetting = vue.reactive({ 'list.coverSize': 28, 'list.isShowCover': true, 'list.columnWidths': '{}' })
  const useColumns = load('compositions/useMusicListColumns.ts', {
    '@common/utils/vueTools': vue, '@renderer/store/setting': { appSetting },
    '@renderer/utils/ipc': { updateSetting: patch => Object.assign(appSetting, patch) },
  }).default
  for (const layout of [useColumns('music'), useColumns('music', vue.ref(false)), useColumns('download')]) {
    layout.measure(1100, 1)
    const widths = [...layout.widths]
    widths[0] += 10
    widths[2] -= 10
    await layout.persist(widths)
    appSetting['list.isShowCover'] = false
    assert.equal(layout.columns[1].id, 'name')
    assert.ok(!layout.columns.some(column => column.id === 'cover'))
    assert.ok(layout.widths[1] > widths[2])
    assert.ok(Math.abs(layout.widths.reduce((a, b) => a + b) - 1100) < 0.01)
    await layout.persist(layout.widths)
    appSetting['list.isShowCover'] = true
    assert.equal(layout.columns[1].id, 'cover')
    assert.ok(Math.abs(layout.widths[0] - widths[0]) < 0.01)
  }
})
