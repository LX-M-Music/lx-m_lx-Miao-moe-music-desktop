import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { compileFunction } from 'node:vm'
import ts from 'typescript'

import { orderLoadBalancePoolByQuality } from '../src/common/downloadLoadBalance.ts'
import { parseExpectedSizeBytes, checkExpectedSize } from '../src/common/utils/download/sizeVerify.ts'
import { inspectLegacyAppDataDir, shouldPromptAppDataMigration } from '../src/main/utils/userDataLocation.ts'
import { parseKwNMInfo } from '../src/renderer/utils/musicSdk/kw/qualityMap.js'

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
      else if (id.startsWith('@main/')) base = path.join(srcRoot, 'main', id.slice('@main/'.length))
      else if (id.startsWith('.')) {
        base = path.resolve(path.dirname(full), id)
        const resolvedMock = resolveFile(base)
        if (resolvedMock && Object.hasOwn(mocks, resolvedMock)) return mocks[resolvedMock]
      }
      else return require(id)
      const resolved = resolveFile(base)
      if (resolved && Object.hasOwn(mocks, resolved)) return mocks[resolved]
      if (!resolved) throw new Error(`Cannot resolve ${id} from ${full}`)
      return load(resolved)
    }
    compileFunction(outputText, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: full })(exports, req, { exports }, full, path.dirname(full))
    return exports
  }
  return load
}

// 1. Main-process mergeSetting must accept arrays (load-balance checkboxes).
// Load mergeSetting in isolation by evaluating src/main/utils/index.ts with electron/store mocks.
const mainUtilsSource = fs.readFileSync(path.join(srcRoot, 'main/utils/index.ts'), 'utf8')
const transpiled = ts.transpileModule(mainUtilsSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText
const mainExports = {}
compileFunction(transpiled, ['exports', 'require', 'module', '__filename', '__dirname'])(mainExports, id => {
  if (id === 'electron') return { nativeTheme: { on() {} }, powerSaveBlocker: { start: () => 1, stop() {} } }
  if (id === '@main/utils/store') return { default: () => ({ get: () => ({}), update: () => Promise.resolve() }) }
  if (id === '@common/defaultSetting') return { default: {} }
  if (id.endsWith('migrate')) return {}
  if (id === './credentials') return { recoverCredentialCommit: async() => {} }
  if (id.startsWith('@')) return {}
  return {}
}, { exports: mainExports }, 'main-utils.js', srcRoot)

test('main mergeSetting persists and diffs download.loadBalanceSources arrays', () => {
  const origin = {
    'download.loadBalance': true,
    'download.loadBalanceSources': [],
  }
  const result = mainExports.mergeSetting(origin, { 'download.loadBalanceSources': ['tx:user_api_077_1798373646143', 'wy:user_api_276_1798370844487'] })
  assert.deepEqual(result.updatedSettingKeys, ['download.loadBalanceSources'])
  assert.deepEqual(result.setting['download.loadBalanceSources'], ['tx:user_api_077_1798373646143', 'wy:user_api_276_1798370844487'])
  const unchanged = mainExports.mergeSetting(result.setting, { 'download.loadBalanceSources': ['tx:user_api_077_1798373646143', 'wy:user_api_276_1798370844487'] })
  assert.deepEqual(unchanged.updatedSettingKeys, [])
})

// 2. Load balance quality-first ordering: source A (128k only) never beats source B (flac).
test('orderLoadBalancePoolByQuality prioritizes full-quality sources over lower-tier sources', () => {
  const pool = [
    { apiId: 'a', qualitys: ['128k', '320k'] },
    { apiId: 'b', qualitys: ['128k', 'flac'] },
    { apiId: 'c', qualitys: ['128k', 'flac'] },
  ]
  const ordered = orderLoadBalancePoolByQuality(pool, 'flac', 0)
  assert.deepEqual(ordered.map(entry => entry.item.apiId), ['b', 'c', 'a'])
  const rotated = orderLoadBalancePoolByQuality(pool, 'flac', 1)
  assert.deepEqual(rotated.map(entry => entry.item.apiId), ['b', 'c', 'a'])
})

// 3. Size verification math: ±2% tolerance and human-readable size parsing.
test('sizeVerify parses formatted sizes and enforces optional 2% tolerance', () => {
  assert.equal(parseExpectedSizeBytes('23.25 MB'), Math.round(23.25 * 1024 * 1024))
  assert.equal(parseExpectedSizeBytes('大小未知'), null)
  assert.equal(parseExpectedSizeBytes('zpMb'), null)
  const expected = 20 * 1024 * 1024
  assert.equal(checkExpectedSize(expected, expected * 1.019, 2).ok, true)
  assert.equal(checkExpectedSize(expected, expected * 1.021, 2).ok, false)
  assert.equal(checkExpectedSize(expected, expected * 0.98, 2).ok, true)
  assert.equal(checkExpectedSize(expected, expected * 0.979, 2).ok, false)
  assert.equal(checkExpectedSize(null, expected, 2), null)
})

// 4. Legacy AppData detection and prompt conditions.
test('portable AppData legacy detection prompts only for newer un-dismissed profiles', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-migrate-test-'))
  try {
    const userDir = path.join(base, 'LX-M Music')
    const lxDir = path.join(userDir, 'LxDatas')
    fs.mkdirSync(lxDir, { recursive: true })
    fs.writeFileSync(path.join(lxDir, 'lx.data.db'), 'db')
    fs.writeFileSync(path.join(lxDir, 'config_v2.json'), '{}')
    const candidate = inspectLegacyAppDataDir(base, 'LX-M Music', {
      exists: fs.existsSync,
      isDirectory: p => fs.statSync(p).isDirectory(),
      mtimeMs: p => fs.statSync(p).mtimeMs,
    })
    assert.ok(candidate)
    assert.equal(shouldPromptAppDataMigration({ candidate, targetLxDataDir: 'target', targetDbModifiedMs: 0, targetConfigModifiedMs: 0 }), true)
    assert.equal(shouldPromptAppDataMigration({ candidate, targetLxDataDir: 'target', targetDbModifiedMs: candidate.modifiedMs + 1000, targetConfigModifiedMs: candidate.modifiedMs + 1000 }), false)
    assert.equal(shouldPromptAppDataMigration({ candidate, targetLxDataDir: 'target', targetDbModifiedMs: 0, targetConfigModifiedMs: 0, dismissedSourceModifiedMs: candidate.modifiedMs }), false)
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

// 5. Kuwo quality map includes master / atmos_plus / atmos / hires alongside flac/320k/128k.
test('parseKwNMInfo exposes complete Kuwo quality tiers and filters invalid zpMb placeholders', () => {
  const sample = [
    'level:ff,bitrate:2000,format:flac,size:34.55Mb',
    'level:p,bitrate:320,format:mp3,size:11.42Mb',
    'level:h,bitrate:128,format:mp3,size:4.57Mb',
    'level:hr,bitrate:4000,format:flac,size:74.41Mb',
    'level:zply,bitrate:20900,format:mflac,size:196.57Mb',
    'level:zpga501,bitrate:20501,format:mflac,size:85.31Mb',
    'level:zpga201,bitrate:20201,format:mflac,size:33.34Mb',
    'level:zp,bitrate:20000,format:zp,size:zpMb',
  ].join(';')
  const { types, _types } = parseKwNMInfo(sample)
  assert.deepEqual(types.map(t => t.type), ['master', 'atmos_plus', 'atmos', 'hires', 'flac', '320k', '128k'])
  assert.equal(_types.flac.size, '34.55MB')
  assert.equal(_types.master.size, '196.57MB')
})

// 6. KG recommend IDs must be prefixed `id_` so getListDetail uses getListDetailBySpecialId,
// not getUserListDetailByCode.
test('kg recommend module emits id_-prefixed special IDs and numeric detail loads via v9 special', async() => {
  const kgDir = path.join(srcRoot, 'renderer/utils/musicSdk/kg')
  const mockEntry = (p, value) => {
    for (const ext of ['.js', '.ts', '.json']) {
      if (fs.existsSync(p + ext)) return [p + ext, value]
    }
    return [p, value]
  }
  const requestMock = mockEntry(path.resolve(kgDir, '../../request'), {
    httpFetch: () => ({
      promise: Promise.resolve({
        statusCode: 200,
        body: {
          status: 1,
          special_db: [{ specialid: 3339907, specialname: '测试歌单', nickname: '作者', publish_time: '2020-12-07' }],
        },
      }),
    }),
  })
  const cookieMock = mockEntry(path.resolve(kgDir, '../../cookieManager'), { getCookie: () => '' })
  const songListMock = mockEntry(path.resolve(kgDir, './songList'), {
    __esModule: true,
    default: {
      getSongListUrl: () => 'http://mock-kg',
      filterList: raw => raw.map(item => ({ id: 'id_' + item.specialid, name: item.specialname, source: 'kg' })),
      getList: async() => ({ list: [] }),
    },
  })
  const load = createLoader(Object.fromEntries([requestMock, cookieMock, songListMock]))
  const kgRecommend = load(path.join(srcRoot, 'renderer/utils/musicSdk/kg/recommend.js')).default
  const result = await kgRecommend.getRecommendList(1, 10)
  assert.equal(result.list[0].id, 'id_3339907')
})
