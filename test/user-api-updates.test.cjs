// Run with node --test test/user-api-updates.test.cjs; no network or Electron required.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { createHash } = require('node:crypto')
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
// Shape of the real screenshot link (path + query key, no .js suffix), using a
// documentation domain and a fake key so no real secret is committed.
const queryUrl = 'https://updates.example.com/script/lxmusic?key=test-key&channel=stable'

test('update URLs accept public HTTPS with query/path, version and static metadata checks', () => {
  assert.equal(helpers.trustedUpdateUrl(url), url)
  assert.equal(helpers.trustedUpdateUrl(queryUrl), queryUrl)
  assert.equal(helpers.trustedUpdateUrl('https://mirror.example.org/sources/demo'), 'https://mirror.example.org/sources/demo')
  for (const blocked of [
    'http://raw.githubusercontent.com/x.js',
    'https://foo@cdn.jsdelivr.net/a.js',
    'https://user:pass@example.com/a.js',
    'https://127.0.0.1/a.js',
    'https://gitee.com.evil.invalid/a.js',
    'https://gitee.com:9443/a.js',
    `${url}?token=test#fragment`,
    `${url}#fragment`,
    'javascript:alert(1)',
    'data:text/javascript,alert(1)',
    'file:///etc/passwd',
    'ftp://example.com/a.js',
    'https://localhost/a.js',
    'https://sub.localhost/a.js',
    'https://intranet/a.js',
    'https://local.test/a.js',
    'https://[::1]/a.js',
    'https://2130706433/a.js',
    'https://0x7f.0.0.1/a.js',
    'https://example.com/a b.js',
    `https://example.com/${'a'.repeat(2100)}`,
  ]) assert.throws(() => helpers.trustedUpdateUrl(blocked), undefined, blocked)

  // Storing the link is slightly looser than using it: MusicFree (and LX via a
  // link import) may have a public HTTP source URL, but updates still need HTTPS.
  assert.equal(helpers.safeSourceUrl('http://legacy.example.com/plugin.js?x=1'), 'http://legacy.example.com/plugin.js?x=1')
  for (const blocked of ['javascript:alert(1)', 'https://user@example.com/a', 'https://127.0.0.1/a', 'https://localhost/a', 'https://example.com/a b']) assert.throws(() => helpers.safeSourceUrl(blocked), undefined, blocked)

  assert.equal(helpers.isNewerVersion('v1.10.0', '1.9.0'), true)
  assert.equal(helpers.isNewerVersion('v5', 'v4'), true)
  assert.equal(helpers.isNewerVersion('1.1', '1.1.0'), false)
  assert.equal(helpers.isNewerVersion('1.1', '2'), false)
  assert.throws(() => helpers.isNewerVersion('bad', '1.0'))
  assert.throws(() => helpers.musicFreePreview('module.exports = { platform: name(), version: getVersion() }'))
})

test('update alert offers close/open/update, routes by id+version and plans confirmation steps', () => {
  const full = { id: 'user_api_demo', version: 'v4', name: 'Demo source', log: 'new', updateUrl: queryUrl }
  assert.deepEqual(helpers.getUpdateAlertActions(full), ['close', 'open-url', 'update'])
  assert.deepEqual(helpers.getUpdateAlertActions({ ...full, id: '' }), ['close', 'open-url'])
  assert.deepEqual(helpers.getUpdateAlertActions({ ...full, version: undefined }), ['close', 'open-url'])
  assert.deepEqual(helpers.getUpdateAlertActions({ ...full, updateUrl: '' }), ['close'])
  assert.deepEqual(helpers.getUpdateAlertActions({ ...full, updateUrl: 'javascript:alert(1)' }), ['close'])
  // Public HTTP may only be opened in the browser, never used to install.
  assert.deepEqual(helpers.getUpdateAlertActions({ ...full, updateUrl: 'http://updates.example.com/a' }), ['close', 'open-url'])
  assert.deepEqual(helpers.getUpdateAlertActions({ ...full, updateUrl: 'https://127.0.0.1/a' }), ['close'])
  // Unsafe URLs never get an "open" or "update" button (no javascript:/file:/data:,
  // no credentials, no private hosts and no overlong URL).
  for (const unsafe of [
    'file:///etc/passwd',
    'data:text/html,<script>alert(1)</script>',
    'https://user:pass@updates.example.com/a',
    'https://localhost/a',
    'http://127.0.0.1/a',
    `https://updates.example.com/${'a'.repeat(2100)}`,
  ]) assert.deepEqual(helpers.getUpdateAlertActions({ ...full, updateUrl: unsafe }), ['close'], unsafe)
  // HTTP is openable (external browser) but never updatable.
  assert.ok(!helpers.getUpdateAlertActions({ ...full, updateUrl: 'http://updates.example.com/a' }).includes('update'))
  assert.deepEqual(helpers.planUpdateAlert(full), { id: 'user_api_demo', version: 'v4', url: queryUrl })

  for (const bad of [
    { ...full, id: undefined },
    { ...full, version: undefined },
    { ...full, updateUrl: undefined },
    { ...full, updateUrl: 'javascript:alert(1)' },
    { ...full, updateUrl: 'http://updates.example.com/a' },
    { ...full, updateUrl: `${queryUrl}#fragment` },
    { ...full, updateUrl: 'https://127.0.0.1/a' },
  ]) assert.throws(() => helpers.planUpdateAlert(bad), undefined, JSON.stringify(bad))
  assert.throws(() => helpers.planUpdateAlert({ ...full, updateUrl: 'javascript:alert(1)' }), /无法使用此更新地址/)

  const digest = 'a'.repeat(64)
  // A check response with a digest means: re-download with that digest so main
  // can ask for the strict install confirmation.
  assert.deepEqual(helpers.planAlertUpdateStep('v4', { version: 'v5', digest }), { action: 'install', digest, version: 'v5' })
  assert.deepEqual(helpers.planAlertUpdateStep('v4', { version: 'v4' }), { action: 'finish', message: '当前已是最新版本（v4）' })
  assert.match(helpers.planAlertUpdateStep('v5', { version: 'v4' }).message, /未发现更高版本/)
  assert.equal(helpers.planAlertUpdateStep('v4', { version: 'v5', digest: 'not-a-digest' }).action, 'finish')
  assert.equal(helpers.planAlertUpdateStep('v4', { version: 'v5', digest, installed: true }).action, 'finish')

  assert.equal(helpers.describeUpdateResult({ version: 'v5', digest, installed: true }), '已更新至 v5')
  assert.equal(helpers.describeUpdateResult({ version: 'v5', digest }), '已取消更新，仍可更新至 v5')
  assert.equal(helpers.describeUpdateResult({ version: 'v4' }), '未发现更高版本')
})

test('check never executes code, install requires matching content and affirmative consent', async() => {
  const id = 'musicfree_' + '1'.repeat(24)
  const source = { name: 'Test', id, version: '1.0' }
  const params = { id, version: source.version, url }
  const event = { sender: {} }
  let script = "throw new Error('must not run'); module.exports = { platform: 'Test', version: '2.0' }"
  let handler
  let approved = false
  let installs = 0
  let prompts = 0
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
  registerSourceUpdates({
    list: () => [source],
    install: async(_, content, origin, target) => {
      assert.equal(content, script)
      assert.equal(origin, url)
      assert.equal(target.id, id)
      installs++
    },
  })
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
  // The popup-only rename permission never applies to MusicFree sources.
  await assert.rejects(handler({ event, params: { ...params, allowRename: true } }), /名称/)
})

test('popup update may install a renamed LX source after explicit confirmation and stores the fetched URL', async() => {
  const oldName = '音源旧名[赞助]'
  const newName = '音源新名[公益]'
  let state = {
    userApis: [{
      id: 'user_api_demo',
      name: oldName,
      description: 'old',
      version: 'v4',
      allowShowUpdateAlert: true,
      sourceUrl: 'https://old.example.com/source.js?key=old',
      script: 'initial',
    }],
  }
  const store = { get: key => state[key], update: async fn => { state = fn(state) } }
  const utils = load('main/modules/userApi/utils.ts', {
    './config': {},
    '@common/constants': { STORE_NAMES: {} },
    '@main/utils/store': () => store,
    '@common/userApiUpdates': helpers,
  })
  const remoteScript = `/**\n * @name ${newName}\n * @version v5\n */\nthrow new Error('remote script must never be executed by checks or install bookkeeping')`
  const digest = createHash('sha256').update(remoteScript).digest('hex')
  let handler
  let approve = false
  let installs = 0
  const prompts = []
  const event = { sender: {} }
  const { registerSourceUpdates } = load('main/modules/userApi/updates.ts', {
    '@common/userApiUpdates': helpers,
    '@common/musicFree': musicFree,
    '@common/mainIpc': { mainHandle: (_, fn) => { handler = fn } },
    '../sourcePlugins/network': { sourceRequest: () => ({ promise: Promise.resolve({ body: remoteScript, statusCode: 200 }) }) },
    './utils': utils,
    electron: {
      BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
      dialog: {
        showMessageBox: async(_, options) => {
          prompts.push(options)
          assert.equal(options.defaultId, 0)
          // The confirmation must spell out the rename, the version jump and the URL.
          assert.match(options.message, new RegExp(oldName.replace(/[[\]]/g, '\\$&')))
          assert.match(options.message, new RegExp(newName.replace(/[[\]]/g, '\\$&')))
          assert.match(options.detail, /→/)
          assert.match(options.detail, /v4 → v5/)
          assert.match(options.detail, /updates\.example\.com\/script\/lxmusic\?key=test-key/)
          assert.match(options.detail, /SHA-256: [a-f\d]{64}/)
          return { response: approve ? 1 : 0 }
        },
      },
    },
  })
  registerSourceUpdates({
    list: () => [],
    install: async() => {
      installs++
      throw new Error('MusicFree install must not run for an LX id')
    },
  })
  const params = { id: 'user_api_demo', version: 'v4', url: queryUrl }

  // Manual check: a renamed remote script is still rejected before any prompt.
  await assert.rejects(handler({ event, params }), /远端名称与已安装音源不同/)
  assert.equal(prompts.length, 0)

  // Popup update check: allowed to learn about the renamed script, but still
  // never installs and never prompts just to check.
  const check = await handler({ event, params: { ...params, allowRename: true } })
  assert.equal(check.version, 'v5')
  assert.match(check.digest, /^[a-f\d]{64}$/)
  assert.equal(check.digest, digest)
  assert.equal(check.installed, undefined)
  assert.equal(prompts.length, 0)
  assert.equal(installs, 0)
  assert.equal(state.userApis[0].name, oldName)

  // Same digest but no popup-originated rename permission: still rejected.
  await assert.rejects(handler({ event, params: { ...params, digest: check.digest } }), /远端名称与已安装音源不同/)
  assert.equal(prompts.length, 0)

  // Wrong digest is rejected before the prompt.
  await assert.rejects(handler({ event, params: { ...params, allowRename: true, digest: 'c'.repeat(64) } }), /脚本在检查后已变化/)
  assert.equal(prompts.length, 0)

  // Popup install: native confirmation required. Declining changes nothing.
  const declined = await handler({ event, params: { ...params, allowRename: true, digest: check.digest } })
  assert.equal(declined.installed, undefined)
  assert.equal(declined.digest, digest)
  assert.equal(prompts.length, 1)
  assert.equal(state.userApis[0].name, oldName)
  assert.equal(state.userApis[0].sourceUrl, 'https://old.example.com/source.js?key=old')

  // Affirmative confirmation: renamed script is installed under the same id,
  // keeps allowShowUpdateAlert and points at the URL actually downloaded.
  approve = true
  const installed = await handler({ event, params: { ...params, allowRename: true, digest: check.digest } })
  assert.equal(installed.installed, true)
  assert.equal(installed.version, 'v5')
  assert.equal(prompts.length, 2)
  assert.equal(installs, 0)
  assert.equal(state.userApis.length, 1)
  assert.equal(state.userApis[0].id, 'user_api_demo')
  assert.equal(state.userApis[0].name, newName)
  assert.equal(state.userApis[0].version, 'v5')
  assert.equal(state.userApis[0].allowShowUpdateAlert, true)
  assert.equal(state.userApis[0].sourceUrl, queryUrl)
  assert.equal(installed.apis[0].name, newName)
  assert.equal(await utils.getScript('user_api_demo'), remoteScript)
})

test('LX update retains ID, preferences and link; sync helpers roundtrip and reject bad snapshots', async() => {
  const link = queryUrl
  let state = { userApis: [] }
  const store = { get: key => state[key], update: async fn => { state = fn(state) } }
  const api = load('main/modules/userApi/utils.ts', {
    './config': {},
    '@common/constants': { STORE_NAMES: {} },
    '@main/utils/store': () => store,
    '@common/userApiUpdates': helpers,
  })
  const script1 = '/**\n * @name Test\n * @version 1.0\n */\nthrow new Error()'
  const first = await api.importApi(script1, undefined, link)
  assert.equal(first.sourceUrl, link)
  assert.equal(state.userApis[0].sourceUrl, link)
  assert.ok(state.userApis[0].script.startsWith('gz_'))
  assert.equal(await api.getScript(first.id), script1)
  // Opt out of the update popup first so the update path has to preserve it.
  await api.setAllowShowUpdateAlert(first.id, false)

  const target = { id: first.id, version: '1.0', nextVersion: '2.0' }
  const script2 = '/**\n * @name Test\n * @version 2.0\n */\nthrow new Error()'
  await api.importApi(script2, target)
  assert.equal(state.userApis[0].id, target.id)
  assert.equal(state.userApis[0].version, '2.0')
  assert.equal(state.userApis[0].allowShowUpdateAlert, false)
  // No new URL: the previous source link is retained.
  assert.equal(state.userApis[0].sourceUrl, link)
  await assert.rejects(api.importApi(script2 + ';', target), /更新目标已变化/)
  assert.equal(await api.getScript(target.id), script2)

  // An update that supplies a URL replaces the stored link with it.
  const script3 = '/**\n * @name Test\n * @version 3.0\n */\nthrow new Error()'
  const nextLink = 'https://mirror.example.org/script?key=next'
  await api.importApi(script3, { id: target.id, version: '2.0', nextVersion: '3.0' }, nextLink)
  assert.equal(state.userApis[0].sourceUrl, nextLink)
  assert.equal(await api.getScript(target.id), script3)

  // Invalid links must not be stored (and must not break the import path silently).
  const badLinkScript = '/**\n * @name Test\n * @version 4.0\n */\nthrow new Error()'
  await assert.rejects(api.importApi(badLinkScript, undefined, 'javascript:alert(1)'), /来源地址/)
  await assert.rejects(api.importApi(badLinkScript, undefined, 'https://127.0.0.1/source.js'), /来源地址/)
  assert.equal(state.userApis.length, 1)

  // Full sync read: decompressed script + every persisted field.
  const snapshot = await api.getUserApisForSync()
  assert.equal(snapshot.length, 1)
  assert.equal(snapshot[0].id, target.id)
  assert.equal(snapshot[0].name, 'Test')
  assert.equal(snapshot[0].version, '3.0')
  assert.equal(snapshot[0].allowShowUpdateAlert, false)
  assert.equal(snapshot[0].sourceUrl, nextLink)
  assert.equal(snapshot[0].script, script3)

  // Full replacement from a snapshot: persists, refreshes caches, and never
  // executes the script (the script throws if it were ever evaluated).
  const replacement = {
    ...snapshot[0],
    version: '4.0',
    name: 'Renamed From Sync',
    script: script3.replace('3.0', '4.0'),
    sourceUrl: 'http://legacy.example.com/feed?key=legacy',
  }
  await api.replaceUserApisForSync([replacement])
  assert.equal(state.userApis[0].version, '4.0')
  assert.equal(state.userApis[0].name, 'Renamed From Sync')
  assert.equal(state.userApis[0].sourceUrl, 'http://legacy.example.com/feed?key=legacy')
  assert.ok(state.userApis[0].script.startsWith('gz_'))
  assert.equal(await api.getScript(target.id), replacement.script)
  assert.deepEqual(api.getUserApis(), [{
    id: target.id,
    name: 'Renamed From Sync',
    description: '',
    allowShowUpdateAlert: false,
    author: '',
    homepage: '',
    version: '4.0',
    sourceUrl: 'http://legacy.example.com/feed?key=legacy',
  }])

  // A bad snapshot is rejected before anything is written.
  const current = await api.getUserApisForSync()
  const before = JSON.stringify(state)
  for (const [bad, message] of [
    [[{ ...current[0], id: '../evil' }], /ID 无效/],
    [[current[0], current[0]], /重复 ID/],
    [[{ ...current[0], script: '' }], /脚本/],
    [[{ ...current[0], script: 'no leading metadata comment' }], /元数据/],
    [[{ ...current[0], allowShowUpdateAlert: 'yes' }], /更新弹窗设置/],
    [[{ ...current[0], sourceUrl: 'javascript:alert(1)' }], /来源地址/],
    [[{ ...current[0], name: '' }], /名称/],
    [{ not: 'an array' }, /格式无效/],
  ]) await assert.rejects(api.replaceUserApisForSync(bad), message)
  assert.equal(JSON.stringify(state), before)
  assert.equal(await api.getScript(target.id), replacement.script)

  // Manual URL write-back on the record (empty string clears it).
  assert.equal(await api.setSourceUrl(target.id, 'https://updates.example.com/new/path?key=k'), 'https://updates.example.com/new/path?key=k')
  assert.equal(state.userApis[0].sourceUrl, 'https://updates.example.com/new/path?key=k')
  await assert.rejects(api.setSourceUrl(target.id, 'javascript:alert(1)'), /仅支持 HTTPS/)
  await assert.rejects(api.setSourceUrl('user_api_missing', 'https://updates.example.com/x'), /音源不存在/)
  assert.equal(await api.setSourceUrl(target.id, ''), undefined)
  assert.equal(state.userApis[0].sourceUrl, undefined)
})

test('MusicFree records roundtrip through strict sync normalisation', () => {
  const sync = load('main/modules/musicFree/sync.ts', { '@common/musicFree': musicFree, '@common/userApiUpdates': helpers })
  const record = {
    id: 'musicfree_' + 'a'.repeat(24),
    name: 'Demo',
    version: '1.0.0',
    author: 'Tester',
    methods: ['search', 'getMediaSource'],
    primaryKey: ['id'],
    supportedSearchType: ['music'],
    userVariables: [{ key: 'cookie', title: 'Cookie' }],
    variables: { cookie: 'secret' },
    enabled: true,
    sourceUrl: 'http://legacy.example.com/plugin.js?x=1',
    script: 'module.exports = { platform: "Demo", version: "1.0.0" }',
  }
  assert.deepEqual(sync.normalizeMusicFreeRecords([record]), [record])
  assert.deepEqual(sync.normalizeMusicFreeRecords([]), [])
  const badRecords = [
    [{ ...record, id: 'musicfree_bad' }],
    [{ ...record, enabled: 'yes' }],
    [{ ...record, script: '' }],
    [{ ...record, script: 'x'.repeat(2 * 1024 * 1024 + 1) }],
    [{ ...record, variables: { evil: 'x' } }],
    [{ ...record, variables: { cookie: 1 } }],
    [{ ...record, sourceUrl: 'javascript:alert(1)' }],
    [{ ...record, sourceUrl: 'https://127.0.0.1/plugin.js' }],
    [{ ...record, methods: ['exec'] }],
    [{ ...record, userVariables: [{ key: '__proto__', title: 'x' }] }],
    [record, { ...record }],
    Array.from({ length: 41 }, (_, index) => ({ ...record, id: `musicfree_${String(index).padStart(24, '0')}` })),
    'not an array',
  ]
  for (const bad of badRecords) assert.throws(() => sync.normalizeMusicFreeRecords(bad))
})

test('MusicFreeManager exposes complete records for sync, replaces them and stores/clears sourceUrl', async() => {
  const sourceError = (code, message) => Object.assign(new Error(message), { code })
  const { MusicFreeManager } = load('main/modules/musicFree/manager.ts', {
    '@common/musicFree': musicFree,
    '@common/userApiUpdates': helpers,
    '../sourcePlugins/network': { sourceError },
  })
  const record = {
    id: 'musicfree_' + 'b'.repeat(24),
    name: 'Demo',
    version: '1.0.0',
    author: 'Tester',
    methods: ['search'],
    primaryKey: ['id'],
    supportedSearchType: ['music'],
    userVariables: [{ key: 'cookie', title: 'Cookie' }],
    variables: { cookie: 'secret' },
    enabled: true,
    sourceUrl: 'http://legacy.example.com/plugin.js?x=1',
    script: 'script-v1',
  }
  let data = { plugins: [record] }
  const store = {
    get: key => data[key],
    set: async(key, value) => { data = { ...data, [key]: JSON.parse(JSON.stringify(value)) } },
  }
  const manager = new MusicFreeManager(store)
  const listed = manager.listRecordsForSync()
  assert.deepEqual(listed, [record])
  assert.notEqual(listed[0], record)
  assert.notEqual(listed[0].variables, record.variables)
  listed[0].variables.cookie = 'changed'
  assert.equal(record.variables.cookie, 'secret')
  assert.equal('script' in manager.list()[0], false)

  const replaced = { ...record, name: 'Demo 2', version: '2.0.0', script: 'script-v2', enabled: false, variables: { cookie: 'new-secret' } }
  await manager.replaceRecords([replaced])
  assert.deepEqual(manager.listRecordsForSync(), [replaced])
  assert.equal(manager.list()[0].name, 'Demo 2')
  assert.equal(manager.list()[0].enabled, false)
  assert.equal(manager.get(record.id).script, 'script-v2')
  assert.equal('script' in manager.list()[0], false)

  await manager.setSourceUrl(record.id, 'https://updates.example.com/new?key=1')
  assert.equal(manager.list()[0].sourceUrl, 'https://updates.example.com/new?key=1')
  assert.equal(manager.listRecordsForSync()[0].variables.cookie, 'new-secret')
  await manager.setSourceUrl(record.id, '')
  assert.equal('sourceUrl' in manager.list()[0], false)
  await assert.rejects(manager.setSourceUrl('musicfree_' + 'f'.repeat(24), 'https://example.com/x'), /已移除|尚未安装/)

  const metadata = { name: 'Demo 3', version: '3.0.0', author: 'Tester', methods: ['search'], primaryKey: ['id'], supportedSearchType: ['music'], userVariables: [] }
  const imported = await manager.import('/** plugin */', async() => metadata, 'http://legacy.example.com/plugin.js?x=1')
  assert.equal(imported.sourceUrl, 'http://legacy.example.com/plugin.js?x=1')
  assert.equal(manager.listRecordsForSync().find(item => item.id === imported.id).variables && 'cookie' in manager.listRecordsForSync().find(item => item.id === imported.id).variables, false)
  await assert.rejects(manager.import('/** other */', async() => ({ ...metadata, name: 'Unsafe' }), 'javascript:alert(1)'), /来源地址/)
  assert.equal(manager.list().some(item => item.name === 'Unsafe'), false)
  // Updates (target) refuse a renamed script for MusicFree.
  await assert.rejects(manager.import('/** upgraded */', async() => ({ ...metadata, name: 'Renamed', version: '4.0.0' }), queryUrl, { id: imported.id, version: '3.0.0', nextVersion: '4.0.0' }), /身份|版本|名称/)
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

test('popup update flow: uses the stored source link, checks first, then installs with the confirmation digest', async() => {
  const digest = 'd'.repeat(64)
  const oldLink = 'https://old.example.com/source.js?key=old'
  const api = { id: 'user_api_alert', name: 'Alert Source', version: '1.0', sourceUrl: oldLink }
  const updatedApi = { ...api, name: 'Alert Source Renamed', version: '2.0', sourceUrl: queryUrl }
  const calls = []
  let reloads = 0
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout: () => 0, setInterval: () => 0 } })
  const data = new Map()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: id => data.get(id) ?? null, setItem: (id, value) => data.set(id, value), removeItem: id => data.delete(id) } })
  try {
    const updater = load('renderer/core/userApiUpdates.ts', {
      '@common/userApiUpdates': helpers,
      '@common/utils/vueTools': require('vue'),
      // Real app stores are reactive; the popup install replaces userApi.list.
      '@renderer/store': { userApi: require('vue').reactive({ list: [api] }) },
      '@renderer/store/musicFree': { musicFreePlugins: { value: [] }, applyMusicFreeUpdate: () => {} },
      '@renderer/core/apiSource': { reloadUserApis: async() => { reloads++ } },
      '@renderer/plugins/Toast': () => ({ cancel() {} }),
      '@common/rendererIpc': {
        rendererInvoke: async(channel, request) => {
          calls.push({ channel, request })
          if (channel === helpers.SOURCE_SET_URL_IPC) return request.url
          if (channel === helpers.SOURCE_UPDATE_IPC) {
            if (!request.digest) return { version: '2.0', digest }
            assert.equal(request.digest, digest)
            return { version: '2.0', installed: true, apis: [updatedApi] }
          }
          throw new Error(`unexpected IPC ${channel}`)
        },
      },
    })
    // No localStorage entry: the link persisted on the source record is used.
    assert.equal(updater.updateRows.value[0].state.url, oldLink)

    // Invalid URLs / incomplete alerts give a readable error and make no request.
    const invalid = await updater.updateSourceFromAlert({ id: api.id, version: api.version, name: api.name, updateUrl: 'javascript:alert(1)' })
    assert.equal(invalid.kind, 'error')
    assert.match(invalid.message, /无法使用此更新地址/)
    const routeless = await updater.updateSourceFromAlert({ id: '', version: api.version, name: api.name, updateUrl: queryUrl })
    assert.equal(routeless.kind, 'error')
    assert.match(routeless.message, /无法确定要更新的音源/)
    const stale = await updater.updateSourceFromAlert({ id: api.id, version: '0.9', name: api.name, updateUrl: queryUrl })
    assert.equal(stale.kind, 'error')
    assert.match(stale.message, /版本已变化/)
    assert.equal(calls.length, 0)

    const outcome = await updater.updateSourceFromAlert({ id: api.id, version: api.version, name: api.name, updateUrl: queryUrl })
    assert.equal(outcome.kind, 'updated')
    assert.equal(outcome.message, '已更新至 2.0')
    const updates = calls.filter(call => call.channel === helpers.SOURCE_UPDATE_IPC)
    assert.equal(updates.length, 2)
    // First request only checks; it carries neither a digest nor install intent.
    assert.deepEqual(updates[0].request, { id: api.id, url: queryUrl, version: '1.0', allowRename: true })
    assert.equal(updates[0].request.digest, undefined)
    // Second request re-downloads with the digest (main then asks for confirmation).
    assert.deepEqual(updates[1].request, { id: api.id, url: queryUrl, version: '1.0', digest, allowRename: true })
    // The alert URL was persisted on the record and is what the panel shows.
    assert.ok(calls.some(call => call.channel === helpers.SOURCE_SET_URL_IPC && call.request.url === queryUrl))
    assert.equal(api.sourceUrl, queryUrl)
    assert.equal(updater.updateRows.value[0].state.url, queryUrl)
    assert.equal(updater.updateRows.value[0].api.name, 'Alert Source Renamed')
    assert.equal(updater.updateRows.value[0].state.status, '已更新至 2.0')
    assert.equal(updater.updateRows.value[0].state.candidate, undefined)
    assert.equal(reloads, 1)
  } finally {
    for (const [key, descriptor] of [['window', previousWindow], ['localStorage', previousStorage]]) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})

test('popup update reports "already up to date" and a cancelled confirmation readably', async() => {
  const digest = 'e'.repeat(64)
  const fresh = { id: 'user_api_fresh', name: 'Fresh', version: '2.0' }
  const pending = { id: 'user_api_pending', name: 'Pending', version: '1.0' }
  const calls = []
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout: () => 0, setInterval: () => 0 } })
  const data = new Map()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: id => data.get(id) ?? null, setItem: (id, value) => data.set(id, value), removeItem: id => data.delete(id) } })
  try {
    const updater = load('renderer/core/userApiUpdates.ts', {
      '@common/userApiUpdates': helpers,
      '@common/utils/vueTools': require('vue'),
      '@renderer/store': { userApi: { list: [fresh, pending] } },
      '@renderer/store/musicFree': { musicFreePlugins: { value: [] }, applyMusicFreeUpdate: () => {} },
      '@renderer/core/apiSource': { reloadUserApis: async() => {} },
      '@renderer/plugins/Toast': () => ({ cancel() {} }),
      '@common/rendererIpc': {
        rendererInvoke: async(channel, request) => {
          calls.push({ channel, request })
          if (channel === helpers.SOURCE_SET_URL_IPC) return request.url
          if (request.id === fresh.id) return { version: '2.0' }
          if (!request.digest) return { version: '2.0', digest }
          // The user declined the native confirmation: digest returned, not installed.
          return { version: '2.0', digest }
        },
      },
    })
    const none = await updater.updateSourceFromAlert({ id: fresh.id, version: '2.0', name: 'Fresh', updateUrl: queryUrl })
    assert.equal(none.kind, 'up-to-date')
    assert.match(none.message, /当前已是最新版本/)
    const cancelled = await updater.updateSourceFromAlert({ id: pending.id, version: '1.0', name: 'Pending', updateUrl: queryUrl })
    assert.equal(cancelled.kind, 'cancelled')
    assert.equal(cancelled.message, '已取消更新，仍可更新至 2.0')
    const pendingUpdates = calls.filter(call => call.channel === helpers.SOURCE_UPDATE_IPC && call.request.id === pending.id)
    assert.equal(pendingUpdates.length, 2)
    assert.ok(pendingUpdates.every(call => call.request.allowRename === true))
    // A cancelled install leaves the candidate available for the update panel.
    const state = updater.updateRows.value.find(row => row.api.id === pending.id).state
    assert.equal(state.candidate.version, '2.0')
    assert.equal(state.auto, false)
  } finally {
    for (const [key, descriptor] of [['window', previousWindow], ['localStorage', previousStorage]]) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})

test('manual URL edit is written back to the source record; unsafe URLs are rejected locally', async() => {
  const api = { id: 'user_api_manual', name: 'Manual', version: '1.0' }
  const calls = []
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout: () => 0, setInterval: () => 0 } })
  const data = new Map()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: id => data.get(id) ?? null, setItem: (id, value) => data.set(id, value), removeItem: id => data.delete(id) } })
  try {
    const updater = load('renderer/core/userApiUpdates.ts', {
      '@common/userApiUpdates': helpers,
      '@common/utils/vueTools': require('vue'),
      '@renderer/store': { userApi: require('vue').reactive({ list: [api] }) },
      '@renderer/store/musicFree': { musicFreePlugins: { value: [] }, applyMusicFreeUpdate: () => {} },
      '@renderer/core/apiSource': { reloadUserApis: async() => {} },
      '@renderer/plugins/Toast': () => ({ cancel() {} }),
      '@common/rendererIpc': {
        rendererInvoke: async(channel, request) => {
          calls.push({ channel, request })
          if (channel === helpers.SOURCE_SET_URL_IPC) return request.url
          throw new Error(`unexpected IPC ${channel}`)
        },
      },
    })
    const state = updater.updateRows.value[0].state
    updater.editUpdateUrl(api, 'javascript:alert(1)')
    assert.equal(await updater.saveUpdateUrl(api), false)
    assert.match(state.status, /仅支持 HTTPS/)
    assert.equal(calls.length, 0)
    assert.equal(api.sourceUrl, undefined)

    updater.editUpdateUrl(api, queryUrl)
    assert.equal(state.auto, false)
    assert.equal(await updater.saveUpdateUrl(api), true)
    assert.deepEqual(calls[0], { channel: helpers.SOURCE_SET_URL_IPC, request: { id: api.id, url: queryUrl } })
    assert.equal(api.sourceUrl, queryUrl)
    assert.equal(state.url, queryUrl)
    assert.equal(state.status, '更新地址已保存')

    // Clearing the input clears the stored link too.
    updater.editUpdateUrl(api, '')
    assert.equal(await updater.saveUpdateUrl(api), true)
    assert.deepEqual(calls[1], { channel: helpers.SOURCE_SET_URL_IPC, request: { id: api.id, url: '' } })
    assert.equal(api.sourceUrl, undefined)
    assert.equal(state.status, '已清除更新地址')
  } finally {
    for (const [key, descriptor] of [['window', previousWindow], ['localStorage', previousStorage]]) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})

test('the source record URL is authoritative over a stale localStorage URL', () => {
  const id = 'user_api_record_first'
  const recordUrl = 'https://record.example.com/source.js?key=new'
  const staleUrl = 'https://stale.example.com/source.js?key=old'
  const api = { id, name: 'Record First', version: '1.0', sourceUrl: recordUrl }
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout: () => 0, setInterval: () => 0 } })
  const data = new Map([[`lx.custom-source-updates.v1:${id}`, JSON.stringify({ url: staleUrl, auto: true, checked: 0 })]])
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) } })
  try {
    const updater = load('renderer/core/userApiUpdates.ts', {
      '@common/userApiUpdates': helpers,
      '@common/utils/vueTools': require('vue'),
      '@renderer/store': { userApi: { list: [api] } },
      '@renderer/store/musicFree': { musicFreePlugins: { value: [] } },
      '@renderer/core/apiSource': {},
      '@renderer/plugins/Toast': () => {},
      '@common/rendererIpc': { rendererInvoke: async() => { throw new Error('must not request') } },
    })
    const state = updater.updateRows.value[0].state
    assert.equal(state.url, recordUrl)
    // Daily-check permission belonged to the stale URL and must not transfer.
    assert.equal(state.auto, false)
  } finally {
    for (const [key, descriptor] of [['window', previousWindow], ['localStorage', previousStorage]]) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})

test('a source record URL replaced by sync becomes authoritative in the update panel', async() => {
  const id = 'user_api_sync'
  const firstUrl = 'https://first.example.com/source.js'
  const secondUrl = 'https://second.example.com/source.js?key=new'
  const store = require('vue').reactive({ list: [{ id, name: 'Sync', version: '1.0', sourceUrl: firstUrl }] })
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout: () => 0, setInterval: () => 0 } })
  const data = new Map([[`lx.custom-source-updates.v1:${id}`, JSON.stringify({ url: firstUrl, auto: true, checked: 0 })]])
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) } })
  try {
    const updater = load('renderer/core/userApiUpdates.ts', {
      '@common/userApiUpdates': helpers,
      '@common/utils/vueTools': require('vue'),
      '@renderer/store': { userApi: store },
      '@renderer/store/musicFree': { musicFreePlugins: { value: [] } },
      '@renderer/core/apiSource': {},
      '@renderer/plugins/Toast': () => {},
      '@common/rendererIpc': { rendererInvoke: async() => { throw new Error('must not request') } },
    })
    updater.startUserApiUpdateChecks()
    const state = updater.updateRows.value[0].state
    assert.equal(state.url, firstUrl)
    assert.equal(state.auto, true)

    // WebDAV sync (or any external writer) replaces the record list.
    store.list = [{ id, name: 'Sync', version: '2.0', sourceUrl: secondUrl }]
    await require('vue').nextTick()
    assert.equal(state.url, secondUrl)
    assert.equal(state.auto, false)
    assert.equal(state.checked, 0)
    assert.equal(state.candidate, undefined)
    assert.equal(state.status, '')
  } finally {
    for (const [key, descriptor] of [['window', previousWindow], ['localStorage', previousStorage]]) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})

test('ipcPolicy rejects legacy private webdav payloads and registers the new custom-source URL IPC', () => {
  const ipcNames = load('common/ipcNames.ts')
  const optionalPlugins = load('common/optionalPlugins.ts')
  const sourcePlugin = load('common/sourcePlugin.ts')
  const policy = load('main/utils/ipcPolicy.ts', {
    '@common/defaultSetting': {},
    '@common/ipcNames': ipcNames,
    '@common/optionalPlugins': optionalPlugins,
    '@common/backup': { BACKUP_IPC: { export: 'backup_export', preview: 'backup_preview', restore: 'backup_restore', discard: 'backup_discard' } },
    '@common/sourcePlugin': sourcePlugin,
    '@common/musicFree': musicFree,
    '@common/userApiUpdates': helpers,
  })
  const senderFrame = { url: 'https://main.example.test/index.html' }
  const contents = { isDestroyed: () => false, mainFrame: senderFrame, once: () => {} }
  policy.registerIpcWindow(contents, 'main', senderFrame.url)
  const event = { sender: contents, senderFrame }
  const accepted = (channel, params) => assert.doesNotThrow(() => policy.assertIpcRequest(event, channel, params), channel)
  const rejected = (channel, params) => assert.throws(() => policy.assertIpcRequest(event, channel, params), undefined, channel)

  // Ordinary WebDAV operations only; the removed encrypted-sync payload is refused.
  for (const op of ['test', 'upload', 'download', 'sync', 'inspect']) accepted('winMain_webdav_action', op)
  const digest = 'a'.repeat(64)
  const resolveSection = section => ({
    operation: 'resolve',
    resolution: {
      selection: { [section]: 'local' },
      expected: { identity: digest, items: { [section]: { local: digest, remote: digest, remoteMissing: false } } },
    },
  })
  for (const section of ['cookies', 'userApi', 'musicfree']) accepted('winMain_webdav_action', resolveSection(section))
  rejected('winMain_webdav_action', resolveSection('unknown'))
  rejected('winMain_webdav_action', { direction: 'upload', subject: 'lx', passphrase: 'secret' })
  rejected('winMain_webdav_action', 'private-upload')

  // Custom update request: optional allowRename is a boolean only.
  const updateRequest = { id: 'user_api_demo', url: queryUrl, version: '1.0' }
  accepted('customSource:update', updateRequest)
  accepted('customSource:update', { ...updateRequest, digest: 'a'.repeat(64), allowRename: true })
  rejected('customSource:update', { ...updateRequest, allowRename: 'yes' })
  rejected('customSource:update', { ...updateRequest, digest: 'nope' })

  // New URL persistence IPC only accepts { id, url } with a length cap.
  accepted('customSource:setSourceUrl', { id: 'user_api_demo', url: queryUrl })
  accepted('customSource:setSourceUrl', { id: 'musicfree_' + 'a'.repeat(24), url: '' })
  rejected('customSource:setSourceUrl', { id: 'user_api_demo', url: 'x'.repeat(2049) })
  rejected('customSource:setSourceUrl', { id: 'user_api_demo', url: 1 })
  rejected('customSource:setSourceUrl', { id: 1, url: queryUrl })

  // Link imports may send { script, sourceUrl }; legacy plain text still works.
  accepted('winMain_import_user_api', '/** @name A @version 1.0 */')
  accepted('winMain_import_user_api', { script: '/** @name A @version 1.0 */', sourceUrl: queryUrl })
  accepted('winMain_import_user_api', { script: '/** @name A @version 1.0 */' })
  rejected('winMain_import_user_api', { script: 1 })
  rejected('winMain_import_user_api', { script: 'x', sourceUrl: 'x'.repeat(2049) })
  rejected('winMain_import_user_api', { script: 'x', extra: true })
})
