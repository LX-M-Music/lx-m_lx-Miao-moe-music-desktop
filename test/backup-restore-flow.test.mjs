// Run with: node --test test/backup-restore-flow.test.mjs
// Drives the real main-process backup IPC handlers against an in-memory store,
// a fake worker and fake source helpers. No Electron, network or real user data
// is used. It verifies export scope, preview counts, settings+cookies merging,
// source replacement outside the store lock and every compensation path.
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
    if (id.startsWith('@common/')) {
      const base = path.join(srcRoot, 'common', id.slice('@common/'.length))
      if (existsSync(base + '.ts')) return loadModule(base + '.ts')
      if (existsSync(path.join(base, 'index.ts'))) return loadModule(path.join(base, 'index.ts'))
      return loadModule(base + '.ts')
    }
    if (id.startsWith('.')) {
      const base = path.resolve(path.dirname(full), id)
      if (existsSync(base + '.ts')) return loadModule(base + '.ts', mocks)
      if (existsSync(path.join(base, 'index.ts'))) return loadModule(path.join(base, 'index.ts'), mocks)
      return loadModule(base + '.ts', mocks)
    }
    return require(id)
  }
  compileFunction(outputText, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: full })(exports, req, { exports }, full, path.dirname(full))
  return exports
}
const existsSync = file => fs.existsSync(file)
const load = rel => loadModule(path.join(srcRoot, rel))
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))

const common = load('common/backup.ts')
const { normalizeBackup } = common
const { readLxConfigFile } = load('common/utils/nodejs.ts')
const defaultSetting = load('common/defaultSetting.ts').default

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lxm-backup-flow-'))
after(() => fs.rmSync(tempRoot, { recursive: true, force: true }))

// ---------------------------------------------------------------------------
// In-memory stand-in for @main/utils/store with the real non-reentrant queue.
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

// ---------------------------------------------------------------------------
// Mutable fake environment for the mocked main imports.
// ---------------------------------------------------------------------------
const lxScript = "/*\n * @name Backup Flow LX\n * @version 2.0.0\n */\nthrow new Error('never evaluate during backup')\nglobalThis.__backupFlowScriptRan = true"
const lxRecord = (name = 'Backup Flow LX', version = '2.0.0', marker = 'new') => ({
  id: 'user_api_flow_' + marker,
  name,
  description: 'backup flow test',
  allowShowUpdateAlert: true,
  author: 'tester',
  homepage: 'https://example.com/source',
  version,
  sourceUrl: 'https://example.com/source.js?key=' + marker,
  script: lxScript,
})
const mfId = 'musicfree_' + 'a1b2c3d4'.repeat(3)
const mfRecord = (version = '1.0.0', token = 'new') => ({
  id: mfId,
  name: 'Backup Flow MF',
  version,
  author: 'tester',
  methods: ['search'],
  primaryKey: ['musicId'],
  supportedSearchType: ['music'],
  userVariables: [{ key: 'token', title: 'Token' }],
  variables: { token: 'mf-' + token },
  enabled: true,
  sourceUrl: 'http://example.com/mf.js?x=' + token,
  script: "module.exports = { platform: 'Backup Flow MF', version: '" + version + "' }",
})
const cookieValues = overrides => ({ wy: '', tx: '', kg: '', kw: '', mg: '', ...overrides })
const baseSetting = (overrides = {}) => ({
  ...clone(defaultSetting),
  version: '2.11.3',
  'sync.webdav.enable': false,
  'sync.webdav.url': 'https://dav.example.com/',
  'sync.webdav.username': 'dav-user',
  'sync.webdav.password': 'dav-password',
  'sync.webdav.directory': 'lx-music',
  'sync.webdav.playlists': true,
  'sync.webdav.settings': false,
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

const env = {
  userApis: [],
  mfRecords: [],
  registry: {},
  log: [],
  writeProtectedCalls: [],
  restores: [],
  configEvents: [],
  listEvents: 0,
  failRestore: false,
  failProtectedWriteTimes: 0,
  failMusicfreeReplaceTimes: 0,
  mutateUserApisAfterReplace: null,
}
const worker = {
  backupRead: async() => ({ playlists: [] }),
  backupPreviewFile: async filename => {
    const raw = await readLxConfigFile(filename)
    return { data: normalizeBackup(raw), createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : undefined }
  },
  backupRestore: async(root, data, files) => {
    env.restores.push({ data: clone(data), files: clone(files) })
    env.log.push('workerRestore')
    if (env.failRestore === 'rollback_failed') throw new Error('backup:rollback_failed')
    if (env.failRestore) throw Object.assign(new Error('simulated worker failure'), { code: 'E_WORKER_TEST' })
    return {}
  },
}

// Same primitive merge semantics as @main/utils mergeSetting (which is heavy to
// load in Node because it pulls Electron and theme JSON).
const checkPrimitiveType = value => value === null || ['string', 'boolean', 'number'].includes(typeof value)
const mergeSetting = (originSetting, targetSetting) => {
  const setting = { ...originSetting }
  const updatedSettingKeys = []
  const updatedSetting = {}
  if (targetSetting) {
    const originKeys = Object.keys(setting)
    const targetKeys = Object.keys(targetSetting)
    if (originKeys.length > targetKeys.length) {
      for (const key of targetKeys) {
        const value = targetSetting[key]
        if (!checkPrimitiveType(value) || value == setting[key] || setting[key] === undefined) continue
        updatedSettingKeys.push(key)
        updatedSetting[key] = value
        setting[key] = value
      }
    } else {
      for (const key of originKeys) {
        const value = targetSetting[key]
        if (!checkPrimitiveType(value) || value == setting[key]) continue
        updatedSettingKeys.push(key)
        updatedSetting[key] = value
        setting[key] = value
      }
    }
  }
  return { setting, updatedSettingKeys, updatedSetting }
}
const credentialKeys = new Set(['cookie.wy', 'cookie.tx', 'cookie.kg', 'cookie.kw', 'cookie.mg', 'sync.webdav.url', 'sync.webdav.username', 'sync.webdav.password'])
const serializePublicConfig = value => JSON.stringify({
  ...value,
  setting: Object.fromEntries(Object.entries(value.setting ?? {}).filter(([key]) => !credentialKeys.has(key))),
})
const writeProtectedConfig = async(filePath, value) => {
  env.writeProtectedCalls.push(clone(value))
  env.log.push('writeProtected')
  if (env.failProtectedWriteTimes > 0) {
    env.failProtectedWriteTimes--
    throw Object.assign(new Error('simulated vault failure'), { code: 'CREDENTIAL_STORAGE_UNAVAILABLE' })
  }
}
const portable = load('common/portableData.ts')
const replaceUserApis = async apis => {
  const normalized = portable.normalizeUserApis(apis)
  env.log.push('replace:userApi')
  await getStore('user_api').update(current => ({ ...current, userApis: normalized }))
  env.userApis = clone(normalized)
  if (env.mutateUserApisAfterReplace) env.userApis = env.mutateUserApisAfterReplace(clone(env.userApis))
}
const replaceMusicFree = async records => {
  const normalized = portable.normalizeMusicFreeRecords(records)
  env.log.push('replace:musicfree')
  if (env.failMusicfreeReplaceTimes > 0) {
    env.failMusicfreeReplaceTimes--
    throw new Error('simulated source replace failure')
  }
  await getStore('musicfree').update(current => ({ ...current, plugins: normalized }))
  env.mfRecords = clone(normalized)
}

// ---------------------------------------------------------------------------
// ipcMain capture and Event/global stubs.
// ---------------------------------------------------------------------------
const handlers = new Map()
const wc = {
  id: 1,
  mainFrame: {},
  isDestroyed: () => false,
  once: () => {},
  removeListener: () => {},
}
const event = { sender: wc, senderFrame: wc.mainFrame }
const mainBackup = loadModule(path.join(srcRoot, 'main/modules/backup.ts'), {
  electron: { ipcMain: { handle: (name, listener) => { handlers.set(name, listener) } } },
  '@main/utils/store': { __esModule: true, default: getStore, withStoreExclusive, protectStoreRecovery },
  '@main/utils': { __esModule: true, mergeSetting },
  '@main/utils/credentials': { __esModule: true, serializePublicConfig, writeProtectedConfig },
  '@main/utils/ipcPolicy': { __esModule: true, assertIpcRequest: () => {} },
  './optionalPlugins': {
    __esModule: true,
    getPluginManager: () => ({ withBackupRegistry: async operation => operation(env.registry) }),
    notifyPluginBackupRestored: async() => { env.log.push('pluginNotified') },
  },
  './winMain/main': { __esModule: true, getWebContents: () => wc },
  './userApi/utils': { __esModule: true, getUserApisForSync: async() => clone(env.userApis), replaceUserApisForSync: replaceUserApis },
  './musicFree': { __esModule: true, listMusicFreeRecordsForSync: async() => clone(env.mfRecords), replaceMusicFreeRecordsForSync: replaceMusicFree },
})
mainBackup.default()
const preview = filename => handlers.get(common.BACKUP_IPC.preview)(event, filename)
const restore = (token, sections) => handlers.get(common.BACKUP_IPC.restore)(event, { token, sections })
const exportBackup = (filename, kind) => handlers.get(common.BACKUP_IPC.export)(event, { path: filename, kind })

const reset = (overrides = {}, state = {}) => {
  stores.clear()
  writes = Promise.resolve()
  recoveryError = null
  env.userApis = clone(state.userApis ?? [])
  env.mfRecords = clone(state.mfRecords ?? [])
  env.registry = {}
  env.log = []
  env.writeProtectedCalls = []
  env.restores = []
  env.configEvents = []
  env.listEvents = 0
  env.failRestore = false
  env.failProtectedWriteTimes = 0
  env.failMusicfreeReplaceTimes = 0
  env.mutateUserApisAfterReplace = null
  const setting = baseSetting(overrides)
  getStore('config_v2').acceptCommitted({ version: setting.version, setting: clone(setting) })
  getStore('sound_effect').acceptCommitted({})
  getStore('user_api').acceptCommitted({ userApis: clone(env.userApis) })
  getStore('musicfree').acceptCommitted({ plugins: clone(env.mfRecords) })
  global.lxDataPath = tempRoot
  global.lx = {
    appSetting: setting,
    worker: { dbService: worker },
    event_app: {
      config_committed: (nextSetting, keys, changed) => {
        env.log.push('configCommitted')
        env.configEvents.push({ setting: clone(nextSetting), keys: [...keys], changed: clone(changed) })
        global.lx.appSetting = nextSetting
      },
    },
    event_list: { list_data_restored: () => { env.listEvents++ } },
  }
}
let fileSequence = 0
const writeBackup = data => {
  const filename = path.join(tempRoot, `backup-${++fileSequence}.json`)
  fs.writeFileSync(filename, JSON.stringify({ type: 'allData_v3', version: 3, createdAt: 1700000000000, data }))
  return filename
}
const v3Data = {
  settings: {
    'sync.webdav.cookies': true,
    'sync.webdav.userApi': true,
    'sync.webdav.musicfree': true,
    'common.langId': 'en-us',
  },
  cookies: cookieValues({ wy: 'new-wy', tx: 'new-tx', mg: 'new-mg' }),
  userApi: [lxRecord()],
  musicfree: [mfRecord()],
}

test('all-data export includes cookies and complete sources; settings-only and compat exports do not', async() => {
  const oldSources = { userApis: [lxRecord('Old', '1.0.0', 'old')], mfRecords: [mfRecord('0.9.0', 'old')] }
  reset({
    'sync.webdav.cookies': true,
    'sync.webdav.userApi': true,
    'sync.webdav.musicfree': true,
    'cookie.wy': 'secret-wy-cookie',
    'cookie.mg': 'secret-mg-cookie',
    'common.langId': 'en-us',
  }, oldSources)
  env.userApis = clone(v3Data.userApi)
  env.mfRecords = clone(v3Data.musicfree)

  const allPath = path.join(tempRoot, 'flow-all.lxmc')
  await exportBackup(allPath, 'all')
  const all = await readLxConfigFile(allPath)
  assert.equal(all.type, 'allData_v3')
  assert.equal(all.version, 3)
  assert.deepEqual(all.data.cookies, { wy: 'secret-wy-cookie', tx: '', kg: '', kw: '', mg: 'secret-mg-cookie' })
  assert.deepEqual(all.data.userApi, v3Data.userApi)
  assert.deepEqual(all.data.musicfree, v3Data.musicfree)
  assert.equal(all.data.userApi[0].script.includes('never evaluate'), true)
  assert.equal(all.data.userApi[0].sourceUrl, 'https://example.com/source.js?key=new')
  assert.equal(all.data.userApi[0].version, '2.0.0')
  assert.equal(all.data.userApi[0].allowShowUpdateAlert, true)
  assert.equal(all.data.musicfree[0].variables.token, 'mf-new')
  assert.equal(all.data.musicfree[0].enabled, true)
  assert.equal(all.data.musicfree[0].sourceUrl, 'http://example.com/mf.js?x=new')
  assert.equal(all.data.plugins.enabled !== undefined, true)
  // Full settings are exported, except credential keys; new switches are there.
  for (const key of ['sync.webdav.cookies', 'sync.webdav.userApi', 'sync.webdav.musicfree']) assert.equal(all.data.settings[key], true, key)
  assert.equal(all.data.settings['common.langId'], 'en-us')
  assert.equal(Object.hasOwn(all.data.settings, 'cookie.wy'), false)
  assert.equal(Object.hasOwn(all.data.settings, 'sync.webdav.password'), false)
  assert.equal(Object.hasOwn(all.data.settings, 'sync.webdav.username'), false)

  // Settings-only export: only the settings section, no cookies/sources/scripts.
  const settingsPath = path.join(tempRoot, 'flow-settings.lxmc')
  await exportBackup(settingsPath, 'settings')
  const settingsExport = await readLxConfigFile(settingsPath)
  assert.equal(settingsExport.type, 'setting_v2')
  assert.equal(settingsExport.data['sync.webdav.cookies'], true)
  assert.equal(settingsExport.data['sync.webdav.userApi'], true)
  assert.equal(settingsExport.data['sync.webdav.musicfree'], true)
  assert.equal(settingsExport.data['common.langId'], 'en-us')
  assert.equal(Object.hasOwn(settingsExport.data, 'cookie.wy'), false)
  assert.equal(Object.hasOwn(settingsExport.data, 'sync.webdav.password'), false)
  const settingsText = JSON.stringify(settingsExport)
  for (const secret of ['secret-wy-cookie', 'secret-mg-cookie', 'dav-password', 'dav-user', lxScript, 'mf-new', 'user_api_flow_new']) assert.equal(settingsText.includes(secret), false, secret)
  assert.equal(settingsText.includes('cookie.wy'), false)

  // Settings-only / compatible v2 still have the original shapes.
  const compatSettings = await readLxConfigFile(await exportBackup(path.join(tempRoot, 'flow-compat-settings.lxmc'), 'compat_settings'))
  assert.equal(compatSettings.type, 'setting_v2')
  assert.deepEqual(Object.keys(compatSettings).sort(), ['data', 'type'])
  const compatAll = await readLxConfigFile(await exportBackup(path.join(tempRoot, 'flow-compat-all.lxmc'), 'compat_all'))
  assert.equal(compatAll.type, 'allData_v2')
  assert.deepEqual(Object.keys(compatAll).sort(), ['playList', 'setting', 'type'])
  for (const value of [compatSettings, compatAll]) {
    const serialized = JSON.stringify(value)
    assert.equal(serialized.includes('secret-wy-cookie'), false)
    assert.equal(serialized.includes('dav-password'), false)
    assert.equal(serialized.includes(lxScript), false)
    assert.equal(serialized.includes('mf-new'), false)
  }
  assert.equal(compatAll.setting['sync.webdav.cookies'], true)
  assert.equal(Object.hasOwn(compatAll.setting, 'cookie.wy'), false)
  assert.equal(globalThis.__backupFlowScriptRan, undefined)
})

test('preview counts new sections and one restore commits settings+cookies+sources together', async() => {
  reset({
    'cookie.wy': 'old-wy',
    'cookie.tx': 'old-tx',
    'sync.webdav.cookies': false,
    'common.langId': 'zh-cn',
  }, { userApis: [lxRecord('Old', '1.0.0', 'old')], mfRecords: [mfRecord('0.9.0', 'old')] })
  const file = writeBackup(v3Data)
  const previewResult = await preview(file)
  assert.equal(previewResult.counts.cookies, 3)
  assert.equal(previewResult.counts.userApi, 1)
  assert.equal(previewResult.counts.musicfree, 1)
  assert.equal(previewResult.counts.settings, 4)
  assert.equal(previewResult.counts.downloads, undefined)
  assert.equal(previewResult.filename, path.basename(file))
  for (const section of ['cookies', 'userApi', 'musicfree']) assert.ok(section in previewResult.counts)

  const result = await restore(previewResult.token, ['settings', 'cookies', 'userApi', 'musicfree'])
  assert.deepEqual(result.sections, ['settings', 'cookies', 'userApi', 'musicfree'])
  assert.equal(result.restart, false)

  // Cookies and combined settings are written only through writeProtectedConfig.
  assert.equal(env.writeProtectedCalls.length, 1)
  const written = env.writeProtectedCalls[0]
  assert.equal(written.setting['cookie.wy'], 'new-wy')
  assert.equal(written.setting['cookie.tx'], 'new-tx')
  assert.equal(written.setting['cookie.mg'], 'new-mg')
  assert.equal(written.setting['cookie.kg'], '')
  assert.equal(written.setting['common.langId'], 'en-us')
  assert.equal(written.setting['sync.webdav.cookies'], true)
  assert.equal(written.setting['sync.webdav.userApi'], true)
  assert.equal(written.setting['sync.webdav.musicfree'], true)
  // Existing WebDAV connection credentials are preserved in the merged config,
  // and never go to the worker's public config file.
  assert.equal(written.setting['sync.webdav.password'], 'dav-password')
  assert.equal(written.setting['sync.webdav.username'], 'dav-user')
  assert.equal(env.restores.length, 1)
  assert.equal(env.restores[0].files.some(file => file.name === 'config_v2.json'), false)
  assert.deepEqual(env.restores[0].data.cookies, v3Data.cookies)
  assert.deepEqual(env.restores[0].data.userApi, v3Data.userApi)
  assert.deepEqual(env.restores[0].data.musicfree, v3Data.musicfree)
  assert.deepEqual(env.restores[0].data.settings, v3Data.settings)

  // Store memory, global setting and renderer notification are all consistent.
  const memory = getStore('config_v2').get('setting')
  assert.equal(memory['cookie.wy'], 'new-wy')
  assert.equal(memory['common.langId'], 'en-us')
  assert.equal(global.lx.appSetting['cookie.wy'], 'new-wy')
  assert.equal(env.configEvents.length, 1)
  const keys = env.configEvents[0].keys
  for (const key of ['cookie.wy', 'cookie.tx', 'cookie.mg', 'common.langId', 'sync.webdav.cookies']) assert.ok(keys.includes(key), key)
  assert.equal(env.configEvents[0].setting['sync.webdav.password'], 'dav-password')

  // Sources were fully replaced and their stores/caches agree.
  assert.deepEqual(env.userApis, v3Data.userApi)
  assert.deepEqual(env.mfRecords, v3Data.musicfree)
  assert.deepEqual(getStore('user_api').get('userApis'), v3Data.userApi)
  assert.deepEqual(getStore('musicfree').get('plugins'), v3Data.musicfree)

  // Sources are replaced before the lock; config, worker and notifications follow.
  const order = env.log.filter(item => ['replace:userApi', 'replace:musicfree', 'writeProtected', 'workerRestore', 'configCommitted'].includes(item))
  assert.deepEqual(order, ['replace:userApi', 'replace:musicfree', 'writeProtected', 'workerRestore', 'configCommitted'])

  // Preview is consumed after a successful restore.
  await assert.rejects(() => restore(previewResult.token, ['cookies']), error => /backup:expired/.test(String(error?.message)))
  assert.equal(globalThis.__backupFlowScriptRan, undefined)
})

test('cookies-only restore clears cookies through the vault and leaves settings/sources alone', async() => {
  reset({
    'cookie.wy': 'old-wy',
    'cookie.tx': 'old-tx',
    'cookie.kg': 'old-kg',
    'cookie.kw': 'old-kw',
    'cookie.mg': 'old-mg',
    'sync.webdav.password': 'dav-password',
  }, { userApis: [lxRecord('Old', '1.0.0', 'old')], mfRecords: [mfRecord('0.9.0', 'old')] })
  const file = writeBackup({ cookies: cookieValues() })
  const p = await preview(file)
  assert.equal(p.counts.cookies, 0)
  assert.equal(Object.hasOwn(p.counts, 'cookies'), true)
  const result = await restore(p.token, ['cookies'])
  assert.equal(result.restart, false)
  assert.equal(env.writeProtectedCalls.length, 1)
  const setting = env.writeProtectedCalls[0].setting
  for (const platform of ['wy', 'tx', 'kg', 'kw', 'mg']) assert.equal(setting['cookie.' + platform], '')
  assert.equal(setting['common.langId'], 'zh-cn')
  assert.equal(setting['sync.webdav.enable'], false)
  assert.equal(setting['sync.webdav.password'], 'dav-password')
  assert.equal(env.restores[0].files.length, 0)
  assert.deepEqual(env.restores[0].data, { cookies: cookieValues() })
  assert.equal(getStore('config_v2').get('setting')['cookie.wy'], '')
  assert.equal(global.lx.appSetting['cookie.wy'], '')
  assert.equal(env.configEvents.length, 1)
  assert.deepEqual(env.configEvents[0].keys.sort(), ['cookie.kg', 'cookie.kw', 'cookie.mg', 'cookie.tx', 'cookie.wy'])
  // Sources untouched.
  assert.deepEqual(env.userApis, [lxRecord('Old', '1.0.0', 'old')])
  assert.deepEqual(env.mfRecords, [mfRecord('0.9.0', 'old')])
  assert.equal(env.log.includes('replace:userApi'), false)
})

test('source sections restore independently, and settings-only still commits public config via the worker', async() => {
  const oldSources = { userApis: [lxRecord('Old', '1.0.0', 'old')], mfRecords: [mfRecord('0.9.0', 'old')] }
  reset({}, oldSources)
  const file = writeBackup({ userApi: [lxRecord()], musicfree: [mfRecord()] })

  let p = await preview(file)
  await restore(p.token, ['userApi'])
  assert.deepEqual(env.userApis, [lxRecord()])
  assert.deepEqual(env.mfRecords, oldSources.mfRecords)
  assert.equal(env.writeProtectedCalls.length, 0)
  assert.equal(env.configEvents.length, 0)
  assert.equal(env.restores[0].files.length, 0)
  assert.deepEqual(Object.keys(env.restores[0].data), ['userApi'])
  assert.equal(env.log.includes('replace:musicfree'), false)

  p = await preview(file)
  await restore(p.token, ['musicfree'])
  assert.deepEqual(env.mfRecords, [mfRecord()])
  assert.deepEqual(env.userApis, [lxRecord()])
  assert.equal(env.writeProtectedCalls.length, 0)
  assert.equal(env.restores.length, 2)
  assert.deepEqual(Object.keys(env.restores[1].data), ['musicfree'])

  // Settings-only keeps the previous worker-side config_v2.json path and never
  // writes cookies or credentials.
  reset({ 'common.langId': 'zh-cn' }, oldSources)
  const settingsFile = writeBackup({ settings: { 'common.langId': 'en-us', 'sync.webdav.userApi': true } })
  const settingsPreview = await preview(settingsFile)
  assert.equal(settingsPreview.counts.settings, 2)
  await restore(settingsPreview.token, ['settings'])
  assert.equal(env.writeProtectedCalls.length, 0)
  assert.equal(env.restores[0].files.length, 1)
  assert.equal(env.restores[0].files[0].name, 'config_v2.json')
  const publicConfig = JSON.parse(env.restores[0].files[0].data)
  assert.equal(publicConfig.setting['common.langId'], 'en-us')
  assert.equal(publicConfig.setting['sync.webdav.userApi'], true)
  assert.equal(Object.hasOwn(publicConfig.setting, 'cookie.wy'), false)
  assert.equal(Object.hasOwn(publicConfig.setting, 'sync.webdav.password'), false)
  assert.equal(getStore('config_v2').get('setting')['common.langId'], 'en-us')
  assert.equal(env.configEvents.length, 1)
  assert.equal(global.lx.appSetting['common.langId'], 'en-us')
})

test('worker failure rolls back cookies+settings, sources and the vault; preview can be retried', async() => {
  const initial = { 'cookie.wy': 'old-wy', 'cookie.mg': 'old-mg', 'common.langId': 'zh-cn', 'sync.webdav.cookies': false }
  reset(initial, { userApis: [lxRecord('Old', '1.0.0', 'old')], mfRecords: [mfRecord('0.9.0', 'old')] })
  const file = writeBackup(v3Data)
  const p = await preview(file)
  env.failRestore = true
  await assert.rejects(() => restore(p.token, ['settings', 'cookies', 'userApi', 'musicfree']), error => /simulated worker failure/.test(String(error?.message)))

  // First write is the attempted commit; the second restores the exact previous config.
  assert.equal(env.writeProtectedCalls.length, 2)
  assert.equal(env.writeProtectedCalls[0].setting['cookie.wy'], 'new-wy')
  const previous = env.writeProtectedCalls[1].setting
  assert.equal(previous['cookie.wy'], 'old-wy')
  assert.equal(previous['cookie.mg'], 'old-mg')
  assert.equal(previous['common.langId'], 'zh-cn')
  assert.equal(previous['sync.webdav.cookies'], false)
  assert.equal(previous['sync.webdav.password'], 'dav-password')
  // Nothing was accepted into memory or announced to renderers.
  assert.equal(getStore('config_v2').get('setting')['cookie.wy'], 'old-wy')
  assert.equal(global.lx.appSetting['cookie.wy'], 'old-wy')
  assert.equal(env.configEvents.length, 0)
  assert.equal(recoveryError, null)
  // Sources restored to the exact old records.
  assert.deepEqual(env.userApis, [lxRecord('Old', '1.0.0', 'old')])
  assert.deepEqual(env.mfRecords, [mfRecord('0.9.0', 'old')])
  assert.deepEqual(getStore('user_api').get('userApis'), [lxRecord('Old', '1.0.0', 'old')])
  assert.deepEqual(getStore('musicfree').get('plugins'), [mfRecord('0.9.0', 'old')])
  assert.equal(env.log.filter(item => item === 'replace:userApi').length, 2)
  assert.equal(env.log.filter(item => item === 'replace:musicfree').length, 2)

  // The failed attempt did not consume the preview: retrying succeeds.
  env.failRestore = false
  env.restores = []
  env.writeProtectedCalls = []
  env.configEvents = []
  await restore(p.token, ['settings', 'cookies', 'userApi', 'musicfree'])
  assert.equal(env.writeProtectedCalls.length, 1)
  assert.equal(env.configEvents.length, 1)
  assert.deepEqual(env.userApis, v3Data.userApi)
  assert.deepEqual(env.mfRecords, v3Data.musicfree)
})

test('worker rollback_failed blocks the stores only after source compensation', async() => {
  reset({ 'cookie.wy': 'old-wy' }, { userApis: [lxRecord('Old', '1.0.0', 'old')], mfRecords: [mfRecord('0.9.0', 'old')] })
  const file = writeBackup({ cookies: v3Data.cookies, userApi: [lxRecord()], musicfree: [mfRecord()] })
  const p = await preview(file)
  env.failRestore = 'rollback_failed'
  await assert.rejects(() => restore(p.token, ['cookies', 'userApi', 'musicfree']), error => /backup:rollback_failed/.test(String(error?.message)))
  assert.equal(env.writeProtectedCalls.length, 2)
  assert.equal(env.writeProtectedCalls[1].setting['cookie.wy'], 'old-wy')
  assert.deepEqual(env.userApis, [lxRecord('Old', '1.0.0', 'old')])
  assert.deepEqual(env.mfRecords, [mfRecord('0.9.0', 'old')])
  assert.equal(recoveryError === null, false)
  assert.match(String(recoveryError?.message), /backup:rollback_failed/)
  assert.equal(getStore('config_v2').get('setting')['cookie.wy'], 'old-wy')
  assert.equal(env.configEvents.length, 0)
  // Source records were compensated after the config/vault rollback.
  assert.deepEqual(env.log.slice(-2), ['replace:userApi', 'replace:musicfree'])
})

test('vault write failure restores the previous config and source records; rollback failure reports rollback_failed', async() => {
  const initial = { 'cookie.wy': 'old-wy', 'common.langId': 'zh-cn' }
  const oldSources = { userApis: [lxRecord('Old', '1.0.0', 'old')], mfRecords: [mfRecord('0.9.0', 'old')] }

  // First vault write fails, the compensating write succeeds.
  reset(initial, oldSources)
  let p = await preview(writeBackup({ cookies: v3Data.cookies, userApi: [lxRecord()] }))
  env.failProtectedWriteTimes = 1
  await assert.rejects(() => restore(p.token, ['cookies', 'userApi']), error => /simulated vault failure/.test(String(error?.message)))
  assert.equal(env.writeProtectedCalls.length, 2)
  assert.equal(env.writeProtectedCalls[1].setting['cookie.wy'], 'old-wy')
  assert.equal(env.restores.length, 0)
  assert.deepEqual(env.userApis, oldSources.userApis)
  assert.equal(getStore('config_v2').get('setting')['cookie.wy'], 'old-wy')
  assert.equal(recoveryError, null)
  assert.equal(env.configEvents.length, 0)

  // Both the vault write and the compensating write fail: report rollback_failed
  // after source records were still restored.
  reset(initial, oldSources)
  p = await preview(writeBackup({ cookies: v3Data.cookies, userApi: [lxRecord()] }))
  env.failProtectedWriteTimes = 2
  await assert.rejects(() => restore(p.token, ['cookies', 'userApi']), error => /backup:rollback_failed/.test(String(error?.message)))
  assert.equal(env.writeProtectedCalls.length, 2)
  assert.equal(env.restores.length, 0)
  assert.deepEqual(env.userApis, oldSources.userApis)
  assert.equal(recoveryError === null, false)
  assert.match(String(recoveryError?.message), /simulated vault failure/)
  assert.equal(getStore('config_v2').get('setting')['cookie.wy'], 'old-wy')
})

test('a failed second source replacement restores the first source and writes nothing else', async() => {
  const oldSources = { userApis: [lxRecord('Old', '1.0.0', 'old')], mfRecords: [mfRecord('0.9.0', 'old')] }
  reset({}, oldSources)
  const p = await preview(writeBackup({ userApi: [lxRecord()], musicfree: [mfRecord()] }))
  env.failMusicfreeReplaceTimes = 1
  await assert.rejects(() => restore(p.token, ['userApi', 'musicfree']), error => /simulated source replace failure/.test(String(error?.message)))
  assert.equal(env.log.includes('replace:userApi'), true)
  assert.equal(env.restores.length, 0)
  assert.equal(env.writeProtectedCalls.length, 0)
  assert.equal(env.configEvents.length, 0)
  assert.deepEqual(env.userApis, oldSources.userApis)
  assert.deepEqual(env.mfRecords, oldSources.mfRecords)
  assert.deepEqual(getStore('user_api').get('userApis'), oldSources.userApis)
  assert.deepEqual(getStore('musicfree').get('plugins'), oldSources.mfRecords)
  assert.equal(recoveryError, null)
})

test('a concurrent source edit during restore is detected as changed and not overwritten', async() => {
  const oldSources = { userApis: [lxRecord('Old', '1.0.0', 'old')], mfRecords: [mfRecord('0.9.0', 'old')] }
  reset({}, oldSources)
  const p = await preview(writeBackup({ userApi: [lxRecord()], cookies: v3Data.cookies }))
  const concurrent = lxRecord('Concurrent', '9.9.9', 'new')
  env.mutateUserApisAfterReplace = () => [concurrent]
  await assert.rejects(() => restore(p.token, ['cookies', 'userApi']), error => /backup:changed/.test(String(error?.message)))
  // No worker/config commit happened, and the newer concurrent record was left alone.
  assert.equal(env.restores.length, 0)
  assert.equal(env.writeProtectedCalls.length, 0)
  assert.equal(env.configEvents.length, 0)
  assert.deepEqual(env.userApis, [concurrent])
  assert.equal(getStore('config_v2').get('setting')['cookie.wy'], '')
  assert.equal(recoveryError, null)
  // The failed preview can still be used after the conflict is resolved.
  env.mutateUserApisAfterReplace = null
  env.userApis = clone(oldSources.userApis)
  await restore(p.token, ['cookies', 'userApi'])
  assert.deepEqual(env.userApis, [lxRecord()])
  assert.equal(env.writeProtectedCalls.length, 1)
  assert.equal(env.restores.length, 1)
})
