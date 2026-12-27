import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import ts from 'typescript'
import { reactive } from 'vue'
import { parseKwNMInfo } from '../src/renderer/utils/musicSdk/kw/qualityMap.js'
import * as tiers from '../src/renderer/components/common/downloadQuality.js'
import * as context from '../src/common/utils/requestContext.js'

function load(file, mocks = {}) {
  const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
  const code = file.endsWith('.vue') ? source.split('<script>')[1].split('</script>')[0] : source
  const { outputText } = ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const exports = {}
  compileFunction(outputText, ['require', 'exports'])(id => mocks[id] ?? {}, exports)
  return exports
}
const size = { sizeFormate: bytes => `${bytes} B` }
function details(body) {
  const request = { httpFetch: () => ({ promise: Promise.resolve({ statusCode: 200, body }) }) }
  return load('renderer/utils/qualityDetail.ts', {
    './request': request, '@common/utils/common': size,
    './musicSdk/wy/musicDetail': load('renderer/utils/musicSdk/wy/musicDetail.js', { '../../request': request, '../../index': size }),
    './musicSdk/mg/musicInfo': { getMusicInfo: async() => body },
  }).fetchPlatformDetailedQuality
}
const song = source => ({ source, name: 'test', id: `${source}_1`, meta: { songId: '1', id: 123, hash: 'abc', copyrightId: 'mg1', _full: true, qualitys: [], _qualitys: {} } })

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

test('custom source sizes survive IPC, rejecting downgrades and non-byte values', async() => {
  const { normalizeUserApiMusicUrlResponse: normalize } = load('common/userApiResponse.ts')
  const url = 'https://example.invalid/test'
  const response = normalize({ data: { url, fileSize: '3000' } }, 'master')
  assert.equal(response.sizeBytes, 3000)
  assert.equal(normalize({ url, size: '30 MB' }, 'master').sizeBytes, undefined)
  const modal = load('renderer/components/common/DownloadModal.vue', {
    './downloadQuality': tiers, '@renderer/utils/requestContext': context, '@common/utils/common': size,
    '@renderer/utils/ipc': { getMusicUrl: async() => null }, '@renderer/utils': { toOldMusicInfo: info => info },
    '@renderer/utils/musicSdk': { default: { kw: { getMusicUrl(info, type) {
      structuredClone(info)
      return { promise: Promise.resolve(type === 'master' ? response : { ...response, type: 'flac' }) }
    } } } },
  }).default
  const controller = new AbortController()
  const state = { info: reactive(song('kw')), sourceQualityList: ['master', 'atmos'], show: true, qualityLookupController: controller, qualitySizes: {} }
  await modal.methods.refreshExtendedSizes.call(state, controller)
  assert.deepEqual(state.qualitySizes, { master: '3000 B' })
})
