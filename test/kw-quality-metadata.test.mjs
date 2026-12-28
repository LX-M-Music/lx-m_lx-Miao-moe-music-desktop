import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import ts from 'typescript'
import * as quality from '../src/renderer/utils/musicSdk/kw/qualityMap.js'

// Load only the result mappers. Neither network nor the real SDK transport is
// available here, including when a fixture lacks size or quality metadata.
function loadMapper(name) {
  const mocks = {
    '../../index': { decodeName: String, formatPlayTime: String },
    '../../request': { httpFetch: () => assert.fail('unexpected request') },
    './util': { formatSinger: String },
    './qualityMap': quality,
    '../searchFallback': { withSearchFallback: fn => fn },
    './searchFallback': {},
    './album': {},
  }
  const source = readFileSync(new URL(`../src/renderer/utils/musicSdk/kw/${name}.js`, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const exports = {}
  compileFunction(outputText, ['require', 'exports'])(id => mocks[id] ?? assert.fail(`unexpected module: ${id}`), exports)
  return exports.default
}

const search = loadMapper('musicSearch')
const chart = loadMapper('leaderboard')
const playlist = loadMapper('songList')
const album = loadMapper('album')
const base = { name: '示例', artist: '甲', duration: 205 }
const expected = {
  master: '137.74MB', atmos_plus: '59.42MB', atmos: '23.22MB', hires: '72MB', flac: '44.5MB', '320k': '7.99MB', '128k': '3.2MB',
}
const minfo = [
  'level:h,bitrate:128,format:mp3,size:3.2Mb',
  'level:p,bitrate:320,format:mp3,size:7.99Mb',
  'level:ff,bitrate:2000,format:flac,size:44.5Mb',
  'level:hr,bitrate:4000,format:flac,size:72Mb',
  'level:zpga201,bitrate:20201,format:mflac,size:23.22Mb',
  'level:zpga501,bitrate:20501,format:mflac,size:59.42Mb',
  'level:zply,bitrate:20900,format:mflac,size:137.74Mb',
].join(';')

function assertTiers(entry, sizes) {
  assert.deepEqual(entry.types, Object.entries(sizes).map(([type, size]) => ({ type, size })))
  assert.deepEqual(entry._types, Object.fromEntries(Object.entries(sizes).map(([type, size]) => [type, { size }])))
}

test('Kuwo search, playlist and chart retain all seven reported tiers in both indexes', () => {
  const [empty, full, lower] = search.handleResult([
    null,
    { MUSICRID: 'MUSIC_701', SONGNAME: 'A' },
    { MUSICRID: 'MUSIC_702', SONGNAME: 'B', N_MINFO: minfo },
    { musicrid: 'music_703', ...base, n_minfo: minfo },
  ])
  assertTiers(empty, {})
  assert.equal(lower.songmid, '703')
  const [normal] = playlist.filterListDetail([{ ...base, id: 704, N_MINFO: minfo }])
  const [ranked] = chart.filterData([{ ...base, rid: 705, n_minfo: minfo }])
  assert.equal(ranked.songmid, 705)
  for (const entry of [full, lower, normal, ranked]) assertTiers(entry, expected)
})

test('Kuwo album format tags confirm available tiers without manufacturing file sizes', () => {
  const [entry] = album.filterListDetail([{
    ...base, id: 710, formats: 'MP3128|MP3H|ALFLAC|HIRFLAC', FORMATS: ['ZPGA201', 'zpga501', 'ZPLY'],
  }], '专辑', 1)
  assertTiers(entry, Object.fromEntries(Object.keys(expected).map(type => [type, null])))
  assertTiers(quality.parseKwNMInfo('level:zp,bitrate:20000,format:zp,size:zpMb;format:mflac,size:20Mb'), {})
})

test('Kuwo Bodian joins structured audio records and split metadata, keeping the first valid size', () => {
  const item = {
    ...base,
    id: 720,
    artists: [{ name: '甲' }],
    n_minfo: 'level:h,bitrate:128,size:3.2Mb;bitrate:20900,size:zpMb',
    N_MINFO: 'size:7.99Mb,bitrate:320;size:0MB,bitrate:20501',
    MINFO: 'size : 44.5 M, BITRATE : 2000',
    audios: [null, { bitrate: 4000, size: '72M' }, { bitrate: '20201', size: '23.22mb' },
      { bitrate: '20501', size: '59.42Mb' }, { bitrate: 20900, size: '137.74Mb' }, { bitrate: 128, size: '4MB' }],
    formats: 'ZPLY|HIRFLAC',
  }
  const original = structuredClone(item)
  const [entry] = playlist.filterBDListDetail([item])
  assertTiers(entry, expected)
  assert.deepEqual(item, original)
})

test('Kuwo desktop and mobile aliases collapse to one tier, retaining a later valid size', () => {
  const entry = quality.parseKwTrackQuality({
    N_MINFO: ['level:ZPGA501,bitrate:2000,size:0Mb', 'level:flac24bit,size:0Mb'],
    audios: [
      { type: 'effect_plus', size: '51.25MB' }, { quality: 'effect', size: '25.1 MB' },
      { level: 'flac32bit', fileSize: 75497472 }, { level: 'hires', size: null },
      { bitRate: 192, size: '6.2MB' }, { BITRATE: 128, SIZE: 2097152 },
    ],
    formats: 'HIRFLAC|FLAC24BIT|Hi-Res|unrecognized',
  })
  assertTiers(entry, { atmos_plus: '51.25MB', atmos: '25.1MB', hires: '72.00 MB', '192k': '6.2MB', '128k': '2.00 MB' })
  assert.equal(quality.normalizeKwQualityType(' unknown '), null)
})

test('Kuwo sizes reject malformed values, distinguish bytes and units, and never round a small file to zero', () => {
  for (const size of [null, undefined, '', 'zpMb', '0.00 MB', '3.4.5M', '3Mb?', '1.5', 'NaN', Infinity, -1, {}, []]) {
    assert.equal(quality.normalizeKwQualitySize(size), null)
  }
  assert.equal(quality.normalizeKwQualitySize(' 3.25 MiB '), '3.25MB')
  assert.equal(quality.normalizeKwQualitySize('1.2 gb'), '1.2GB')
  assert.equal(quality.normalizeKwQualitySize('500B'), '500 B')
  assert.equal(quality.normalizeKwQualitySize(2048), '2.00 KB')
  assert.equal(quality.normalizeKwQualitySize('1048576'), '1.00 MB')
  assertTiers(quality.parseKwTrackQuality({ audios: [{ bitrate: 128, size: '3M;bitrate:20900,size:99M' }] }), { '128k': null })
})

test('Kuwo cache uses the exact mapped song ID, isolates mutations and expires stale tiers independently', t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const [first] = search.handleResult([{ MUSICRID: 'MUSIC_730', SONGNAME: 'A', N_MINFO: 'bitrate:20900,size:80Mb' }])
  first._types.master.size = '99MB'
  quality.getCachedKwQuality('kw_MUSIC_730').master.size = '12MB'
  now += 20 * 60 * 1000
  const [sparse, other] = album.filterListDetail([
    { ...base, id: 730, formats: 'MP3128|ZPLY' },
    { ...base, id: 731, MUSICRID: 'MUSIC_730', formats: 'MP3H' },
  ])
  assertTiers(sparse, { master: '80MB', '128k': null })
  assertTiers(other, { '320k': null })
  for (const id of [0, null, 'kw_', 'wy_730', '730x', 732]) assert.equal(quality.getCachedKwQuality(id), null)
  now += 11 * 60 * 1000
  assert.deepEqual(quality.getCachedKwQuality('kw_730'), { '128k': { size: null } })
  now += 20 * 60 * 1000
  assert.equal(quality.getCachedKwQuality(730), null)
})
