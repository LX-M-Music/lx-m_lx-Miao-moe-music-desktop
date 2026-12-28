import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import ts from 'typescript'
import * as vue from 'vue'
import { compileScript, parse } from '@vue/compiler-sfc'
import { createRenderer, h, markRaw, nextTick, reactive } from 'vue'
import { getCachedKwQuality, parseKwNMInfo, parseKwTrackQuality } from '../src/renderer/utils/musicSdk/kw/qualityMap.js'
import * as tiers from '../src/renderer/components/common/downloadQuality.js'
import * as context from '../src/common/utils/requestContext.js'

function load(file, mocks = {}, window = {}) {
  const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
  const code = file.endsWith('.vue') ? compileScript(parse(source, { filename: file }).descriptor, { id: 'test' }).content : source
  const { outputText } = ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const exports = {}
  compileFunction(outputText, ['require', 'exports', 'window', 'navigator'])(id => mocks[id] ?? {}, exports, window, { onLine: true })
  return exports
}
const size = { sizeFormate: bytes => `${bytes} B` }
const tools = load('common/utils/tools.ts')
const txQuality = load('renderer/utils/musicSdk/tx/quality.js', { '@common/utils/common': size })
function qualityApi(body, sdk = {}) {
  const request = { httpFetch: (url, params) => ({ promise: Promise.resolve(typeof body === 'function' ? body(params, url) : body).then(body => ({ statusCode: 200, body })) }) }
  return load('renderer/utils/qualityDetail.ts', {
    './request': request,
    './requestContext': context,
    '@common/utils/common': size,
    '@common/utils/tools': tools,
    './musicSdk/tx/quality': txQuality,
    './musicSdk': { default: sdk },
    '@renderer/components/common/downloadQuality': tiers,
    './musicSdk/wy/musicDetail': load('renderer/utils/musicSdk/wy/musicDetail.js', { '../../request': request, '../../index': size }),
    './musicSdk/mg/musicInfo': { getMusicInfo: async() => body },
  })
}
const details = body => qualityApi(body).fetchPlatformDetailedQuality
const downloadSources = { getDownloadTiers: () => ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master'] }

// Run the actual Options API watchers, including immediate mount, prop changes and teardown.
function mountDialog(info, api, listId = '', overrides = {}) {
  const props = reactive({ show: true, musicInfo: info, listId })
  const tasks = []
  const saved = []
  const modal = load('renderer/components/common/DownloadModal.vue', {
    './downloadQuality': tiers,
    '@renderer/utils/qualityDetail': api,
    '@common/utils/vueTools': { markRaw },
    '@renderer/store': { qualityList: {} },
    '@renderer/core/downloadLoadBalance': downloadSources,
    '@renderer/store/setting': { appSetting: { 'download.skipExistFile': true } },
    '@renderer/core/music/qualityProbe': { recordDetailedQuality() {} },
    '@renderer/store/list/action': {
      getListMusicsFromCache: () => [props.musicInfo],
      updateListMusics: async entries => { saved.push(...structuredClone(entries)) },
    },
    '@renderer/store/download/action': {
      getDownloadList: async() => [],
      findDownloadTask: () => null,
      createDownloadTasks: async([item], quality, listId) => { tasks.push(structuredClone({ item, quality, listId })); return true },
      ...overrides,
    },
  }).default
  modal.render = () => null
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode: () => null, nextSibling: () => null })
  const app = renderer.createApp({ render: () => h(modal, { ...props, ref: 'dialog' }) })
  app.config.globalProperties.$t = key => key
  const root = app.mount({})
  return { state: root.$refs.dialog, props, tasks, saved, close: () => app.unmount() }
}
const song = source => ({ source, name: 'test', id: `${source}_1`, meta: { songId: '1', id: 123, hash: 'abc', copyrightId: 'mg1', _full: true, qualitys: [], _qualitys: {} } })

test('five-tier Kuwo declaration still probes all three advanced tiers and rejects a downgrade', async() => {
  const calls = []
  const kw = { getMusicUrl: async(info, type) => {
    calls.push(type)
    return { type: type === 'atmos_plus' ? 'flac' : type, url: 'https://example.invalid/sample' }
  } }
  const checkedExtraTiers = vue.reactive(new WeakMap())
  const qualityList = vue.shallowRef({ kw: ['128k', '320k', 'flac', 'flac24bit', 'hires'] })
  const modal = load('renderer/views/Setting/components/QualityCheckModal.vue', {
    '@common/utils/vueTools': { ...vue, useCssModule: () => ({}), onBeforeUnmount() {} },
    '@renderer/store': { checkedExtraTiers, qualityList, userApi: { status: true, apis: { kw } } },
    '@renderer/utils/musicSdk': { default: { kw: { musicSearch: { search: async() => ({ list: [{ _types: { master: {}, atmos: {}, atmos_plus: {} } }] }) } } } },
    '@renderer/components/common/downloadQuality': tiers,
  }).default
  const scope = vue.effectScope()
  try {
    const state = scope.run(() => modal.setup({ modelValue: true }, { emit() {} }))
    await state.startCheck()
    assert.deepEqual(new Set(calls), new Set(downloadSources.getDownloadTiers()))
    assert.equal(state.results.kw.atmos_plus, 'unsupported')
    assert.deepEqual(checkedExtraTiers.get(kw).sort(), ['atmos', 'master'])
  } finally { scope.stop() }
})

test('mounted Kugou and NetEase chart rows upgrade from SQ or 24bit to Master without playback', async() => {
  const calls = []
  const api = qualityApi((params, url) => {
    calls.push(url)
    if (url.includes('kugou')) return { error_code: 0, data: [{ relate_goods: [{ quality: 'viper_clear', hash: 'hi', info: { filesize: 90 } }] }] }
    assert.equal(params.form.songId, '1')
    return { code: 200, data: { jm: { size: 80 } } }
  })
  const { getMaxQuality } = load('renderer/core/music/utils.ts', {
    '@renderer/components/common/downloadQuality': tiers,
    '@renderer/utils/musicSdk/requestCache': { createRequestCache: () => null },
  })
  const { qualityRow, getVerifiedMaxQuality, prepareListQuality, getCachedDetailedSong, primeQualityRows } = load('renderer/core/music/qualityProbe.ts', {
    '@common/utils/vueTools': vue, './utils': { getMaxQuality }, '@renderer/utils/qualityDetail': api,
  })
  const kg = song('kg')
  const wy = song('wy')
  kg.meta._qualitys.flac = {}
  wy.meta._qualitys.flac24bit = {}
  assert.equal(getVerifiedMaxQuality(wy, ['flac']), null)
  await Promise.all([prepareListQuality([wy]), primeQualityRows([wy])])
  assert.equal(getVerifiedMaxQuality(wy, ['flac']), 'master')
  assert.equal(getCachedDetailedSong({ ...wy, name: 'edited' }).name, 'edited')
  assert.equal(getCachedDetailedSong(wy).meta._qualitys.master.size, '80 B')
  assert.equal(wy.meta._qualitys.master, undefined)
  const removed = {}
  qualityRow.mounted(removed, { value: { ...wy, id: 'wy_2' } })
  qualityRow.unmounted(removed)
  for (const value of [kg, wy, wy]) qualityRow.mounted({}, { value })
  await new Promise(resolve => setTimeout(resolve, 180))
  assert.equal(calls.length, 2)
  for (const item of [kg, wy]) assert.equal(getVerifiedMaxQuality(item, ['flac']), 'master')
})

test('NetEase uses mobile je for Atmos and only offers the separate db file with Atmos+ support', async() => {
  const wy = await details({ code: 200, data: { jm: { size: 95 }, je: { size: 21 }, db: { size: 48 } } })(song('wy'), true)
  assert.deepEqual(tiers.getDownloadQualityOptions(wy, ['atmos', 'master']).map(row => row.type), ['atmos', 'master'])
  assert.deepEqual(tiers.getDownloadQualityOptions(wy, ['atmos', 'atmos_plus', 'master']).map(row => row.size), ['21 B', '48 B', '95 B'])
  const one = await details({ code: 200, data: { je: { size: 22 }, db: { size: 0 } } })(song('wy'), true)
  assert.deepEqual(Object.keys(one.meta._qualitys), ['atmos'])
  const older = song('wy')
  older.meta.qualitys.push({ type: 'atmos_plus', size: '22 B' })
  older.meta._qualitys.atmos_plus = { size: '22 B' }
  const [updated] = await qualityApi({ code: 200, data: { je: { size: 22 } } }).fetchBatchDetailedQuality([older])
  assert.deepEqual(updated.meta.qualitys, [{ type: 'atmos', size: '22 B' }])
  assert.deepEqual(Object.keys(updated.meta._qualitys), ['atmos'])
})

test('Kuwo retains ZPLY without a size, accepts reordered fields and prefers exact MASTER samples', () => {
  const { _types } = parseKwNMInfo('bitrate:20900,size:0Mb;size:84.5Mb,bitrate:20900', 'ZPGA501|ZPGA201')
  assert.equal(_types.master.size, '84.5MB')
  assert.equal(_types.atmos_plus.size, null)
  assert.equal(_types.atmos.size, null)
  assert.equal(parseKwNMInfo(null, 'ZPLY')._types.master.size, null)
  assert.equal(parseKwNMInfo('level:zply,bitrate:20900,format:mflac')._types.master.size, null)
  const exact = { _types }
  assert.equal(tiers.selectQualityCheckSamples([{ _types: { flac24bit: {} } }, { _types: { hires: {} } }, exact], 'master')[0], exact)
})

test('same-song search preserves prior sizes and hashes, including when _full is stale', () => {
  const info = song('kw')
  info.meta._qualitys.master = { hash: 'key', size: '0.00 MB' }
  info.meta.qualitys.push({ type: 'flac', size: '15 MB' })
  assert.ok(tiers.shouldRefreshDownloadQuality(info, ['master'], 'list'))
  const other = song('kw')
  other.meta.qualitys.push({ type: 'master', size: '98 MB' })
  const merged = tiers.mergeMatchedSearchQuality(info, [other])
  assert.deepEqual(merged.meta._qualitys.master, { hash: 'key', size: '98 MB' })
  assert.equal(merged.meta._qualitys.flac.size, '15 MB')
  assert.equal(info.meta._qualitys.master.size, '0.00 MB')
})

test('QQ, Kugou, Migu and NetEase merge only matching metadata into the correct tiers', async() => {
  const tx = await details({ req: { data: { tracks: [{ id: 123, file: { size_new: [10, 20, 30] } }] } } })(song('tx'))
  assert.deepEqual(['master', 'atmos', 'atmos_plus'].map(q => tx.meta._qualitys[q].size), ['10 B', '20 B', '30 B'])
  const kg = await details({ error_code: 0, data: [{ relate_goods: [{ quality: 'viper_clear', hash: 'master-hash', info: { filesize: 55 } }] }] })(song('kg'))
  assert.deepEqual(kg.meta._qualitys.master, { hash: 'master-hash', size: '55 B' })
  const mg = await details({ copyrightId: 'mg1', _types: { flac24bit: { size: '72 MB' } } })(song('mg'))
  assert.equal(mg.meta._qualitys.hires.size, '72 MB')
  const wy = await details({ code: 200, data: { jm: { size: 99 }, hr: { size: 42 } } })(song('wy'), true)
  assert.equal(wy.meta._qualitys.master.size, '99 B')
  assert.equal(wy.meta._qualitys.flac24bit.size, '42 B')
  const original = song('tx')
  assert.equal(await details({ req: { data: { tracks: [{ id: 124, file: { size_new: [45] } }] } } })(original), original)
})

test('saved lists refresh missing tiers even when every existing size is known', () => {
  for (const source of ['kw', 'tx', 'kg', 'wy', 'mg']) {
    const info = song(source)
    info.meta.qualitys.push({ type: '320k', size: '9 MB' })
    assert.equal(tiers.shouldRefreshDownloadQuality(info, ['320k', 'master'], 'saved'), true)
    const match = song(source)
    match.meta._qualitys = { flac24bit: { size: '31.23 MB' }, hires: { size: '31.23mb' }, master: { size: '55 MB' } }
    const merged = tiers.mergeMatchedSearchQuality(info, [match])
    const options = tiers.getDownloadQualityOptions(merged, ['320k', 'hires', 'flac24bit', 'master'])
    assert.deepEqual(options.map(q => [q.type, tiers.formatQualitySize(q.size)]), [['320k', '9 MB'], ['hires', '31.23 MB'], ['master', '55 MB']])
  }
  assert.equal(parseKwNMInfo('bitrate:192,size:6.5M')._types['192k'].size, '6.5MB')
})

test('Kuwo chart combines split fields and opens with all six reported tiers without a lookup', async() => {
  const chart = load('renderer/utils/musicSdk/kw/leaderboard.js', {
    './qualityMap': { parseKwTrackQuality }, './util': { formatSinger: String }, '../../index': { decodeName: String, formatPlayTime: String },
  }).default
  const [entry] = chart.filterData([{
    id: 624683929,
    name: '山风山风等等我',
    artist: '万海东',
    duration: 209,
    n_minfo: 'level:h,bitrate:128,format:mp3,size:3.2Mb;level:p,bitrate:320,format:mp3,size:7.99Mb;level:ff,bitrate:2000,format:flac,size:44.5Mb',
    N_MINFO: 'level:zply,bitrate:20900,format:mflac,size:137.74Mb;level:zpga501,bitrate:20501,format:mflac,size:59.42Mb',
    audios: [{ bitrate: 20201, size: '23.22Mb' }],
  }])
  const info = tools.toNewMusicInfo(entry)
  let calls = 0
  const { state, close } = mountDialog(info, qualityApi({}, { kw: { musicSearch: { search: () => { calls++ } } } }))
  await state.qualityReady
  const rows = state.qualitys
  assert.equal(calls, 0)
  assert.equal(state.refreshingQuality, false)
  assert.ok(rows.every(row => !row.unavailable))
  assert.deepEqual(rows.map(row => row.type), ['128k', '320k', 'flac', 'atmos', 'atmos_plus', 'master'])
  assert.deepEqual(rows.map(row => row.size), ['3.2MB', '7.99MB', '44.5MB', '23.22MB', '59.42MB', '137.74MB'])
  close()
})

test('Kuwo search metadata fills sparse albums, playlists and saved items only for the same ID', () => {
  parseKwTrackQuality({ MUSICRID: 'MUSIC_54321', N_MINFO: 'level:zply,bitrate:20900,size:88Mb' })
  const sparse = parseKwTrackQuality({ id: 54321, formats: 'MP3128|ALFLAC' })
  assert.equal(sparse._types.master.size, '88MB')
  assert.equal(getCachedKwQuality(54322), null)
  const modal = load('renderer/components/common/DownloadModal.vue', {
    './downloadQuality': tiers, '@renderer/utils/musicSdk/kw/qualityMap': { getCachedKwQuality },
  }).default
  const musicInfo = song('kw')
  musicInfo.id = 'kw_54321'
  musicInfo.meta.songId = '54321'
  const result = modal.computed.info.call({ show: true, musicInfo })
  assert.equal(result.meta._qualitys.master.size, '88MB')
  assert.equal(musicInfo.meta._qualitys.master, undefined)
})

test('opening and immediately selecting Master waits for one QQ lookup in both saved and online views', async() => {
  const track = { id: 123, mid: '1', type: 0, file: { media_mid: 'fresh', size_new: [35] } }
  for (const listId of ['saved', '']) {
    const musicInfo = song('tx')
    musicInfo.meta.strMediaMid = 'stale'
    musicInfo.meta.qualitys.push({ type: 'master', size: '5 B' })
    const pending = Promise.withResolvers()
    let calls = 0
    const api = qualityApi(() => { calls++; return pending.promise })
    const { state, tasks, saved, close } = mountDialog(musicInfo, api, listId)
    const click = state.handleClick('master')
    assert.equal(tasks.length, 0)
    assert.equal(state.refreshingQuality, true)
    pending.resolve({ req: { data: { tracks: [track] } } })
    await click
    assert.equal(calls, 1)
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].quality, 'master')
    assert.equal(tasks[0].listId, listId)
    const task = tasks[0].item
    assert.equal(task.meta.strMediaMid, 'fresh')
    assert.equal(task.meta.songType, 0)
    assert.equal(task.meta._qualitys.master.size, '35 B')
    assert.equal(musicInfo.meta.strMediaMid, 'stale')
    assert.equal(saved.length, 0)
    close()
  }
  track.mid = 'another'
  const original = song('tx')
  assert.equal(await details({ req: { data: { tracks: [track] } } })(original), original)
})

test('QQ downloads preserve Master across lists, bypass playback substitutions and reject lower responses', async() => {
  const worker = load('renderer/worker/download/utils.ts', {
    '@common/constants': { DOWNLOAD_STATUS: { WAITING: 0 } },
    '@common/utils/download/fileName': { formatDownloadFileName: () => 'song.flac' },
  })
  let reported = 'master'
  let bytes = 100 * 1024 * 1024
  const mocks = {
    '@renderer/utils/requestContext': context,
    '@renderer/core/downloadLoadBalance': {
      getDownloadLoadBalancePool: () => [{}],
      getDownloadLoadBalanceResult: async() => ({ quality: 'flac', url: 'lower' }),
    },
    '@renderer/core/music/utils': {
      handleGetOnlineMusicUrl: async request => {
        assert.equal(request.quality, 'master')
        assert.equal(request.isRefresh, true)
        assert.equal(request.exactQuality, true)
        assert.equal(request.musicInfo.source, 'tx')
        return { quality: reported, url: 'stream' }
      },
    },
    '@common/utils/download/sizeVerify': load('common/utils/download/sizeVerify.ts'),
    '@common/utils/common': size,
    '@common/qmc': { isQmcStreamUrl: () => true },
    '@renderer/utils/request': { getAudioFileSize: async() => bytes },
    '../setting': { appSetting: {} },
  }
  const source = readFileSync(new URL('../src/renderer/store/download/action.ts', import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source + '\nexport { getUrl }', { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const api = {}
  compileFunction(outputText, ['require', 'exports', 'window'])(id => mocks[id] ?? {}, api, { i18n: { t: key => key } })
  for (const listId of ['saved', '']) {
    const info = song('tx')
    info.meta._qualitys.master = { size: '100 MB' }
    if (listId) info.meta.toggleMusicInfo = song('kw')
    const task = worker.createDownloadInfo(info, 'master', '', { tx: ['flac'] }, listId)
    const run = { controller: new AbortController() }
    reported = 'flac'
    await assert.rejects(api.getUrl(task, run), { code: 'DOWNLOAD_QUALITY_MISMATCH' })
    reported = 'master'
    bytes = 30 * 1024 * 1024
    await assert.rejects(api.getUrl(task, run), { code: 'DOWNLOAD_SIZE_MISMATCH' })
    bytes = 100 * 1024 * 1024
    assert.equal(await api.getUrl(task, run), 'stream')
    assert.equal(task.metadata.quality, 'master')
  }
})

test('custom source sizes survive IPC without probing media when the dialog opens', async() => {
  const { normalizeUserApiMusicUrlResponse: normalize } = load('common/userApiResponse.ts')
  const url = 'https://example.invalid/test'
  const response = normalize({ data: { url, fileSize: '3000' } }, 'master')
  assert.equal(response.sizeBytes, 3000)
  assert.equal(normalize({ url, size: '30 MB' }, 'master').sizeBytes, undefined)
  const info = song('kw')
  info.meta.qualitys = [{ type: 'master' }, { type: 'atmos' }]
  tiers.rememberReportedQualitySize(info, 'master', { ...response, type: 'master' })
  tiers.rememberReportedQualitySize(info, 'atmos', { ...response, type: 'flac' })
  let requests = 0
  const { state, close } = mountDialog(info, qualityApi({}, { kw: { getMusicUrl() { requests++ } } }))
  await state.qualityReady
  assert.deepEqual(state.qualitys.map(row => [row.type, row.size]), [['atmos', null], ['master', '2.93 KB']])
  assert.equal(requests, 0)
  close()
})

test('QQ owned playlist, search, chart and artist records expose the same real sizes, never phantom zero tiers', () => {
  const mocks = {
    './quality': txQuality,
    '../../index': { formatPlayTime: String },
    '../utils': { formatSingerName: () => 'artist' },
    '../searchFallback': { withSearchFallback: fn => fn },
  }
  const map = name => load(`renderer/utils/musicSdk/tx/${name}.js`, mocks)
  const songList = map('songList').default
  const row = { album: { name: 'A', mid: 'album' }, title: 'B', id: 123, mid: 'mid1', type: 0, file: { media_mid: 'file1', size_320mp3: 20, size_new: [90, 30, 60] } }
  const expected = { '320k': { size: '20 B' }, atmos: { size: '30 B' }, atmos_plus: { size: '60 B' }, master: { size: '90 B' } }
  for (const entry of [songList.filterListDetail([row])[0], map('musicSearch').default.handleResult([row])[0], map('leaderboard').default.filterData([row])[0], map('singer').filterMusicInfoItem(row)]) {
    const roundTrip = tools.toOldMusicInfo(tools.toNewMusicInfo(entry))
    assert.deepEqual(roundTrip._types, expected)
    assert.deepEqual(roundTrip.types, Object.entries(expected).map(([type, data]) => ({ type, ...data })))
    assert.equal(roundTrip.songmid, 'mid1')
    assert.equal(roundTrip.strMediaMid, 'file1')
    assert.equal(roundTrip.songType, 0)
  }
  const [legacy] = songList.filterListDetail([{ songid: 123, songmid: 'mid1', songname: 'B', strMediaMid: 'file1' }])
  assert.deepEqual(legacy.types, [])
  assert.equal(legacy.songmid, 'mid1')
  assert.equal(legacy.strMediaMid, 'file1')
})

test('batch details deduplicate and chunk requests, match out-of-order rows and distinguish mobile QQ IDs', async() => {
  const records = Array.from({ length: 102 }, (_, i) => ({
    ...song('tx'), id: `tx_M${i}`, meta: { songmid: `M${i}`, songId: i + 1, qualitys: [], _qualitys: {} },
  }))
  records.push(records[0], song('kg'), song('wy'))
  const chunks = []
  const api = qualityApi(({ body }) => {
    if (body.resource) return { error_code: 0, data: [{ hash: 'ABC', relate_goods: [{ quality: 'high', hash: 'hires', info: { filesize: 20 } }] }] }
    const { ids, types } = body.req.param
    chunks.push(ids.length)
    assert.equal(types.length, ids.length)
    return { req: { data: { tracks: ids.map(id => ({ id, mid: `M${id - 1}`, type: 0, file: { size_new: [id * 10], media_mid: `new${id}` } })).reverse() } } }
  })
  const result = await api.fetchBatchDetailedQuality(records)
  assert.deepEqual(chunks, [100, 2])
  assert.equal(result[0].meta._qualitys.master.size, '10 B')
  assert.equal(result[101].meta._qualitys.master.size, '1020 B')
  assert.equal(result[102].meta.strMediaMid, 'new1')
  assert.equal(result[103].meta._qualitys.hires.hash, 'hires')
  assert.equal(result[104], records[104])
  assert.equal(tools.toOldMusicInfo(result[0]).songmid, 'M0')
  assert.equal(tools.toOldMusicInfo(result[0]).songId, 1)
  assert.equal(records[0].meta.songId, 1)
})

test('mismatched numeric QQ ID retries by original MID and an explicit zero removes stale Master', async() => {
  const info = song('tx')
  info.id = 'tx_same'
  info.meta.songId = 'same'
  info.meta.qualitys.push({ type: 'master', size: '10 B' })
  info.meta._qualitys.master = { size: '10 B' }
  const ids = []
  const api = qualityApi(({ body }) => {
    const param = body.req.param
    ids.push(param.ids ?? param.mids)
    const track = param.ids ? { mid: 'other', id: 123, file: { size_new: [999], media_mid: 'wrong' } }
      : { mid: 'same', id: 321, file: { size_new: [0, 42, 0], media_mid: 'right' } }
    return { req: { data: { tracks: [track] } } }
  })
  const updated = await api.resolveDownloadQuality(info, new AbortController().signal)
  assert.deepEqual(ids, [[123], ['same']])
  assert.equal(updated.meta.strMediaMid, 'right')
  assert.equal(updated.meta.id, 321)
  assert.deepEqual(updated.meta._qualitys, { atmos: { size: '42 B' } })
  assert.deepEqual(updated.meta.qualitys, [{ type: 'atmos', size: '42 B' }])
  assert.equal(info.meta._qualitys.master.size, '10 B')
})

test('sparse Kuwo lists merge only matching search IDs and send canonical mobile labels to the worker', async() => {
  const info = {
    id: 'kw_821',
    source: 'kw',
    name: 'sample',
    singer: 'artist',
    meta: {
      songId: 'MUSIC_821',
      qualitys: [{ type: 'flac32bit', size: '64M' }, { type: 'effect', size: '20.5Mb' }],
      _qualitys: { flac: { size: '24 MB' }, effect_plus: { type: 'effect_plus', size: null } },
    },
  }
  const list = ['822', '821'].map(songmid => ({ source: 'kw', songmid, ...parseKwNMInfo(`bitrate:20900,size:${songmid === '821' ? 110 : 12}Mb;bitrate:20501,size:45Mb;bitrate:128,size:3Mb;bitrate:320,size:7Mb`) }))
  const api = qualityApi({}, { kw: { musicSearch: { search: async() => ({ list }) } } })
  const { state, tasks, close } = mountDialog(info, api)
  await state.qualityReady
  assert.deepEqual(state.qualitys.map(row => row.type), ['128k', '320k', 'flac', 'hires', 'atmos', 'atmos_plus', 'master'])
  assert.equal(state.getTypeName('atmos_plus'), 'download__spatial Atmos+')
  assert.equal(state.getQualitySizeLabel(state.qualitys.at(-1)), '110 MB')
  const limited = tiers.getDownloadQualityOptions(state.info, ['128k', '320k', 'flac'])
  assert.deepEqual(limited.map(row => row.type), ['128k', '320k', 'flac'])
  await state.handleClick('atmos_plus')
  assert.equal(tasks[0].quality, 'atmos_plus')
  assert.equal(tasks[0].item.meta._qualitys.atmos_plus.size, '45MB')
  assert.equal(tasks[0].item.meta._qualitys.effect_plus, undefined)
  assert.equal(tasks[0].item.meta.songId, '821')
  close()
})

test('switching or closing while waiting cancels pending clicks and ignores late results', async() => {
  const first = song('tx')
  first.meta._qualitys.master = { size: '8 B' }
  const pending = Promise.withResolvers()
  const { state, props, tasks, saved, close } = mountDialog(first, {
    resolveDownloadQuality: async info => info.id === first.id ? pending.promise : info,
  }, 'saved')
  const click = state.handleClick('master')
  const signal = state.qualityLookupController.signal
  props.musicInfo = { ...song('tx'), id: 'tx_2' }
  await nextTick()
  assert.equal(signal.aborted, true)
  pending.resolve({ ...first, meta: { ...first.meta, strMediaMid: 'late' } })
  await click
  assert.equal(state.info.id, 'tx_2')
  assert.equal(saved.length, 0)
  assert.equal(tasks.length, 0)
  const secondSignal = state.qualityLookupController.signal
  props.show = false
  await nextTick()
  assert.equal(secondSignal.aborted, true)
  close()
})

test('a zero-byte mismatch can be retried with fresh metadata even when skipping existing files', async() => {
  const duplicate = { failure: { code: 'DOWNLOAD_QUALITY_MISMATCH' }, metadata: {}, downloaded: 0 }
  const info = song('tx')
  const api = qualityApi({ req: { data: { tracks: [{ id: 123, mid: '1', file: { media_mid: 'fixed', size_new: [45] } }] } } })
  const attempts = []
  const { state, tasks, close } = mountDialog(info, api, 'saved', {
    findDownloadTask: () => duplicate,
    redownloadDownloadTask: async(existing, options) => { attempts.push(options.musicInfo); return true },
  })
  await state.qualityReady
  await state.handleClick('master')
  assert.equal(attempts[0].meta.strMediaMid, 'fixed')
  assert.equal(tasks.length, 0)
  close()
})

test('batch preview and submission reuse one metadata request and a cloneable snapshot', async() => {
  const requests = []
  const previews = []
  const tasks = []
  const api = qualityApi(({ body }) => {
    requests.push(body.req.param.ids)
    return { req: { data: { tracks: [{ id: 123, mid: '1', file: { media_mid: 'batch', size_new: [60] } }] } } }
  })
  const modal = load('renderer/components/common/DownloadMultipleModal.vue', {
    vue,
    '@renderer/store': { qualityList: vue.ref({}) },
    '@renderer/core/downloadLoadBalance': downloadSources,
    '@common/utils/vueTools': vue,
    '@renderer/utils/qualityDetail': api,
    '@renderer/utils/requestContext': context,
    '@renderer/plugins/i18n': { useI18n: () => key => key },
    './downloadQuality': tiers,
    '@renderer/store/download/action': {
      previewDownloadTasks: async(list, quality) => {
        previews.push({ list: structuredClone(list), quality })
        return { count: list.length, summary: {} }
      },
      createDownloadTasks: async(list, quality) => { tasks.push({ list: structuredClone(list), quality }); return true },
    },
  }).default
  const props = reactive({ show: true, list: [song('tx'), { source: 'local' }], listId: 'saved' })
  const scope = vue.effectScope()
  try {
    const state = scope.run(() => modal.setup(props, { emit() {}, expose() {} }))
    await state.details
    await nextTick()
    assert.deepEqual(state.qualityOptions.value.map(item => item.quality), ['master'])
    state.selectedQuality.value = 'master'
    await nextTick()
    await state.refresh()
    await state.start()
    assert.deepEqual(requests, [[123]])
    assert.deepEqual(previews.at(-1), tasks[0])
    assert.equal(tasks[0].quality, 'master')
    assert.equal(tasks[0].list.length, 1)
    assert.equal(tasks[0].list[0].meta.strMediaMid, 'batch')
    assert.equal(tasks[0].list[0].meta._qualitys.master.size, '60 B')
    assert.equal(props.list[0].meta.strMediaMid, undefined)
  } finally { scope.stop() }
})

test('retrying an old zero-byte QQ task refreshes its media ID before starting the worker', { timeout: 2500 }, async() => {
  const started = Promise.withResolvers()
  const task = {
    id: 'tx_1_master_flac',
    status: 'error',
    downloaded: 0,
    failure: { code: 'DOWNLOAD_QUALITY_MISMATCH', kind: 'unknown' },
    metadata: { musicInfo: song('tx'), quality: 'master', url: 'old', fileName: 'track.flac', listId: 'saved' },
  }
  const api = qualityApi({ req: { data: { tracks: [{ id: 123, mid: '1', type: 0, file: { media_mid: 'retried', size_new: [85] } }] } } })
  const calls = []
  const store = load('renderer/store/download/action.ts', {
    './state': { downloadList: [task] },
    './utils': { buildSavePath: () => 'virtual' },
    '../index': { proxy: {} },
    '../setting': { appSetting: { 'download.maxDownloadNum': 1 } },
    '@common/constants': { DOWNLOAD_STATUS: { ERROR: 'error', WAITING: 'waiting', RUN: 'run' } },
    '@common/utils/vueTools': vue,
    '@common/musicFree': { isMusicFreeSource: () => false },
    '@common/qmc': { isQmcStreamUrl: () => false },
    '@renderer/core/music/utils': {
      isEphemeralMusicUrl: () => false,
      handleGetOnlineMusicUrl: async({ musicInfo, quality }) => {
        calls.push([musicInfo.meta.strMediaMid, quality])
        return { url: 'mock', quality }
      },
    },
    '@renderer/utils': { joinPath: (dir, name) => `${dir}/${name}` },
    '@renderer/utils/ipc': { downloadTasksUpdate: async() => {} },
    '@renderer/utils/qualityDetail': api,
    '@renderer/utils/requestContext': context,
    '@renderer/core/downloadLoadBalance': { getDownloadLoadBalancePool: () => [] },
    '@renderer/worker/utils': { proxyCallback: cb => cb },
    '@common/utils/download/storage': { downloadLimitBytes: () => 0 },
  }, {
    i18n: { t: key => key },
    lx: { worker: { download: { startTask: async info => { started.resolve(structuredClone(info)) } } } },
  })
  await store.startDownloadTasks([task])
  const workerTask = await started.promise
  assert.deepEqual(calls, [['retried', 'master']])
  assert.equal(workerTask.metadata.musicInfo.meta._qualitys.master.size, '85 B')
  assert.equal(workerTask.metadata.url, 'mock')
})

test('exact downloads only request Master on backup providers; playback still allows downgrade', async t => {
  t.mock.method(console, 'log', () => {})
  const calls = []
  const sources = new Map(['limited', 'wrong', 'right'].map(id => [id, {
    status: true, apiInfo: { id, sources: { tx: { type: 'music', actions: ['musicUrl'], qualitys: id === 'limited' ? ['atmos'] : ['master', 'atmos'] } } },
  }]))
  const request = id => ({
    getMusicUrl: async(_, type) => {
      calls.push([id, type])
      return { url: 'mock', type: id === 'right' ? 'master' : 'atmos' }
    },
  })
  const utils = load('renderer/core/music/utils.ts', {
    '@renderer/store': { apiSource: { value: 'active' }, qualityList: { value: { tx: ['master', 'atmos'] } } },
    '@renderer/core/apiSource': { providerStatus: sources, loadBalanceProviderStatus: new Map() },
    '@common/sourceRoutes': { activeApi: () => 'active' },
    '@renderer/core/userApiApis': { createUserApiSourceApis: info => ({ apis: { tx: request(info.id) } }) },
    '@renderer/utils/musicSdk': { default: { tx: request('active') } },
    '@renderer/utils': tools,
    '@renderer/utils/requestContext': context,
    '@renderer/utils/message': { requestMsg: {} },
    '@renderer/utils/musicSdk/requestCache': { createRequestCache: () => null },
    '@common/musicFree': { isMusicFreeSource: () => false },
    '@renderer/components/common/downloadQuality': tiers,
  }, { lx: { apiInitPromise: [true] }, i18n: { t: key => key } })
  const params = { musicInfo: song('tx'), quality: 'master', exactQuality: true, isRefresh: true, allowToggleSource: false }
  assert.equal((await utils.handleGetOnlineMusicUrl(params)).quality, 'master')
  assert.deepEqual(calls, [['active', 'master'], ['wrong', 'master'], ['right', 'master']])
  sources.delete('right')
  await assert.rejects(utils.handleGetOnlineMusicUrl(params), { code: 'DOWNLOAD_QUALITY_MISMATCH' })
  assert.equal((await utils.handleGetOnlineMusicUrl({ ...params, exactQuality: false })).quality, 'atmos')
})

test('updated task quality, extension and song metadata survive a SQLite readback', async() => {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  try {
    const sql = load('main/worker/dbService/modules/download/statements.ts', { '../../db': { getDB: () => db } })
    const original = { id: 'task', status: 'error', isComplate: 0, statusText: '', progress_downloaded: 0, progress_total: 0, url: null, fileName: 'song', filePath: '', quality: 'atmos', ext: 'mp3', musicInfo: '{}', taskOptions: '{}', position: 1 }
    db.exec(`CREATE TABLE download_list (${Object.keys(original).join(', ')})`)
    sql.createInsertStatement().run(original)
    const { position, ...update } = original
    sql.createUpdateStatement().run({ ...update, quality: 'master', ext: 'flac', musicInfo: JSON.stringify({ meta: { strMediaMid: 'updated' } }) })
    const row = sql.createQueryStatement().get()
    assert.equal(row.position, position)
    assert.equal(row.quality, 'master')
    assert.equal(row.ext, 'flac')
    assert.equal(JSON.parse(row.musicInfo).meta.strMediaMid, 'updated')
  } finally { db.close() }
})
