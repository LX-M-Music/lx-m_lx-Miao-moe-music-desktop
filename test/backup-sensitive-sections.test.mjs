// Run with: node --test test/backup-sensitive-sections.test.mjs
// Pure-node tests for the manual backup format. No Electron, network or real
// user data is used and no source script is ever evaluated.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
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
  const source = readFileSync(full, 'utf8')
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
      if (existsSync(base + '.ts')) return loadModule(base + '.ts', mocks)
      if (existsSync(path.join(base, 'index.ts'))) return loadModule(path.join(base, 'index.ts'), mocks)
      return loadModule(base + '.ts', mocks)
    }
    return require(id)
  }
  compileFunction(outputText, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: full })(exports, req, { exports }, full, path.dirname(full))
  return exports
}
const load = rel => loadModule(path.join(srcRoot, rel))
const clone = value => JSON.parse(JSON.stringify(value))

const backup = load('common/backup.ts')
const portable = load('common/portableData.ts')
const portableMain = load('main/modules/webdav/portableData.ts')
const webdavData = load('main/modules/webdav/data.ts')
const defaultSetting = load('common/defaultSetting.ts').default
const { BackupError, BACKUP_SECTIONS, validateBackupData, validateBackupSettings, normalizeBackup, buildCompatExport, backupSectionCounts, backupSourceSections, mergeBackupSettings } = backup

const lxScript = "/*\n * @name Backup LX\n * @version 2.0.0\n */\nthrow new Error('must never run while backing up')\nglobalThis.__backupScriptRan = true"
const lxRecord = (overrides = {}) => ({
  id: 'user_api_backup_1',
  name: 'Backup LX',
  description: 'A source used only by tests',
  allowShowUpdateAlert: true,
  author: 'tester',
  homepage: 'https://example.com/source',
  version: '2.0.0',
  sourceUrl: 'https://example.com/source.js?key=abc',
  script: lxScript,
  ...overrides,
})
const mfId = 'musicfree_' + 'a1b2c3d4'.repeat(3)
const mfScript = "module.exports = { platform: 'Test', version: '1.0.0', async search () { return [] } }"
const mfRecord = (overrides = {}) => ({
  id: mfId,
  name: 'MusicFree Test',
  version: '1.0.0',
  author: 'tester',
  methods: ['search', 'getMediaSource'],
  primaryKey: ['musicId'],
  supportedSearchType: ['music'],
  userVariables: [{ key: 'token', title: 'Token' }],
  variables: { token: 'secret value' },
  enabled: true,
  sourceUrl: 'https://example.com/mf.js?x=1',
  script: mfScript,
  ...overrides,
})
const cookies = (overrides = {}) => ({ wy: 'wy-cookie', tx: 'tx-cookie', kg: '', kw: '', mg: '', ...overrides })
const v3 = data => ({ type: 'allData_v3', version: 3, createdAt: 1700000000000, data })
const invalidBackup = (data, section) => {
  assert.throws(() => validateBackupData(clone(data)), error => {
    assert.ok(error instanceof BackupError, String(error))
    assert.equal(error.code, 'invalid')
    // Prototype keys are rejected earlier by the shared JSON tree check.
    if (section) assert.match(error.message, new RegExp('backup:invalid:(?:' + section + '|key)(?:$|:)'))
    return true
  })
}

test('allData_v3 keeps every exported setting, including the new WebDAV sync switches', () => {
  const switches = {
    'sync.webdav.cookies': true,
    'sync.webdav.userApi': true,
    'sync.webdav.musicfree': true,
    'sync.webdav.enable': true,
    'sync.webdav.autoSync': false,
    'sync.webdav.interval': 7,
    'common.langId': 'en-us',
  }
  // Everything in defaultSetting except credential keys is part of a settings backup.
  const all = validateBackupSettings(clone(defaultSetting))
  for (const key of ['sync.webdav.cookies', 'sync.webdav.userApi', 'sync.webdav.musicfree', 'sync.webdav.settings', 'sync.webdav.playlists']) {
    assert.equal(Object.hasOwn(all, key), true, key + ' must be exported')
  }
  for (const key of ['cookie.wy', 'cookie.tx', 'cookie.kg', 'cookie.kw', 'cookie.mg', 'sync.webdav.url', 'sync.webdav.username', 'sync.webdav.password']) {
    assert.equal(Object.hasOwn(all, key), false, key + ' must stay out of settings')
  }
  // The three new switches are booleans: wrong types are still rejected.
  for (const key of ['sync.webdav.cookies', 'sync.webdav.userApi', 'sync.webdav.musicfree']) {
    assert.deepEqual(validateBackupSettings({ [key]: true }), { [key]: true })
    assert.throws(() => validateBackupSettings({ [key]: 'true' }), error => error instanceof BackupError && error.code === 'invalid')
    assert.equal(defaultSetting[key], false)
  }

  const normalized = normalizeBackup(v3({ settings: switches }))
  assert.deepEqual(normalized, { settings: switches })
  // Re-validating the canonical output is stable, and replaying it as allData_v3 works.
  assert.deepEqual(normalizeBackup(v3(clone(normalized.data ?? normalized))), normalized)
  assert.deepEqual(validateBackupData(normalized), normalized)

  // Old setting formats also retain the new switches (they are ordinary settings).
  assert.deepEqual(normalizeBackup({ type: 'setting_v2', data: switches }).settings, switches)
  assert.deepEqual(normalizeBackup({ type: 'allData_v2', setting: switches, playList: [] }).settings, switches)
  assert.deepEqual(validateBackupSettings({ 'sync.webdav.cookies': true, 'cookie.wy': 'secret' }), { 'sync.webdav.cookies': true })
})

test('cookies, LX sources and MusicFree records validate and roundtrip in allData_v3', () => {
  const data = { cookies: cookies(), userApi: [lxRecord()], musicfree: [mfRecord()] }
  const normalized = validateBackupData(clone(data))
  assert.deepEqual(normalized, data)
  assert.deepEqual(normalizeBackup(v3(clone(data))), data)

  // Partial cookie maps are accepted and canonicalised to all five platforms;
  // empty strings are valid and mean "clear this platform's cookie".
  assert.deepEqual(validateBackupData({ cookies: {} }).cookies, { wy: '', tx: '', kg: '', kw: '', mg: '' })
  assert.deepEqual(validateBackupData({ cookies: { wy: 'only' } }).cookies, { wy: 'only', tx: '', kg: '', kw: '', mg: '' })
  assert.deepEqual(validateBackupData({ cookies: { wy: '', tx: '', kg: '', kw: '', mg: '' } }).cookies, { wy: '', tx: '', kg: '', kw: '', mg: '' })
  // Optional source metadata defaults exactly like the WebDAV helpers.
  const minimalLx = { id: 'user_api_min', name: 'Min', script: '/* min */\n1', allowShowUpdateAlert: false }
  assert.deepEqual(validateBackupData({ userApi: [minimalLx] }).userApi, [{ id: 'user_api_min', name: 'Min', description: '', allowShowUpdateAlert: false, script: '/* min */\n1' }])
  // Updating links, versions and popup flags are all preserved.
  const updated = validateBackupData({ userApi: [lxRecord({ version: '2.1.0', allowShowUpdateAlert: false, sourceUrl: 'http://example.com/a.js?key=1' })] }).userApi[0]
  assert.equal(updated.version, '2.1.0')
  assert.equal(updated.allowShowUpdateAlert, false)
  assert.equal(updated.sourceUrl, 'http://example.com/a.js?key=1')
  // MusicFree variables stay plaintext in the backup and enabled/sourceUrl survive.
  const mf = validateBackupData({ musicfree: [mfRecord({ enabled: false, variables: { token: 'new secret' }, sourceUrl: 'http://example.com/p.js?x=1' })] }).musicfree[0]
  assert.equal(mf.enabled, false)
  assert.deepEqual(mf.variables, { token: 'new secret' })
  assert.equal(mf.sourceUrl, 'http://example.com/p.js?x=1')
  assert.equal(mf.script, mfScript)

  // Validating is text-only: the embedded script never runs.
  assert.equal(globalThis.__backupScriptRan, undefined)

  // A full v3 document with everything survives JSON serialisation unchanged.
  const full = v3({
    settings: { 'sync.webdav.cookies': true, 'sync.webdav.userApi': true, 'sync.webdav.musicfree': true, 'common.langId': 'en-us' },
    cookies: cookies({ wy: 'http://cookie-is-just-text' }),
    userApi: [lxRecord()],
    musicfree: [mfRecord()],
  })
  const roundtripped = normalizeBackup(JSON.parse(JSON.stringify(full)))
  assert.deepEqual(roundtripped.cookies, full.data.cookies)
  assert.deepEqual(roundtripped.userApi, full.data.userApi)
  assert.deepEqual(roundtripped.musicfree, full.data.musicfree)
  assert.deepEqual(roundtripped.settings, full.data.settings)
})

test('invalid cookies, source records and oversized sections are rejected without pollution', () => {
  // Cookies: bad shapes, platforms, values, lengths and control characters.
  for (const bad of [null, [], 'cookie', 1, { wy: 1 }, { wy: null }, { wy: 'a\nb' }, { wy: 'a\rb' }, { wy: 'a\0b' }, { wy: 'x'.repeat(8193) }, { unknown: 'x' }, JSON.parse('{"__proto__":{"polluted":true},"wy":"x"}')]) {
    invalidBackup({ cookies: bad }, 'cookies')
  }
  assert.equal(({}).polluted, undefined)
  assert.equal(validateBackupData({ cookies: { wy: 'x'.repeat(8192) } }).cookies.wy.length, 8192)

  // LX sources: ids, metadata, scripts, links, duplicate ids and reserved keys.
  const lx = lxRecord()
  for (const bad of [
    [{ ...lx, id: 'bad' }], [{ ...lx, id: 'user_api_' }], [{ ...lx, id: 'user_api_bad id' }],
    [{ ...lx, name: '' }], [{ ...lx, name: 1 }], [{ ...lx, description: 1 }], [{ ...lx, allowShowUpdateAlert: 'yes' }],
    [{ ...lx, author: {} }], [{ ...lx, homepage: 'x'.repeat(2049) }], [{ ...lx, version: 'x'.repeat(65) }],
    [{ ...lx, script: '' }], [{ ...lx, script: 'no metadata comment' }], [{ ...lx, script: '/*' + 'x'.repeat(2 * 1024 * 1024) + '*/' }],
    [{ ...lx, script: '/* ok */\0' }], [{ ...lx, sourceUrl: 'javascript:alert(1)' }],
    [{ ...lx, sourceUrl: 'https://user:pass@example.com/a.js' }], [{ ...lx, sourceUrl: 'https://localhost/a.js' }],
    [lx, { ...lx }],
  ]) invalidBackup({ userApi: bad }, 'userApi')
  // Unknown non-reserved fields are dropped, not persisted as part of the record.
  assert.deepEqual(validateBackupData({ userApi: [{ ...lx, sources: { wy: {} }, junk: true }] }).userApi, [lx])
  const hostileLx = JSON.parse('{"__proto__":{"polluted":true},"id":"user_api_x","name":"x","script":"/* x */"}')
  invalidBackup({ userApi: [hostileLx] }, 'userApi')
  invalidBackup({ userApi: new Array(51).fill(null).map((_, index) => lxRecord({ id: `user_api_${index}` })) }, 'userApi')
  assert.equal(({}).polluted, undefined)

  // MusicFree: ids, methods, variables, scripts, links, duplicate ids and reserved keys.
  const mf = mfRecord()
  for (const bad of [
    [{ ...mf, id: 'musicfree_xyz' }], [{ ...mf, id: 'musicfree_' + 'A'.repeat(24) }], [{ ...mf, id: 'musicfree_' + 'a'.repeat(23) }],
    [{ ...mf, name: '' }], [{ ...mf, name: 'x'.repeat(101) }], [{ ...mf, version: 1 }],
    [{ ...mf, methods: [] }], [{ ...mf, methods: ['unknown'] }], [{ ...mf, methods: ['search', 'search'] }],
    [{ ...mf, primaryKey: [] }], [{ ...mf, primaryKey: ['__proto__'] }], [{ ...mf, supportedSearchType: ['x'.repeat(65)] }],
    [{ ...mf, userVariables: [{ key: '__proto__', title: 'x' }] }], [{ ...mf, userVariables: [{ key: 'a', title: 'x' }, { key: 'a', title: 'y' }] }],
    [{ ...mf, variables: { token: 1 } }], [{ ...mf, variables: { token: 'x'.repeat(8193) } }], [{ ...mf, variables: { other: 'x' } }],
    [{ ...mf, variables: JSON.parse('{"__proto__":"x"}') }], [{ ...mf, enabled: 'true' }],
    [{ ...mf, script: '' }], [{ ...mf, script: 'x'.repeat(2 * 1024 * 1024 + 1) }], [{ ...mf, script: 'x\0y' }],
    [{ ...mf, sourceUrl: 'javascript:alert(1)' }], [{ ...mf, sourceUrl: 'https://user:pass@example.com/p.js' }],
    [{ ...mf, sourceUrl: 'https://localhost/p.js' }], [mf, { ...mf }],
  ]) invalidBackup({ musicfree: bad }, 'musicfree')
  const hostileMf = JSON.parse('{"__proto__":{"polluted":true},"id":"' + mfId + '","name":"x","version":"1","author":"a","methods":["search"],"primaryKey":["id"],"supportedSearchType":[],"userVariables":[],"variables":{},"enabled":true,"script":"1"}')
  invalidBackup({ musicfree: [hostileMf] }, 'musicfree')
  invalidBackup({ musicfree: new Array(41).fill(null).map((_, index) => mfRecord({ id: 'musicfree_' + index.toString(16).padStart(24, '0') })) }, 'musicfree')
  assert.equal(({}).polluted, undefined)

  // A single section may not carry more than 32 MiB of script text.
  const twoMb = '/*' + 'x'.repeat(2 * 1024 * 1024 - 4) + '*/'
  const tooMuch = new Array(17).fill(null).map((_, index) => lxRecord({ id: `user_api_big_${index}`, script: twoMb }))
  invalidBackup({ userApi: tooMuch }, 'userApi')

  // Unknown top-level sections are still rejected, and a wrong JSON tree shape fails first.
  invalidBackup({ nope: [] })
  assert.throws(() => validateBackupData([]), error => error instanceof BackupError && error.code === 'invalid')
  assert.throws(() => validateBackupData({ cookies: JSON.parse('{"__proto__":"x"}') }), error => error instanceof BackupError && error.code === 'invalid')
  assert.equal(({}).polluted, undefined)
})

test('backup sections and preview counts include cookies and both source kinds', () => {
  for (const section of ['cookies', 'userApi', 'musicfree']) assert.equal(BACKUP_SECTIONS.includes(section), true)
  assert.deepEqual([...BACKUP_SECTIONS].slice(0, 5), ['playlists', 'settings', 'cookies', 'userApi', 'musicfree'])
  const data = {
    settings: { 'common.langId': 'en-us', 'sync.webdav.cookies': true },
    cookies: cookies({ wy: 'a', tx: 'b', kg: '', kw: '', mg: 'm' }),
    userApi: [lxRecord(), lxRecord({ id: 'user_api_backup_2' })],
    musicfree: [mfRecord()],
    playlists: [],
  }
  const counts = backupSectionCounts(data)
  assert.equal(counts.cookies, 3)
  assert.equal(counts.userApi, 2)
  assert.equal(counts.musicfree, 1)
  assert.equal(counts.settings, 2)
  assert.equal(counts.playlists, 0)
  assert.equal(counts.downloads, undefined)
  // Cookies that only clear platforms are still a selectable section (count 0).
  assert.equal(backupSectionCounts({ cookies: { wy: '', tx: '', kg: '', kw: '', mg: '' } }).cookies, 0)
  assert.equal(Object.hasOwn(backupSectionCounts({ cookies: { wy: 'x', tx: '', kg: '', kw: '', mg: '' } }), 'cookies'), true)
  // The section list stays derived from the backup data; old files simply lack the new keys.
  assert.deepEqual(Object.keys(backupSectionCounts(validateBackupData({ settings: { 'common.langId': 'zh-cn' } }))), ['settings'])
})

test('settings-only and compatible v2 exports never carry cookies, credentials or scripts', () => {
  const settings = {
    ...defaultSetting,
    'sync.webdav.cookies': true,
    'sync.webdav.userApi': true,
    'sync.webdav.musicfree': true,
    'cookie.wy': 'secret-wy-cookie',
    'cookie.mg': 'secret-mg-cookie',
    'sync.webdav.url': 'https://dav.example.com/',
    'sync.webdav.username': 'dav-user',
    'sync.webdav.password': 'dav-password',
  }
  const playlists = [{ id: 'default', name: 'Default', locationUpdateTime: null, list: [] }]
  const text = exportValue => JSON.stringify(exportValue)

  for (const kind of ['compat_settings', 'compat_all']) {
    const value = buildCompatExport(kind, { playlists, settings })
    const serialized = text(value)
    assert.equal(serialized.includes('secret-wy-cookie'), false)
    assert.equal(serialized.includes('dav-password'), false)
    assert.equal(serialized.includes(lxScript), false)
    assert.equal(serialized.includes('user_api_backup_1'), false)
    assert.equal(serialized.includes(mfScript), false)
    if (kind === 'compat_settings') {
      assert.deepEqual(Object.keys(value), ['type', 'data'])
      assert.equal(value.type, 'setting_v2')
      assert.equal(value.data['sync.webdav.cookies'], true)
      assert.equal('cookie.wy' in value.data, false)
    } else {
      assert.deepEqual(Object.keys(value), ['type', 'setting', 'playList'])
      assert.equal(value.type, 'allData_v2')
      assert.equal(value.setting['sync.webdav.userApi'], true)
      assert.equal('cookie.wy' in value.setting, false)
    }
  }
  assert.deepEqual(buildCompatExport('compat_playlists', { playlists, settings }).type, 'playList_v2')

  // A v3 file that contains only settings stays that way: cookies and sources
  // are explicit sections and never get bundled into `settings`.
  const settingsOnly = validateBackupData({ settings })
  assert.deepEqual(Object.keys(settingsOnly), ['settings'])
  assert.equal('cookie.wy' in settingsOnly.settings, false)
  assert.equal('sync.webdav.password' in settingsOnly.settings, false)
  assert.equal(settingsOnly.settings['sync.webdav.cookies'], true)
  const serializedV3 = JSON.stringify(v3(settingsOnly))
  assert.equal(serializedV3.includes('secret-wy-cookie'), false)
  assert.equal(serializedV3.includes('dav-password'), false)
  assert.equal(serializedV3.includes(lxScript), false)
  assert.equal(serializedV3.includes('"userApi"'), false)
  assert.equal(serializedV3.includes('"musicfree"'), false)

  // setting_v2 imports reject object-shaped new sections rather than absorbing them.
  assert.throws(() => normalizeBackup({ type: 'setting_v2', data: { userApi: [lxRecord()] } }), error => error instanceof BackupError && error.code === 'invalid')
  assert.throws(() => normalizeBackup({ type: 'setting_v2', data: { cookies: cookies() } }), error => error instanceof BackupError && error.code === 'invalid')
})

test('old v2/v3 backups still load without the new optional sections', () => {
  assert.deepEqual(normalizeBackup({ type: 'setting_v2', data: { 'common.langId': 'zh-cn' } }), { settings: { 'common.langId': 'zh-cn' } })
  assert.deepEqual(normalizeBackup({ type: 'playList_v2', data: [] }), { playlists: [] })
  assert.deepEqual(normalizeBackup({ type: 'allData_v2', setting: { 'common.langId': 'en-us' }, playList: [] }), { playlists: [], settings: { 'common.langId': 'en-us' } })
  assert.deepEqual(normalizeBackup(v3({ settings: { 'common.langId': 'en-us' }, playlists: [] })), { playlists: [], settings: { 'common.langId': 'en-us' } })
  const old = normalizeBackup(v3({ settings: { 'sync.webdav.settings': true }, playlists: [] }))
  for (const section of ['cookies', 'userApi', 'musicfree']) assert.equal(Object.hasOwn(old, section), false)
  // An old v3 payload that carries none of the new keys is not rejected for
  // "unknown" keys: validation only sees the fields that are present.
  assert.doesNotThrow(() => validateBackupData({ settings: {}, playlists: [] }))
})

test('restore merge helpers combine settings and cookies with cookies authoritative', () => {
  const c = { wy: 'fresh-wy', tx: '', kg: 'fresh-kg', kw: '', mg: 'fresh-mg' }
  assert.deepEqual(mergeBackupSettings({ 'common.langId': 'en-us', 'cookie.wy': 'stale' }, c), {
    'common.langId': 'en-us',
    'cookie.wy': 'fresh-wy',
    'cookie.tx': '',
    'cookie.kg': 'fresh-kg',
    'cookie.kw': '',
    'cookie.mg': 'fresh-mg',
  })
  assert.deepEqual(mergeBackupSettings(undefined, c), { 'cookie.wy': 'fresh-wy', 'cookie.tx': '', 'cookie.kg': 'fresh-kg', 'cookie.kw': '', 'cookie.mg': 'fresh-mg' })
  assert.deepEqual(mergeBackupSettings({ 'common.langId': 'zh-cn' }, undefined), { 'common.langId': 'zh-cn' })
  assert.equal(mergeBackupSettings(undefined, undefined), undefined)
  const original = { 'common.langId': 'zh-cn' }
  mergeBackupSettings(original, c)
  assert.deepEqual(original, { 'common.langId': 'zh-cn' })
  // Same result as the ordinary WebDAV download merge used by sync.
  for (const [setting, cookie] of [[undefined, c], [{ 'common.langId': 'en-us' }, c], [{ 'common.langId': 'zh-cn' }, undefined], [undefined, undefined]]) {
    assert.deepEqual(mergeBackupSettings(setting, cookie), webdavData.mergeDownloadedSettings(setting, cookie))
  }
  // Source sections map to exactly the two helper-backed sections, in a stable order.
  assert.deepEqual(backupSourceSections({ userApi: [], musicfree: [] }), ['userApi', 'musicfree'])
  assert.deepEqual(backupSourceSections({ musicfree: [] }), ['musicfree'])
  assert.deepEqual(backupSourceSections({ cookies: cookies(), settings: {} }), [])
})

test('backup and WebDAV share one copy of the strict portable validators', () => {
  for (const name of ['normalizeCookies', 'normalizeUserApis', 'normalizeMusicFreeRecords', 'PortableDataError', 'COOKIE_PLATFORMS', 'MAX_SECTION_SCRIPT_BYTES']) {
    assert.equal(portableMain[name], portable[name], name + ' must be re-exported unchanged')
  }
  assert.equal(portable.MAX_SECTION_SCRIPT_BYTES, 32 * 1024 * 1024)
  const lx = portable.normalizeUserApis([lxRecord()])
  const mf = portable.normalizeMusicFreeRecords([mfRecord()])
  assert.deepEqual(validateBackupData({ userApi: lx, musicfree: mf }).userApi, lx)
  assert.deepEqual(validateBackupData({ userApi: lx, musicfree: mf }).musicfree, mf)
})
