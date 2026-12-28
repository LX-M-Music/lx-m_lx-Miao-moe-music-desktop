// Run with: node test/download-load-balance.test.mjs
// Covers download-only multi-source load balancing: per-platform pool token
// parsing, round-robin distribution, fallback on failures and the declared
// quality degradation sent to each selected custom source.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { compileFunction } from 'node:vm'
import ts from 'typescript'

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

const appSetting = {
  'download.loadBalance': true,
  'download.loadBalanceSources': [],
}
const providerMap = new Map()
const store = { checkedExtraTiers: new WeakMap(), userApi: { apis: {} } }
const calls = []
const loader = createLoader({
  '@renderer/store': store,
  '@renderer/core/apiSource': { loadBalanceProviderStatus: providerMap, providerStatus: new Map() },
  '@renderer/core/userApiApis': {
    createUserApiSourceApis: apiInfo => ({ apis: apiInfo.fakeApis, qualitys: {} }),
  },
  '@renderer/store/setting': { appSetting },
  '@renderer/utils/ipc': {
    sendUserApiRequest: async() => {},
    createQmcStream: async() => 'http://127.0.0.1/qmc',
    userApiRequestCancel: () => {},
  },
  '@renderer/utils': { toOldMusicInfo: info => info },
  '@renderer/utils/requestContext': {
    awaitRequest: async request => await (request?.promise ?? request),
    throwIfRequestCancelled: () => {},
    withRequestDeadline: async(timeout, run) => await run(),
  },
})
const load = rel => loader(path.join(srcRoot, rel))
const common = load('common/downloadLoadBalance.ts')
const balance = load('renderer/core/downloadLoadBalance.ts')
test('Kuwo extra tiers follow the tested script instance only', () => {
  const api = {}
  store.userApi.apis.kw = api
  store.checkedExtraTiers.set(api, ['atmos', 'master'])
  assert.deepEqual(balance.getDownloadTiers('kw', ['flac']), ['flac', 'atmos', 'master'])
  store.userApi.apis.kw = {}
  assert.deepEqual(balance.getDownloadTiers('kw', ['flac']), ['flac'])
})
const builder = load('renderer/core/userApiApis.ts')

const all = ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master']

const makeStatus = (id, name, qualitys, run) => ({
  status: true,
  apiInfo: {
    id,
    name,
    allowShowUpdateAlert: false,
    description: '',
    script: '',
    sources: { wy: { name: 'wy', type: 'music', actions: ['musicUrl'], qualitys } },
    fakeApis: {
      wy: {
        getMusicUrl: (song, type) => {
          calls.push({ id, type, songId: song.id })
          return run(type)
        },
      },
    },
  },
})
const musicInfo = { id: 'song_1', source: 'wy', name: 'Song', singer: 'Singer', meta: {} }

test('load-balance settings parse only public user_api platform tokens', () => {
  const setting = {
    ...appSetting,
    'download.loadBalance': true,
    'download.loadBalanceSources': [
      'wy:user_api_a', 'wy:user_api_b', 'wy:user_api_a', 'wy:not-an-api', 'wy:user_api_bad:colon',
      'tx:user_api_c', 'local:user_api_d',
    ],
  }
  assert.deepEqual(common.getLoadBalanceSourceIds(setting, 'wy'), ['user_api_a', 'user_api_b'])
  assert.deepEqual(common.getLoadBalanceSourceIds(setting, 'tx'), ['user_api_c'])
  assert.deepEqual(common.getLoadBalanceSourceIds(setting, 'kg'), [])
  assert.deepEqual(common.getLoadBalanceApiIds(setting), ['user_api_a', 'user_api_b', 'user_api_c'])
  assert.deepEqual(common.getLoadBalanceApiIds({ ...setting, 'download.loadBalance': false }), [])
  assert.equal(common.isDownloadLoadBalanceEnabled({ 'download.loadBalance': false }), false)
  assert.equal(common.isDownloadLoadBalanceEnabled({ 'download.loadBalance': true }), true)
  assert.equal(common.loadBalanceToken('wy', 'user_api_a'), 'wy:user_api_a')
})

test('round robin distributes download URL requests across selected custom sources', async() => {
  appSetting['download.loadBalance'] = true
  appSetting['download.loadBalanceSources'] = ['wy:user_api_a', 'wy:user_api_b', 'wy:user_api_c']
  providerMap.clear()
  calls.length = 0
  for (const [id, name] of [['user_api_a', 'A'], ['user_api_b', 'B'], ['user_api_c', 'C']]) {
    providerMap.set(id, makeStatus(id, name, all, type => Promise.resolve({ url: `https://example.test/${name}.${type}`, type })))
  }
  balance.resetDownloadLoadBalanceRuntime()
  const urls = []
  for (let i = 0; i < 4; i++) urls.push(await balance.getDownloadLoadBalanceUrl({ musicInfo, quality: 'master' }))
  assert.deepEqual(calls.map(call => call.id), ['user_api_a', 'user_api_b', 'user_api_c', 'user_api_a'])
  assert.deepEqual(calls.map(call => call.type), ['master', 'master', 'master', 'master'])
  assert.deepEqual(urls, [
    'https://example.test/A.master',
    'https://example.test/B.master',
    'https://example.test/C.master',
    'https://example.test/A.master',
  ])
})

test('a failed source falls back to the next one and the cursor advances past the winner', async() => {
  appSetting['download.loadBalance'] = true
  appSetting['download.loadBalanceSources'] = ['wy:user_api_a', 'wy:user_api_b', 'wy:user_api_c']
  providerMap.clear()
  calls.length = 0
  providerMap.set('user_api_a', makeStatus('user_api_a', 'A', all, () => Promise.reject(new Error('upstream failed'))))
  providerMap.set('user_api_b', makeStatus('user_api_b', 'B', all, type => Promise.resolve({ url: 'https://example.test/B', type })))
  providerMap.set('user_api_c', makeStatus('user_api_c', 'C', all, type => Promise.resolve({ url: 'https://example.test/C', type })))
  balance.resetDownloadLoadBalanceRuntime()
  assert.equal(await balance.getDownloadLoadBalanceUrl({ musicInfo, quality: 'master' }), 'https://example.test/B')
  assert.deepEqual(calls.map(call => call.id), ['user_api_a', 'user_api_b'])
  calls.length = 0
  assert.equal(await balance.getDownloadLoadBalanceUrl({ musicInfo, quality: 'master' }), 'https://example.test/C')
  assert.deepEqual(calls.map(call => call.id), ['user_api_c'])
})

test('pool only includes selected sources whose runtime declares musicUrl for that platform', async() => {
  appSetting['download.loadBalance'] = true
  appSetting['download.loadBalanceSources'] = ['wy:user_api_a', 'wy:user_api_b', 'wy:user_api_c']
  providerMap.clear()
  calls.length = 0
  providerMap.set('user_api_a', makeStatus('user_api_a', 'A', all, type => Promise.resolve({ url: 'https://example.test/A', type })))
  const lyricOnly = makeStatus('user_api_b', 'B', all, () => Promise.resolve({ url: 'https://example.test/B', type: 'master' }))
  lyricOnly.apiInfo.sources.wy.actions = ['lyric']
  providerMap.set('user_api_b', lyricOnly)
  providerMap.set('user_api_c', makeStatus('user_api_c', 'C', all, type => Promise.resolve({ url: 'https://example.test/C', type })))
  balance.resetDownloadLoadBalanceRuntime()
  const pool = balance.getDownloadLoadBalancePool('wy')
  assert.deepEqual(pool.map(item => item.apiId), ['user_api_a', 'user_api_c'])
  assert.equal(await balance.getDownloadLoadBalanceUrl({ musicInfo, quality: 'master' }), 'https://example.test/A')
  assert.deepEqual(calls.map(call => call.id), ['user_api_a'])
})

test('requested quality degrades to what each pool source declared; disabled returns null', async() => {
  appSetting['download.loadBalance'] = true
  appSetting['download.loadBalanceSources'] = ['wy:user_api_a']
  providerMap.clear()
  calls.length = 0
  providerMap.set('user_api_a', makeStatus('user_api_a', 'A', ['128k', '320k', 'flac'], type => Promise.resolve({ url: 'https://example.test/A', type })))
  balance.resetDownloadLoadBalanceRuntime()
  await balance.getDownloadLoadBalanceUrl({ musicInfo, quality: 'master' })
  assert.equal(calls[0].type, 'flac')

  appSetting['download.loadBalance'] = false
  calls.length = 0
  balance.resetDownloadLoadBalanceRuntime()
  assert.equal(await balance.getDownloadLoadBalanceUrl({ musicInfo, quality: 'master' }), null)
  assert.equal(calls.length, 0)
  appSetting['download.loadBalance'] = true
})

test('an exact request never initiates the lower-quality pool passes', async() => {
  appSetting['download.loadBalance'] = true
  appSetting['download.loadBalanceSources'] = ['wy:user_api_a', 'wy:user_api_b']
  providerMap.clear()
  calls.length = 0
  providerMap.set('user_api_a', makeStatus('user_api_a', 'A', all, async() => ({ url: 'lower', type: 'atmos' })))
  providerMap.set('user_api_b', makeStatus('user_api_b', 'B', ['atmos'], async() => ({ url: 'lower', type: 'atmos' })))
  balance.resetDownloadLoadBalanceRuntime()
  assert.equal(await balance.getDownloadLoadBalanceResult({ musicInfo, quality: 'master', exactQuality: true }), null)
  assert.deepEqual(calls.map(call => [call.id, call.type]), [['user_api_a', 'master']])
})

test('runtime API builder sends an explicit apiId only for pooled requests', async() => {
  const requests = []
  const apiInfo = {
    id: 'user_api_a',
    name: 'A',
    allowShowUpdateAlert: false,
    description: '',
    script: '',
    sources: { wy: { name: 'wy', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k'] } },
  }
  const send = async params => {
    requests.push(params)
    return { data: { url: 'https://example.test/A.128k', type: '128k' } }
  }
  const pooled = builder.createUserApiSourceApis(apiInfo, send, 'user_api_a').apis
  const pooledResult = await pooled.wy.getMusicUrl({ id: 'song_1' }, '128k').promise
  assert.deepEqual(pooledResult, { type: '128k', url: 'https://example.test/A.128k' })
  assert.equal(requests[0].apiId, 'user_api_a')
  assert.equal(requests[0].data.source, 'wy')
  assert.equal(requests[0].data.action, 'musicUrl')
  assert.deepEqual(requests[0].data.info, { type: '128k', musicInfo: { id: 'song_1' } })

  const active = builder.createUserApiSourceApis(apiInfo, send).apis
  await active.wy.getMusicUrl({ id: 'song_2' }, '320k').promise
  assert.equal(Object.hasOwn(requests[1], 'apiId'), false)
  assert.equal(requests[1].data.info.type, '320k')
})
