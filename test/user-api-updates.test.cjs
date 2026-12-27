// Run with node --test test/user-api-updates.test.cjs; no network or Electron required.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { readFileSync } = require('node:fs')
const { compileFunction } = require('node:vm')
const ts = require('typescript')

// Compile local project modules only. Remote test fixtures remain strings.
function load(file, imports = {}) {
  const src = readFileSync(path.join(__dirname, '../src', file), 'utf8')
  const { outputText } = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } })
  const exports = {}
  compileFunction(outputText, ['exports', 'require'])(exports, id => {
    if (id.startsWith('node:')) return require(id)
    assert.ok(Object.hasOwn(imports, id), `Unexpected import: ${id}`)
    return imports[id]
  })
  return exports
}
const helpers = load('common/userApiUpdates.ts')
const musicFree = load('common/musicFree.ts')
const url = 'https://raw.githubusercontent.com/example/plugin/main/source.js'

test('strict origin, version and static metadata checks', () => {
  assert.equal(helpers.trustedUpdateUrl(url), url)
  for (const blocked of ['http://raw.githubusercontent.com/x.js', 'https://foo@cdn.jsdelivr.net/a.js', 'https://127.0.0.1/a.js', 'https://gitee.com.evil.invalid/a.js', 'https://gitee.com:9443/a.js', `${url}?token=test`, `${url}#fragment`]) assert.throws(() => helpers.trustedUpdateUrl(blocked))
  assert.equal(helpers.isNewerVersion('v1.10.0', '1.9.0'), true)
  assert.equal(helpers.isNewerVersion('1.1', '1.1.0'), false)
  assert.equal(helpers.isNewerVersion('1.1', '2'), false)
  assert.throws(() => helpers.isNewerVersion('bad', '1.0'))
  assert.throws(() => helpers.musicFreePreview('module.exports = { platform: name(), version: getVersion() }'))
})

test('check never executes code, install requires matching content and affirmative consent', async() => {
  const id = 'musicfree_' + '1'.repeat(24)
  const source = { name: 'Test', id, version: '1.0' }
  const params = { id, version: source.version, url }
  const event = { sender: {} }
  let script = "throw new Error('must not run'); module.exports = { platform: 'Test', version: '2.0' }"
  let handler, approved = false, installs = 0, prompts = 0
  const { registerSourceUpdates } = load('main/modules/userApi/updates.ts', {
    '@common/userApiUpdates': helpers,
    '@common/musicFree': musicFree,
    '@common/mainIpc': { mainHandle: (_, fn) => { handler = fn } },
    '../sourcePlugins/network': { sourceRequest: () => ({ promise: Promise.resolve({ body: script, statusCode: 200 }) }) },
    './utils': {},
    electron: {
      BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
      dialog: { showMessageBox: async(_, options) => { prompts++; assert.equal(options.defaultId, 0); return { response: Number(approved) } } },
    },
  })
  registerSourceUpdates({ list: () => [source], install: async(_, content, origin, target) => {
    assert.equal(content, script)
    assert.equal(origin, url)
    assert.equal(target.id, id)
    installs++
  } })
  const result = await handler({ event, params })
  assert.equal(result.version, '2.0')
  assert.equal(prompts, 0)
  assert.equal(installs, 0)
  const install = () => handler({ event, params: { ...params, digest: result.digest } })
  await install()
  assert.equal(prompts, 1)
  assert.equal(installs, 0)
  approved = true
  await install()
  assert.equal(installs, 1)
  script += ';'
  await assert.rejects(install, /脚本在检查后已变化/)
  script = script.replace('Test', 'Other')
  await assert.rejects(install, /名称/)
  assert.equal(prompts, 2)
  assert.equal(installs, 1)
})

test('LX update retains ID and preferences, rejects stale updates', async() => {
  let state = { userApis: [{ id: 'user_api_test', name: 'Test', version: '1.0', allowShowUpdateAlert: false, script: 'initial' }] }
  const store = { get: key => state[key], update: async fn => { state = fn(state) } }
  const api = load('main/modules/userApi/utils.ts', { './config': {}, '@common/constants': { STORE_NAMES: {} }, '@main/utils/store': () => store })
  const target = { id: 'user_api_test', version: '1.0', nextVersion: '2.0' }
  const script = '/**\n * @name Test\n * @version 2.0\n */\nthrow new Error()'
  await api.importApi(script, target)
  assert.equal(state.userApis.length, 1)
  assert.equal(state.userApis[0].id, target.id)
  assert.equal(state.userApis[0].version, '2.0')
  assert.equal(state.userApis[0].allowShowUpdateAlert, false)
  await assert.rejects(api.importApi(script + ';', target), /更新目标已变化/)
  assert.equal(await api.getScript(target.id), script)
})

test('daily checks require opt-in and never request installation; URL changes revoke permission', async() => {
  const timers = []
  const requests = []
  const data = new Map()
  const api = { id: 'user_api_test', name: 'Test', version: '1.0' }
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout: fn => timers.push(fn), setInterval: fn => timers.push(fn) } })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: id => data.get(id), setItem: (id, value) => data.set(id, value), removeItem: id => data.delete(id) } })
  try {
    const updater = load('renderer/core/userApiUpdates.ts', {
      '@common/userApiUpdates': helpers,
      '@common/utils/vueTools': require('vue'),
      '@renderer/store': { userApi: { list: [api] } },
      '@renderer/store/musicFree': { musicFreePlugins: { value: [] } },
      '@renderer/core/apiSource': {},
      '@renderer/plugins/Toast': () => {},
      '@common/rendererIpc': { rendererInvoke: async(_, request) => { requests.push(request); return { version: '2.0', digest: '1'.repeat(64) } } },
    })
    updater.rememberUpdateUrl(api.id, url)
    updater.startUserApiUpdateChecks()
    updater.startUserApiUpdateChecks()
    assert.equal(timers.length, 2)
    timers[0]()
    assert.equal(requests.length, 0)
    updater.toggleAutoCheck(api, true)
    await new Promise(resolve => setImmediate(resolve))
    timers[1]()
    assert.equal(requests.length, 1)
    const state = updater.updateRows.value[0].state
    state.checked = 0
    timers[1]()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(requests.length, 2)
    assert.ok(requests.every(req => !req.digest))
    updater.editUpdateUrl(api, url.replace('source.js', 'other.js'))
    assert.equal(state.auto, false)
    assert.equal(state.candidate, undefined)
  } finally {
    for (const [key, descriptor] of [['window', previousWindow], ['localStorage', previousStorage]]) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})
