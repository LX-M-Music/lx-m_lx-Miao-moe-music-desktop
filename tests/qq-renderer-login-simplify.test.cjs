const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')
const { test } = require('node:test')

const load = (file, imports, globals = {}) => {
  const content = fs.readFileSync(file, 'utf8')
  const source = file.endsWith('.vue') ? content.match(/<script setup lang="ts">([\s\S]+?)<\/script>/)[1] : content
  const module = { exports: {} }
  const code = ts.transpileModule(source + (file.endsWith('.vue') ? '\nexport { handleLoginChanged }' : ''), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  vm.runInNewContext(code, { exports: module.exports, require: name => imports[name] ?? {}, ...globals }, { filename: file })
  return module.exports
}

const deferred = () => {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

const fixture = (initHomeFeed = async() => {}) => {
  const initial = deferred()
  const calls = []
  let queryCount = 0
  let notify
  let mount
  let hasWy = false
  const noop = () => {}
  const ipc = {
    onSettingChanged: noop,
    onQQLoginChanged(listener) { notify = snapshot => listener({ params: snapshot }) },
    getQQLoginContext() { queryCount++; return initial.promise },
    onFocus: noop,
    onThemeChange: noop,
  }
  const vueTools = { ...vue, onBeforeUnmount: noop, onMounted: cb => { mount = cb } }
  const cookieManager = {
    COOKIE_SOURCES: ['tx', 'wy'],
    SOURCE_NAME: {},
    hasCookie: source => source === 'wy' && hasWy,
    isCookieValid: () => true,
  }
  const imports = {
    '@common/utils/vueTools': vueTools,
    '@common/utils/vueRouter': { useRouter: noop, useRoute: noop },
    '@renderer/utils/ipc': ipc,
    '@renderer/utils/cookieManager': cookieManager,
    '@renderer/store/setting': { isShowAnimation: vue.ref(false) },
    '@renderer/store/home': {
      feedSources: ['tx', 'wy'], initHomeFeed,
      getAndSetHomeFeed: (...args) => { calls.push(args) },
    },
    '@common/hotKey': { HOTKEY_COMMON: Object.fromEntries(['min', 'hide_toggle', 'close', 'fullscreen_toggle'].map(key => [key, { action: key }])) },
  }
  const store = imports['@renderer/store/loginStatus'] = load('src/renderer/store/loginStatus.ts', imports)
  const event = { on: noop }
  load('src/renderer/core/useApp/useEventListener.ts', imports, {
    window: { key_event: event, app_event: event },
    document: { documentElement: { classList: { contains: () => false, add: noop } }, body: { addEventListener: noop } },
  }).default()
  const home = load('src/renderer/views/Home/HomeModern.vue', imports)
  return {
    calls, initial, store, mount,
    notify: (state, version, sequence) => notify({ state, version, sequence }),
    haveWyCookie: () => { hasWy = true },
    queryCount: () => queryCount,
    handleLoginChanged: home.handleLoginChanged,
  }
}

test('QQ status uses one initial query, rejects a stale snapshot, and skips QQ IPC during other platform refreshes', async() => {
  const f = fixture()
  f.notify('valid', 2, 3)
  f.initial.resolve({ state: 'none', version: 1, sequence: 2 })
  await f.mount()
  f.haveWyCookie()
  f.store.refreshLoginStatus()
  f.handleLoginChanged('wy')
  await vue.nextTick()
  assert.equal(f.queryCount(), 1)
  assert.equal(f.store.qqLoginVersion.value, 2)
  assert.equal(f.store.loginStatus.tx, 'valid')
  assert.equal(f.store.loginStatus.wy, 'valid')
  assert.deepEqual(f.calls, [['tx'], ['wy'], ['wy', true]])
})

test('QQ modal and account event share one home refresh, including same-state account switches but not renewal', async() => {
  const f = fixture()
  f.initial.resolve({ state: 'none', version: 1, sequence: 1 })
  await vue.nextTick()
  await f.mount()
  f.calls.length = 0
  f.notify('checking', 2, 2)
  f.notify('valid', 2, 3)
  await vue.nextTick()
  f.handleLoginChanged('tx')
  assert.deepEqual(f.calls, [['tx', true]])
  f.notify('valid', 2, 3)
  await vue.nextTick()
  assert.deepEqual(f.calls, [['tx', true]])
  f.notify('checking', 3, 4)
  f.notify('valid', 3, 5)
  await vue.nextTick()
  assert.deepEqual(f.calls, [['tx', true], ['tx', true]])
  f.notify('none', 4, 6)
  await vue.nextTick()
  assert.deepEqual(f.calls, [['tx', true], ['tx', true], ['tx', true]])
})

test('QQ login during home cache initialization only loads once after cache initialization', async() => {
  const cache = deferred()
  const f = fixture(() => cache.promise)
  const mounted = f.mount()
  f.notify('valid', 1, 1)
  await vue.nextTick()
  assert.deepEqual(f.calls, [])
  cache.resolve()
  await mounted
  assert.deepEqual(f.calls, [['tx'], ['wy']])
})


test('upstream account status reuses checks and ignores outdated login results without duplicate QQ validation', async () => {
  const fs = require('node:fs')
  const vm = require('node:vm')
  const ts = require('typescript')
  const vue = require('vue')

  const cookie = { 'cookie.tx': 'qq-key', 'cookie.wy': 'wy-key-A', 'cookie.kg': '' }
  const appSetting = vue.reactive(cookie)
  let calls = []
  const source = fs.readFileSync('src/renderer/store/loginStatus.ts','utf8')
  const sourceOut = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},reportDiagnostics:true})
  assert.equal(sourceOut.diagnostics.length,0)
  const imports = {
    '@common/utils/vueTools': vue,
    '@renderer/utils/cookieManager': {COOKIE_SOURCES:['tx','wy','kg'],hasCookie:id=>!!appSetting['cookie.'+id],isCookieValid:id=>!!appSetting['cookie.'+id]},
    '@renderer/store/setting':{appSetting,updateSetting: async data=>Object.assign(appSetting,data)},
    '@renderer/utils/cookieSync':{checkCookiePlaylists(id){let resolve;const promise=new Promise(r=>{resolve=r});calls.push({id,cookie:appSetting['cookie.'+id],resolve});return promise}},
    '@renderer/utils/ipc':{clearWebDAVCookie:async id=>{appSetting['cookie.'+id]='';return true}},
  }
  const module={exports:{}}
  vm.runInNewContext(sourceOut.outputText,{exports:module.exports,require:id=>imports[id],Map})
  const m=module.exports
  m.applyQQLoginSnapshot({state:'valid',sequence:4,version:2})
  m.refreshLoginStatus()
  await m.checkAccount('tx',true)
  assert.equal(calls.length,0)
  assert.equal(m.loginStatus.tx,'valid')
  assert.equal(m.accountStatus.tx.status,'none')
  const a=m.checkAccount('wy'),same=m.checkAccount('wy',true)
  assert.equal(calls.length,1)
  appSetting['cookie.wy']='wy-key-B'
  const b=m.checkAccount('wy')
  assert.equal(calls.length,2)
  calls[1].resolve({status:'success'})
  await b
  assert.equal(m.accountStatus.wy.status,'valid')
  calls[0].resolve({status:'login_expired'})
  await Promise.all([a,same])
  assert.equal(m.accountStatus.wy.status,'valid')
  await m.checkAccount('wy')
  assert.equal(calls.length,2)
  m.recordAccountCheck('wy','wy-key-B','login_expired')
  assert.equal(m.accountStatus.wy.status,'expired')
  const late=m.checkAccount('wy',true)
  await m.clearCookie('wy')
  calls[2].resolve({status:'success'})
  await late
  assert.equal(m.accountStatus.wy.status,'none')
  m.recordAccountCheck('wy','wy-key-B','success')
  assert.equal(m.accountStatus.wy.status,'none')
  appSetting['cookie.wy']='wy-key-C'
  const failed=m.checkAccount('wy')
  calls[3].resolve({status:'failed'})
  await failed
  assert.equal(m.accountStatus.wy.status,'error')
  const retry=m.checkAccount('wy')
  calls[4].resolve({status:'success'})
  await retry
  assert.equal(m.accountStatus.wy.status,'valid')

})
