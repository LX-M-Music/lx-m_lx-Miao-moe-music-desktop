// Run with: node --test test/webdav-sync-flow.test.mjs
// Drives the real main-process runWebDAV/applyLocal code against an in-memory
// store, a fake WebDAV remote and fake source helpers. No Electron, network or
// real user data is involved. It verifies section capture, upload/download,
// local-change detection and the compensation paths of the ordinary snapshot.
import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { compileFunction } from 'node:vm'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const dirname = path.dirname(fileURLToPath(import.meta.url))
const srcRoot = path.resolve(dirname, '../src')
const cache = new Map()
function loadModule(full, mocks = {}) {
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
    if (id.startsWith('@common/')) return loadModule(path.join(srcRoot, 'common', id.slice('@common/'.length) + '.ts'))
    if (id.startsWith('.')) {
      const base = path.resolve(path.dirname(full), id)
      if (fs.existsSync(base + '.ts')) return loadModule(base + '.ts')
      if (fs.existsSync(path.join(base, 'index.ts'))) return loadModule(path.join(base, 'index.ts'))
      return loadModule(base + '.ts')
    }
    return require(id)
  }
  compileFunction(outputText, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: full })(exports, req, { exports }, full, path.dirname(full))
  return exports
}
const load = rel => loadModule(path.join(srcRoot, rel))
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))
const defaultSetting = load('common/defaultSetting.ts').default
const portable = load('main/modules/webdav/portableData.ts')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lxm-webdav-flow-'))
after(() => fs.rmSync(tempRoot, { recursive: true, force: true }))

// ---------------------------------------------------------------------------
// A small stand-in for @main/utils/store with the same non-reentrant queue.
// ---------------------------------------------------------------------------
const stores = new Map()
let writes = Promise.resolve()
let recoveryError = null
const withStoreExclusive = action => {
  const task = writes.then(action)
  writes = task.catch(() => {})
  return task
}
const protectStoreRecovery = error => { recoveryError = error }
const flushStores = async() => {
  do {
    await Promise.resolve()
    const pending = writes
    await pending
    if (pending === writes && ![...stores.values()].some(store => store.pending)) return
  } while (true)
}
class MockStore {
  constructor(name) {
    this.filePath = path.join(tempRoot, name + '.json')
    this.value = {}
    this.changes = []
  }

  get pending() { return this.changes.length > 0 }

  update(change) {
    const first = !this.changes.length
    const task = new Promise((resolve, reject) => { this.changes.push({ change, resolve, reject }) })
    task.catch(() => {})
    if (first) {
      withStoreExclusive(async() => {
        const batch = this.changes.splice(0)
        try {
          if (recoveryError) throw recoveryError
          let next = clone(this.value)
          for (const item of batch) next = item.change(next)
          this.value = clone(next)
          for (const item of batch) item.resolve()
        } catch (error) { for (const item of batch) item.reject(error) }
      })
    }
    return task
  }

  snapshot() { return clone(this.value) }
  acceptCommitted(value) { this.value = clone(value) }
  get(key) { return clone(this.value[key]) }
  set(key, value) { const saved = clone(value); return this.update(data => ({ ...data, [key]: saved })) }
  override(value) { const saved = clone(value); return this.update(() => saved) }
}
const getStore = name => {
  if (!stores.has(name)) stores.set(name, new MockStore(name))
  return stores.get(name)
}
const storeModule = { __esModule: true, default: getStore, withStoreExclusive, protectStoreRecovery, flushStores }

// ---------------------------------------------------------------------------
// Mutable fake environment used by the mocked main imports.
// ---------------------------------------------------------------------------
const lxScript = "/*\n * @name Sync LX\n * @version 1.0\n */\nconsole.log('never evaluated')"
const lxRecord = (name = 'Sync LX', marker = 'one') => ({
  id: 'user_api_sync_' + marker,
  name,
  description: 'sync test',
  allowShowUpdateAlert: true,
  version: '1.0',
  sourceUrl: 'https://example.com/source.js?key=' + marker,
  script: lxScript,
})
const mfId = 'musicfree_' + 'a1b2c3d4'.repeat(3)
const mfRecord = (name = 'MF Sync', version = '1.0.0') => ({
  id: mfId,
  name,
  version,
  author: 'tester',
  methods: ['search'],
  primaryKey: ['musicId'],
  supportedSearchType: ['music'],
  userVariables: [{ key: 'token', title: 'Token' }],
  variables: { token: 'value-' + version },
  enabled: true,
  sourceUrl: 'http://example.com/mf.js?x=1',
  script: "module.exports = { platform: 'MF Sync', version: '" + version + "' }",
})

const env = {
  remote: null,
  uploads: [],
  restores: [],
  revision: 'rev-1',
  configEvents: [],
  listEvents: 0,
  dislikeEvents: 0,
  failRestore: false,
  failProtectedWriteTimes: 0,
  protectedAttempts: [],
  lastProtected: null,
  onRead: null,
  userApis: [],
  mfRecords: [],
}
const worker = {
  webdavRead: async sections => ({
    data: {}, revision: env.revision,
    revisions: Object.fromEntries(sections.map(section => [section, env.revision])),
  }),
  webdavRevision: async() => env.revision,
  webdavRestore: async(root, data, files, sections, revision) => {
    env.restores.push({ data: clone(data), files: clone(files), sections: [...sections], revision })
    if (env.failRestore) throw Object.assign(new Error('simulated worker failure'), { code: 'E_WORKER_TEST' })
    if (revision !== env.revision) throw Object.assign(new Error('local_changed'), { code: 'local_changed' })
    return { dislike: data.dislike }
  },
}
const writeProtectedConfig = async(filePath, value) => {
  env.protectedAttempts.push(clone(value.setting))
  if (env.failProtectedWriteTimes > 0) {
    env.failProtectedWriteTimes--
    throw Object.assign(new Error('simulated vault failure'), { code: 'CREDENTIAL_STORAGE_UNAVAILABLE' })
  }
  env.lastProtected = clone(value)
}
const serializePublicConfig = value => JSON.stringify({
  ...value,
  setting: Object.fromEntries(Object.entries(value.setting ?? {}).filter(([key]) => !key.startsWith('cookie.') && !['sync.webdav.url', 'sync.webdav.username', 'sync.webdav.password'].includes(key))),
})
// Same semantics for the primitive setting values used by WebDAV.
const mergeSetting = (origin, target) => {
  const setting = { ...origin }
  const updatedSettingKeys = []
  const updatedSetting = {}
  for (const [key, value] of Object.entries(target ?? {})) {
    if (value === undefined || setting[key] === value) continue
    updatedSettingKeys.push(key)
    updatedSetting[key] = value
    setting[key] = value
  }
  return { setting, updatedSettingKeys, updatedSetting }
}
class BackupError extends Error {
  constructor(code, detail = '') { super(`backup:${code}${detail ? ':' + detail : ''}`); this.code = code }
}
const createClient = (config, fileName = 'lx-music-sync.json') => ({
  identity: `https://dav.example.com/${config.directory}/${fileName}\n${config.username}`,
  async read() {
    if (env.onRead) { const run = env.onRead; env.onRead = null; await run() }
    return { content: env.remote, etag: env.remote == null ? undefined : String(env.uploads.length + 1) }
  },
  async write(content) {
    env.remote = content
    env.uploads.push(content)
    return { content, etag: 'etag-' + env.uploads.length }
  },
  async test() {},
})
const replaceUserApisForSync = async apis => {
  const normalized = portable.normalizeUserApis(apis)
  await getStore('user_api').update(current => ({ ...current, userApis: normalized }))
  env.userApis = clone(normalized)
}
const replaceMusicFreeRecordsForSync = async records => {
  const normalized = portable.normalizeMusicFreeRecords(records)
  await getStore('musicfree').update(current => ({ ...current, plugins: normalized }))
  env.mfRecords = clone(normalized)
}
const webdav = loadModule(path.join(srcRoot, 'main/modules/webdav/index.ts'), {
  '@main/utils/store': storeModule,
  '@main/utils': { __esModule: true, mergeSetting },
  '@main/utils/credentials': { __esModule: true, serializePublicConfig, writeProtectedConfig },
  '@common/backup': { __esModule: true, BackupError },
  './client': { __esModule: true, createClient },
  '@main/modules/userApi/utils': { __esModule: true, getUserApisForSync: async() => clone(env.userApis), replaceUserApisForSync },
  '@main/modules/musicFree': { __esModule: true, listMusicFreeRecordsForSync: async() => clone(env.mfRecords), replaceMusicFreeRecordsForSync },
})

const baseSetting = overrides => ({
  ...clone(defaultSetting),
  'sync.webdav.enable': true,
  'sync.webdav.url': 'https://dav.example.com/',
  'sync.webdav.username': 'tester',
  'sync.webdav.password': 'webdav-password',
  'sync.webdav.directory': 'lx-music',
  'sync.webdav.playlistsDirectory': 'LX_Music',
  'sync.webdav.playlists': false,
  'sync.webdav.settings': false,
  'sync.webdav.dislike': false,
  'sync.webdav.cookies': false,
  'sync.webdav.userApi': false,
  'sync.webdav.musicfree': false,
  'cookie.wy': '',
  'cookie.tx': '',
  'cookie.kg': '',
  'cookie.kw': '',
  'cookie.mg': '',
  'common.langId': 'zh-cn',
  ...overrides,
})
const reset = (overrides = {}, sourceState = {}) => {
  stores.clear()
  writes = Promise.resolve()
  recoveryError = null
  env.remote = null
  env.uploads = []
  env.restores = []
  env.revision = 'rev-1'
  env.configEvents = []
  env.listEvents = 0
  env.dislikeEvents = 0
  env.failRestore = false
  env.failProtectedWriteTimes = 0
  env.protectedAttempts = []
  env.lastProtected = null
  env.onRead = null
  env.userApis = clone(sourceState.userApis ?? [])
  env.mfRecords = clone(sourceState.mfRecords ?? [])
  const setting = baseSetting(overrides)
  getStore('config_v2').acceptCommitted({ version: setting.version, setting: clone(setting) })
  global.lxDataPath = tempRoot
  global.lx = {
    appSetting: setting,
    worker: { dbService: worker },
    event_app: {
      config_committed: (nextSetting, keys, changed) => {
        env.configEvents.push({ setting: clone(nextSetting), keys: [...keys], changed: clone(changed) })
        global.lx.appSetting = nextSetting
      },
    },
    event_list: { list_data_restored: () => { env.listEvents++ } },
    event_dislike: { dislike_data_restored: () => { env.dislikeEvents++ } },
  }
}
const snapshot = data => JSON.stringify({ type: 'lx-music-webdav', version: 1, updatedAt: 1700000000000, data })
const run = operation => webdav.runWebDAV(operation)

test('active downloads do not block WebDAV, but local backup still guards and restores download records', async() => {
  let tasks = [{ id: 'local', status: 'run' }]
  let reads = 0
  let rules = 'before'
  const db = loadModule(path.join(srcRoot, 'main/worker/dbService/backup.ts'), {
    './db': { getDB: () => ({ exec() {}, prepare: () => ({ run() {}, all: () => [] }) }) },
    '@common/backup': { BackupError },
    '@common/utils/nodejs': {},
    '@common/utils/atomicFile': { writeFileAtomic: fs.promises.writeFile },
    './modules/list': { getAllUserList: () => [], getListMusics: () => [], resetListCache() {} },
    './modules/download': {
      getDownloadList: () => { reads++; return clone(tasks) },
      downloadListReplace: rows => { tasks = rows }, resetDownloadCache() {},
    },
    './modules/lyric': {}, './library': { readLibraryBackup: () => ({}) },
    './modules/dislike_list': { getDislikeListInfo: () => ({ rules }), dislikeInfoOverwrite: value => { rules = value } },
  })
  const captured = db.webdavRead(['dislike'])
  await db.webdavRestore(tempRoot, { dislike: 'after' }, [], ['dislike'], captured.revision)
  assert.equal(rules, 'after')
  assert.equal(reads, 0)
  assert.deepEqual(db.backupRead().downloads, tasks)
  const data = { downloads: [{ id: 'restored', status: 'pause' }] }
  await assert.rejects(db.backupRestore(tempRoot, data, []), /downloads_running/)
  tasks[0].status = 'pause'
  const restored = await db.backupRestore(tempRoot, data, [])
  assert.deepEqual(restored.downloads.map(row => row.id), ['local', 'restored'])
})

test('legacy download data stays untouched on the server and never reaches local restore', async() => {
  const flags = { 'sync.webdav.downloadHistory': true, 'sync.webdav.downloadTasks': true }
  reset(flags)
  assert.equal((await run('sync')).error, 'empty_selection')
  assert.equal(env.uploads.length, 0)
  reset({ ...flags, 'sync.webdav.cookies': true, 'cookie.wy': 'local' })
  const legacy = { downloadHistory: [{ id: 'old' }], downloadTasks: { unknown: 'old format' } }
  env.remote = snapshot(legacy)
  const upload = await run('upload')
  assert.deepEqual(upload.uploaded, ['cookies'])
  const { cookies, ...preserved } = JSON.parse(env.remote).data
  assert.equal(cookies.wy, 'local')
  assert.deepEqual(preserved, legacy)
  env.remote = snapshot({ ...legacy, cookies: { wy: 'remote' } })
  const download = await run('download')
  assert.deepEqual(download.downloaded, ['cookies'])
  assert.equal(global.lx.appSetting['cookie.wy'], 'remote')
  for (const { data, sections } of env.restores) {
    for (const key of Object.keys(legacy)) {
      assert.equal(Object.hasOwn(data, key), false)
      assert.equal(sections.includes(key), false)
    }
  }
  assert.deepEqual(Object.keys(getStore('webdav').get('baseline').data), ['cookies'])
})

test('retired download conflicts are hidden without losing the last successful sync time', async() => {
  reset({ 'sync.webdav.settings': true })
  await getStore('webdav-status').set('lastResult', {
    operation: 'sync', success: false, error: 'downloads_running', uploaded: [], downloaded: [], time: 200, lastSuccess: 100,
    conflictSnapshot: { items: { downloadTasks: {} } },
  })
  const status = webdav.getWebDAVLastResult()
  assert.equal(status.lastSuccess, 100)
  assert.equal(status.error, undefined)
  assert.deepEqual(status.conflictSnapshot.items, {})
})

test('cookies are uploaded and downloaded through the ordinary snapshot, using the vault for writes', { timeout: 5000 }, async() => {
  reset({ 'sync.webdav.cookies': true, 'cookie.wy': 'local-wy', 'cookie.tx': 'local-tx', 'cookie.kg': 'local-kg' })
  let result = await run('sync')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(result.uploaded, ['cookies'])
  assert.equal(env.uploads.length, 1)
  assert.deepEqual(JSON.parse(env.remote).data.cookies, { wy: 'local-wy', tx: 'local-tx', kg: 'local-kg', kw: '', mg: '' })
  assert.equal(getStore('config_v2').get('setting')['cookie.wy'], 'local-wy')
  assert.ok(getStore('webdav').get('baseline').data.cookies.local)

  // Another device stores different cookies; local is unchanged since the baseline.
  const remote = JSON.parse(env.remote)
  remote.data.cookies = { wy: 'remote-wy', tx: '', kg: 'remote-kg', kw: '', mg: '' }
  env.remote = JSON.stringify(remote)
  env.uploads = []
  result = await run('sync')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(result.downloaded, ['cookies'])
  assert.deepEqual(result.uploaded, [])
  assert.equal(env.protectedAttempts.length, 1)
  assert.equal(env.protectedAttempts[0]['cookie.wy'], 'remote-wy')
  assert.equal(env.protectedAttempts[0]['cookie.kg'], 'remote-kg')
  assert.equal(env.protectedAttempts[0]['cookie.tx'], '')
  assert.equal(global.lx.appSetting['cookie.wy'], 'remote-wy')
  assert.equal(global.lx.appSetting['cookie.kg'], 'remote-kg')
  assert.equal(getStore('config_v2').get('setting')['cookie.wy'], 'remote-wy')
  assert.equal(env.configEvents.length, 1)
  assert.ok(env.configEvents[0].keys.includes('cookie.wy'))
  // Credentials go through writeProtectedConfig, never the worker's plain config file.
  assert.deepEqual(env.restores[0].files, [])
  assert.equal(global.lx.appSetting['sync.webdav.password'], 'webdav-password')
})

test('an empty cookie map from the remote clears local cookies', { timeout: 5000 }, async() => {
  reset({ 'sync.webdav.cookies': true, 'cookie.wy': 'to-clear', 'cookie.mg': 'also-clear' })
  env.remote = snapshot({ cookies: { wy: '', tx: '', kg: '', kw: '', mg: '' } })
  const result = await run('download')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(result.downloaded, ['cookies'])
  assert.equal(env.protectedAttempts.length, 1)
  assert.deepEqual(env.protectedAttempts[0]['cookie.wy'], '')
  assert.equal(global.lx.appSetting['cookie.wy'], '')
  assert.equal(global.lx.appSetting['cookie.mg'], '')
  assert.equal(global.lx.appSetting['cookie.kg'], '')
  assert.equal(env.configEvents.length, 1)
  assert.ok(env.configEvents[0].changed['cookie.wy'] === '')
})

test('LX and MusicFree sources upload and download as normal sections and update helpers', { timeout: 5000 }, async() => {
  const lx1 = lxRecord('Sync LX', 'one')
  const mf1 = mfRecord('MF Sync', '1.0.0')
  reset({ 'sync.webdav.userApi': true, 'sync.webdav.musicfree': true }, { userApis: [lx1], mfRecords: [mf1] })
  let result = await run('sync')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(result.uploaded, ['userApi', 'musicfree'])
  const remote = JSON.parse(env.remote)
  assert.deepEqual(remote.data.userApi, [lx1])
  assert.deepEqual(remote.data.musicfree, [mf1])
  assert.equal('cookies' in remote.data, false)

  const lx2 = lxRecord('Sync LX', 'two')
  const mf2 = mfRecord('MF Sync', '2.0.0')
  remote.data.userApi = [lx2]
  remote.data.musicfree = [mf2]
  env.remote = JSON.stringify(remote)
  result = await run('sync')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(result.downloaded, ['userApi', 'musicfree'])
  assert.deepEqual(env.userApis, [lx2])
  assert.deepEqual(env.mfRecords, [mf2])
  assert.deepEqual(env.restores[0].files, [])
  assert.equal(env.protectedAttempts.length, 0)
  // The baseline uses the records that actually live in the stores after applying.
  const baseline = getStore('webdav').get('baseline').data
  assert.equal(baseline.userApi.local, baseline.userApi.remote)
  assert.equal(baseline.musicfree.local, baseline.musicfree.remote)

  // A later run must be a no-op: the baseline matches both sides.
  const before = env.restores.length
  result = await run('sync')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(result.uploaded, [])
  assert.deepEqual(result.downloaded, [])
  assert.equal(env.restores.length, before)
})

test('a worker failure rolls back replaced sources and reports them for runtime refresh', { timeout: 5000 }, async() => {
  const lx1 = lxRecord('Sync LX', 'one')
  const mf1 = mfRecord('MF Sync', '1.0.0')
  reset({ 'sync.webdav.userApi': true, 'sync.webdav.musicfree': true }, { userApis: [lx1], mfRecords: [mf1] })
  let result = await run('sync')
  assert.equal(result.success, true, JSON.stringify(result))
  const remote = JSON.parse(env.remote)
  const lx2 = lxRecord('Sync LX', 'two')
  const mf2 = mfRecord('MF Sync', '2.0.0')
  remote.data.userApi = [lx2]
  remote.data.musicfree = [mf2]
  env.remote = JSON.stringify(remote)

  env.failRestore = true
  result = await run('sync')
  assert.equal(result.success, false)
  assert.deepEqual(env.userApis, [lx1])
  assert.deepEqual(env.mfRecords, [mf1])
  assert.deepEqual(result.sourcesTouched, ['userApi', 'musicfree'])
  assert.deepEqual(result.downloaded, [])
  assert.equal(env.configEvents.length, 0)

  env.failRestore = false
  result = await run('sync')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(result.downloaded, ['userApi', 'musicfree'])
  assert.deepEqual(env.userApis, [lx2])
  assert.deepEqual(env.mfRecords, [mf2])
})

test('a protected-config write failure restores the previous config and replaced sources', { timeout: 5000 }, async() => {
  const lx1 = lxRecord('Sync LX', 'one')
  const lx2 = lxRecord('Sync LX', 'two')
  reset({ 'sync.webdav.cookies': true, 'sync.webdav.userApi': true, 'cookie.wy': 'local-wy' }, { userApis: [lx1] })
  env.remote = snapshot({ cookies: { wy: 'remote-wy', tx: '', kg: '', kw: '', mg: '' }, userApi: [lx2] })
  env.failProtectedWriteTimes = 1
  const result = await run('download')
  assert.equal(result.success, false)
  assert.equal(result.error, 'local_error')
  assert.deepEqual(result.sourcesTouched, ['userApi'])
  // First attempt (new config) failed, the compensation restored the old config.
  assert.equal(env.protectedAttempts.length, 2)
  assert.equal(env.protectedAttempts[0]['cookie.wy'], 'remote-wy')
  assert.equal(env.protectedAttempts[1]['cookie.wy'], 'local-wy')
  assert.equal(env.lastProtected.setting['cookie.wy'], 'local-wy')
  assert.equal(global.lx.appSetting['cookie.wy'], 'local-wy')
  assert.equal(getStore('config_v2').get('setting')['cookie.wy'], 'local-wy')
  assert.deepEqual(env.userApis, [lx1])
  assert.equal(env.configEvents.length, 0)
})

test('a worker failure after writing cookies restores both the vault config and the sources', { timeout: 5000 }, async() => {
  const lx1 = lxRecord('Sync LX', 'one')
  const lx2 = lxRecord('Sync LX', 'two')
  reset({ 'sync.webdav.cookies': true, 'sync.webdav.userApi': true, 'cookie.wy': 'local-wy' }, { userApis: [lx1] })
  env.remote = snapshot({ cookies: { wy: 'remote-wy', tx: '', kg: '', kw: '', mg: '' }, userApi: [lx2] })
  env.failRestore = true
  const result = await run('download')
  assert.equal(result.success, false)
  assert.deepEqual(result.sourcesTouched, ['userApi'])
  assert.equal(env.protectedAttempts.length, 2)
  assert.equal(env.protectedAttempts[0]['cookie.wy'], 'remote-wy')
  assert.equal(env.protectedAttempts[1]['cookie.wy'], 'local-wy')
  assert.equal(env.lastProtected.setting['cookie.wy'], 'local-wy')
  assert.equal(global.lx.appSetting['cookie.wy'], 'local-wy')
  assert.equal(getStore('config_v2').get('setting')['cookie.wy'], 'local-wy')
  assert.deepEqual(env.userApis, [lx1])
  assert.equal(env.configEvents.length, 0)
})

test('a source change during transfer is detected as local_changed', { timeout: 5000 }, async() => {
  const lx1 = lxRecord('Sync LX', 'one')
  const lx2 = lxRecord('Sync LX', 'two')
  const lx3 = lxRecord('Sync LX', 'three')
  reset({ 'sync.webdav.userApi': true }, { userApis: [lx1] })
  env.remote = snapshot({ userApi: [lx2] })
  env.onRead = () => { env.userApis = [lx3] }
  const result = await run('download')
  assert.equal(result.success, false)
  assert.equal(result.error, 'local_changed')
  assert.deepEqual(env.userApis, [lx3], 'the concurrent local edit must win')
  assert.equal(env.restores.length, 0)
})

test('a cookie change during transfer is detected as local_changed', { timeout: 5000 }, async() => {
  reset({ 'sync.webdav.cookies': true, 'cookie.wy': 'local-wy' })
  let result = await run('sync')
  assert.equal(result.success, true, JSON.stringify(result))
  const remote = JSON.parse(env.remote)
  remote.data.cookies.wy = 'remote-wy'
  env.remote = JSON.stringify(remote)
  env.onRead = () => { global.lx.appSetting['cookie.wy'] = 'edited-mid-sync' }
  result = await run('download')
  assert.equal(result.success, false)
  assert.equal(result.error, 'local_changed')
  assert.equal(env.protectedAttempts.length, 0)
  assert.equal(global.lx.appSetting['cookie.wy'], 'edited-mid-sync')
})

test('downloading a new section that an old snapshot lacks reports missing_sections', { timeout: 5000 }, async() => {
  reset({ 'sync.webdav.cookies': true, 'cookie.wy': 'local-wy' })
  env.remote = snapshot({ settings: { 'common.langId': 'zh-cn' } })
  const result = await run('download')
  assert.equal(result.success, false)
  assert.equal(result.error, 'missing_sections')
  assert.deepEqual(result.sections, ['cookies'])
  assert.equal(env.protectedAttempts.length, 0)
})

test('a settings-only download still commits the public config through the worker, without credentials', { timeout: 5000 }, async() => {
  reset({ 'sync.webdav.settings': true, 'cookie.wy': 'stay-local', 'common.langId': 'zh-cn' })
  env.remote = snapshot({ settings: { 'common.langId': 'en-us' } })
  const result = await run('download')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(result.downloaded, ['settings'])
  assert.equal(env.restores[0].files.length, 1)
  assert.equal(env.restores[0].files[0].name, 'config_v2.json')
  const publicConfig = JSON.parse(env.restores[0].files[0].data)
  assert.equal(publicConfig.setting['common.langId'], 'en-us')
  assert.equal('cookie.wy' in publicConfig.setting, false)
  assert.equal('sync.webdav.password' in publicConfig.setting, false)
  assert.equal(env.protectedAttempts.length, 0)
  assert.equal(global.lx.appSetting['common.langId'], 'en-us')
  assert.equal(global.lx.appSetting['cookie.wy'], 'stay-local')
})

test('a failed compensation sets store recovery and reports rollback_failed', { timeout: 5000 }, async() => {
  const lx1 = lxRecord('Sync LX', 'one')
  const lx2 = lxRecord('Sync LX', 'two')
  reset({ 'sync.webdav.cookies': true, 'sync.webdav.userApi': true, 'cookie.wy': 'local-wy' }, { userApis: [lx1] })
  env.remote = snapshot({ cookies: { wy: 'remote-wy', tx: '', kg: '', kw: '', mg: '' }, userApi: [lx2] })
  // Both the forward write and the compensating write fail.
  env.failProtectedWriteTimes = 2
  const result = await run('download')
  assert.equal(result.success, false)
  assert.equal(result.error, 'local_error')
  assert.ok(String(result.diagnostic).includes('backup:rollback_failed'), String(result.diagnostic))
  assert.deepEqual(result.sourcesTouched, ['userApi'])
  // Sources are still compensated before the stores are locked down.
  assert.deepEqual(env.userApis, [lx1])
  assert.ok(recoveryError, 'store recovery must be protected after a failed rollback')
  // Store updates are now refused until restart.
  await assert.rejects(getStore('webdav').set('lastResult', { touched: true }))
})
