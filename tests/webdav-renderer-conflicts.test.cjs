const assert = require('node:assert/strict')
const { test } = require('node:test')
const loadTypescript = require('./helpers/load-typescript.cjs')

const example = {
  identity: 'account-and-target',
  items: { playlists: { local: 'local', remote: 'remote', remoteMissing: false } },
}

function fixture(t, persisted = null, { appSetting = {} } = {}) {
  const oldWindow = global.window
  global.window = { i18n: { t: key => key } }
  t.after(() => { global.window = oldWindow })
  const replies = []
  const calls = []
  const actions = []
  const load = loadTypescript({
    '@common/utils/vueTools': { reactive: value => value },
    '@renderer/utils/ipc': {
      getWebDAVLastResult: async() => persisted,
      runWebDAV: async(operation, resolution, testConfig) => {
        calls.push(testConfig ? [operation, resolution, testConfig] : [operation, resolution])
        const result = replies.shift()
        if (result instanceof Error) throw result
        return { time: 123, operation, uploaded: [], downloaded: [], ...result }
      },
    },
    './setting': { appSetting },
    '@common/utils/errorMessage': { errorForTransport: error => error },
    './syncStatus': { beginSync: key => actions.push('begin:' + key), finishSync: key => actions.push('finish:' + key) },
  })
  return { ...load('src/renderer/store/webdav.ts'), replies, calls, actions }
}

test('testing a connection and a failed inspection do not clear pending conflicts or overwrite the last sync from inspection', async t => {
  const f = fixture(t, { success: true, operation: 'test', conflictSnapshot: example })
  await f.initWebDAVStatus()
  assert.deepEqual(f.webdav.pending, example)
  f.replies.push({ success: true }, new Error('network down'))
  await f.runWebDAVAction('test')
  assert.deepEqual(f.webdav.pending, example)
  const before = f.webdav.result
  const inspection = await f.runWebDAVAction('inspect')
  assert.equal(inspection.success, false)
  assert.deepEqual(f.webdav.pending, example)
  assert.equal(f.webdav.result, before)
  assert.deepEqual(f.actions, ['begin:webdav:test', 'finish:webdav:test'])
})

test('inspection returns exact fresh versions, resolution forwards only choices once', async t => {
  const f = fixture(t)
  const expected = {
    ...example,
    items: { ...example.items, settings: { local: 'tasks-local', remote: 'tasks-remote', remoteMissing: false } },
  }
  f.replies.push({ success: true, conflictSnapshot: expected }, { success: false, error: 'conflict', conflictSnapshot: example, downloaded: ['settings'] })
  const preview = await f.runWebDAVAction('inspect')
  const selection = { settings: 'remote' }
  await f.runWebDAVAction('resolve', { expected: preview.conflictSnapshot, selection })
  assert.deepEqual(f.calls, [['inspect', undefined], ['resolve', { expected, selection }]])
  assert.deepEqual(f.actions, ['begin:webdav', 'finish:webdav'])
  assert.deepEqual(f.webdav.pending, example)
  assert.deepEqual(f.webdav.result.downloaded, ['settings'])
  f.replies.push({ success: true })
  await f.runWebDAVAction('sync')
  assert.equal(f.webdav.pending, null)
})

test('playlist choices submit as one group while unrelated settings can submit first', async t => {
  const f = fixture(t)
  const first = 'c'.repeat(64)
  const second = 'd'.repeat(64)
  const expected = {
    ...example,
    items: {
      playlists: { ...example.items.playlists, target: 'target', base: 'base' },
      settings: { local: 'settings-local', remote: 'settings-remote', remoteMissing: false },
    },
  }
  const playlistConflicts = [
    { id: first, kind: 'name', title: 'Night Drive', local: 'Night Drive', remote: 'Morning Walk' },
    { id: second, kind: 'order', title: 'Favorites', local: 'B, A', remote: 'A, B' },
  ]
  f.replies.push({ success: true, conflictSnapshot: expected, playlistConflicts })
  const preview = await f.runWebDAVAction('inspect')
  assert.equal(f.buildWebDAVResolution(preview, {}, {}), undefined)
  assert.equal(f.buildWebDAVResolution(preview, { playlists: 'local' }, { [first]: 'remote' }), undefined)
  assert.deepEqual(f.buildWebDAVResolution(preview, { settings: 'remote' }, { [first]: 'remote' }), {
    expected, selection: { settings: 'remote' },
  })
  const ready = f.buildWebDAVResolution(preview, { settings: 'remote' }, { [first]: 'remote', [second]: 'local', stale: 'remote' })
  assert.deepEqual(ready, { expected, selection: { settings: 'remote' }, playlistChoices: { [first]: 'remote', [second]: 'local' } })
  f.replies.push({ success: true })
  await f.runWebDAVAction('resolve', ready)
  assert.deepEqual(f.calls.at(-1), ['resolve', ready])
  assert.equal(f.webdav.pending, null)
})

test('a previously unchosen reactive playlist row updates whether the whole group can submit', t => {
  const f = fixture(t)
  const { computed, reactive } = require('vue')
  const id = 'a'.repeat(64)
  const choices = reactive({})
  const preview = { conflictSnapshot: example, playlistConflicts: [{ id }] }
  const submission = computed(() => f.buildWebDAVResolution(preview, {}, choices))
  assert.equal(submission.value, undefined)
  choices[id] = 'local'
  assert.deepEqual(submission.value?.playlistChoices, { [id]: 'local' })
  delete choices[id]
  assert.equal(submission.value, undefined)
})

test('a whole playlist choice still works when the preview has no common snapshot', t => {
  const f = fixture(t)
  assert.deepEqual(f.buildWebDAVResolution({ conflictSnapshot: example }, { playlists: 'local' }, {}), {
    expected: example, selection: { playlists: 'local' },
  })
})

test('granular playlist choices are checked by the main IPC policy', () => {
  const policy = loadTypescript({ path: require('node:path'), os: require('node:os'), crypto: require('node:crypto'), 'electron-log/node': { hooks: [], error() {} } })('src/main/utils/ipcPolicy.ts')
  const url = 'file:///window/main.html'
  const sender = { mainFrame: { url }, once() {}, isDestroyed: () => false }
  const event = { sender, senderFrame: sender.mainFrame }
  policy.registerIpcWindow(sender, 'main', url)
  const digest = 'a'.repeat(64)
  const id = 'b'.repeat(64)
  const expected = {
    identity: digest,
    items: { playlists: { local: digest, remote: digest, target: digest, base: digest, remoteMissing: false } },
  }
  const send = resolution => policy.assertIpcRequest(event, 'winMain_webdav_action', { operation: 'resolve', resolution })
  assert.doesNotThrow(() => send({ expected, selection: {}, playlistChoices: { [id]: 'remote' } }))
  assert.doesNotThrow(() => send({ expected, selection: { playlists: 'local' } }))
  for (const resolution of [
    { expected, selection: { downloadTasks: 'remote' } },
    { expected: { ...expected, items: { downloadHistory: expected.items.playlists } }, selection: {} },
    { expected, selection: {}, playlistChoices: {} },
    { expected, selection: {}, playlistChoices: { bad_id: 'remote' } },
    { expected, selection: {}, playlistChoices: { [id]: 'both' } },
    { expected, selection: { playlists: 'local' }, playlistChoices: { [id]: 'remote' } },
    { expected: { ...expected, items: {} }, selection: {}, playlistChoices: { [id]: 'local' } },
  ]) assert.throws(() => send(resolution), { code: 'IPC_ARGUMENT_INVALID' })
})

test('WebDAV dialog compiles with the fine-grained choices and independent application controls', () => {
  const fs = require('node:fs')
  const { parse, compileScript, compileTemplate } = require('@vue/compiler-sfc')
  const filename = 'src/renderer/views/Setting/components/SettingSync/SyncWebDAV.vue'
  const parsed = parse(fs.readFileSync(filename, 'utf8'), { filename })
  assert.deepEqual(parsed.errors, [])
  const script = compileScript(parsed.descriptor, { id: 'webdav-conflict-ui' })
  const template = compileTemplate({
    source: parsed.descriptor.template.content,
    filename,
    id: 'webdav-conflict-ui',
    compilerOptions: { bindingMetadata: script.bindings },
  })
  assert.deepEqual(template.errors, [])
  assert.match(template.code, /setting__sync_webdav_playlist_remaining/)
  assert.match(template.code, /setting__sync_webdav_conflict_apply_scope/)
})

test('renderer store forwards the test draft only on explicit connectivity action', async t => {
  const f = fixture(t)
  const draft = { url: 'https://draft.invalid', username: 'draft', password: ' fixture ', directory: 'ordinary', playlistsDirectory: 'mobile' }
  f.replies.push({ success: true }, { success: true }, { success: false, error: 'auth' })
  assert.equal((await f.runWebDAVAction('test', undefined, draft)).success, true)
  await f.runWebDAVAction('sync')
  assert.equal((await f.runWebDAVAction('test', undefined, draft)).error, 'auth')
  assert.deepEqual(f.calls, [['test', undefined, draft], ['sync', undefined], ['test', undefined, draft]])
})

test('main IPC accepts an exact five-string draft solely in the explicit test request', () => {
  const policy = loadTypescript({ path: require('node:path'), os: require('node:os'), crypto: require('node:crypto'), 'electron-log/node': { hooks: [], error() {} } })('src/main/utils/ipcPolicy.ts')
  const url = 'file:///window/main.html'
  const sender = { mainFrame: { url }, once() {}, isDestroyed: () => false }
  const event = { sender, senderFrame: sender.mainFrame }
  policy.registerIpcWindow(sender, 'main', url)
  const draft = { url: 'https://draft.invalid', username: 'draft', password: ' fixture ', directory: 'ordinary', playlistsDirectory: 'mobile' }
  const send = params => policy.assertIpcRequest(event, 'winMain_webdav_action', params)
  assert.doesNotThrow(() => send('sync'))
  assert.throws(() => send({ operation: 'sync', skipDownloadRestore: true }), { code: 'IPC_ARGUMENT_INVALID' })
  assert.doesNotThrow(() => send('test'))
  assert.doesNotThrow(() => send({ operation: 'test', config: draft }))
  const { password: _, ...missing } = draft
  for (const request of [
    { operation: 'test', config: missing },
    { operation: 'test', config: { ...draft, password: 42 } },
    { operation: 'test', config: { ...draft, password: 'x'.repeat(8193) } },
    { operation: 'test', config: { ...draft, password: 'x\0y' } },
    { operation: 'test', config: { ...draft, extra: 'not allowed' } },
    { operation: 'test', config: draft, extra: true },
    { operation: 'upload', config: draft },
  ]) assert.throws(() => send(request), { code: 'IPC_ARGUMENT_INVALID' })
})

function configurationFixture({ clean = false, confirmed = true, failSave = false, autoSync } = {}) {
  const fs = require('node:fs')
  const ts = require('typescript')
  const { computed, reactive, watch, nextTick } = require('vue')
  const source = fs.readFileSync('src/renderer/views/Setting/components/SettingSync/SyncWebDAV.vue', 'utf8')
  const saved = { value: false }, saving = { value: false }, saveError = { value: '' }
  const disabled = { value: false }
  const connectionKeys = ['url', 'username', 'password', 'directory', 'playlistsDirectory']
  const old = Object.fromEntries(connectionKeys.map(key => ['sync.webdav.' + key, 'old-' + key]))
  if (autoSync !== undefined) Object.assign(old, { 'sync.webdav.enable': true, 'sync.webdav.settings': true, 'sync.webdav.autoSync': autoSync, 'sync.webdav.interval': 5 })
  const setting = reactive({ ...old })
  const form = reactive(clean
    ? Object.fromEntries(connectionKeys.map(key => [key, old['sync.webdav.' + key]]))
    : { url: ' https://draft.invalid ', username: 'new-user', password: ' new-password ', directory: ' ordinary ', playlistsDirectory: ' mobile ' })
  for (const key of connectionKeys) watch(() => setting['sync.webdav.' + key], value => { form[key] = value }, { flush: 'sync' })
  const dirty = computed(() => connectionKeys.some(key => form[key] !== setting['sync.webdav.' + key]))
  const calls = []
  const replies = []
  const targets = []
  const webdav = reactive({ busy: false, operation: null, result: null })
  const deps = {
    form, saved, saving, saveError, dirty, disabled, connectionKeys,
    t: value => value, formatError: error => String(error), getErrorInfo: error => error,
    updateSetting: async patch => {
      calls.push(['save', patch])
      if (failSave) throw new Error('save failed')
      Object.assign(setting, patch)
      await nextTick()
    },
    runWebDAVAction: async (operation, _resolution, config) => {
      calls.push(['action', operation, config])
      targets.push([operation, config?.directory ?? setting['sync.webdav.directory']])
      webdav.busy = true
      webdav.operation = operation
      try {
        const reply = replies.shift()
        webdav.result = typeof reply === 'function' ? await reply() : (reply ?? { success: true })
        return webdav.result
      } finally {
        webdav.busy = false
        webdav.operation = null
      }
    },
    dialog: { confirm: async () => { calls.push(['confirm']); return confirmed } },
    selected: { value: [] }, sectionNames: () => '',
    inspectConflicts: async () => calls.push(['inspect']),
    intervalInput: { value: '5' },
  }
  const code = ts.transpileModule(source.slice(source.indexOf('const saveConnection ='), source.indexOf('</script>')), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const api = new Function(...Object.keys(deps), code + '\nreturn { saveConnection, run }')(...Object.values(deps))
  const scheduler = autoSync === undefined ? undefined : scheduleFixture(setting, webdav, deps.runWebDAVAction)
  return { ...api, form, saved, saving, disabled, saveError, old, setting, calls, replies, targets, scheduler }
}

test('test and save captures draft, waits for success, saves all five fields atomically; failed test makes no setting write', async () => {
  const f = configurationFixture()
  const input = { ...f.form }
  f.replies.push({ success: false, error: 'auth' })
  assert.equal(await f.saveConnection(), false)
  assert.deepEqual(f.setting, f.old)
  assert.deepEqual(f.form, input)
  assert.equal(f.calls.length, 1)
  let release
  f.replies.push(() => new Promise(resolve => { release = resolve }))
  const active = f.saveConnection()
  assert.equal(f.saving.value, true)
  assert.equal(await f.saveConnection(), false)
  assert.equal(f.saving.value, true)
  assert.deepEqual(f.setting, f.old)
  release({ success: true })
  assert.equal(await active, true)
  assert.equal(f.saved.value, true)
  assert.deepEqual(f.setting, {
    'sync.webdav.url': 'https://draft.invalid', 'sync.webdav.username': 'new-user',
    'sync.webdav.password': ' new-password ', 'sync.webdav.directory': 'ordinary', 'sync.webdav.playlistsDirectory': 'mobile',
  })
  assert.deepEqual(f.calls.map(call => call.slice(0, 2)), [['action', 'test'], ['action', 'test'], ['save', f.setting]])
  // Explicit test and save still tests the unchanged connection, without a setting write.
  await f.saveConnection()
  assert.deepEqual(f.calls.at(-1).slice(0, 2), ['action', 'test'])
  assert.equal(f.calls.filter(call => call[0] === 'save').length, 1)
})

test('manual actions use one successful probe and one save on a dirty draft, or neither on unchanged config', async () => {
  for (const clean of [false, true]) {
    for (const operation of ['sync', 'upload', 'download']) {
      const f = configurationFixture({ clean })
      await f.run(operation)
      const expected = [
        ...(['upload', 'download'].includes(operation) ? [['confirm']] : []),
        ...(clean ? [] : [['action', 'test'], ['save']]),
        ['action', operation],
      ]
      assert.deepEqual(f.calls.map(call => call[0] === 'action' ? call.slice(0, 2) : call.slice(0, 1)), expected)
      assert.deepEqual(f.targets.at(-1), [operation, clean ? 'old-directory' : 'ordinary'])
      assert.equal(f.setting['sync.webdav.directory'], clean ? 'old-directory' : 'ordinary')
    }
  }
})

test('a failed connection test or save stops every dirty manual action and keeps the original input and saved config', async () => {
  for (const failSave of [false, true]) {
    for (const operation of ['sync', 'upload', 'download']) {
      const f = configurationFixture({ failSave })
      const input = { ...f.form }
      if (!failSave) f.replies.push({ success: false, error: 'auth' })
      await f.run(operation)
      const expected = [
        ...(['upload', 'download'].includes(operation) ? [['confirm']] : []),
        ['action', 'test'],
        ...(failSave ? [['save']] : []),
      ]
      assert.deepEqual(f.calls.map(call => call[0] === 'action' ? call.slice(0, 2) : call.slice(0, 1)), expected)
      assert.deepEqual(f.setting, f.old)
      assert.deepEqual(f.form, input)
      assert.equal(f.saving.value, false)
      if (failSave) assert.match(f.saveError.value, /save failed/)
    }
  }
})

test('cancelling upload or download skips the connection test and setting save', async () => {
  for (const operation of ['upload', 'download']) {
    const f = configurationFixture({ confirmed: false })
    const input = { ...f.form }
    await f.run(operation)
    assert.deepEqual(f.calls, [['confirm']])
    assert.deepEqual(f.setting, f.old)
    assert.deepEqual(f.form, input)
  }
})

test('failed directory probe then manual sync cannot save the draft or redirect the scheduled sync', async () => {
  const f = configurationFixture({ autoSync: true })
  try {
    f.replies.push({ success: false, error: 'auth' }, { success: false, error: 'auth' })
    assert.equal(await f.saveConnection(), false)
    await f.run('sync')
    assert.deepEqual(f.calls.map(call => call.slice(0, 2)), [['action', 'test'], ['action', 'test']])
    assert.deepEqual(f.setting, f.old)
    assert.deepEqual(f.scheduler.delays(), [10_000])
    await f.scheduler.fire()
    assert.deepEqual(f.targets, [['test', 'ordinary'], ['test', 'ordinary'], ['sync', 'old-directory']])
    assert.deepEqual(f.setting, f.old)
  } finally { f.scheduler.unmount() }
})

test('dirty manual sync consumes the ten-second auto trigger; explicit save does not start auto sync when disabled', async () => {
  const auto = configurationFixture({ autoSync: true })
  try {
    await auto.run('sync')
    assert.deepEqual(auto.targets, [['test', 'ordinary'], ['sync', 'ordinary']])
    assert.deepEqual(auto.scheduler.delays(), [300_000])
  } finally { auto.scheduler.unmount() }

  const off = configurationFixture({ autoSync: false })
  try {
    assert.equal(await off.saveConnection(), true)
    assert.deepEqual(off.targets, [['test', 'ordinary']])
    assert.deepEqual(off.scheduler.delays(), [])
  } finally { off.scheduler.unmount() }
})

test('renderer IPC request and actual main handler route explicit draft separately from saved config operations', async () => {
  const fs = require('node:fs')
  const ts = require('typescript')
  const source = fs.readFileSync('src/renderer/utils/ipc.ts', 'utf8')
  const code = ts.transpileModule(source.slice(source.indexOf('export const runWebDAV ='), source.indexOf('export const getWebDAVLastResult =')), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const requests = [], mainCalls = []
  const handlers = new Map()
  loadTypescript({
    '@common/mainIpc': { mainHandle: (name, callback) => handlers.set(name, callback) },
    '@main/modules/sync': {}, '../main': {},
    '@main/modules/webdav': { runWebDAV: (...args) => { mainCalls.push(args); return { success: true } } },
  })('src/main/modules/winMain/rendererEvent/sync.ts').default()
  const events = loadTypescript()('src/common/ipcNames.ts').WIN_MAIN_RENDERER_EVENT_NAME
  const ipc = {}
  const invoke = async(name, params) => { requests.push(params); return handlers.get(name)({ params }) }
  new Function('exports', 'rendererInvoke', 'WIN_MAIN_RENDERER_EVENT_NAME', code)(ipc, invoke, events)
  const draft = { url: 'https://draft.invalid', username: 'u', password: 'fixture-only', directory: 'primary', playlistsDirectory: 'mobile' }
  await ipc.runWebDAV('test', undefined, draft)
  await ipc.runWebDAV('upload', undefined, draft)
  await ipc.runWebDAV('sync', undefined, draft)
  assert.deepEqual(requests, [{ operation: 'test', config: draft }, 'upload', 'sync'])
  assert.deepEqual(mainCalls, [['test', undefined, draft], ['upload'], ['sync']])
})

function scheduleFixture(appSetting, webdav, runWebDAVAction) {
  const fs = require('node:fs')
  const ts = require('typescript')
  const { watch } = require('vue')
  const source = fs.readFileSync('src/renderer/core/useApp/useWebDAV.ts', 'utf8')
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const timers = new Map()
  let sequence = 0
  const exports = {}
  let unmount
  const listeners = new Map()
  const navigator = { onLine: true }
  const dependencies = {
    '@common/utils/vueTools': { watch, onBeforeUnmount: fn => { unmount = fn } },
    '@renderer/store/setting': { appSetting },
    '@renderer/store/webdav': { webdav, initWebDAVStatus: async() => {}, runWebDAVAction, selectedSections: loadTypescript({ '@common/utils/vueTools': { reactive: value => value }, './setting': { appSetting }, '@renderer/utils/ipc': {}, './syncStatus': {}, '@common/utils/errorMessage': {} })('src/renderer/store/webdav.ts').selectedSections },
  }
  new Function('exports', 'require', 'setTimeout', 'clearTimeout', 'window', 'navigator', code)(
    exports, key => dependencies[key], (fn, delay) => { timers.set(++sequence, { fn, delay }); return sequence },
    id => timers.delete(id), {
      addEventListener: (name, fn) => listeners.set(name, fn),
      removeEventListener: name => listeners.delete(name),
    }, navigator,
  )
  exports.default()()
  return {
    delays: () => [...timers.values()].map(timer => timer.delay),
    fire: async () => {
      assert.equal(timers.size, 1)
      const [id, timer] = timers.entries().next().value
      timers.delete(id)
      await timer.fn()
    },
    setOnline: online => {
      const wasOnline = navigator.onLine
      navigator.onLine = online
      if (online && !wasOnline) listeners.get('online')?.()
    },
    unmount: () => unmount(),
  }
}

test('completed manual data operation cancels configuration-save auto trigger, test action does not; auto-off stays off', async () => {
  const { reactive, nextTick } = require('vue')
  const appSetting = reactive({
    'sync.webdav.enable': true, 'sync.webdav.settings': true, 'sync.webdav.autoSync': true, 'sync.webdav.url': 'https://old.invalid', 'sync.webdav.interval': 5,
  })
  const webdav = reactive({ busy: false, operation: null, result: null })
  const { delays, unmount } = scheduleFixture(appSetting, webdav, async() => { assert.fail('timer has not fired') })
  assert.deepEqual(delays(), [10000])
  // Startup's persisted last result is not a newly completed operation.
  webdav.result = { operation: 'sync', success: true }
  await nextTick()
  assert.deepEqual(delays(), [10000])
  for (const operation of ['sync', 'upload', 'download']) {
    appSetting['sync.webdav.url'] += '/changed'
    await nextTick()
    assert.deepEqual(delays(), [10000])
    webdav.operation = operation
    webdav.operation = null
    webdav.result = { operation, success: true }
    await nextTick()
    assert.deepEqual(delays(), [300000])
  }
  appSetting['sync.webdav.url'] += '/test-save'
  await nextTick()
  webdav.operation = 'test'
  webdav.operation = null
  webdav.result = { operation: 'test', success: true }
  await nextTick()
  assert.deepEqual(delays(), [10000])
  appSetting['sync.webdav.autoSync'] = false
  await nextTick()
  assert.deepEqual(delays(), [])
  webdav.operation = 'upload'
  webdav.operation = null
  webdav.result = { operation: 'upload', success: true }
  await nextTick()
  assert.deepEqual(delays(), [])
  unmount()
  assert.deepEqual(delays(), [])
})


test('automatic timer requeues when offline or busy, then waits for the operation completion to schedule the interval', async () => {
  const { reactive } = require('vue')
  const appSetting = reactive({
    'sync.webdav.enable': true, 'sync.webdav.settings': true, 'sync.webdav.autoSync': true, 'sync.webdav.url': 'https://old.invalid', 'sync.webdav.interval': 5,
  })
  const webdav = reactive({ busy: false, operation: null })
  let calls = 0, finish
  const scheduler = scheduleFixture(appSetting, webdav, operation => {
    assert.equal(operation, 'sync')
    calls++
    webdav.busy = true
    webdav.operation = operation
    return new Promise(resolve => { finish = () => {
      webdav.busy = false
      webdav.operation = null
      resolve()
    } })
  })
  try {
    scheduler.setOnline(false)
    await scheduler.fire()
    assert.equal(calls, 0)
    assert.deepEqual(scheduler.delays(), [300_000])
    scheduler.setOnline(true)
    assert.deepEqual(scheduler.delays(), [10_000])
    webdav.busy = true
    webdav.operation = 'test'
    await scheduler.fire()
    assert.equal(calls, 0)
    assert.deepEqual(scheduler.delays(), [300_000])
    webdav.busy = false
    webdav.operation = null
    assert.deepEqual(scheduler.delays(), [300_000])
    const running = scheduler.fire()
    assert.equal(calls, 1)
    assert.deepEqual(scheduler.delays(), [])
    finish()
    await running
    assert.deepEqual(scheduler.delays(), [300_000])
  } finally { scheduler.unmount() }
})

test('configuration and online changes during auto sync coalesce on completion; unmount cancels future work', async () => {
  const { reactive, nextTick } = require('vue')
  const appSetting = reactive({
    'sync.webdav.enable': true, 'sync.webdav.settings': true, 'sync.webdav.autoSync': true, 'sync.webdav.url': 'https://old.invalid', 'sync.webdav.interval': 5,
  })
  const webdav = reactive({ busy: false, operation: null })
  let finish
  const scheduler = scheduleFixture(appSetting, webdav, operation => {
    webdav.busy = true
    webdav.operation = operation
    return new Promise(resolve => { finish = () => {
      webdav.busy = false
      webdav.operation = null
      resolve()
    } })
  })
  try {
    const first = scheduler.fire()
    appSetting['sync.webdav.interval'] = 7
    await nextTick()
    scheduler.setOnline(false)
    scheduler.setOnline(true)
    assert.deepEqual(scheduler.delays(), [10_000])
    finish()
    await first
    assert.deepEqual(scheduler.delays(), [420_000])
    for (const operation of ['inspect', 'resolve']) {
      webdav.operation = operation
      webdav.operation = null
      assert.deepEqual(scheduler.delays(), [420_000])
    }
    const last = scheduler.fire()
    scheduler.unmount()
    finish()
    await last
    scheduler.setOnline(false)
    scheduler.setOnline(true)
    appSetting['sync.webdav.interval'] = 8
    await nextTick()
    assert.deepEqual(scheduler.delays(), [])
  } finally { scheduler.unmount() }
})

test('ignore IPC permits only a local key and boolean; setting group template renders stable rows and expands', () => {
  const policy = loadTypescript({ path: require('node:path'), os: require('node:os'), crypto: require('node:crypto'), 'electron-log/node': { hooks: [], error() {} } })('src/main/utils/ipcPolicy.ts')
  const url = 'file:///window/main.html'
  const sender = { mainFrame: { url }, once() {}, isDestroyed: () => false }
  const event = { sender, senderFrame: sender.mainFrame }
  policy.registerIpcWindow(sender, 'main', url)
  const send = params => policy.assertIpcRequest(event, 'winMain_webdav_ignored_settings', params)
  assert.doesNotThrow(() => send(undefined))
  assert.doesNotThrow(() => send({ key: 'theme.id', ignored: true }))
  assert.throws(() => send({ key: 'theme.id', ignored: 'false' }), { code: 'IPC_ARGUMENT_INVALID' })
  const { parse, compileScript, compileTemplate } = require('@vue/compiler-sfc')
  const filename = 'src/renderer/views/Setting/components/SettingSync/SyncWebDAV.vue'
  const parsed = parse(require('node:fs').readFileSync(filename, 'utf8'), { filename })
  const script = compileScript(parsed.descriptor, { id: 'webdav-ignore-ui' })
  const template = compileTemplate({ source: parsed.descriptor.template.content, filename, id: 'webdav-ignore-ui', compilerOptions: { bindingMetadata: script.bindings } })
  assert.deepEqual(template.errors, [])
  assert.match(template.code, /changeIgnored\(row.key, true\)/)
  assert.match(template.code, /setting__sync_webdav_expand_settings/)
  assert.match(template.code, /setting__sync_webdav_ignored_count/)
})

test('visible setting labels and option values reuse keys available in every locale', () => {
  const fs = require('node:fs')
  const ts = require('typescript')
  const source = fs.readFileSync('src/renderer/views/Setting/components/SettingSync/SyncWebDAV.vue', 'utf8')
  const code = source.slice(source.indexOf('const settingLabels:'), source.indexOf('const ignoredKeys:') < 0 ? source.indexOf('const ignoredKeys =') : source.indexOf('const ignoredKeys:'))
  const compiled = ts.transpileModule(code + '\nreturn { settingLabels, settingOptions, settingName, settingValue }', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  for (const locale of ['zh-cn', 'zh-tw', 'en-us']) {
    const dict = JSON.parse(fs.readFileSync('src/lang/' + locale + '.json', 'utf8'))
    const t = (key, params) => dict[key]?.replace('{num}', params?.num ?? '') ?? key
    const { settingLabels, settingOptions, settingName, settingValue } = new Function('t', 'appSetting', compiled)(t, { 'player.startupAutoPlay': true })
    for (const key of [...Object.values(settingLabels), ...Object.values(settingOptions).flatMap(Object.values)]) assert(Object.hasOwn(dict, key), locale + ': ' + key)
    assert(Object.keys(settingLabels).length >= 120)
    assert.equal(settingName('player.playQuality'), dict.setting__play_playQuality)
    assert.equal(settingName('desktopLyric.direction'), dict.setting__desktop_lyric_direction)
    assert.equal(settingName('ui.animationSpeed'), dict.setting__advanced_ui_anim_speed)
    assert.equal(settingName('experimental.enable'), dict.setting__experimental_enable_label)
    assert.equal(settingName('experimental.newHome'), dict.setting__experimental_new_home)
    assert.equal(settingName('ui.macosTitleBar'), dict.setting__experimental_macos_title_bar)
    assert.equal(settingValue('player.togglePlayMethod', 'listLoop'), dict.player__play_toggle_mode_list_loop)
    assert.equal(settingValue('player.startupAutoPlay', 'true'), dict.smart_playlist__yes)
    assert.equal(settingName('unknown.hiddenKey'), 'unknown.hiddenKey')
  }
})

test('Cookie platform conflicts are independently resolved alongside other sections', async t => {
  const f=fixture(t)
  const valid = { platform:'tx',local:'local QQ',remote:'remote QQ',localHash:'a'.repeat(64),remoteHash:'b'.repeat(64),remoteMissing:false }
  const missing = {...valid,platform:'wy',remoteMissing:true}
  const expected = {identity:'target',items:{cookies:{local:'x',remote:'y',remoteMissing:false},settings:{local:'s',remote:'t',remoteMissing:false}},cookieConflicts:[valid,missing]}
  const preview={conflictSnapshot:expected,cookieConflicts:[valid,missing]}
  assert.deepEqual(f.buildWebDAVResolution(preview,{settings:'remote'}, {},{tx:'local',wy:'remote'}), {expected,selection:{settings:'remote'},cookieChoices:{tx:'local'}})
  assert.equal(f.buildWebDAVResolution(preview,{}, {},{wy:'remote'}),undefined)
})

test('an unrelated failed source sync cannot hide independently selectable Cookie conflicts', () => {
  const fs = require('node:fs')
  const source = fs.readFileSync('src/renderer/views/Setting/components/SettingSync/SyncWebDAV.vue','utf8')
  const expr = source.match(/preview\.value = (result\.success[^\n]+)/)[1]
  const result={success:false,error:'local_error',cookieConflicts:[{platform:'tx'}],conflictSnapshot:{items:{cookies:{}}}}
  assert.equal(new Function('result','return '+expr)(result),result)
})

test('old download-only settings do not schedule sync; each supported project resumes and deselection cancels', async () => {
  const { reactive, nextTick } = require('vue')
  const appSetting = reactive({
    'sync.webdav.enable': true, 'sync.webdav.autoSync': true, 'sync.webdav.url': 'https://old.invalid', 'sync.webdav.interval': 5,
    'sync.webdav.downloadHistory': true, 'sync.webdav.downloadTasks': true,
    'sync.webdav.playlists': false, 'sync.webdav.userApis': false, 'sync.webdav.cookies': false,
    'sync.webdav.settings': false, 'sync.webdav.dislike': false,
  })
  const webdav = reactive({ busy: false, operation: null })
  const calls = []
  const scheduler = scheduleFixture(appSetting, webdav, async operation => { calls.push(operation) })
  try {
    assert.deepEqual(scheduler.delays(), [])
    scheduler.setOnline(false)
    scheduler.setOnline(true)
    assert.deepEqual(scheduler.delays(), [])
    for (const section of ['cookies', 'userApis', 'settings']) {
      const key = 'sync.webdav.' + section
      appSetting[key] = true
      await nextTick()
      assert.deepEqual(scheduler.delays(), [10_000])
      await scheduler.fire()
      appSetting[key] = false
      await nextTick()
      assert.deepEqual(scheduler.delays(), [])
    }
    assert.deepEqual(calls, ['sync', 'sync', 'sync'])
  } finally { scheduler.unmount() }
})
