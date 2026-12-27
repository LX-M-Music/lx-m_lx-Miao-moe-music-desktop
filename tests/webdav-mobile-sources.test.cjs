const assert = require('node:assert/strict')
const { test } = require('node:test')
const zlib = require('node:zlib')
const createLoader = require('./helpers/load-typescript.cjs')
const { createDAV } = require('./helpers/webdav-fixture.cjs')

const source = (id, text = id) => ({ id, name: text, script: '/*\n * @name ' + text + '\n */\n// ' + text })
const stored = row => ({ ...row, description: '', version: '', allowShowUpdateAlert: false, script: 'gz_' + zlib.deflateSync(row.script).toString('base64') })
const envelope = (rows, extras = {}) => JSON.stringify({
  version: '2', lastModified: 1, extraEnvelope: 'preserved',
  data: { extraData: 'preserved', list: rows.map(({ script, ...row }) => row), scripts: Object.fromEntries(rows.map(row => [row.id, row.script])), ...extras },
})

const fixture = async(t, localRows = [], current = '') => {
  const dav = await createDAV()
  t.after(() => dav.close())
  const previousGlobal = global.lx
  const settings = { 'common.apiSource': current }
  const events = []
  global.lx = {
    appSetting: settings,
    event_app: { async update_config(change, guard) {
      if (!guard(settings)) return false
      Object.assign(settings, change)
      events.push({ config: change })
      return true
    } },
  }
  t.after(() => { global.lx = previousGlobal })
  const stores = new Map([['userApi', { userApis: localRows.map(stored) }]])
  const writes = []
  const failure = { backup: false }
  const getStore = name => {
    if (!stores.has(name)) stores.set(name, {})
    return {
      get pending() { return false },
      get: key => structuredClone(stores.get(name)[key]),
      set: async(key, value) => { stores.get(name)[key] = structuredClone(value) },
      update: async change => {
        if (name === 'webdav-local-backup' && failure.backup) throw new Error('backup failed')
        stores.set(name, structuredClone(change(structuredClone(stores.get(name)))))
        writes.push(name)
      },
    }
  }
  const constants = {
    STORE_NAMES: { USER_API: 'userApi' },
    LIST_IDS: { DEFAULT: 'default', LOVE: 'love', TEMP: 'temp', DOWNLOAD: 'download' },
    QUALITYS: ['128k', '192k', '320k', 'flac'],
  }
  const load = createLoader({
    '@main/utils/store': { default: getStore, __esModule: true },
    '@common/constants': constants,
    './config': { userApis: [] },
    './main': { closeWindow: async() => {} },
    './rendererEvent/rendererEvent': { loadApi: async() => {}, init: () => {}, setAllowShowUpdateAlert: () => {} },
    '@main/modules/winMain/main': { sendEvent: (name, params) => events.push({ name, params }) },
  })
  // A real HTTP client and real source storage mutation code, with only the
  // disk store and Electron notification boundary substituted.
  const { createClient } = load('src/main/modules/webdav/client.ts')
  const { syncMobileSources } = load('src/main/modules/webdav/mobileSources.ts')
  const { getScript, getUserApis, importApi, removeApi } = load('src/main/modules/userApi/utils.ts')
  const client = createClient(dav.config, 'user_apis.json')
  const file = '/dav/lx-music/user_apis.json'
  dav.directories.add('/dav/lx-music/')
  const seed = (rows, extras) => dav.files.set(file, envelope(rows, extras))
  const read = () => JSON.parse(dav.files.get(file))
  const local = async() => Promise.all(getUserApis().map(async row => ({ ...row, script: await getScript(row.id) })))
  const run = (options = {}) => syncMobileSources({ client, target: 'a'.repeat(64), operation: 'sync', isCurrent: () => true, ...options })
  return { dav, stores, writes, events, settings, seed, read, local, run, client, file, importApi, removeApi, failure }
}

test('equal script with different IDs keeps selection and local preferences, does not write cloud or sources', async t => {
  const local = source('user_api_local', 'same')
  const f = await fixture(t, [local], local.id)
  f.seed([source('mobile-id', 'same')])
  assert.deepEqual(await f.run(), { uploaded: false, downloaded: false })
  assert.deepEqual(await f.run(), { uploaded: false, downloaded: false })
  assert.equal((await f.local())[0].id, local.id)
  assert.equal((await f.local())[0].allowShowUpdateAlert, false)
  assert.equal(f.settings['common.apiSource'], local.id)
  assert.equal(f.dav.requests.filter(row => row.method === 'PUT').length, 0)
  assert.equal(f.writes.filter(row => row === 'userApi').length, 0)
  assert.deepEqual(f.events, [])
})

test('first unequal sets conflict, explicit cloud choice removes selected source once, then no duplicate import or notice', async t => {
  const f = await fixture(t, [source('user_api_old')], 'user_api_old')
  f.seed([source('user_api_a'), source('user_api_b')])
  const first = await f.run()
  assert.ok(first.conflict)
  assert.equal(f.dav.requests.filter(row => row.method === 'PUT').length, 0)
  assert.deepEqual((await f.local()).map(row => row.id), ['user_api_old'])
  const resolved = await f.run({ operation: 'resolve', resolution: { side: 'remote', expected: first.conflict } })
  assert.equal(resolved.downloaded, true)
  assert.deepEqual((await f.local()).map(row => row.id), ['user_api_a', 'user_api_b'])
  assert.equal(f.settings['common.apiSource'], 'user_api_a')
  assert.equal(f.events.filter(row => row.params?.removed).length, 1)
  assert.equal(f.events.find(row => row.params?.removed).params.removed.fallback, 'user_api_a')
  assert.deepEqual(await f.run(), { uploaded: false, downloaded: false })
  assert.equal(f.events.filter(row => row.params?.removed).length, 1)
  assert.equal(f.writes.filter(row => row === 'userApi').length, 1)
})

test('concurrent adds merge in base order; replacing a mapped active source preserves its desktop ID and preferences', async t => {
  const a = source('user_api_local', 'original')
  const f = await fixture(t, [a], a.id)
  f.seed([source('remote-id', 'original')])
  await f.run()
  f.stores.get('userApi').userApis.push(stored(source('user_api_newlocal')))
  f.seed([source('remote-id', 'updated'), source('remote-added', 'new remote')])
  const out = await f.run()
  assert.deepEqual(out, { uploaded: true, downloaded: true })
  assert.deepEqual((await f.local()).map(row => row.name), ['updated', 'new remote', 'user_api_newlocal'])
  assert.equal((await f.local())[0].id, a.id)
  assert.equal((await f.local())[0].allowShowUpdateAlert, false)
  assert.equal(f.read().data.list[0].id, 'remote-id')
  assert.equal(f.events.find(row => row.params?.reloadId).params.reloadId, a.id)
  assert.deepEqual(await f.run(), { uploaded: false, downloaded: false })
  assert.equal(f.dav.requests.filter(row => row.method === 'PUT').length, 1)
})

test('source upload retains mobile-only rows, orphan scripts, outer fields and does not touch MusicFree store', async t => {
  const f = await fixture(t, [source('user_api_local')])
  const privateSource = { id: 'mobile-only', type: 'musicfree', name: 'MusicFree fixture', script: 'private code' }
  f.seed([privateSource], { scripts: { 'mobile-only': privateSource.script, orphan: 'keep' } })
  f.stores.set('musicfree', { plugins: ['keep'] })
  await f.run({ operation: 'upload' })
  const result = f.read()
  assert.equal(result.extraEnvelope, 'preserved')
  assert.equal(result.data.extraData, 'preserved')
  assert.equal(result.data.scripts['mobile-only'], privateSource.script)
  assert.equal(result.data.scripts.orphan, 'keep')
  assert.deepEqual(result.data.list.map(row => row.id), ['mobile-only', 'user_api_local'])
  assert.deepEqual(f.stores.get('musicfree'), { plugins: ['keep'] })
})

test('previously populated missing cloud is conflict, malformed source registry and stale choices never overwrite', async t => {
  const f = await fixture(t, [source('user_api_local')])
  await f.run()
  f.dav.files.delete(f.file)
  const missing = await f.run()
  assert.equal(missing.conflict.remoteMissing, true)
  assert.match(missing.conflict.remote, /^[a-f0-9]{64}$/)
  f.seed([source('another')])
  const stale = await f.run({ operation: 'resolve', resolution: { side: 'local', expected: missing.conflict } })
  assert.ok(stale.conflict)
  assert.equal(f.read().data.list[0].id, 'another')
  f.dav.files.set(f.file, '{broken')
  await assert.rejects(f.run(), /invalid_data/)
  f.seed([source('another')])
  delete f.stores.get('userApi').userApis
  await assert.rejects(f.run(), /registry missing/)
  assert.equal(f.dav.requests.filter(row => row.method === 'PUT').length, 1)
})

test('successful merge PUT interrupted before local apply does not resurrect a locally deleted source', async t => {
  const f = await fixture(t, [source('user_api_a')])
  f.seed([source('user_api_a')])
  await f.run()
  f.stores.get('userApi').userApis.push(stored(source('user_api_local')))
  f.seed([source('user_api_a'), source('user_api_remote')])
  let enabled = true
  const originalWrite = f.client.write
  f.client.write = async(...args) => {
    const result = await originalWrite(...args)
    // The user's local deletion occurred while the cloud PUT was in flight.
    f.stores.get('userApi').userApis = f.stores.get('userApi').userApis.filter(row => row.id !== 'user_api_local')
    enabled = false
    return result
  }
  await assert.rejects(f.run({ isCurrent: () => enabled }), /local_changed/)
  f.client.write = originalWrite
  const next = await f.run()
  assert.equal(next.uploaded, true)
  assert.equal(next.downloaded, true)
  assert.deepEqual((await f.local()).map(row => row.id), ['user_api_a','user_api_remote'])
  assert.deepEqual(f.read().data.list.map(row => row.id), ['user_api_a','user_api_remote'])
})

test('cloud removal of the last selected source clears the selection and notifies once', async t => {
  const f = await fixture(t, [source('user_api_a')], 'user_api_a')
  f.seed([source('user_api_a')])
  await f.run()
  f.seed([])
  assert.equal((await f.run()).downloaded, true)
  assert.deepEqual(await f.local(), [])
  assert.equal(f.settings['common.apiSource'], '')
  assert.deepEqual(f.events.find(row => row.params?.removed).params.removed, {name: 'user_api_a', fallback: undefined})
  await f.run()
  assert.equal(f.events.filter(row => row.params?.removed).length, 1)
})

test('412 rereads and preserves the concurrent remote change instead of overwriting it', async t => {
  const f = await fixture(t, [source('user_api_a','base')])
  f.seed([source('user_api_a','base')])
  await f.run()
  f.stores.get('userApi').userApis = [stored(source('user_api_a','local changed'))]
  let changed = false
  f.dav.control.beforeRequest = req => {
    if (req.method === 'PUT' && !changed) {
      changed = true
      f.seed([source('user_api_a','cloud changed')])
    }
  }
  const conflict = await f.run()
  assert.ok(conflict.conflict)
  assert.equal(f.read().data.list[0].name, 'cloud changed')
  assert.equal((await f.local())[0].name, 'local changed')
  assert.equal(f.dav.requests.filter(row => row.method === 'PUT').length, 1)
  assert.equal(f.dav.requests.filter(row => row.method === 'GET').length, 3)
})

test('failed active-source initialization can retry the same stable ID without importing or replacing the list', async t => {
  const oldWindow = global.window
  global.window = { lx: { apiInitPromise: [Promise.resolve(true), true, () => {}] } }
  t.after(() => { global.window = oldWindow })
  const selected = 'user_api_same'
  const state = { list: [{ id: selected }], status: true, message: '' }
  const appSetting = { 'common.apiSource': selected }
  const calls = []
  const load = createLoader({
    '@renderer/store': { userApi: state, apiSource: { value: selected }, qualityList: { value: {} } },
    '@renderer/store/setting': { appSetting, setApiSource: id => { appSetting['common.apiSource'] = id } },
    '@renderer/utils/ipc': { setUserApi: async id => { calls.push(id); if (calls.length === 1) throw new Error('init failed') } },
    '@renderer/utils/musicSdk': {},
    '@renderer/utils/musicSdk/api-source-info': [],
  })
  const { setUserApi } = load('src/renderer/core/apiSource.ts')
  await setUserApi(selected, true)
  assert.equal(state.status, false)
  assert.notEqual(state.message, 'initing')
  assert.equal(appSetting['common.apiSource'], selected)
  await setUserApi(selected)
  assert.deepEqual(calls, [selected, selected])
  assert.deepEqual(state.list, [{ id: selected }])
})


test('startup and edits cannot silently replace a missing previously populated registry with []', async t => {
  const f = await fixture(t, [source('user_api_a')])
  f.seed([source('user_api_a')])
  await f.run()
  delete f.stores.get('userApi').userApis
  await assert.rejects(f.local(), /registry missing/)
  assert.equal(Object.hasOwn(f.stores.get('userApi'), 'userApis'), false)
  await assert.rejects(f.importApi(source('new-source').script), /registry missing/)
  assert.equal(Object.hasOwn(f.stores.get('userApi'), 'userApis'), false)
  await assert.rejects(f.run(), /registry missing/)
  assert.equal(f.read().data.list[0].id, 'user_api_a')
  assert.equal(f.dav.requests.filter(row => row.method === 'PUT').length, 0)
})

test('an explicit final-source removal persists an empty collection and synchronizes that deletion', async t => {
  const f = await fixture(t, [source('user_api_a')])
  f.seed([source('user_api_a')])
  await f.run()
  await f.local()
  await f.removeApi(['user_api_a'])
  assert.deepEqual(f.stores.get('userApi').userApis, [])
  assert.equal((await f.run()).uploaded, true)
  assert.deepEqual(f.read().data.list, [])
  assert.equal(f.dav.requests.filter(row => row.method === 'PUT').length, 1)
})

test('cached source initialization cannot hide registry loss from import or delete', async t => {
  const f = await fixture(t, [source('user_api_a')])
  f.seed([source('user_api_a')])
  await f.run()
  assert.equal((await f.local())[0].id, 'user_api_a')
  delete f.stores.get('userApi').userApis
  await assert.rejects(f.importApi(source('new-source').script), /registry missing/)
  await assert.rejects(f.removeApi(['user_api_a']), /registry missing/)
  assert.equal(Object.hasOwn(f.stores.get('userApi'), 'userApis'), false)
  assert.equal(f.dav.requests.filter(row => row.method === 'PUT').length, 0)
})

test('manual cloud overwrite saves complete source snapshot and selected ID before replacing with empty cloud', async t => {
  const first = source('user_api_a')
  const second = source('user_api_b')
  const f = await fixture(t, [first, second], second.id)
  f.stores.set('webdav-local-backup', { data: { playlists: { retained: true } } })
  f.seed([])
  assert.equal((await f.run({ operation: 'download' })).downloaded, true)
  const data = f.stores.get('webdav-local-backup').data
  assert.deepEqual(data.playlists, { retained: true })
  assert.deepEqual(data.userApis.list.map(row => row.id), [first.id, second.id])
  assert.deepEqual(data.userApis.scripts, { [first.id]: first.script, [second.id]: second.script })
  assert.equal(data.userApis.selected, second.id)
  assert.ok(f.writes.indexOf('webdav-local-backup') < f.writes.indexOf('userApi'))
  assert.deepEqual(await f.local(), [])
})

test('source backup failure blocks overwrite and retains current selection and records', async t => {
  const row = source('user_api_a')
  const f = await fixture(t, [row], row.id)
  f.seed([])
  f.failure.backup = true
  await assert.rejects(f.run({ operation: 'download' }), /backup failed/)
  assert.equal((await f.local())[0].script, row.script)
  assert.equal(f.settings['common.apiSource'], row.id)
  assert.equal(f.writes.includes('userApi'), false)
  assert.equal(f.dav.requests.filter(row => row.method === 'PUT').length, 0)
  assert.deepEqual(f.events, [])
})
