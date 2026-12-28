// Run with: node test/quality-custom-source.test.mjs
// Covers the custom-source quality declaration rules without Electron:
// download type selection, playback try-list ordering, quality-check samples and
// the preload layer that used to truncate declared tiers per platform.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { compileFunction } from 'node:vm'
import ts from 'typescript'

import {
  getDeclaredMusicType,
  getDeclaredTryQualityList,
  getUnconfirmedQualities,
  getDownloadQualityOptions,
  isQualityCheckResponseSupported,
  selectQualityCheckSamples,
} from '../src/renderer/components/common/downloadQuality.js'

const require = createRequire(import.meta.url)
const dirname = path.dirname(fileURLToPath(import.meta.url))
const srcRoot = path.resolve(dirname, '../src')

function createLoader(mocks = {}) {
  const cache = new Map()
  const exists = file => fs.existsSync(file)
  const resolveFile = base => {
    if (exists(base) && fs.statSync(base).isFile()) return base
    for (const ext of ['.ts', '.js', '.tsx', '.json']) {
      if (exists(base + ext)) return base + ext
    }
    for (const ext of ['.ts', '.js']) {
      if (exists(path.join(base, 'index' + ext))) return path.join(base, 'index' + ext)
    }
    return null
  }
  const load = full => {
    if (cache.has(full)) return cache.get(full)
    if (path.extname(full) === '.json') {
      const value = JSON.parse(fs.readFileSync(full, 'utf8'))
      cache.set(full, value)
      return value
    }
    const source = fs.readFileSync(full, 'utf8')
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    })
    const exports = {}
    cache.set(full, exports)
    const req = id => {
      if (Object.hasOwn(mocks, id)) return mocks[id]
      if (id.startsWith('node:')) return require(id)
      let base
      if (id.startsWith('@common/')) base = path.join(srcRoot, 'common', id.slice('@common/'.length))
      else if (id.startsWith('@renderer/')) base = path.join(srcRoot, 'renderer', id.slice('@renderer/'.length))
      else if (id.startsWith('.')) base = path.resolve(path.dirname(full), id)
      else return require(id)
      const resolved = resolveFile(base)
      if (!resolved) throw new Error(`Cannot resolve ${id} from ${full}`)
      return load(resolved)
    }
    compileFunction(outputText, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: full })(exports, req, { exports }, full, path.dirname(full))
    return exports
  }
  return load
}

// ---------------------------------------------------------------------------
// downloadQuality helpers
// ---------------------------------------------------------------------------

test('declared music type is authoritative and degrades by QUALITYS order', () => {
  const all = ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master']
  for (const type of ['hires', 'atmos', 'atmos_plus', 'master']) {
    assert.equal(getDeclaredMusicType(type, all), type)
  }
  assert.equal(getDeclaredMusicType('master', ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos']), 'atmos')
  assert.equal(getDeclaredMusicType('atmos_plus', ['128k', '320k', 'flac', 'hires']), 'hires')
  assert.equal(getDeclaredMusicType('hires', ['128k', '320k', 'flac24bit', 'master']), 'flac24bit')
  assert.equal(getDeclaredMusicType('flac', ['128k', '320k']), '320k')
  assert.equal(getDeclaredMusicType('master', []), '128k')
})

test('declared try list starts at the chosen tier and keeps declared tiers without metadata', () => {
  const all = ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master']
  assert.deepEqual(getDeclaredTryQualityList('master', all), ['master', 'atmos_plus', 'atmos', 'hires', 'flac24bit', 'flac', '320k', '128k'])
  assert.deepEqual(getDeclaredTryQualityList('hires', all), ['hires', 'flac24bit', 'flac', '320k', '128k'])
  assert.deepEqual(getDeclaredTryQualityList('master', ['128k', '320k', 'flac', 'hires']), ['hires', 'flac', '320k', '128k'])
  assert.deepEqual(getDeclaredTryQualityList('128k', all), ['128k'])
})

test('quality check samples prefer metadata matches but fall back to any search results', () => {
  const list = [
    { name: 'a', types: [{ type: '128k' }], _types: { '128k': {} } },
    { name: 'b', types: [{ type: '320k' }], _types: { '320k': {} } },
    { name: 'c', types: [{ type: 'flac24bit' }], _types: { flac24bit: {} } },
  ]
  assert.deepEqual(selectQualityCheckSamples(list, 'master').map(item => item.name), ['c', 'a'])
  assert.deepEqual(selectQualityCheckSamples(list, 'atmos_plus').map(item => item.name), ['c', 'a'])
  assert.deepEqual(selectQualityCheckSamples(list, '320k').map(item => item.name), ['b', 'a'])
  assert.deepEqual(selectQualityCheckSamples([{ name: 'x' }, { name: 'y' }, { name: 'z' }], 'master').map(item => item.name), ['x', 'y'])
  assert.deepEqual(selectQualityCheckSamples([], 'master'), [])
})

test('quality check accepts a valid URL but rejects a downgraded actual type', () => {
  assert.equal(isQualityCheckResponseSupported('https://example.com/a.flac', 'master'), true)
  assert.equal(isQualityCheckResponseSupported({ url: 'https://example.com/a.flac' }, 'master'), true)
  assert.equal(isQualityCheckResponseSupported({ url: 'https://example.com/a.flac', type: 'master' }, 'master'), true)
  assert.equal(isQualityCheckResponseSupported({ url: 'https://example.com/a.flac', type: 'flac' }, 'master'), false)
  assert.equal(isQualityCheckResponseSupported({ url: 'javascript:alert(1)', type: 'master' }, 'master'), false)
  assert.equal(isQualityCheckResponseSupported({ url: '', type: 'master' }, 'master'), false)
  assert.equal(isQualityCheckResponseSupported(null, 'master'), false)
})

test('custom source capabilities alone do not create selectable song tiers', () => {
  const all = ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master']
  const info = { meta: { qualitys: [{ type: '128k' }, { type: '320k' }], _qualitys: { '128k': {}, '320k': { size: '8 MB' } } } }
  const options = getDownloadQualityOptions(info, all)
  assert.deepEqual(options.map(item => item.type), all.slice(0, 2))
  assert.deepEqual(getUnconfirmedQualities(all, options), all.slice(2))
  assert.equal(options.find(item => item.type === '320k').size, '8 MB')
  assert.equal(options.find(item => item.type === 'master'), undefined)
})

// ---------------------------------------------------------------------------
// worker getMusicType (actual production module with aliases resolved)
// ---------------------------------------------------------------------------

const workerUtils = createLoader()(path.join(srcRoot, 'renderer/worker/download/utils.ts'))
const allQualitys = ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master']

test('getMusicType uses declared tiers without checking song metadata', () => {
  const sparseMeta = { source: 'wy', meta: { _qualitys: { '128k': {} } } }
  for (const type of ['hires', 'atmos', 'atmos_plus', 'master']) {
    assert.equal(workerUtils.getMusicType(sparseMeta, type, { wy: allQualitys }), type)
  }
  assert.equal(workerUtils.getMusicType({ source: 'wy', meta: {} }, 'master', { wy: allQualitys }), 'master')
})

test('getMusicType degrades to a declared tier when the requested tier is not declared', () => {
  const sparseMeta = { source: 'wy', meta: { _qualitys: { '128k': {} } } }
  assert.equal(workerUtils.getMusicType(sparseMeta, 'master', { wy: ['128k', '320k', 'flac', 'flac24bit', 'hires'] }), 'hires')
  assert.equal(workerUtils.getMusicType(sparseMeta, 'atmos_plus', { wy: ['128k', '320k', 'flac', 'flac24bit', 'hires'] }), 'hires')
  assert.equal(workerUtils.getMusicType(sparseMeta, 'hires', { wy: ['128k', '320k', 'flac'] }), 'flac')
  assert.equal(workerUtils.getMusicType(sparseMeta, 'master', { wy: [] }), '128k')
  assert.equal(workerUtils.getMusicType(sparseMeta, 'master', {}), 'master')
})

// ---------------------------------------------------------------------------
// renderer getTryQualityList (actual production module with renderer stores mocked)
// ---------------------------------------------------------------------------

function loadCoreMusicUtils() {
  const qualityList = { value: {} }
  const appSetting = { 'player.playQuality': 'master' }
  const mocks = {
    '@renderer/store': { apiSource: { value: 'user_api_test' }, qualityList },
    '@common/sourceRoutes': { isAccountFirst: () => false },
    '@renderer/store/utils': { assertApiSupport: () => true },
    '@renderer/utils/musicSdk': {},
    '@renderer/utils/musicCover': { getMusicCoverUrl: async() => '' },
    '@renderer/utils/ipc': { getMusicUrl: async() => null, getPlayerLyric: async() => null },
    '@renderer/store/setting': { appSetting },
    '@renderer/utils': { langS2T: value => value, toNewMusicInfo: value => value, toOldMusicInfo: value => value },
    '@renderer/utils/message': { requestMsg: {} },
    '@renderer/utils/musicSdk/api-source': { apis: () => ({}) },
    '@renderer/utils/requestContext': { awaitRequest: async value => await value, shareRequest: (map, key, fn) => fn(), throwIfRequestCancelled: () => {} },
    '@renderer/utils/musicSdk/requestCache': { createRequestCache: () => Object.assign(() => Promise.resolve(null), { clear() {} }) },
    '@common/musicFree': {
      isMusicFreeMediaUrl: () => false,
      isMusicFreeSource: source => typeof source === 'string' && /^musicfree_[a-f\d]{24}$/.test(source),
      MUSIC_FREE_QUALITIES: ['flac', '320k', '192k', '128k'],
    },
    '@common/qmc': { isQmcStreamUrl: () => false },
  }
  const utils = createLoader(mocks)(path.join(srcRoot, 'renderer/core/music/utils.ts'))
  return { utils, qualityList }
}

const coreMusic = loadCoreMusicUtils()

test('getTryQualityList prefers declared tiers over sparse metadata', () => {
  coreMusic.qualityList.value = { wy: allQualitys }
  const info = { source: 'wy', meta: { _qualitys: { '128k': {}, flac: {} } } }
  assert.deepEqual(coreMusic.utils.getTryQualityList('master', info), ['master', 'atmos_plus', 'atmos', 'hires', 'flac24bit', 'flac', '320k', '128k'])
  assert.deepEqual(coreMusic.utils.getTryQualityList('hires', info), ['hires', 'flac24bit', 'flac', '320k', '128k'])
})

test('getTryQualityList filters by the declared list and keeps the 128k fallback', () => {
  coreMusic.qualityList.value = { wy: ['128k', '320k', 'flac', 'hires'] }
  const info = { source: 'wy', meta: { _qualitys: { '128k': {} } } }
  assert.deepEqual(coreMusic.utils.getTryQualityList('master', info), ['hires', 'flac', '320k', '128k'])
  assert.deepEqual(coreMusic.utils.getTryQualityList('atmos', info), ['hires', 'flac', '320k', '128k'])
})

test('getTryQualityList keeps metadata gating when no source declares qualities', () => {
  coreMusic.qualityList.value = {}
  const info = { source: 'wy', meta: { _qualitys: { hires: {}, flac: {}, '128k': {} } } }
  assert.deepEqual(coreMusic.utils.getTryQualityList('master', info), ['hires', 'flac', '128k'])
  assert.deepEqual(coreMusic.utils.getTryQualityList('master', { source: 'wy', meta: { _qualitys: { '128k': {} } } }), ['128k'])
})

// ---------------------------------------------------------------------------
// preload source-info filtering (used to truncate per-platform quality lists)
// ---------------------------------------------------------------------------

function loadPreload() {
  const electron = {
    contextBridge: { exposeInMainWorld() {} },
    ipcRenderer: { on() {}, send() {} },
    webFrame: { executeJavaScript: async() => {} },
  }
  return createLoader({
    electron,
    '@common/utils/needleRequest': { createProxyAgentPool: () => () => undefined, requestWithDeadline: () => ({ abort() {} }) },
    '@common/utils/requestContext': { getRequestSignal: () => undefined, withRequestScope: async fn => await fn() },
    '@common/sensitive': { installConsoleRedaction() {} },
    '@common/userApiResponse': { normalizeUserApiMusicUrlResponse: value => value },
    '@common/userApiUpdates': { safeSourceUrl: value => value },
  })(path.join(srcRoot, 'main/modules/userApi/renderer/preload.js'))
}

const preload = loadPreload()

test('preload passes all eight declared quality tiers for every online platform', () => {
  const sources = {}
  for (const source of ['kw', 'kg', 'tx', 'wy', 'mg']) {
    sources[source] = { type: 'music', actions: ['musicUrl', 'lyric'], qualitys: [...allQualitys] }
  }
  sources.local = { type: 'music', actions: ['musicUrl', 'lyric', 'pic'], qualitys: [...allQualitys] }
  const result = preload.getUserApiSourceInfo({ sources })
  for (const source of ['kw', 'kg', 'tx', 'wy', 'mg']) {
    assert.deepEqual(result.sources[source].qualitys, allQualitys)
    assert.deepEqual(result.sources[source].actions, ['musicUrl'])
  }
  assert.deepEqual(result.sources.local.qualitys, [])
  assert.deepEqual(result.sources.local.actions, ['musicUrl', 'lyric', 'pic'])
})

test('preload only returns tiers the source declared and ignores unsupported sources', () => {
  const result = preload.getUserApiSourceInfo({
    sources: {
      wy: { type: 'music', actions: ['musicUrl'], qualitys: ['master', '128k', 'master', 'bogus'] },
      tx: { type: 'lyric', actions: ['musicUrl'], qualitys: allQualitys },
      unknown: { type: 'music', actions: ['musicUrl'], qualitys: allQualitys },
    },
  })
  assert.deepEqual(result.sources.wy.qualitys, ['128k', 'master'])
  assert.equal(result.sources.tx, undefined)
  assert.equal(result.sources.unknown, undefined)
})
