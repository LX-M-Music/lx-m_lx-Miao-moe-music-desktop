const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const createLoader = require('./helpers/load-typescript.cjs')
const { createDAV, playlists, task, song, snapshot } = require('./helpers/webdav-fixture.cjs')

const builtins = Object.fromEntries(['node:http', 'node:https', 'node:crypto', 'node:path', 'node:os'].map(name => [name, require(name)]))
const constants = {
  STORE_NAMES: { APP_SETTINGS: 'config_v2' },
  LIST_IDS: { DEFAULT: 'default', LOVE: 'love', TEMP: 'temp', DOWNLOAD: 'download' },
  QUALITYS: ['128k', '192k', '320k', 'flac', 'flac24bit', 'hires', 'master', 'atmos', 'wav', 'ape'],
}
const defaults = createLoader(builtins)('src/common/defaultSetting.ts').default
const sections = ['playlists', 'downloadHistory', 'downloadTasks', 'settings', 'dislike']

async function fixture(t, selected = ['playlists'], { disk = false, adapters = {} } = {}) {
  const dav = await createDAV()
  t.after(() => dav.close())
  const stores = new Map()
  const storeWrites = []
  const storeReads = []
  const diskWrites = []
  const work = { songHashes: 0, wholePlaylistHashes: 0, revisionReads: 0 }
  let actualStore
  if (disk) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lxm-webdav-store-'))
    const previousRoot = global.lxDataPath
    global.lxDataPath = root
    t.after(() => { global.lxDataPath = previousRoot; fs.rmSync(root, { recursive: true, force: true }) })
    const { writeFileAtomic } = createLoader(builtins)('src/common/utils/atomicFile.ts')
    const write = async(filename, data) => {
      await writeFileAtomic(filename, data)
      diskWrites.push({ name: path.basename(filename), bytes: Buffer.byteLength(data) })
    }
    actualStore = createLoader({
      ...builtins,
      electron: { dialog: {}, shell: {} },
      '@common/utils': { log: { error() {} } },
      '@common/utils/atomicFile': { writeFileAtomic: write },
      './credentials': {
        readProtectedConfig: (_filename, data) => data,
        writeProtectedConfig: (filename, data) => write(filename, JSON.stringify(data)),
      },
    })('src/main/utils/store.ts').default
  }
  const getStore = name => {
    if (actualStore) return actualStore(name)
    if (!stores.has(name)) stores.set(name, {})
    return {
      get: key => { storeReads.push([name, key]); return structuredClone(stores.get(name)[key]) },
      has: key => Object.hasOwn(stores.get(name), key),
      set: (key, value) => { storeWrites.push([name, key]); stores.get(name)[key] = structuredClone(value) },
      update: change => { storeWrites.push([name, 'batch']); stores.set(name, structuredClone(change(structuredClone(stores.get(name))))) },
      override: value => { stores.set(name, structuredClone(value)) },
      snapshot: () => structuredClone(stores.get(name)),
      acceptCommitted: value => stores.set(name, structuredClone(value)),
    }
  }
  const local = { playlists: playlists('1'), downloads: [task('1', true), task('2')], dislike: 'Example', writes: [], reads: 0, applied: new Map() }
  const settings = { ...defaults, 'sync.webdav.enable': true }
  for (const key of Object.keys(dav.config)) settings['sync.webdav.' + key] = dav.config[key]
  for (const key of sections) settings['sync.webdav.' + key] = selected.includes(key)
  await getStore('config_v2').override({ setting: settings })
  const previousGlobal = global.lx
  global.lx = {
    appSetting: settings,
    worker: { dbService: {
      getDownloadList: async() => structuredClone(local.downloads),
      downloadListReplace: async list => { local.downloads = structuredClone(list); local.writes.push('downloads') },
    } },
    event_app: { config_committed: value => { Object.assign(settings, value); local.writes.push('settings') } },
    event_list: { list_data_restored() {} }, event_dislike: { dislike_data_restored() {} },
  }
  t.after(() => { global.lx = previousGlobal })
  const overrides = {
    ...builtins, ...adapters,
    '@common/defaultSetting': { default: defaults, __esModule: true },
    '@common/constants': constants,
    '@main/utils/store': { default: getStore, __esModule: true, withStoreExclusive: async fn => fn(), protectStoreRecovery() {} },
    '@main/utils': { mergeSetting: (old, update) => ({ setting: { ...old, ...update }, updatedSettingKeys: Object.keys(update), updatedSetting: update }) },
    '@main/utils/credentials': { serializePublicConfig: JSON.stringify },
    '@main/modules/sync/listEvent': {
      getLocalListData: async() => structuredClone(local.playlists),
      setLocalListData: async value => { local.playlists = structuredClone(value); local.writes.push('playlists') },
    },
    '@main/modules/sync/dislikeEvent': {
      getLocalDislikeData: async() => local.dislike,
      setLocalDislikeData: async value => { local.dislike = value; local.writes.push('dislike') },
    },
  }
  const load = createLoader(overrides)
  const dataModule = load('src/main/modules/webdav/data.ts')
  const { isCompleted, portableDownloads, hash } = dataModule
  overrides['./data'] = { ...dataModule, hash(value) {
    if (value && typeof value === 'object') {
      if (value.meta && typeof value.id === 'string') work.songHashes++
      if (Array.isArray(value.defaultList) && Array.isArray(value.userList) &&
        (value.defaultList.some(track => track.meta) || value.loveList.some(track => track.meta) || value.userList.some(list => list.list.some(track => track.meta)))) work.wholePlaylistHashes++
    }
    return hash(value)
  } }
  const { WebDAVError } = load('src/main/modules/webdav/errors.ts')
  const revision = selected => JSON.stringify({
    playlists: selected.includes('playlists') ? local.playlists : undefined,
    downloads: selected.some(section => section === 'downloadHistory' || section === 'downloadTasks') ? local.downloads : undefined,
    dislike: selected.includes('dislike') ? local.dislike : undefined,
  })
  Object.assign(global.lx.worker.dbService, {
    webdavRevision: async selected => { work.revisionReads++; return revision(selected) },
    webdavRead: async(selected, playlistTarget) => {
      local.reads++
      const data = {}
      if (selected.includes('playlists')) data.playlists = structuredClone(local.playlists)
      if (selected.includes('dislike')) data.dislike = local.dislike
      if (selected.includes('downloadHistory')) data.downloadHistory = structuredClone(local.downloads.filter(isCompleted))
      if (selected.includes('downloadTasks')) data.downloadTasks = structuredClone(local.downloads.filter(task => !isCompleted(task)))
      return { data, revision: revision(selected), revisions: Object.fromEntries(selected.map(section => [section, revision([section])])), appliedPlaylistWrite: structuredClone(local.applied.get(playlistTarget)) }
    },
    // The real database/file transaction is covered by backup-transaction.test.cjs.
    webdavRestore: async(root, data, files, selected, expected, write) => {
      if (revision(selected) !== expected) throw new WebDAVError('local_changed')
      const hashes = {}
      if (data.downloadHistory !== undefined || data.downloadTasks !== undefined) {
        if (local.downloads.some(task => ['run', 'waiting'].includes(task.status))) throw new WebDAVError('downloads_running')
        const retained = local.downloads.filter(task => isCompleted(task) ? data.downloadHistory === undefined : data.downloadTasks === undefined)
        const ids = new Set(retained.map(task => task.id))
        for (const task of [...data.downloadHistory ?? [], ...data.downloadTasks ?? []]) {
          if (ids.has(task.id)) continue
          ids.add(task.id)
          retained.push(structuredClone(task))
        }
        local.downloads = retained
        local.writes.push('downloads')
        if (data.downloadHistory !== undefined) hashes.downloadHistory = hash(portableDownloads(retained.filter(isCompleted)))
        if (data.downloadTasks !== undefined) hashes.downloadTasks = hash(portableDownloads(retained.filter(task => !isCompleted(task))))
      }
      if (data.playlists) {
        local.playlists = structuredClone(data.playlists)
        local.writes.push('playlists')
        if (write) {
          const { target, ...applied } = write
          local.applied.set(target, structuredClone(applied))
        }
      }
      if (data.dislike !== undefined) { local.dislike = data.dislike.toLowerCase(); local.writes.push('dislike') }
      return { hashes, dislike: data.dislike !== undefined ? local.dislike : undefined }
    },
  })
  return {
    dav, local, settings, stores, storeWrites, storeReads, diskWrites, work, load,
    run: load('src/main/modules/webdav/index.ts').runWebDAV,
    restart: () => createLoader(overrides)('src/main/modules/webdav/index.ts'),
  }
}

test('dedicated source and Cookie files resolve independent and mobile names without collisions', async t => {
  const f = await fixture(t, [])
  const {createClient} = f.load('src/main/modules/webdav/client.ts')
  const config = {...f.dav.config,directory:'手机/我的 备份'}
  const names = ['playlists.json','user_apis.json','cookies.json','lxm_playlists.json','lxm_user_apis.json','lxm_cookies.json']
  assert.throws(() => createClient(config, 'lists.json'), { code: 'invalid_config' })
  const clients = names.map(name => createClient(config,name))
  assert.equal(new Set(clients.map(client => client.identity)).size,6)
  const backup = JSON.stringify({version:'2',lastModified:1,data:{list:[],scripts:{}}})
  f.dav.files.set('/dav/%E6%89%8B%E6%9C%BA/%E6%88%91%E7%9A%84%20%E5%A4%87%E4%BB%BD/user_apis.json',backup)
  assert.equal((await clients[1].read()).content,backup)
  assert.equal((await clients[4].read()).content,null)
  assert.deepEqual(f.dav.requests.map(({method})=>method),['GET','GET'])
  assert.equal(f.local.reads,0)
})

test('connection test creates nested UTF-8 directories, verifies credentials and read/write, then removes its own probe', async t => {
  const f = await fixture(t, ['playlists', 'settings'])
  f.settings['sync.webdav.directory'] = '音乐/我的 同步'
  assert.equal((await f.run('test')).success, true)
  assert(f.dav.directories.has('/dav/%E9%9F%B3%E4%B9%90/%E6%88%91%E7%9A%84%20%E5%90%8C%E6%AD%A5/'))
  assert.equal(f.dav.files.size, 0)
  assert(f.dav.requests.some(req => req.method === 'PROPFIND' && req.headers.depth === '0'))
  assert.equal(f.dav.requests.filter(req => req.method === 'DELETE').length, 2)
  f.settings['sync.webdav.password'] = 'wrong'
  assert.equal((await f.run('test')).error, 'auth')
  assert.deepEqual(f.dav.errors, [])
})

test('all selected categories upload without credentials, local paths, cached URLs or download progress', async t => {
  const f = await fixture(t, sections)
  f.settings['cookie.wy'] = 'secret-cookie'
  const result = await f.run('upload')
  assert.equal(result.success, true)
  assert.deepEqual(result.uploaded, sections)
  const text = f.dav.files.get(f.dav.file)
  const remote = JSON.parse(text).data
  assert.deepEqual(Object.keys(remote), sections.filter(section => section !== 'playlists'))
  const mobile = JSON.parse(f.dav.files.get(f.dav.playlistFile))
  assert.equal(mobile.version, '2')
  assert.deepEqual(mobile.data, { ...f.local.playlists, tempList: [] })
  assert.equal(remote.downloadHistory[0].status, 'completed')
  assert.equal(remote.downloadTasks[0].status, 'pause')
  for (const secret of ['secret-cookie', 'pass word', 'expired.example', 'D:/local/', 'sync.webdav.', 'download.savePath']) assert(!text.includes(secret) && !JSON.stringify(mobile).includes(secret), secret)
  assert.equal(remote.downloadTasks[0].downloaded, 0)
  assert.equal(f.dav.requests.find(req => req.method === 'PUT').headers['if-none-match'], '*')
})

test('upload preserves every unselected cloud category and unknown future categories', async t => {
  const f = await fixture(t)
  const disabled = { downloadHistory: [task('7', true)], settings: { 'player.volume': 0.7 }, dislike: 'cloud', futureCategory: { keep: true } }
  f.dav.seed({ ...disabled, playlists: playlists('8') })
  assert.equal((await f.run('upload')).success, true)
  assert.deepEqual(JSON.parse(f.dav.files.get(f.dav.playlistFile)).data, { ...f.local.playlists, tempList: [] })
  assert.deepEqual(JSON.parse(f.dav.files.get(f.dav.file)).data, disabled)
})

test('single-side changes and disjoint edits on both sides sync without a conflict', async t => {
  const f = await fixture(t)
  assert.equal((await f.run('sync')).success, true)
  f.local.playlists.loveList.push(song('2'))
  assert.deepEqual((await f.run('sync')).uploaded, ['playlists'])
  f.dav.seed({ playlists: playlists('remote') })
  assert.deepEqual((await f.run('sync')).downloaded, ['playlists'])
  assert.equal(f.local.playlists.defaultList[0].id, 'wy_remote')
  f.local.playlists.loveList.push(song('local-edit'))
  f.dav.seed({ playlists: playlists('remote-edit') })
  f.dav.requests.length = 0
  const merged = await f.run('sync')
  assert.equal(merged.success, true)
  assert.equal(merged.playlistsMerged, true)
  assert.deepEqual(merged.uploaded, ['playlists'])
  assert.deepEqual(merged.downloaded, ['playlists'])
  assert.equal(f.dav.requests.filter(req => req.method === 'GET').length, 1)
  assert.equal(f.dav.requests.filter(req => req.method === 'PUT').length, 1)
  assert.equal(f.local.playlists.loveList[0].id, 'wy_local-edit')
  assert.equal(f.local.playlists.defaultList[0].id, 'wy_remote-edit')
  f.dav.requests.length = 0
  assert.equal((await f.restart().runWebDAV('sync')).success, true)
  assert(!f.dav.requests.some(req => req.method === 'PUT'))
})

test('a conflict preserves its data and unselected fields while an unrelated upload and download complete', async t => {
  const f = await fixture(t, ['playlists', 'settings', 'dislike'])
  await f.run('upload')
  delete f.stores.get('webdav').playlistBases // #9 upgrade has hashes, but no common playlist snapshot.
  f.local.playlists.loveList.push(song('local-edit'))
  f.local.dislike = 'Only local changed'
  const remote = JSON.parse(f.dav.files.get(f.dav.file)).data
  remote.settings['player.volume'] = 0.25
  remote.futureSection = { keep: true }
  f.dav.seed({ ...remote, playlists: playlists('remote-edit') })
  const originalPlaylist = f.dav.files.get(f.dav.playlistFile)

  const partial = await f.run('sync')
  assert.equal(partial.success, false)
  assert.equal(partial.error, 'conflict')
  assert.deepEqual(partial.sections, ['playlists'])
  assert.deepEqual(Object.keys(partial.conflictSnapshot.items), ['playlists'])
  assert.deepEqual(partial.uploaded, ['dislike'])
  assert.deepEqual(partial.downloaded, ['settings'])
  assert.equal(f.settings['player.volume'], 0.25)
  const merged = JSON.parse(f.dav.files.get(f.dav.file)).data
  assert.equal(merged.dislike, f.local.dislike)
  assert.equal(merged.settings['player.volume'], 0.25)
  assert.deepEqual(merged.futureSection, remote.futureSection)
  assert.equal(f.dav.files.get(f.dav.playlistFile), originalPlaylist)
  assert.deepEqual(f.local.playlists.loveList.map(track => track.id), ['wy_local-edit'])
})

test('two conflicts in the same cloud file do not block an independent field or overwrite an unchecked one', async t => {
  const f = await fixture(t, ['downloadTasks', 'settings', 'dislike'])
  await f.run('upload')
  f.settings['player.volume'] = 0.35
  f.local.downloads.push(task('new-local-task'))
  f.local.dislike = 'Only local changed'
  const remote = JSON.parse(f.dav.files.get(f.dav.file)).data
  remote.settings['player.volume'] = 0.25
  remote.downloadTasks = [task('new-cloud-task')]
  remote.futureSection = ['unknown']
  f.dav.seed(remote)

  const partial = await f.run('sync')
  assert.deepEqual(Object.keys(partial.conflictSnapshot.items).sort(), ['downloadTasks', 'settings'])
  assert.deepEqual(partial.uploaded, ['dislike'])
  assert.deepEqual(partial.downloaded, [])
  assert.deepEqual(JSON.parse(f.dav.files.get(f.dav.file)).data, { ...remote, dislike: f.local.dislike })

  const chosen = await f.run('resolve', { selection: { settings: 'local' }, expected: partial.conflictSnapshot })
  assert.deepEqual(chosen.uploaded, ['settings'])
  assert.deepEqual(chosen.downloaded, [])
  assert.deepEqual(Object.keys(chosen.conflictSnapshot.items), ['downloadTasks'])
  const after = JSON.parse(f.dav.files.get(f.dav.file)).data
  assert.equal(after.settings['player.volume'], 0.35)
  assert.deepEqual(after.downloadTasks, remote.downloadTasks)
  assert.deepEqual(after.futureSection, remote.futureSection)
  assert(f.local.downloads.some(item => item.id === 'task_new-local-task'))
  assert(!f.local.downloads.some(item => item.id === 'task_new-cloud-task'))
})

test('inspect is read-only and resolving one conflict never applies other pending choices', async t => {
  const f = await fixture(t, ['playlists', 'settings', 'dislike'])
  await f.run('upload')
  delete f.stores.get('webdav').playlistBases // #9 upgrade has hashes, but no common playlist snapshot.
  const remote = JSON.parse(f.dav.files.get(f.dav.file)).data
  remote.settings['player.volume'] = 0.25
  f.settings['player.volume'] = 0.35
  f.local.playlists.loveList.push(song('local-edit'))
  f.dav.seed({ ...remote, playlists: playlists('remote-edit') })
  assert.deepEqual((await f.run('sync')).sections, ['playlists', 'settings'])

  f.local.dislike = 'Changed while conflict is open'
  f.dav.requests.length = 0
  const preview = await f.run('inspect')
  assert.deepEqual(Object.keys(preview.conflictSnapshot.items), ['playlists', 'settings'])
  assert(f.dav.requests.length && f.dav.requests.every(req => req.method === 'GET'))
  assert.deepEqual(f.local.writes, [])

  const resolved = await f.run('resolve', { selection: { playlists: 'remote' }, expected: preview.conflictSnapshot })
  assert.deepEqual(resolved.downloaded, ['playlists'])
  assert.deepEqual(resolved.uploaded, [])
  assert.deepEqual(Object.keys(resolved.conflictSnapshot.items), ['settings'])
  assert.equal(f.settings['player.volume'], 0.35)
  assert.equal(f.local.playlists.defaultList[0].id, 'wy_remote-edit')
  assert.equal(JSON.parse(f.dav.files.get(f.dav.file)).data.dislike, 'Example')
  assert(f.dav.requests.every(req => req.method === 'GET'))
})

test('a stale conflict selection is rejected after changes to either side or the WebDAV target', async t => {
  for (const changed of ['local', 'remote', 'target']) await t.test(changed, async t => {
    const f = await fixture(t)
    await f.run('upload')
    delete f.stores.get('webdav').playlistBases // #9 upgrade has hashes, but no common playlist snapshot.
    f.local.playlists.loveList.push(song('local-edit'))
    f.dav.seed({ playlists: playlists('remote-edit') })
    const { conflictSnapshot } = await f.run('sync')
    assert(conflictSnapshot?.items.playlists)
    if (changed === 'local') f.local.playlists.loveList.push(song('late-local'))
    if (changed === 'remote') f.dav.seed({ playlists: playlists('late-remote') })
    if (changed === 'target') {
      f.settings['sync.webdav.playlistsDirectory'] = 'Another'
      f.dav.directories.add('/dav/Another/')
      f.dav.files.set('/dav/Another/playlists.json', f.dav.files.get(f.dav.playlistFile))
    }
    const local = structuredClone(f.local.playlists)
    const cloud = [...f.dav.files]
    f.dav.requests.length = 0
    const result = await f.run('resolve', { selection: { playlists: 'remote' }, expected: conflictSnapshot })
    assert.equal(result.success, false)
    assert.deepEqual(result.downloaded, [])
    assert.deepEqual(result.uploaded, [])
    assert.deepEqual(f.local.playlists, local)
    assert.deepEqual([...f.dav.files], cloud)
    assert.deepEqual(f.local.writes, [])
    assert(!f.dav.requests.some(req => req.method === 'PUT'))
    if (changed !== 'target') assert.notDeepEqual(result.conflictSnapshot?.items.playlists, conflictSnapshot.items.playlists)
  })
})

test('after a partial write and restart, successful fields are not retried and unresolved conflicts remain', async t => {
  const f = await fixture(t, ['playlists', 'settings', 'dislike'])
  await f.run('upload')
  const remote = JSON.parse(f.dav.files.get(f.dav.file)).data
  remote.settings['player.volume'] = 0.25
  f.settings['player.volume'] = 0.35
  f.local.playlists.loveList.push(song('only-local-playlist'))
  f.local.dislike = 'Only local changed'
  f.dav.files.set(f.dav.file, JSON.stringify(snapshot(remote)))
  f.dav.control.beforeRequest = (req, res) => {
    if (req.method !== 'PUT' || req.url !== f.dav.file) return
    res.writeHead(503).end()
    return true
  }
  const incomplete = await f.run('sync')
  assert.equal(incomplete.success, false)
  assert.deepEqual(incomplete.uploaded, ['playlists'])
  assert(incomplete.conflictSnapshot?.items.settings)
  assert.equal(JSON.parse(f.dav.files.get(f.dav.file)).data.dislike, 'Example')
  const cloudPlaylist = f.dav.files.get(f.dav.playlistFile)
  f.dav.control.beforeRequest = null

  const resumed = f.restart()
  // An unrelated connection check must not make the persisted conflict unfindable.
  await resumed.runWebDAV('test')
  const inspect = await resumed.runWebDAV('inspect')
  assert(inspect.conflictSnapshot?.items.settings)
  f.dav.requests.length = 0
  const retry = await resumed.runWebDAV('sync')
  assert.deepEqual(retry.uploaded, ['dislike'])
  assert.deepEqual(Object.keys(retry.conflictSnapshot.items), ['settings'])
  assert.equal(f.dav.files.get(f.dav.playlistFile), cloudPlaylist)
  assert.equal(JSON.parse(f.dav.files.get(f.dav.file)).data.settings['player.volume'], 0.25)
  assert.deepEqual(f.dav.requests.filter(req => req.method === 'PUT').map(req => req.path), [f.dav.file])
})

test('an unexpectedly missing cloud file cannot be applied as an empty remote playlist', async t => {
  const f = await fixture(t)
  await f.run('upload')
  f.dav.files.delete(f.dav.playlistFile)
  const original = structuredClone(f.local.playlists)
  const { conflictSnapshot } = await f.run('sync')
  assert.equal(conflictSnapshot.items.playlists.remoteMissing, true)
  assert(!f.dav.files.has(f.dav.playlistFile))
  const result = await f.run('resolve', { selection: { playlists: 'remote' }, expected: conflictSnapshot })
  assert.deepEqual(result.downloaded, [])
  assert.deepEqual(f.local.playlists, original)
  assert.deepEqual(f.local.writes, [])
  assert(!f.dav.files.has(f.dav.playlistFile))

  const fresh = await f.run('inspect')
  const rebuild = await f.run('resolve', { selection: { playlists: 'local' }, expected: fresh.conflictSnapshot })
  assert.deepEqual(rebuild.uploaded, ['playlists'])
  assert.deepEqual(JSON.parse(f.dav.files.get(f.dav.playlistFile)).data, { ...original, tempList: [] })
  assert.equal(f.dav.requests.findLast(req => req.method === 'PUT').headers['if-none-match'], '*')
})

test('a missing previously synced mobile file never falls back to stale legacy playlists', async t => {
  const f = await fixture(t)
  f.dav.seedLegacy({ playlists: playlists('old-lxm') })
  assert.equal((await f.run('upload')).success, true)
  f.dav.files.delete(f.dav.playlistFile)
  f.dav.requests.length = 0
  const result = await f.run('sync')
  assert.equal(result.conflictSnapshot?.items.playlists?.remoteMissing, true)
  assert.deepEqual(result.uploaded, [])
  assert.deepEqual(result.downloaded, [])
  assert.equal(f.local.playlists.defaultList[0].id, 'wy_1')
  assert(!f.dav.files.has(f.dav.playlistFile))
  assert.deepEqual(f.dav.requests.map(({ method, path }) => [method, path]), [['GET', f.dav.playlistFile]])
})

test('an edit to another local section during a read does not block an independent download or lose the edit', async t => {
  const f = await fixture(t, ['playlists', 'dislike'])
  await f.run('upload')
  f.dav.files.set(f.dav.file, JSON.stringify(snapshot({ dislike: 'new cloud rule' })))
  f.dav.control.beforeRequest = req => {
    if (req.method === 'GET' && req.url === f.dav.file) f.local.playlists.loveList.push(song('during-network'))
  }
  const result = await f.run('sync')
  assert.deepEqual(result.downloaded, ['dislike'])
  assert.equal(f.local.dislike, 'new cloud rule')
  assert.deepEqual(f.local.playlists.loveList.map(track => track.id), ['wy_during-network'])
  assert.deepEqual(JSON.parse(f.dav.files.get(f.dav.playlistFile)).data.loveList, [])

  f.dav.control.beforeRequest = null
  assert.deepEqual((await f.run('sync')).uploaded, ['playlists'])
  assert.deepEqual(JSON.parse(f.dav.files.get(f.dav.playlistFile)).data.loveList.map(track => track.id), ['wy_during-network'])
})

test('the real worker revision boundary permits multiple independent restores in one round', async t => {
  const f = await fixture(t, ['playlists', 'downloadHistory', 'settings', 'dislike'])
  const db = global.lx.worker.dbService
  const { webdavRead, webdavRevision, webdavRestore } = db
  const syncRevisions = f.load('src/main/worker/dbService/syncRevision.ts')
  const revision = async sections => JSON.stringify([await webdavRevision(sections), syncRevisions.syncRevision(sections)])
  let worker
  createLoader({
    './db': { init() {} },
    '../utils/worker': { exposeWorker(methods) { worker = methods } },
    './modules/index': { list: {}, lyric: {}, music_url: {}, music_other_source: {}, download: {}, dislike_list: {} },
    './backup': {
      async webdavRead(sections) {
        const result = await webdavRead(sections)
        return {
          ...result, revision: await revision(sections),
          revisions: Object.fromEntries(await Promise.all(sections.map(async section => [section, await revision([section])]))),
        }
      },
      webdavRevision: revision,
      async webdavRestore(root, data, files, sections, expected) {
        if (await revision(sections) !== expected) throw new Error('local_changed')
        return webdavRestore(root, data, files, sections, JSON.parse(expected)[0])
      },
    },
    './library': {},
    './syncRevision': syncRevisions,
  })('src/main/worker/dbService/index.ts')
  Object.assign(db, worker)

  assert.equal((await f.run('upload')).success, true)
  f.dav.seed({ playlists: playlists('new'), downloadHistory: [task('new', true)], settings: { 'player.volume': 0.63 }, dislike: 'remote' })
  const result = await f.run('sync')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(result.downloaded, ['playlists', 'downloadHistory', 'settings', 'dislike'])
  assert.deepEqual((await f.run('sync')).uploaded, [])
})

test('first sync pulls into an empty library without a pending conflict', async t => {
  const f = await fixture(t)
  f.dav.seed({ playlists: playlists('remote') })
  f.local.playlists = playlists()
  assert.deepEqual((await f.run('sync')).downloaded, ['playlists'])
  assert.equal(f.local.playlists.defaultList[0].id, 'wy_remote')
})

test('an existing conflict must still be resolved if the user empties the local library', async t => {
  const f = await fixture(t)
  f.dav.seed({ playlists: playlists('remote') })
  assert.equal((await f.run('sync')).error, 'conflict')
  f.local.playlists = playlists()
  assert.equal((await f.run('sync')).error, 'conflict')
  const preview = await f.run('inspect')
  assert.deepEqual((await f.run('resolve', { selection: { playlists: 'remote' }, expected: preview.conflictSnapshot })).downloaded, ['playlists'])
  assert.equal(f.local.playlists.defaultList[0].id, 'wy_remote')
})

test('history and task switches restore independently and leave the other category intact', async t => {
  const f = await fixture(t, ['downloadHistory'])
  const pending = structuredClone(f.local.downloads[1])
  f.dav.seed({ downloadHistory: [task('7', true)], downloadTasks: [task('8')], settings: { 'player.volume': 0.2 } })
  assert.equal((await f.run('download')).success, true)
  assert.deepEqual(f.local.downloads.find(item => item.id === pending.id), pending)
  assert.equal(f.stores.get('webdav-local-backup').data.downloadHistory[0].metadata.filePath, 'D:/local/1.mp3')
  const history = f.local.downloads.find(item => item.id === 'task_7')
  assert.equal(history.metadata.filePath, '')
  assert.equal(history.metadata.url, null)
  assert.equal(history.status, 'completed')
  assert.equal(f.settings['player.volume'], defaults['player.volume'])
  f.settings['sync.webdav.downloadHistory'] = false
  f.settings['sync.webdav.downloadTasks'] = true
  assert.equal((await f.run('download')).success, true)
  assert.deepEqual(f.local.downloads.find(item => item.id === 'task_7'), history)
  assert.equal(f.local.downloads.find(item => item.id === 'task_8').status, 'pause')
  assert(!f.local.downloads.some(item => item.id === pending.id))
})

test('restored tasks are paused and same-ID entries cannot overwrite an unselected local category', async t => {
  const f = await fixture(t, ['downloadTasks'])
  const remote = task('3')
  remote.status = 'run'
  f.dav.seed({ downloadTasks: [task('1'), remote] })
  const completed = structuredClone(f.local.downloads[0])
  assert.equal((await f.run('download')).success, true)
  assert.deepEqual(f.local.downloads[0], completed)
  assert.equal(f.local.downloads[1].status, 'pause')
  assert.equal(f.local.downloads[1].downloaded, 0)
  assert.equal(f.local.downloads[1].metadata.url, null)
  assert.equal((await f.run('sync')).success, true)
})

test('settings restore filters credentials and local preferences and applies regular settings', async t => {
  const f = await fixture(t, ['settings', 'dislike'])
  f.dav.seed({ settings: { 'player.volume': 0.25, 'sync.webdav.password': 'foreign', 'sync.enable': true, 'cookie.wy': 'foreign', 'download.savePath': 'Z:/foreign', 'network.proxy.enable': true }, dislike: '' })
  const original = { ...f.settings }
  assert.equal((await f.run('download')).success, true)
  assert.equal(f.settings['player.volume'], 0.25)
  for (const key of ['sync.webdav.password', 'sync.enable', 'cookie.wy', 'download.savePath', 'network.proxy.enable']) assert.equal(f.settings[key], original[key])
  assert.equal(f.local.dislike, '')
  assert.deepEqual((await f.run('sync')).uploaded, [])
})

test('corrupt, incomplete and unsafe remote data never partially overwrites selected data', async t => {
  const f = await fixture(t, ['playlists', 'downloadTasks', 'settings'])
  const cases = [
    '<html>login required</html>',
    JSON.stringify({ ...snapshot({}), version: 99 }),
    JSON.stringify(snapshot({ playlists: { defaultList: [] } })),
    JSON.stringify(snapshot({ playlists: playlists('7'), downloadTasks: [{ ...task('7'), metadata: { ...task('7').metadata, fileName: '../escape.mp3' } }], settings: { 'player.volume': 0.1 } })),
    JSON.stringify(snapshot({ playlists: playlists('7'), downloadTasks: [], settings: { 'player.volume': 'invalid' } })),
    JSON.stringify(snapshot({ playlists: { ...playlists('7'), userList: [{ id: 'default', name: 'bad', list: [] }] } })),
  ]
  for (const content of cases) {
    f.dav.files.set(f.dav.file, content)
    assert.equal((await f.run('download')).error, 'invalid_data')
    assert.deepEqual(f.local.writes, [])
  }
  f.dav.seed({ playlists: playlists('7') })
  assert.equal((await f.run('download')).error, 'missing_sections')
  assert.deepEqual(f.local.writes, [])
})

test('conditional PUT rejects concurrent remote edits and does not advance the baseline', async t => {
  const f = await fixture(t)
  assert.equal((await f.run('upload')).success, true)
  const baseline = structuredClone(f.stores.get('webdav').baseline)
  f.local.playlists.loveList.push(song('local'))
  f.dav.control.beforeRequest = (req) => {
    if (req.method === 'PUT') f.dav.seed({ playlists: playlists('other-device') })
  }
  const start = f.dav.requests.length
  assert.equal((await f.run('sync')).error, 'remote_changed')
  const attempted = f.dav.requests.slice(start).filter(req => req.path === f.dav.playlistFile)
  assert.deepEqual(attempted.map(req => req.method), ['GET', 'PUT', 'GET'], '412 must reread, not retry an overwrite')
  assert.equal(JSON.parse(f.dav.files.get(f.dav.playlistFile)).data.defaultList[0].id, 'wy_other-device')
  assert.deepEqual(f.stores.get('webdav').baseline, baseline)
})

test('local edits made during GET cancel a restore, and disabling all switches prevents network requests', async t => {
  const f = await fixture(t)
  f.dav.seed({ playlists: playlists('remote') })
  f.dav.control.beforeRequest = req => {
    if (req.method === 'GET') f.local.playlists.loveList.push(song('during-network'))
  }
  assert.equal((await f.run('download')).error, 'local_changed')
  assert.equal(f.local.playlists.loveList[0].id, 'wy_during-network')
  assert.deepEqual(f.local.writes, [])
  const requests = f.dav.requests.length
  f.settings['sync.webdav.playlists'] = false
  assert.equal((await f.run('sync')).error, 'empty_selection')
  assert.equal(f.dav.requests.length, requests)
  f.settings['sync.webdav.enable'] = false
  assert.equal((await f.run('upload')).error, 'disabled')
})

test('active downloads are never replaced and missing cloud data cannot clear local data', async t => {
  const f = await fixture(t, ['downloadTasks'])
  assert.equal((await f.run('download')).error, 'missing_remote')
  f.local.downloads[1].status = 'run'
  f.dav.seed({ downloadTasks: [] })
  assert.equal((await f.run('download')).error, 'downloads_running')
  assert.deepEqual(f.local.writes, [])
})

test('a download safety gate skips only download restores, preserves their baseline, and retries them later', async t => {
  const f = await fixture(t, ['downloadHistory', 'downloadTasks', 'settings'])
  assert.equal((await f.run('upload')).success, true)
  const previous = structuredClone(f.stores.get('webdav').baseline.data)
  const saved = JSON.parse(f.dav.files.get(f.dav.file)).data
  saved.settings['player.volume'] = 0.25
  saved.downloadHistory = [task('cloud-history', true)]
  saved.downloadTasks = [task('cloud-task')]
  f.dav.seed(saved)
  f.local.downloads[1].status = 'run'
  const active = structuredClone(f.local.downloads)

  const partial = await f.run('sync', undefined, true)
  assert.equal(partial.success, false)
  assert.deepEqual(partial.downloaded, ['settings'])
  assert.equal(f.settings['player.volume'], 0.25)
  assert.deepEqual(f.local.downloads, active)
  assert.deepEqual(f.stores.get('webdav').baseline.data.downloadHistory, previous.downloadHistory)
  assert.deepEqual(f.stores.get('webdav').baseline.data.downloadTasks, previous.downloadTasks)

  f.local.downloads[1].status = 'pause'
  const retry = await f.run('sync')
  assert.equal(retry.success, true)
  assert.deepEqual(retry.downloaded, ['downloadHistory', 'downloadTasks'])
  assert.deepEqual(f.local.downloads.map(task => task.id), ['task_cloud-history', 'task_cloud-task'])
  assert.deepEqual(f.local.writes, ['settings', 'downloads'])
})

test('cross-origin redirects never forward credentials and servers without validators cannot overwrite a snapshot', async t => {
  const f = await fixture(t)
  f.dav.control.beforeRequest = (req, res) => { res.writeHead(302, { Location: 'http://localhost:9/stolen' }).end(); return true }
  assert.equal((await f.run('upload')).error, 'redirect')
  f.dav.control.beforeRequest = null
  f.dav.seed({ playlists: playlists('remote') })
  f.dav.control.validators = false
  assert.equal((await f.run('upload')).error, 'missing_validator')
  assert(!f.dav.requests.some(req => req.method === 'PUT'))
})

test('invalid URL credentials, traversal of selected directories and unsupported schemes are rejected before sending requests', async t => {
  const f = await fixture(t, sections)
  for (const url of ['file:///tmp/data', 'http://user:pass@example.com/dav/', 'not a URL', 'https://example.com/dav/?query=x']) {
    f.settings['sync.webdav.url'] = url
    assert.equal((await f.run('test')).error, 'invalid_config')
  }
  f.settings['sync.webdav.url'] = f.dav.config.url
  f.settings['sync.webdav.directory'] = 'music/../escape'
  assert.equal((await f.run('test')).error, 'invalid_config')
  assert.equal(f.dav.requests.length, 0)
})

test('F01/F02: each round reads one local snapshot and unchanged remote data uses conditional GET', async t => {
  const f = await fixture(t, sections)
  assert.equal((await f.run('upload')).success, true)
  const before = f.dav.requests.length
  for (let count = 0; count < 3; count++) {
    const result = await f.run('sync')
    assert.equal(result.success, true)
    assert.deepEqual(result.uploaded, [])
    assert.deepEqual(result.downloaded, [])
  }
  assert.equal(f.local.reads, 4)
  assert.equal(f.dav.requests.length - before, 6)
  assert(f.dav.requests.slice(before).every(req => req.method === 'GET' && req.headers['if-none-match']))
  f.settings['sync.webdav.password'] = 'wrong'
  assert.equal((await f.run('sync')).error, 'auth')
  assert.equal(f.dav.requests.at(-1).headers['if-none-match'], undefined, 'account changes invalidate the cached snapshot')
})

test('F06/F11: conflict includes a bounded visual diff and keeps the last successful sync time', async t => {
  const f = await fixture(t)
  const success = await f.run('upload')
  delete f.stores.get('webdav').playlistBases // #9 upgrade has hashes, but no common playlist snapshot.
  f.local.playlists.loveList.push(song('local'))
  f.dav.seed({ playlists: playlists('remote') })
  const result = await f.run('sync')
  assert.equal(result.error, 'conflict')
  assert.equal(result.lastSuccess, success.lastSuccess)
  assert.equal(result.diff, undefined)
  assert(result.conflictSnapshot.items.playlists)
  const preview = await f.run('inspect')
  assert(preview.diff.total > 0)
  assert(preview.diff.changes.some(change => change.kind === 'added' && change.after.includes('remote')))
  assert(preview.diff.changes.some(change => change.kind === 'removed'))
})

test('F02: Last-Modified is used when no ETag is supplied and changed remote content is read again', async t => {
  const dav = await createDAV()
  t.after(() => dav.close())
  const client = createLoader()('src/main/modules/webdav/client.ts').createClient(dav.config)
  let content = 'first', modified = 'Mon, 21 Sep 2026 00:00:00 GMT'
  dav.control.beforeRequest = (req, res) => {
    if (req.headers['if-modified-since'] === modified) res.writeHead(304).end()
    else res.writeHead(200, { 'Last-Modified': modified }).end(content)
    return true
  }
  const first = await client.read()
  assert.equal(first.content, 'first')
  assert.equal((await client.read(first)).unchanged, true)
  content = 'second'; modified = 'Tue, 22 Sep 2026 00:00:00 GMT'
  assert.equal((await client.read(first)).content, 'second')
})

test('F01: enabling a previously unselected category validates its cached body before applying it', async t => {
  const f = await fixture(t, ['playlists', 'settings'])
  f.dav.seed({ playlists: playlists('remote'), settings: {}, downloadTasks: [{ invalid: true }] })
  assert.equal((await f.run('download')).success, true)
  const writes = f.local.writes.length
  f.settings['sync.webdav.downloadTasks'] = true
  assert.equal((await f.run('download')).error, 'invalid_data')
  assert.equal(f.local.writes.length, writes)
  assert(f.dav.requests.at(-1).headers['if-none-match'])
})

test('mobile version 2 upload preserves Walnut history, tasks, temp list, and future fields', async t => {
  const f = await fixture(t)
  const old = { version: '2', lastModified: Date.now() + 5000, data: { ...playlists('mobile'), tempList: [song('temporary')], futureListField: 'keep' }, playHistory: [{ id: 'history-1' }], playStats: { total: 42 }, downloadTasks: [{ id: 'mobile-task' }], futureTopField: { keep: true } }
  f.dav.seedMobile(old)
  f.local.playlists.userList.push({ id: 'userlist_wy_sync_private', name: 'Cookie', list: [song('private')] })
  const result = await f.run('upload')
  assert.equal(result.success, true)
  assert.deepEqual(result.uploaded, ['playlists'])
  const mobile = JSON.parse(f.dav.files.get(f.dav.playlistFile))
  assert(mobile.lastModified > old.lastModified, 'mobile clients detect the update even if the old clock was ahead')
  assert.deepEqual(mobile.data.defaultList, f.local.playlists.defaultList)
  assert.deepEqual(mobile.data.tempList, old.data.tempList)
  assert.equal(mobile.data.futureListField, 'keep')
  assert.deepEqual(mobile.playHistory, old.playHistory)
  assert.deepEqual(mobile.playStats, old.playStats)
  assert.deepEqual(mobile.downloadTasks, old.downloadTasks)
  assert.deepEqual(mobile.futureTopField, old.futureTopField)
  assert(!f.dav.files.get(f.dav.playlistFile).includes('userlist_wy_sync_private'))
  assert.deepEqual((await f.run('sync')).uploaded, [])
})

test('mobile download keeps LXM Cookie lists local and scrubs leaked Cookie lists from the shared file', async t => {
  const f = await fixture(t)
  const privateList = { id: 'userlist_tx_sync_private', name: 'My Cookie List', list: [song('private')] }
  f.local.playlists.userList.push(privateList)
  const remote = playlists('from-mobile')
  remote.userList.push({ id: 'normal-list', name: 'Shared', list: [song('shared')] }, { id: 'userlist_kw_sync_leaked', name: 'Leaked', list: [song('leaked')] })
  f.dav.seedMobile({ version: '2', lastModified: Date.now(), data: { ...remote, tempList: [song('mobile-temp')] }, playHistory: [{ id: 'walnut-history' }] })
  const result = await f.run('download')
  assert.equal(result.success, true)
  assert.deepEqual(result.downloaded, ['playlists'])
  assert.deepEqual(f.local.playlists.userList.map(list => list.id), ['normal-list', privateList.id])
  assert.equal(f.local.playlists.defaultList[0].id, 'wy_from-mobile')
  assert.equal(f.local.playlists.tempList, undefined)
  const cleaned = JSON.parse(f.dav.files.get(f.dav.playlistFile))
  assert.deepEqual(cleaned.data.userList.map(list => list.id), ['normal-list'])
  assert.equal(cleaned.data.tempList[0].id, 'wy_mobile-temp')
  assert.deepEqual(cleaned.playHistory, [{ id: 'walnut-history' }])
  assert.equal((await f.run('sync')).success, true)
})

test('existing LXM-only playlist snapshot migrates to mobile file without replacing its other sections', async t => {
  const f = await fixture(t)
  f.local.playlists = playlists()
  const legacy = playlists('old-lxm')
  legacy.userList.push({ id: 'userlist_mg_sync_old', name: 'Old Cookie', list: [song('secret')] })
  f.dav.seedLegacy({ playlists: legacy, dislike: 'legacy-rule' })
  const before = f.dav.files.get(f.dav.file)
  const result = await f.run('sync')
  assert.equal(result.success, true)
  assert.deepEqual(result.downloaded, ['playlists'])
  assert.equal(f.local.playlists.defaultList[0].id, 'wy_old-lxm')
  assert.equal(f.dav.files.get(f.dav.file), before)
  assert.deepEqual(JSON.parse(f.dav.files.get(f.dav.playlistFile)).data.userList, [])
  assert.equal((await f.run('sync')).success, true)
})

test('a legacy playlist conflict neither migrates nor cleans the playlist while another field uploads', async t => {
  const f = await fixture(t, ['playlists', 'dislike'])
  const old = playlists('legacy')
  old.userList.push({ id: 'userlist_mg_sync_old', name: 'Old Cookie list', list: [song('legacy-private')] })
  f.dav.seedLegacy({ playlists: old, dislike: '' })
  // Get an agreed baseline through an initially equal dislike value, but leave the playlist conflict.
  f.local.dislike = ''
  const first = await f.run('sync')
  assert.deepEqual(Object.keys(first.conflictSnapshot.items), ['playlists'])
  f.local.dislike = 'Only local changed'
  const partial = await f.run('sync')
  assert.deepEqual(partial.uploaded, ['dislike'])
  assert.deepEqual(Object.keys(partial.conflictSnapshot.items), ['playlists'])
  assert(!f.dav.files.has(f.dav.playlistFile))
  assert.deepEqual(JSON.parse(f.dav.files.get(f.dav.file)).data.playlists, old)
})

test('explicitly choosing a legacy cloud playlist migrates it before marking it synced', async t => {
  const f = await fixture(t, ['playlists'])
  f.dav.seedLegacy({ playlists: playlists('legacy-cloud') })
  const first = await f.run('sync')
  assert.equal(first.error, 'conflict')
  assert(!f.dav.files.has(f.dav.playlistFile))
  const resolved = await f.run('resolve', { selection: { playlists: 'remote' }, expected: first.conflictSnapshot })
  assert.equal(resolved.success, true)
  assert.deepEqual(resolved.downloaded, ['playlists'])
  assert.equal(f.local.playlists.defaultList[0].id, 'wy_legacy-cloud')
  assert.equal(JSON.parse(f.dav.files.get(f.dav.playlistFile)).data.defaultList[0].id, 'wy_legacy-cloud')
  assert.equal((await f.restart().runWebDAV('sync')).success, true)
  assert(!f.dav.requests.some(({ path }) => path.endsWith('/lists.json')))
})

test('a failed legacy playlist migration retries without marking that section synced', async t => {
  const f = await fixture(t, ['playlists', 'dislike'])
  f.local.playlists = playlists()
  f.local.dislike = ''
  f.dav.seedLegacy({ playlists: playlists('old-lxm'), dislike: '' })
  f.dav.control.beforeRequest = (req, res) => {
    if (req.method !== 'PUT' || req.url !== f.dav.playlistFile) return
    res.writeHead(503).end()
    return true
  }
  const failed = await f.run('sync')
  assert.equal(failed.success, false)
  assert.deepEqual(failed.downloaded, [])
  assert.deepEqual(f.local.playlists.defaultList, [])
  assert(!f.dav.files.has(f.dav.playlistFile))
  f.dav.control.beforeRequest = null

  const retry = await f.restart().runWebDAV('sync')
  assert.equal(retry.success, true)
  assert.deepEqual(retry.downloaded, ['playlists'])
  assert.equal(f.local.playlists.defaultList[0].id, 'wy_old-lxm')
  assert.equal(JSON.parse(f.dav.files.get(f.dav.playlistFile)).data.defaultList[0].id, 'wy_old-lxm')
})

test('invalid mobile playlist file is rejected before local or cloud writes', async t => {
  const f = await fixture(t)
  for (const value of [
    { version: '3', lastModified: Date.now(), data: { ...playlists('remote'), tempList: [] } },
    ...[undefined, '2', '3'].map(version => ({ version, lastModified: 1, data: { lists: playlists('wrapped'), playStats: { total: 42 } } })),
    ...[undefined, -1, 1.5, '1'].map(lastModified => ({ version: '2', lastModified, data: playlists('remote') })),
    { version: '2', lastModified: Date.now(), data: { ...playlists('remote'), userList: [null], tempList: [] } },
    { version: '2', lastModified: Date.now(), data: { ...playlists('remote'), tempList: 'broken' } },
  ]) {
    f.dav.seedMobile(value)
    const before = f.dav.files.get(f.dav.playlistFile)
    assert.equal((await f.run('download')).error, 'invalid_data')
    assert.equal(f.dav.files.get(f.dav.playlistFile), before)
    assert.deepEqual(f.local.writes, [])
  }
})

test('custom mobile playlist directory matches a mobile fork with a changed WebDAV path', async t => {
  const f = await fixture(t)
  f.settings['sync.webdav.playlistsDirectory'] = 'Music/手机'
  assert.equal((await f.run('upload')).success, true)
  assert(f.dav.files.has('/dav/Music/%E6%89%8B%E6%9C%BA/playlists.json'))
  assert(!f.dav.files.has(f.dav.playlistFile))
})

test('Walnut omitted playlist metadata and SQLite null defaults do not trigger uploads after restart', async t => {
  const f = await fixture(t)
  const remote = { ...playlists('listening'), loveList: [song('favorite')], userList: [{ id: 'created', name: 'Created playlist', list: [song('custom')] }] }
  f.dav.seedMobile({ version: '2', lastModified: Date.now(), data: { ...remote, tempList: [] } })
  assert.deepEqual((await f.run('download')).downloaded, ['playlists'])
  const before = f.dav.files.get(f.dav.playlistFile)
  // The real SQLite reader fills absent optional columns when the app starts again.
  Object.assign(f.local.playlists.userList[0], { source: null, sourceListId: null, locationUpdateTime: null })
  const next = await f.run('sync')
  assert.equal(next.success, true)
  assert.deepEqual(next.uploaded, [])
  assert.deepEqual(next.downloaded, [])
  assert.equal(f.dav.files.get(f.dav.playlistFile), before)
})

test('WebDAV shares the three public list types while all five Cookie imports stay local', async t => {
  const f = await fixture(t)
  f.local.playlists.loveList.push(song('favorite'))
  f.local.playlists.userList.push({ id: 'self-created', name: 'Created', list: [song('custom')] })
  const privateLists = ['wy', 'tx', 'kg', 'kw', 'mg'].map(source => ({ id: 'userlist_' + source + '_sync_account', name: source + ' account import', list: [song(source + '-private')] }))
  f.local.playlists.userList.push(...privateLists)
  assert.equal((await f.run('upload')).success, true)
  const cloud = JSON.parse(f.dav.files.get(f.dav.playlistFile))
  assert.equal(cloud.data.defaultList.length, 1)
  assert.equal(cloud.data.loveList.length, 1)
  assert.deepEqual(cloud.data.userList.map(list => list.id), ['self-created'])
  assert(!f.dav.files.get(f.dav.playlistFile).includes('-private'))
  cloud.data.userList[0].name = 'Renamed on mobile'
  f.dav.seedMobile(cloud)
  assert.deepEqual((await f.run('download')).downloaded, ['playlists'])
  assert.equal(f.local.playlists.userList[0].name, 'Renamed on mobile')
  assert.deepEqual(f.local.playlists.userList.slice(1), privateLists)
})

test('a completed download moving between tasks and history resolves both sections as a pair', async t => {
  const f = await fixture(t, ['downloadHistory', 'downloadTasks', 'dislike'])
  await f.run('upload')
  const baseline = structuredClone(f.stores.get('webdav').baseline.data)
  const data = JSON.parse(f.dav.files.get(f.dav.file)).data
  data.downloadHistory.push(task('2', true))
  data.downloadTasks = []
  data.dislike = 'cloud rule'
  f.dav.seed(data)
  f.local.downloads.push(task('other-local'))
  const pending = await f.run('sync')
  assert.deepEqual(pending.downloaded, ['dislike'])
  assert.equal(pending.conflictSnapshot.coupledDownloads, true)
  assert.deepEqual(f.local.downloads.map(x => x.id), ['task_1', 'task_2', 'task_other-local'])
  for (const section of ['downloadHistory', 'downloadTasks']) {
    assert.deepEqual(f.stores.get('webdav').baseline.data[section], baseline[section])
  }

  const { runWebDAV: run } = f.restart()
  const { conflictSnapshot: expected } = await run('inspect')
  assert.equal(expected.coupledDownloads, true)
  const partial = await run('resolve', { expected, selection: { downloadTasks: 'remote' } })
  assert.equal(partial.error, 'remote_changed')
  assert.deepEqual(partial.downloaded, [])
  const mixed = await run('resolve', { expected, selection: { downloadTasks: 'remote', downloadHistory: 'local' } })
  assert.equal(mixed.error, 'remote_changed')
  assert.deepEqual(mixed.uploaded, [])
  const fixed = await run('resolve', { expected, selection: { downloadTasks: 'remote', downloadHistory: 'remote' } })
  assert.equal(fixed.success, true)
  assert.deepEqual(fixed.downloaded, ['downloadHistory', 'downloadTasks'])
  assert.deepEqual(f.local.downloads.map(x => [x.id, x.status]), [['task_1', 'completed'], ['task_2', 'completed']])

  f.local.downloads.push(task('later', true))
  const uploaded = await f.restart().runWebDAV('sync')
  assert.equal(uploaded.success, true)
  assert(JSON.parse(f.dav.files.get(f.dav.file)).data.downloadHistory.some(x => x.id === 'task_2'))
})

test('conflict preview finds rows after the display limit and reports a song shuffle', async t => {
  const f = await fixture(t, ['playlists', 'downloadTasks', 'dislike'])
  const prefix = Array.from({ length: 15 }, (_, index) => `same-${index}`)
  f.local.playlists = playlists(...prefix, 'first', 'second')
  f.local.downloads = [...prefix, 'old'].map(id => task(id))
  f.local.dislike = [...prefix, 'old'].join('\n')
  assert.equal((await f.run('upload')).success, true)
  f.local.playlists = playlists(...prefix, 'second', 'first')
  f.local.downloads = [...prefix, 'local-only'].map(id => task(id))
  f.local.dislike = [...prefix, 'local-only'].join('\n')
  const remoteLists = playlists(...prefix, 'first', 'second')
  remoteLists.defaultList.reverse()
  f.dav.seed({ playlists: remoteLists, downloadTasks: [...prefix, 'remote-only'].map(id => task(id)), dislike: [...prefix, 'remote-only'].join('\n') })
  assert.equal((await f.run('sync')).error, 'conflict')
  const { conflictDetails, diff } = await f.run('inspect')
  assert.equal(conflictDetails.downloadTasks.local.length, 1)
  assert.match(conflictDetails.downloadTasks.local[0], /local-only/)
  assert.match(conflictDetails.downloadTasks.remote[0], /remote-only/)
  assert.deepEqual(conflictDetails.dislike, { local: ['local-only'], remote: ['remote-only'] })
  assert.equal(diff.total, 1)
  assert.equal(diff.changes[0].detailKind, 'order')
})

test('conflict preview exposes differences hidden by the same label or a long shared prefix', async t => {
  const f = await fixture(t, ['downloadTasks', 'dislike'])
  const prefix = 'x'.repeat(126)
  const withExtension = ext => {
    const item = task('same-id')
    item.metadata.ext = ext
    return item
  }
  f.local.downloads = [withExtension('mp3')]
  f.local.dislike = prefix + 'initial'
  assert.equal((await f.run('upload')).success, true)
  f.local.downloads = [withExtension('wav')]
  f.local.dislike = prefix + 'local-tail'
  f.dav.seed({ downloadTasks: [withExtension('flac')], dislike: prefix + 'remote-tail' })
  const { conflictDetails } = await f.run('inspect')
  assert.match(conflictDetails.downloadTasks.local[0], /"ext":"wav"/)
  assert.match(conflictDetails.downloadTasks.remote[0], /"ext":"flac"/)
  assert.match(conflictDetails.dislike.local[0], /local-tail/)
  assert.match(conflictDetails.dislike.remote[0], /remote-tail/)
})

test('a reconciled older cloud duplicate does not reopen a paired conflict after restart', async t => {
  const f = await fixture(t, ['downloadHistory', 'downloadTasks'])
  assert.equal((await f.run('upload')).success, true)
  const remote = JSON.parse(f.dav.files.get(f.dav.file)).data
  remote.downloadHistory.push(task('2', true))
  f.dav.seed(remote)
  f.local.downloads.push(task('other'))
  const { conflictSnapshot: expected } = await f.run('inspect')
  assert.equal(expected.coupledDownloads, true)
  assert.equal((await f.run('resolve', { expected, selection: { downloadHistory: 'remote', downloadTasks: 'remote' } })).success, true)
  const after = await f.restart().runWebDAV('sync')
  assert.equal(after.success, true)
  assert.deepEqual(after.conflictSnapshot.items, {})
  assert.equal(f.local.downloads.find(x => x.id === 'task_2').status, 'completed')
})

const playlistIds = lists => lists.defaultList.map(track => track.meta.songId)
const cloudPlaylistIds = f => playlistIds(JSON.parse(f.dav.files.get(f.dav.playlistFile)).data)
const caseData = require('./fixtures/webdav-playlist-merge-cases.json')

test('R01–R08: restart uses the prepared write and preserves changes after the upload began', async t => {
  for (const scenario of caseData.recoveryCases) await t.test(scenario.id, async t => {
    const f = await fixture(t)
    const { hash } = f.load('src/main/modules/webdav/data.ts')
    const { buildPlaylistBase, playlistContentDigest } = f.load('src/main/modules/webdav/playlistMerge.ts')
    const { recoverPlaylistWrite } = f.load('src/main/modules/webdav/playlistRecovery.ts')
    const base = entries => {
      const content = playlists(...entries)
      const digest = playlistContentDigest(content, hash)
      return buildPlaylistBase(content, digest, digest, hash)
    }
    f.local.playlists = playlists(...scenario.base)
    f.dav.seed({ playlists: f.local.playlists })
    assert.equal((await f.run('sync')).success, true)
    const store = f.stores.get('webdav')
    const target = Object.keys(store.playlistBases)[0]
    const pending = {
      id: scenario.id,
      beforeLocal: base(scenario.beforeLocal),
      beforeRemote: base(scenario.beforeRemote).remote,
      beforeRemoteMissing: false,
      planned: base(scenario.planned),
      confirmed: scenario.putStatus === 'confirmed',
    }
    store.playlistWrites = { [target]: pending }
    const local = playlists(...scenario.local)
    const remote = playlists(...scenario.remote)
    const decision = recoverPlaylistWrite(pending, undefined, local, remote)
    assert.equal(decision.action, scenario.action === 'restore' ? 'merge' : scenario.action)
    f.local.playlists = local
    f.dav.seed({ playlists: remote })
    f.dav.requests.length = 0
    f.local.writes.length = 0
    const restarted = f.restart()
    const inspect = await restarted.runWebDAV('inspect')
    assert(!f.dav.requests.some(req => req.method === 'PUT'))
    assert.deepEqual(f.local.writes, [])
    if (scenario.action === 'review') {
      assert.equal(inspect.playlistConflicts[0].kind, 'recovery')
      assert.equal((await restarted.runWebDAV('sync')).error, 'conflict')
      assert.deepEqual(playlistIds(f.local.playlists), scenario.local)
      assert.deepEqual(cloudPlaylistIds(f), scenario.remote)
      assert.equal(store.playlistWrites[target].id, scenario.id)
      const resolved = await restarted.runWebDAV('resolve', {
        selection: {}, expected: inspect.conflictSnapshot, playlistChoices: { [inspect.playlistConflicts[0].id]: 'remote' },
      })
      assert.equal(resolved.success, true, JSON.stringify(resolved))
      assert.deepEqual(playlistIds(f.local.playlists), scenario.remote)
      return
    }
    const result = await restarted.runWebDAV('sync')
    assert.equal(result.success, true, JSON.stringify(result))
    assert.deepEqual(playlistIds(f.local.playlists), scenario.expected)
    assert.deepEqual(cloudPlaylistIds(f), scenario.expected)
    assert.equal(f.stores.get('webdav').playlistWrites[target], undefined)
    if (scenario.action === 'complete') assert.deepEqual(f.local.writes, [])
    f.dav.requests.length = 0
    f.local.writes.length = 0
    assert.equal((await f.restart().runWebDAV('sync')).success, true)
    assert(f.dav.requests.every(req => req.method !== 'PUT'))
    assert.deepEqual(f.local.writes, [])
  })
})

test('an edit during PUT and a failed local restore use a durable pending record and do not resurrect the deleted song', async t => {
  const f = await fixture(t)
  f.local.playlists = playlists()
  f.dav.seed({ playlists: playlists() })
  assert.equal((await f.run('sync')).success, true)
  f.local.playlists = playlists('A')
  f.dav.seed({ playlists: playlists('B') })
  f.dav.control.beforeRequest = req => {
    if (req.method === 'PUT' && req.url === f.dav.playlistFile) f.local.playlists = playlists()
  }
  let outcome = await f.run('sync')
  assert.equal(outcome.error, 'local_changed', JSON.stringify(outcome))
  assert.deepEqual(cloudPlaylistIds(f), ['B', 'A'])
  assert.deepEqual(playlistIds(f.local.playlists), [])
  f.dav.control.beforeRequest = null

  const { dbService } = global.lx.worker
  const restore = dbService.webdavRestore
  dbService.webdavRestore = async() => { throw Error('Injected transaction failure') }
  outcome = await f.restart().runWebDAV('sync')
  assert.equal(outcome.error, 'local_error', JSON.stringify(outcome))
  assert.deepEqual(cloudPlaylistIds(f), ['B'])
  assert.deepEqual(playlistIds(f.local.playlists), [])
  dbService.webdavRestore = restore
  const resumed = await f.restart().runWebDAV('sync')
  assert.equal(resumed.success, true, JSON.stringify(resumed))
  assert.deepEqual(playlistIds(f.local.playlists), ['B'])
  assert.deepEqual(cloudPlaylistIds(f), ['B'])
})

test('a transaction that committed before the main process acknowledged it retains later local deletions on restart', async t => {
  const f = await fixture(t)
  f.local.playlists = playlists()
  f.dav.seed({ playlists: playlists() })
  assert.equal((await f.run('sync')).success, true)
  f.local.playlists = playlists('A')
  f.dav.seed({ playlists: playlists('B') })
  const { dbService } = global.lx.worker
  const restore = dbService.webdavRestore
  dbService.webdavRestore = async(...args) => {
    await restore(...args)
    throw Error('Main process did not receive the restore completion')
  }
  const result = await f.run('sync')
  assert.equal(result.error, 'local_error', JSON.stringify(result))
  assert.deepEqual(playlistIds(f.local.playlists), ['B', 'A'])
  assert.deepEqual(cloudPlaylistIds(f), ['B', 'A'])
  dbService.webdavRestore = restore
  f.local.playlists = playlists('A')
  const resumed = await f.restart().runWebDAV('sync')
  assert.equal(resumed.success, true, JSON.stringify(resumed))
  assert.deepEqual(playlistIds(f.local.playlists), ['A'])
  assert.deepEqual(cloudPlaylistIds(f), ['A'])
})

test('fine playlist choices survive changing only the ordinary backup directory and keep both additions', async t => {
  const f = await fixture(t, ['playlists', 'settings'])
  const list = (name, id) => ({ ...playlists(), userList: [{ id: 'P', name, locationUpdateTime: null, list: [song(id)] }] })
  f.local.playlists = list('Original', '0')
  f.dav.seed({ playlists: f.local.playlists, settings: { 'player.volume': 0.15 } })
  assert.equal((await f.run('upload')).success, true)
  f.local.playlists = list('Local', 'A')
  f.dav.seed({ playlists: list('Cloud', 'B'), settings: { 'player.volume': 0.35 } })
  const preview = await f.run('inspect')
  assert.equal(preview.playlistConflicts.length, 1)
  assert.equal(preview.playlistConflicts[0].kind, 'name')
  f.settings['sync.webdav.directory'] = 'different-settings-dir'
  const result = await f.run('resolve', {
    selection: {}, expected: preview.conflictSnapshot, playlistChoices: { [preview.playlistConflicts[0].id]: 'local' },
  })
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(f.local.playlists.userList[0].list.map(track => track.meta.songId), ['B', 'A'])
  assert.equal(f.local.playlists.userList[0].name, 'Local')
})

test('two simulated clients use a fresh merge after a 412 instead of retrying stale uploads', async t => {
  const f = await fixture(t)
  f.local.playlists = playlists()
  f.dav.seed({ playlists: playlists() })
  assert.equal((await f.run('sync')).success, true)
  f.local.playlists = playlists('A')
  let competingWrite = true
  f.dav.control.beforeRequest = req => {
    if (req.method === 'PUT' && req.url === f.dav.playlistFile && competingWrite) {
      competingWrite = false
      f.dav.seed({ playlists: playlists('B') })
    }
  }
  f.dav.requests.length = 0
  assert.equal((await f.run('sync')).error, 'remote_changed')
  assert.deepEqual(cloudPlaylistIds(f), ['B'])
  assert.equal(f.dav.requests.filter(req => req.method === 'PUT').length, 1)
  assert.equal(f.dav.requests.filter(req => req.method === 'GET').length, 2)
  const resumed = await f.restart().runWebDAV('sync')
  assert.equal(resumed.success, true, JSON.stringify(resumed))
  assert.deepEqual(cloudPlaylistIds(f), ['B', 'A'])
  assert.deepEqual(playlistIds(f.local.playlists), ['B', 'A'])
})

test('a committed cloud-only restore whose main acknowledgement was lost does not bring back a later deletion', async t => {
  const f = await fixture(t)
  f.local.playlists = playlists('A')
  f.dav.seed({ playlists: playlists('A') })
  assert.equal((await f.run('sync')).success, true)
  f.dav.seed({ playlists: playlists('A', 'B') })
  const { dbService } = global.lx.worker
  const restore = dbService.webdavRestore
  dbService.webdavRestore = async(...args) => {
    await restore(...args)
    throw Error('Main process did not receive the restore completion')
  }
  assert.equal((await f.run('sync')).error, 'local_error')
  assert.deepEqual(playlistIds(f.local.playlists), ['A', 'B'])
  dbService.webdavRestore = restore
  f.local.playlists = playlists('A')
  const resumed = await f.restart().runWebDAV('sync')
  assert.equal(resumed.success, true, JSON.stringify(resumed))
  assert.deepEqual(playlistIds(f.local.playlists), ['A'])
  assert.deepEqual(cloudPlaylistIds(f), ['A'])
})

test('merging known playlist fields preserves extensions on existing cloud lists and tracks without a repeat upload', async t => {
  const f = await fixture(t)
  f.local.playlists.userList.push({ id: 'P', name: 'Shared', locationUpdateTime: null, list: [song('track')] })
  const initial = { ...playlists('1'), userList: [{ ...f.local.playlists.userList[0], mobileExtra: { color: 'purple' }, list: [{ ...song('track'), mobileExtra: 'favorite badge' }] }], tempList: [] }
  f.dav.seedMobile({ version: '2', lastModified: 1, data: initial })
  assert.equal((await f.run('sync')).success, true)
  f.local.playlists.defaultList.push(song('desktop'))
  f.dav.seedMobile({ version: '2', lastModified: 2, data: { ...initial, loveList: [song('mobile')] } })
  const result = await f.run('sync')
  assert.equal(result.success, true, JSON.stringify(result))
  const cloud = JSON.parse(f.dav.files.get(f.dav.playlistFile)).data
  assert.deepEqual(cloud.userList[0].mobileExtra, { color: 'purple' })
  assert.equal(cloud.userList[0].list[0].mobileExtra, 'favorite badge')
  f.dav.requests.length = 0
  assert.equal((await f.restart().runWebDAV('sync')).success, true)
  assert(f.dav.requests.every(req => req.method !== 'PUT'))
})

test('an uncertain recovery choice is still pending if its replacement PUT also fails without changing the cloud', async t => {
  const f = await fixture(t)
  f.local.playlists = playlists()
  f.dav.seed({ playlists: playlists() })
  assert.equal((await f.run('sync')).success, true)
  f.local.playlists = playlists('A')
  f.dav.seed({ playlists: playlists('B') })
  let writeReplyLost = false
  f.dav.control.beforeRequest = (req, res, body) => {
    if (req.method === 'GET' && writeReplyLost) {
      res.writeHead(503).end()
      return true
    }
    if (req.method !== 'PUT') return
    f.dav.files.set(req.url, body)
    writeReplyLost = true
    res.destroy()
    return true
  }
  assert.equal((await f.run('sync')).error, 'network')
  f.local.playlists = playlists('D')
  f.dav.seed({ playlists: playlists('B', 'A', 'C') })
  f.dav.control.beforeRequest = (req, res) => {
    if (req.method !== 'PUT') return
    res.writeHead(503).end()
    return true
  }
  let restarted = f.restart()
  const preview = await restarted.runWebDAV('inspect')
  assert.equal(preview.playlistConflicts[0].kind, 'recovery')
  assert.equal((await restarted.runWebDAV('resolve', {
    selection: {}, expected: preview.conflictSnapshot, playlistChoices: { [preview.playlistConflicts[0].id]: 'local' },
  })).error, 'http')
  f.dav.control.beforeRequest = null
  restarted = f.restart()
  assert.equal((await restarted.runWebDAV('sync')).error, 'conflict')
  assert.deepEqual(playlistIds(f.local.playlists), ['D'])
  assert.deepEqual(cloudPlaylistIds(f), ['B', 'A', 'C'])
})


test('a no-change playlist round performs no PUT, restore or repeated synchronization record writes', async t => {
  const f = await fixture(t)
  assert.equal((await f.run('sync')).success, true)
  f.storeWrites.length = 0
  f.local.writes.length = 0
  f.dav.requests.length = 0
  assert.equal((await f.run('sync')).success, true)
  assert.deepEqual(f.dav.requests.filter(req => req.path === f.dav.playlistFile).map(req => req.method), ['GET'])
  assert.deepEqual(f.local.writes, [])
  assert.deepEqual(f.storeWrites.filter(([store, key]) => store === 'webdav'), [])
})

test('shared GET retries temporary failure once and never retries authentication rejection', async t => {
  const f = await fixture(t)
  await f.run('sync')
  let attempts = 0
  f.dav.control.beforeRequest = (req, res) => {
    if (req.method === 'GET' && req.url === f.dav.playlistFile && ++attempts === 1) { res.writeHead(503).end(); return true }
  }
  assert.equal((await f.run('sync')).success, true)
  assert.equal(attempts, 2)
  f.dav.control.beforeRequest = (req, res) => {
    if (req.method === 'GET' && req.url === f.dav.playlistFile) { attempts++; res.writeHead(401).end(); return true }
  }
  attempts = 0
  assert.equal((await f.run('sync')).error, 'auth')
  assert.equal(attempts, 1)
})

test('a lost shared PUT acknowledgement confirms the cloud before retrying and records success exactly once', async t => {
  const f = await fixture(t)
  await f.run('sync')
  f.local.playlists = playlists('updated')
  f.dav.requests.length = 0
  f.dav.control.beforeRequest = (req, res, body) => {
    if (req.method !== 'PUT' || req.url !== f.dav.playlistFile) return
    f.dav.files.set(req.url, body)
    req.socket.destroy()
    return true
  }
  const result = await f.run('sync')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(result.uploaded, ['playlists'])
  assert.deepEqual(f.dav.requests.filter(req => req.path === f.dav.playlistFile).map(req => req.method), ['GET', 'PUT', 'GET'])
  assert.deepEqual(cloudPlaylistIds(f), ['updated'])
  assert.deepEqual(f.stores.get('webdav').playlistWrites, {})
})

test('a temporary shared PUT rejection reads the cloud then retries the same conditional write at most once', async t => {
  const f = await fixture(t)
  await f.run('sync')
  f.local.playlists = playlists('updated')
  let puts = 0
  f.dav.requests.length = 0
  f.dav.control.beforeRequest = (req, res) => {
    if (req.method === 'PUT' && req.url === f.dav.playlistFile && ++puts === 1) { res.writeHead(503).end(); return true }
  }
  assert.equal((await f.run('sync')).success, true)
  assert.deepEqual(f.dav.requests.filter(req => req.path === f.dav.playlistFile).map(req => req.method), ['GET', 'PUT', 'GET', 'PUT'])
  const writes = f.dav.requests.filter(req => req.method === 'PUT')
  assert.equal(writes[0].headers['if-match'], writes[1].headers['if-match'])
  assert.equal(writes[0].body, writes[1].body)
  assert.deepEqual(cloudPlaylistIds(f), ['updated'])
  f.local.playlists = playlists('another')
  puts = 0
  f.dav.control.beforeRequest = (req, res) => {
    if (req.method === 'PUT' && req.url === f.dav.playlistFile) { puts++; res.writeHead(503).end(); return true }
  }
  assert.equal((await f.run('sync')).success, false)
  assert.equal(puts, 2)
  assert.deepEqual(cloudPlaylistIds(f), ['updated'])
})

test('a local edit before uncertain PUT readback completes prevents retrying a stale body', async t => {
  const f = await fixture(t)
  await f.run('sync')
  f.local.playlists = playlists('updated')
  let puts = 0
  f.dav.control.beforeRequest = (req, res) => {
    if (req.method !== 'PUT' || req.url !== f.dav.playlistFile) return
    puts++
    f.local.playlists = playlists('changed-locally')
    res.writeHead(503).end()
    return true
  }
  assert.equal((await f.run('sync')).error, 'local_changed')
  assert.equal(puts, 1)
  assert.deepEqual(cloudPlaylistIds(f), ['1'])
  assert.deepEqual(playlistIds(f.local.playlists), ['changed-locally'])
})

test('a different cloud body after an ambiguous PUT preserves the prepared recovery record and does not resend', async t => {
  const f = await fixture(t)
  await f.run('sync')
  f.local.playlists = playlists('updated')
  let puts = 0
  f.dav.control.beforeRequest = (req, res) => {
    if (req.method !== 'PUT' || req.url !== f.dav.playlistFile) return
    puts++
    f.dav.seed({ playlists: playlists('other-device') })
    res.writeHead(503).end()
    return true
  }
  const result = await f.run('sync')
  assert.equal(result.success, false)
  assert.equal(puts, 1)
  assert.deepEqual(cloudPlaylistIds(f), ['other-device'])
  const pending = Object.values(f.stores.get('webdav').playlistWrites)
  assert.equal(pending.length, 1)
  assert.equal(pending[0].confirmed, false)
})


test('all file requests use the same 15-second inactivity / connection timeout and one retry', async t => {
  const f = await fixture(t)
  const createClient = f.load('src/main/modules/webdav/client.ts').createClient
  const shared = createClient(f.dav.config, 'user_apis.json')
  const ordinary = createClient(f.dav.config)
  const setTimeoutOriginal = global.setTimeout
  const socketTimeout = builtins['node:http'].ClientRequest.prototype.setTimeout
  const idleTimers = []
  builtins['node:http'].ClientRequest.prototype.setTimeout = function(ms, callback) {
    idleTimers.push(ms)
    return socketTimeout.call(this, ms === 15000 ? 40 : ms, callback)
  }
  const deadlines = []
  global.setTimeout = (callback, ms, ...rest) => {
    if (ms === 15000 || ms === 30000) {
      deadlines.push(ms)
      return setTimeoutOriginal(callback, 30, ...rest)
    }
    return setTimeoutOriginal(callback, ms, ...rest)
  }
  try {
    let attempts = 0
    f.dav.control.beforeRequest = req => {
      if (++attempts % 2 === 1) return true // Simulate a server that never responds.
    }
    assert.equal((await shared.read()).content, null)
    assert.equal(attempts, 2)
    assert.deepEqual(deadlines, [15000, 15000])
    assert.equal((await ordinary.read()).content, null)
    assert.equal(attempts, 4)
    assert.deepEqual(deadlines, [15000, 15000, 15000, 15000])
    assert.deepEqual(idleTimers, [15000, 15000, 15000, 15000])
  } finally {
    global.setTimeout = setTimeoutOriginal
    builtins['node:http'].ClientRequest.prototype.setTimeout = socketTimeout
  }
})


test('a late first PUT followed by retry 412 never discards the pending receipt or resurrects a local deletion', async t => {
  for (const readbackFails of [false, true]) await t.test(readbackFails ? 'post-retry readback would fail' : 'post-retry readback would succeed', async t => {
    const f = await fixture(t)
    f.local.playlists = playlists()
    f.dav.seed({ playlists: playlists() })
    assert.equal((await f.run('sync')).success, true)
    f.local.playlists = playlists('A')
    f.dav.seed({ playlists: playlists('B') })
    let puts = 0
    let firstBody
    f.dav.control.beforeRequest = (req, res, body) => {
      if (req.url !== f.dav.playlistFile) return
      if (req.method === 'GET' && puts === 2 && readbackFails) {
        res.writeHead(503).end()
        return true
      }
      if (req.method !== 'PUT') return
      if (++puts === 1) {
        firstBody = body
        req.socket.destroy()
        return true
      }
      // The first request takes effect after the readback reported the old version.
      f.dav.files.set(req.url, firstBody)
      f.local.playlists = playlists()
      res.writeHead(412).end()
      return true
    }
    f.dav.requests.length = 0
    const result = await f.run('sync')
    assert.equal(result.error, 'network', JSON.stringify(result))
    assert.deepEqual(f.dav.requests.filter(req => req.path === f.dav.playlistFile).map(req => req.method), ['GET', 'PUT', 'GET', 'PUT'])
    assert.equal(puts, 2, 'never issue a third PUT')
    assert.deepEqual(cloudPlaylistIds(f), ['B', 'A'])
    const [pending] = Object.values(f.stores.get('webdav').playlistWrites)
    assert.equal(pending?.confirmed, false)
    f.dav.control.beforeRequest = null
    assert.equal((await f.restart().runWebDAV('sync')).success, true)
    assert.deepEqual(playlistIds(f.local.playlists), ['B'])
    assert.deepEqual(cloudPlaylistIds(f), ['B'])
  })
})


test('uncertain PUT readback is exactly one GET even if that GET temporarily fails', async t => {
  const f = await fixture(t)
  await f.run('sync')
  f.local.playlists = playlists('updated')
  let put = false
  f.dav.requests.length = 0
  f.dav.control.beforeRequest = (req, res) => {
    if (req.url !== f.dav.playlistFile) return
    if (req.method === 'PUT') { put = true; req.socket.destroy(); return true }
    if (req.method === 'GET' && put) { res.writeHead(503).end(); return true }
  }
  assert.equal((await f.run('sync')).error, 'network')
  assert.deepEqual(f.dav.requests.filter(req => req.path === f.dav.playlistFile).map(req => req.method), ['GET', 'PUT', 'GET'])
  assert(Object.values(f.stores.get('webdav').playlistWrites).some(write => !write.confirmed))
})

test('ordinary backup PUT shares single readback and retry policy', async t => {
  const f = await fixture(t, ['dislike'])
  await f.run('sync')
  f.local.dislike = 'new content'
  f.dav.requests.length = 0
  f.dav.control.beforeRequest = (req, res, body) => {
    if (req.url !== f.dav.file || req.method !== 'PUT') return
    f.dav.files.set(req.url, body)
    req.socket.destroy()
    return true
  }
  const result = await f.run('sync')
  assert.equal(result.success, true)
  assert.deepEqual(result.uploaded, ['dislike'])
  assert.deepEqual(f.dav.requests.filter(req => req.path === f.dav.file).map(req => req.method), ['GET', 'PUT', 'GET'])
  assert.equal(JSON.parse(f.dav.files.get(f.dav.file)).data.dislike, 'new content')
})

test('ordinary backup retry revalidates captured local content', async t => {
  const f = await fixture(t, ['dislike'])
  await f.run('sync')
  f.local.dislike = 'new content'
  f.dav.requests.length = 0
  f.dav.control.beforeRequest = (req, res) => {
    if (req.url !== f.dav.file || req.method !== 'PUT') return
    f.local.dislike = 'newer content'
    res.writeHead(503).end()
    return true
  }
  assert.equal((await f.run('sync')).error, 'local_changed')
  assert.deepEqual(f.dav.requests.filter(req => req.path === f.dav.file).map(req => req.method), ['GET', 'PUT', 'GET'])
  assert.equal(JSON.parse(f.dav.files.get(f.dav.file)).data.dislike, 'Example')
})

test('playlist work counts: unchanged rounds skip extra song fingerprints; merged snapshots reuse their track hashes', async t => {
  const f = await fixture(t)
  f.local.playlists = playlists('base')
  f.dav.seed({ playlists: playlists('base') })
  assert.equal((await f.run('sync')).success, true)
  Object.assign(f.work, { songHashes: 0, wholePlaylistHashes: 0, revisionReads: 0 })
  f.storeWrites.length = 0
  assert.equal((await f.run('sync')).success, true)
  const unchanged = { ...f.work, recordWrites: f.storeWrites.filter(([store, key]) => store === 'webdav').length }
  t.diagnostic('unchanged=' + JSON.stringify(unchanged))

  f.local.playlists = playlists('base', 'A')
  f.dav.seed({ playlists: playlists('base', 'B') })
  Object.assign(f.work, { songHashes: 0, wholePlaylistHashes: 0, revisionReads: 0 })
  f.storeWrites.length = 0
  const result = await f.run('sync')
  assert.equal(result.success, true)
  assert.deepEqual(cloudPlaylistIds(f), ['base', 'B', 'A'])
  assert.deepEqual(playlistIds(f.local.playlists), ['base', 'B', 'A'])
  const merged = { ...f.work, recordWrites: f.storeWrites.filter(([store, key]) => store === 'webdav').length }
  t.diagnostic('merged=' + JSON.stringify(merged))
  assert.equal(unchanged.songHashes, 0)
  assert.equal(unchanged.wholePlaylistHashes, 1)
  assert.equal(unchanged.revisionReads, 0)
  assert.equal(unchanged.recordWrites, 0)
  assert(merged.songHashes <= 7, JSON.stringify(merged))
})


test('playlist work counts: confirmed unequal timestamps do not rehash the same 100 tracks', async t => {
  const f = await fixture(t)
  const tracks = Array.from({ length: 100 }, (_, i) => song(String(i)))
  const list = locationUpdateTime => ({ ...playlists(), userList: [{ id: 'P', name: 'Shared', locationUpdateTime, list: tracks }] })
  f.local.playlists = structuredClone(list(1))
  f.dav.seed({ playlists: list(2) })
  const cloudBefore = f.dav.files.get(f.dav.playlistFile)
  const counts = []
  for (const [i, run] of [f.run, f.run, f.restart().runWebDAV].entries()) {
    Object.assign(f.work, { songHashes: 0, wholePlaylistHashes: 0, revisionReads: 0 })
    f.storeWrites.length = 0
    const result = await run('sync')
    assert.equal(result.success, true)
    assert.deepEqual(result.uploaded, [])
    assert.deepEqual(result.downloaded, [])
    assert.equal(f.dav.files.get(f.dav.playlistFile), cloudBefore)
    assert.equal(f.local.playlists.userList[0].locationUpdateTime, 1)
    counts.push(f.work.songHashes)
    if (i > 0) {
      assert.equal(f.work.revisionReads, 0)
      assert.deepEqual(f.storeWrites.filter(([store, key]) => store === 'webdav'), [])
    }
  }
  t.diagnostic('song hashes across first, repeated, restarted sync=' + JSON.stringify(counts))
  assert.deepEqual(counts, [200, 0, 0])

  // An upgraded baseline with no playlist snapshot still needs a logical comparison.
  delete f.stores.get('webdav').playlistBases
  f.work.songHashes = 0
  assert.equal((await f.restart().runWebDAV('sync')).success, true)
  assert.equal(f.work.songHashes, 200)

  // A timestamp mismatch is not a reason to ignore actual edits or their ordering.
  f.local.playlists.userList[0].list.reverse()
  const updated = JSON.parse(cloudBefore)
  updated.data.userList[0].name = 'Renamed on mobile'
  f.dav.seedMobile(updated)
  f.work.songHashes = 0
  assert.equal((await f.run('sync')).success, true)
  assert(f.work.songHashes > 0)
  assert.equal(f.local.playlists.userList[0].name, 'Renamed on mobile')
  assert.deepEqual(f.local.playlists.userList[0].list.map(item => item.id), tracks.map(item => item.id).reverse())
  assert.deepEqual(JSON.parse(f.dav.files.get(f.dav.playlistFile)).data.userList, JSON.parse(JSON.stringify(f.local.playlists.userList)))
})


test('mixed ordinary upload checks settings after the awaited combined worker revision before retrying', async t => {
  const f = await fixture(t, ['settings', 'dislike'])
  f.settings['player.volume'] = 0.2
  assert.equal((await f.run('sync')).success, true)
  f.settings['player.volume'] = 0.5
  f.local.dislike = 'new content'
  const { dbService } = global.lx.worker
  const revision = dbService.webdavRevision
  let firstPut = false
  let mixedRevision = false
  dbService.webdavRevision = async selected => {
    const value = await revision(selected)
    if (firstPut && selected.includes('dislike')) {
      f.settings['player.volume'] = 0.8
      mixedRevision = selected.includes('settings')
    }
    return value
  }
  f.dav.requests.length = 0
  f.dav.control.beforeRequest = (req, res) => {
    if (req.url !== f.dav.file || req.method !== 'PUT') return
    if (firstPut) return
    firstPut = true
    res.writeHead(503).end()
    return true
  }
  assert.equal((await f.run('sync')).error, 'local_changed')
  assert(mixedRevision, 'settings and dislike should be guarded by one worker revision request')
  assert.deepEqual(f.dav.requests.filter(req => req.path === f.dav.file).map(req => req.method), ['GET', 'PUT', 'GET'])
  const cloud = JSON.parse(f.dav.files.get(f.dav.file)).data
  assert.equal(cloud.settings['player.volume'], 0.2)
  assert.equal(cloud.dislike, 'Example')
  assert.equal(f.settings['player.volume'], 0.8)
  assert.equal(f.local.dislike, 'new content')
})


test('uncertain ordinary PUT holds old same-file downloads without blocking independent playlist restore', async t => {
  for (const readbackFails of [false, true]) await t.test(readbackFails ? 'readback fails' : 'readback sees changed cloud', async t => {
    const f = await fixture(t, ['playlists', 'settings', 'dislike'])
    f.settings['player.volume'] = 0.2
    f.local.dislike = 'base'
    assert.equal((await f.run('sync')).success, true)
    f.settings['player.volume'] = 0.5
    const prior = JSON.parse(f.dav.files.get(f.dav.file)).data
    f.dav.seed({ ...prior, dislike: 'prior-cloud', playlists: playlists('remote') })
    let put = false
    f.dav.requests.length = 0
    f.dav.control.beforeRequest = (req, res) => {
      if (req.url !== f.dav.file) return
      if (req.method === 'PUT') {
        put = true
        f.dav.seed({ ...prior, dislike: 'current-cloud' })
        req.socket.destroy()
        return true
      }
      if (req.method === 'GET' && put && readbackFails) { res.writeHead(503).end(); return true }
    }
    const result = await f.run('sync')
    assert.equal(result.error, readbackFails ? 'network' : 'remote_changed')
    assert.deepEqual(result.downloaded, ['playlists'])
    assert.deepEqual(f.dav.requests.filter(req => req.path === f.dav.file).map(req => req.method), ['GET', 'PUT', 'GET'])
    assert.deepEqual(playlistIds(f.local.playlists), ['remote'])
    assert.equal(f.local.dislike, 'base')
    f.dav.control.beforeRequest = null
    assert.equal((await f.run('sync')).success, true)
    assert.equal(f.local.dislike, 'current-cloud')
    assert.equal(JSON.parse(f.dav.files.get(f.dav.file)).data.settings['player.volume'], 0.5)
  })
})


test('actual Store: unchanged 10000-song sync writes only small separate status, not the playlist baseline', async t => {
  const f = await fixture(t, ['playlists'], { disk: true })
  f.local.playlists = playlists()
  f.local.playlists.defaultList = Array.from({ length: 10000 }, (_, i) => song('large-' + i))
  assert.equal((await f.run('sync')).success, true)
  const first = [...f.diskWrites]
  f.diskWrites.length = 0
  f.dav.requests.length = 0
  assert.equal((await f.run('sync')).success, true)
  t.diagnostic('initial disk writes=' + JSON.stringify(first.map(({ name, bytes }) => [name, bytes])))
  t.diagnostic('unchanged disk writes=' + JSON.stringify(f.diskWrites))
  assert.deepEqual(f.diskWrites.map(x => x.name), ['webdav-status.json'])
  assert(f.diskWrites[0].bytes < 512, JSON.stringify(f.diskWrites))
  assert.equal(first.filter(x => x.name === 'webdav.json').length, 5)
  assert.deepEqual(f.dav.requests.map(x => x.method), ['GET'])
})

test('legacy lastResult survives failed test and migrates once without rewriting baseline on later status updates', async t => {
  const f = await fixture(t)
  const old = { success: true, operation: 'sync', time: 123, lastSuccess: 123, uploaded: [], downloaded: [] }
  f.stores.set('webdav', { lastResult: old })
  const { getWebDAVLastResult } = f.load('src/main/modules/webdav/index.ts')
  assert.equal((await getWebDAVLastResult()).lastSuccess, 123)
  f.settings['sync.webdav.password'] = 'wrong'
  const result = await f.run('test')
  assert.equal(result.success, false)
  assert.equal(result.lastSuccess, 123)
  assert.equal(f.stores.get('webdav-status').lastResult.lastSuccess, 123)
  assert(!Object.hasOwn(f.stores.get('webdav'), 'lastResult'))
  f.storeWrites.length = 0
  await f.run('test')
  assert.deepEqual(f.storeWrites, [['webdav-status', 'lastResult']])
  assert.equal((await getWebDAVLastResult()).lastSuccess, 123)
})

test('settings-only sync does not read existing playlist bases or pending playlist writes', async t => {
  const f = await fixture(t, ['playlists', 'settings'])
  assert.equal((await f.run('sync')).success, true)
  f.settings['sync.webdav.playlists'] = false
  f.storeReads.length = 0
  f.dav.requests.length = 0
  assert.equal((await f.run('sync')).success, true)
  assert(!f.storeReads.some(([store, key]) => store === 'webdav' && ['playlistBases', 'playlistWrites'].includes(key)), JSON.stringify(f.storeReads))
  assert(!f.dav.requests.some(req => req.path === f.dav.playlistFile))
})

test('playlist remote digest follows fresh reads and successful uploads separately from the ordinary backup cache', async t => {
  const f = await fixture(t, ['playlists', 'settings'])
  assert.equal((await f.run('sync')).success, true)
  f.work.wholePlaylistHashes = 0
  assert.equal((await f.run('sync')).success, true)
  assert.equal(f.work.wholePlaylistHashes, 1)
  f.local.playlists.defaultList.push(song('new-local'))
  assert.equal((await f.run('sync')).success, true)
  f.work.wholePlaylistHashes = 0
  assert.equal((await f.run('sync')).success, true)
  assert.equal(f.work.wholePlaylistHashes, 1)
  f.dav.seedMobile({ version: '2', lastModified: Date.now(), data: { ...playlists('new-cloud'), tempList: [] } })
  const changed = await f.run('sync')
  assert.equal(changed.success, true)
  assert.deepEqual(changed.downloaded, ['playlists'])
  assert.equal(f.local.playlists.defaultList[0].id, 'wy_new-cloud')
})

test('metadata-only conflict defers display work until inspection and shows a metadata hint', async t => {
  const f = await fixture(t)
  assert.equal((await f.run('upload')).success, true)
  delete f.stores.get('webdav').playlistBases
  f.local.playlists.defaultList[0].meta.albumName = 'Local Album'
  const duplicate = structuredClone(f.local.playlists)
  duplicate.defaultList[0].meta.albumName = 'Remote Album'
  f.dav.seed({ playlists: duplicate })
  const detected = await f.run('sync')
  assert.equal(detected.error, 'conflict')
  assert.equal(detected.diff, undefined)
  const preview = await f.run('inspect')
  assert.equal(preview.diff.total, 1)
  assert.equal(preview.diff.changes[0].detailKind, 'metadata')
  assert.equal(preview.diff.changes[0].after, '歌曲信息存在差异')
})

test('test connection uses only the supplied draft and leaves the saved connection unchanged on success or failure', async t => {
  const f = await fixture(t, ['playlists', 'settings'])
  const saved = structuredClone(f.settings)
  const disk = structuredClone(f.stores.get('config_v2'))
  const draft = { ...f.dav.config, directory: 'draft-primary', playlistsDirectory: 'draft-mobile' }
  assert.equal((await f.run('test', undefined, false, draft)).success, true)
  assert(f.dav.directories.has('/dav/draft-primary/'))
  assert(f.dav.directories.has('/dav/draft-mobile/'))
  assert.equal(f.dav.files.size, 0)
  assert.deepEqual(f.settings, saved)
  assert.deepEqual(f.stores.get('config_v2'), disk)
  const wrong = { ...draft, password: 'wrong-fixture-only' }
  const result = await f.run('test', undefined, false, wrong)
  assert.equal(result.error, 'auth')
  assert.deepEqual(f.settings, saved)
  assert.deepEqual(f.stores.get('config_v2'), disk)
  assert(!JSON.stringify(result).includes(wrong.password))
  assert.equal(f.local.reads, 0)
  assert.deepEqual(f.local.writes, [])
})

test('test connection normalizes the two directories and probes a shared location only once', async t => {
  const f = await fixture(t, ['playlists', 'settings'])
  const draft = { ...f.dav.config, directory: '/same//folder/', playlistsDirectory: 'same/folder' }
  assert.equal((await f.run('test', undefined, false, draft)).success, true)
  assert.equal(f.dav.requests.filter(req => req.method === 'PUT').length, 1)
  assert.equal(f.dav.requests.filter(req => req.method === 'DELETE').length, 1)
  assert.equal(f.dav.files.size, 0)
  assert(f.dav.directories.has('/dav/same/folder/'))
})

test('playlist canonical data can sync and test without creating a client for invalid unselected ordinary directory', async t => {
  const f = await fixture(t, ['playlists'])
  f.settings['sync.webdav.directory'] = 'bad/../ordinary'
  f.dav.seedMobile({ version: '2', lastModified: 1, data: { ...f.local.playlists, tempList: [] } })
  assert.equal((await f.run('sync')).success, true)
  assert.deepEqual(f.dav.requests.map(({ method, path }) => [method, path]), [['GET', f.dav.playlistFile]])
  f.local.playlists.loveList.push(song('2'))
  const result = await f.run('sync')
  assert.deepEqual(result.uploaded, ['playlists'])
  assert.equal(result.success, true)
  assert(f.dav.requests.every(({ path }) => !path.includes('ordinary')))
  assert.equal((await f.run('test')).success, true)
  assert.equal(f.dav.requests.filter(req => req.method === 'DELETE').length, 1)
})

test('ordinary-only sync ignores invalid unselected mobile directory', async t => {
  const f = await fixture(t, ['settings'])
  f.settings['sync.webdav.playlistsDirectory'] = 'mobile/../bad'
  assert.equal((await f.run('sync')).success, true)
  assert.equal(JSON.parse(f.dav.files.get(f.dav.file)).data.settings['player.volume'], f.settings['player.volume'])
  assert(f.dav.requests.every(({ path }) => !path.includes('playlists.json')))
  assert.equal((await f.run('test')).success, true)
  assert.equal(f.dav.requests.filter(req => req.method === 'DELETE').length, 1)
})

test('invalid selected ordinary target is a section failure while valid canonical playlist changes still upload', async t => {
  const f = await fixture(t, ['playlists', 'settings'])
  assert.equal((await f.run('sync')).success, true)
  const previousOrdinary = f.dav.files.get(f.dav.file)
  f.settings['sync.webdav.directory'] = 'bad/../ordinary'
  f.local.playlists.loveList.push(song('added'))
  const result = await f.run('sync')
  assert.equal(result.success, false)
  assert.deepEqual(result.failures, [{ sections: ['settings'], error: 'invalid_config' }])
  assert.deepEqual(result.uploaded, ['playlists'])
  assert.deepEqual(JSON.parse(f.dav.files.get(f.dav.playlistFile)).data.loveList.map(item => item.id), ['wy_added'])
  assert.equal(f.dav.files.get(f.dav.file), previousOrdinary)
})

test('invalid selected mobile target is a section failure while valid ordinary changes still upload', async t => {
  const f = await fixture(t, ['playlists', 'settings'])
  assert.equal((await f.run('sync')).success, true)
  const previousPlaylist = f.dav.files.get(f.dav.playlistFile)
  f.settings['sync.webdav.playlistsDirectory'] = 'bad/../mobile'
  f.settings['player.volume'] = 0.4
  const result = await f.run('sync')
  assert.equal(result.success, false)
  assert.deepEqual(result.failures, [{ sections: ['playlists'], error: 'invalid_config' }])
  assert.deepEqual(result.uploaded, ['settings'])
  assert.equal(JSON.parse(f.dav.files.get(f.dav.file)).data.settings['player.volume'], 0.4)
  assert.equal(f.dav.files.get(f.dav.playlistFile), previousPlaylist)
})

test('first playlist migration requiring invalid ordinary target stops instead of treating old data as absent', async t => {
  const f = await fixture(t, ['playlists'])
  f.settings['sync.webdav.directory'] = 'bad/../ordinary'
  f.dav.seedLegacy({ playlists: playlists('legacy') })
  const result = await f.run('sync')
  assert.equal(result.success, false)
  assert.deepEqual(result.failures, [{ sections: ['playlists'], error: 'invalid_config' }])
  assert.equal(f.dav.files.has(f.dav.playlistFile), false)
  assert.equal(f.dav.requests.filter(req => req.method === 'PUT').length, 0)
  assert.deepEqual(f.local.playlists.defaultList.map(item => item.id), ['wy_1'])
  assert.equal((await f.run('upload')).error, 'invalid_config')
  assert.equal(f.dav.files.has(f.dav.playlistFile), false)
})

test('ignore setting preserves raw cloud value for sync, overwrite cloud, overwrite local and resolve, across 304 and restart', async t => {
  const f = await fixture(t, ['settings'])
  const m = f.load('src/main/modules/webdav/index.ts')
  const { portableSettings } = f.load('src/main/modules/webdav/data.ts')
  f.settings['common.fontSize'] = 15
  f.settings['player.volume'] = 0.3
  f.dav.seed({ settings: { ...portableSettings(f.settings), 'common.fontSize': 18, 'player.volume': 0.6, 'future.setting': 'legacy-cloud-value' } })
  const first = await f.run('inspect')
  assert(first.settingConflicts.some(row => row.key === 'player.volume'))
  const requests = f.dav.requests.length
  const ignored = await m.updateWebDAVIgnoredSetting('player.volume', true)
  assert.deepEqual(ignored.keys, ['player.volume'])
  assert.equal(f.dav.requests.length, requests)
  assert.deepEqual(ignored.rows.map(row => row.key), ['common.fontSize'])
  const stale = await f.run('resolve', { selection: { settings: 'remote' }, expected: first.conflictSnapshot })
  assert.equal(stale.error, 'remote_changed')
  assert.equal(f.settings['player.volume'], 0.3)
  assert((await f.run('upload')).success)
  const readCloud = () => JSON.parse(f.dav.files.get(f.dav.file)).data.settings
  assert.equal(readCloud()['player.volume'], 0.6)
  assert.equal(readCloud()['future.setting'], 'legacy-cloud-value')
  f.settings['player.volume'] = 0.4
  f.stores.set('config_v2', { setting: structuredClone(f.settings) })
  assert((await f.run('sync')).success)
  const next = await f.run('sync')
  assert.deepEqual(next.uploaded, [])
  assert.deepEqual(next.downloaded, [])
  assert.equal(readCloud()['future.setting'], 'legacy-cloud-value')
  f.dav.seed({ settings: { ...readCloud(), 'common.fontSize': 19, 'player.volume': 0.8 } })
  assert((await f.run('download')).success)
  assert.equal(f.settings['common.fontSize'], 19)
  assert.equal(f.settings['player.volume'], 0.4)
  const restart = f.restart()
  assert.deepEqual(restart.getWebDAVIgnoredSettings(), ['player.volume'])
  assert((await restart.runWebDAV('sync')).success)
  await restart.updateWebDAVIgnoredSetting('player.volume', false)
  const unignored = await restart.runWebDAV('sync')
  assert.equal(unignored.error, 'conflict')
  assert.equal(f.settings['player.volume'], 0.4)
  assert.equal(readCloud()['player.volume'], 0.8)
})

test('ignore theme is one key and all ignored skips cloud creation; toggling back invalidates old scope', async t => {
  const f = await fixture(t, ['settings'])
  const m = f.load('src/main/modules/webdav/index.ts')
  const data = f.load('src/main/modules/webdav/data.ts')
  assert((await f.run('upload')).success)
  const remote = JSON.parse(f.dav.files.get(f.dav.file)).data.settings
  await m.updateWebDAVIgnoredSetting('theme.darkId', true)
  assert.deepEqual(m.getWebDAVIgnoredSettings(), ['theme.id'])
  assert.deepEqual(data.filterIgnoredSettings({'theme.id':'a','theme.lightId':'b','theme.darkId':'c','tray.themeId':'x'}, ['theme.id']), {'tray.themeId':'x'})
  await m.updateWebDAVIgnoredSetting('theme.id', false)
  f.settings['common.fontSize'] = 22
  const result = await f.run('sync')
  assert.equal(result.error, 'conflict')
  assert.deepEqual(JSON.parse(f.dav.files.get(f.dav.file)).data.settings, remote)
  for (const key of Object.keys(data.portableSettings(f.settings))) await m.updateWebDAVIgnoredSetting(key, true)
  f.dav.files.delete(f.dav.file)
  const count = f.dav.requests.length
  assert((await f.run('upload')).success)
  assert.equal(f.dav.requests.length, count)
  assert(!f.dav.files.has(f.dav.file))
})

test('settings scope change on another target cannot resurrect previous direction; 412 respects ignored raw cloud values', async t => {
  const f = await fixture(t, ['settings'])
  const m = f.load('src/main/modules/webdav/index.ts')
  assert((await f.run('upload')).success)
  f.settings['sync.webdav.directory'] = 'elsewhere'
  assert((await f.run('upload')).success)
  await m.updateWebDAVIgnoredSetting('player.volume', true)
  await m.updateWebDAVIgnoredSetting('player.volume', false)
  f.settings['sync.webdav.directory'] = 'lx-music'
  f.settings['common.fontSize'] = 22
  assert.equal((await f.run('sync')).error, 'conflict')
  await m.updateWebDAVIgnoredSetting('player.volume', true)
  const readCloud = () => JSON.parse(f.dav.files.get(f.dav.file)).data.settings
  f.dav.control.beforeRequest = req => {
    if (req.method !== 'PUT') return
    f.dav.control.beforeRequest = null
    f.dav.seed({ settings: { ...readCloud(), 'player.volume': 0.1 } })
  }
  assert.equal((await f.run('upload')).error, 'remote_changed')
  assert.equal(readCloud()['player.volume'], 0.1)
  assert((await f.run('upload')).success)
  assert.equal(readCloud()['common.fontSize'], 22)
  assert.equal(readCloud()['player.volume'], 0.1)
})

test('setting conflict exposes all differences with stable keys and theme bundle before UI limit', async t => {
  const f = await fixture(t, ['settings'])
  f.settings['common.fontSize'] = 19
  const m = f.load('src/main/modules/webdav/index.ts')
  const { portableSettings } = f.load('src/main/modules/webdav/data.ts')
  const local = portableSettings(f.settings)
  const changed = Object.fromEntries(Object.entries(local).filter(([key, value]) => typeof value === 'boolean' || typeof value === 'number').slice(0, 35).map(([key, value]) => [key, typeof value === 'boolean' ? !value : value + 1]))
  f.dav.seed({ settings: { ...local, ...changed, 'theme.id': 'custom', 'theme.lightId': 'custom', 'theme.darkId': 'custom' } })
  const result = await f.run('inspect')
  assert(result.settingConflicts.length > 25)
  assert.equal(result.settingConflicts.filter(row => row.key === 'theme.id').length, 1)
  const key = result.settingConflicts[25].key
  const ignored = await m.updateWebDAVIgnoredSetting(key, true)
  assert(ignored.keys.includes(key))
  assert(!ignored.rows.some(row => row.key === key))
  assert(ignored.settings)
  const resolved = await f.run('resolve', { selection: { settings: 'local' }, expected: { ...result.conflictSnapshot, items: { settings: ignored.settings } } })
  assert(resolved.success)
  assert.deepEqual(JSON.parse(f.dav.files.get(f.dav.file)).data.settings[key], changed[key])
})

test('changing ignore scope does not turn a previously synced missing cloud document into an automatic overwrite', async t => {
  const f = await fixture(t, ['settings'])
  const m = f.load('src/main/modules/webdav/index.ts')
  assert((await f.run('upload')).success)
  await m.updateWebDAVIgnoredSetting('player.volume', true)
  f.dav.files.delete(f.dav.file)
  assert.equal((await f.run('sync')).error, 'conflict')
  assert(!f.dav.files.has(f.dav.file))
})

test('unresolved settings never stamp an old baseline with a new ignore scope even when inspect temporarily clears the conflict', async t => {
  const f = await fixture(t, ['settings'])
  const m = f.load('src/main/modules/webdav/index.ts')
  assert((await f.run('upload')).success)
  await m.updateWebDAVIgnoredSetting('player.volume', true)
  await m.updateWebDAVIgnoredSetting('player.volume', false)
  f.settings['common.fontSize'] = 20
  assert.equal((await f.run('sync')).error, 'conflict')
  const remote = JSON.parse(f.dav.files.get(f.dav.file)).data.settings
  f.dav.seed({ settings: { ...remote, 'common.fontSize': 20 } })
  assert.equal((await f.run('inspect')).conflictSnapshot.items.settings, undefined)
  f.settings['common.fontSize'] = remote['common.fontSize']
  const result = await f.run('sync')
  assert.equal(result.error, 'conflict')
  assert.equal(f.settings['common.fontSize'], remote['common.fontSize'])
  assert.equal(JSON.parse(f.dav.files.get(f.dav.file)).data.settings['common.fontSize'], 20)
})

test('first sync with a saved nonempty ignore list fences default download and creates only participating settings when cloud is absent', async t => {
  const f = await fixture(t, ['settings'])
  const m = f.load('src/main/modules/webdav/index.ts')
  const { portableSettings } = f.load('src/main/modules/webdav/data.ts')
  const original = portableSettings(f.settings)
  await m.updateWebDAVIgnoredSetting('player.volume', true)
  assert.deepEqual(m.getWebDAVIgnoredSettings(), ['player.volume'])
  const stored = f.stores.get('webdav')
  assert.match(stored.ignoredSettings.scope, /^[a-f0-9]{64}$/)
  assert.equal(stored.baseline, undefined)
  f.dav.seed({ settings: { ...original, 'common.fontSize': 20, 'player.volume': 0.3 } })
  const result = await f.run('sync')
  assert.equal(result.error, 'conflict')
  assert.deepEqual(result.uploaded, [])
  assert.deepEqual(result.downloaded, [])
  assert.equal(f.settings['common.fontSize'], original['common.fontSize'])
  assert.equal(f.settings['player.volume'], original['player.volume'])
  assert.equal(JSON.parse(f.dav.files.get(f.dav.file)).data.settings['player.volume'], 0.3)
  f.settings['sync.webdav.directory'] = 'new-target'
  const created = await f.run('sync')
  assert(created.success)
  assert.deepEqual(created.uploaded, ['settings'])
  const remote = JSON.parse(f.dav.files.get('/dav/new-target/lx-music-sync.json')).data.settings
  assert.equal(remote['common.fontSize'], original['common.fontSize'])
  assert.equal(Object.hasOwn(remote, 'player.volume'), false)
})

test('desktop playlist file and mobile file remain independent even in the same directory', async t => {
  const f = await fixture(t)
  f.settings['sync.webdav.playlistsDirectory'] = f.settings['sync.webdav.directory']
  const mobile = '/dav/lx-music/playlists.json'
  const desktop = '/dav/lx-music/lxm_playlists.json'
  assert.equal((await f.run('sync')).success, true)
  const originalMobile = f.dav.files.get(mobile)
  assert.ok(originalMobile)
  assert.equal(f.dav.files.has(desktop), false)
  f.settings['sync.webdav.playlistsWithMobile'] = false
  f.local.playlists = playlists('desktop-only')
  assert.equal((await f.run('sync')).success, true)
  assert.equal(f.dav.files.get(mobile), originalMobile)
  assert.equal(JSON.parse(f.dav.files.get(desktop)).data.defaultList[0].id, 'wy_desktop-only')
  const originalDesktop = f.dav.files.get(desktop)
  f.settings['sync.webdav.playlistsWithMobile'] = true
  f.local.playlists = playlists('mobile-update')
  assert.equal((await f.run('sync')).success, true)
  assert.equal(f.dav.files.get(desktop), originalDesktop)
  assert.equal(JSON.parse(f.dav.files.get(mobile)).data.defaultList[0].id, 'wy_mobile-update')
})

test('switching to an independent playlist target does not revive the old mixed backup', async t => {
  const f = await fixture(t)
  f.dav.seedLegacy({ playlists: playlists('old') })
  f.dav.seedMobile({version:'2',lastModified:Date.now(),data:{...f.local.playlists,tempList:[]}})
  assert.equal((await f.run('sync')).success, true)
  f.settings['sync.webdav.playlistsWithMobile'] = false
  f.local.playlists = playlists('new')
  const result = await f.run('sync')
  assert.equal(result.success, true)
  assert.equal(JSON.parse(f.dav.files.get('/dav/lx-music/lxm_playlists.json')).data.defaultList[0].id,'wy_new')
  assert.equal(JSON.parse(f.dav.files.get(f.dav.file)).data.playlists.defaultList[0].id,'wy_old')
})

test('shared source and Cookie routes execute without database work, independently across a failure', async t => {
  const calls = []
  const f = await fixture(t, [], {adapters:{
    './mobileSources': {syncMobileSources: async ({client,operation}) => {
      calls.push(['sources',operation,client.identity])
      await client.read()
      throw Error('fixture source failure')
    }},
    './mobileCookies': {getCookieConflicts:()=>[], syncCookieFile: async ({client,mode}) => {
      calls.push(['cookies',mode,client.identity])
      await client.read()
      return {uploaded:false,downloaded:false,failed:false,conflicts:[]}
    }},
  }})
  f.settings['sync.webdav.userApis'] = true
  f.settings['sync.webdav.cookies'] = true
  f.settings['sync.webdav.userApisWithMobile'] = true
  f.settings['sync.webdav.playlistsDirectory'] = f.settings['sync.webdav.directory']
  const result = await f.run('sync')
  assert.equal(result.success,false)
  assert.deepEqual(result.failures[0].sections,['userApis'])
  assert.deepEqual(calls.map(row=>row.slice(0,2)),[['sources','sync'],['cookies','sync']])
  assert.deepEqual(f.dav.requests.map(req=>req.path),['/dav/lx-music/user_apis.json','/dav/lx-music/lxm_cookies.json'])
  assert.equal(f.local.reads,0)
  f.settings['sync.webdav.userApis'] = false
  f.settings['sync.webdav.cookies'] = false
  assert.equal((await f.run('sync')).error,'empty_selection')
  assert.equal(f.dav.requests.length,2)
})

test('manual Cookie direction skip is reported with exact platforms even when another platform uploads', async t => {
  const f=await fixture(t, [], {adapters:{
    './mobileCookies': {getCookieConflicts:()=>[], syncCookieFile:async({mode})=>{
      assert.equal(mode,'upload')
      return {uploaded:true,downloaded:false,failed:false,conflicts:[],skipped:['wy']}
    }},
  }})
  f.settings['sync.webdav.cookies']=true
  const result=await f.run('upload')
  assert.equal(result.success,false)
  assert.deepEqual(result.uploaded,['cookies'])
  assert.deepEqual(result.downloaded,[])
  assert.equal(result.error,'cookie_direction')
  assert.deepEqual(result.cookieSkipped,['wy'])
  assert.deepEqual(result.failures,[{sections:['cookies'],error:'cookie_direction'}])
})


test('upstream transport: a continuously active transfer can exceed the inactivity timeout; one hard deadline applies', async t => {
  const f = await fixture(t)
  const client = f.load('src/main/modules/webdav/client.ts').createClient(f.dav.config)
  const original = global.setTimeout
  const origSocket = builtins['node:http'].ClientRequest.prototype.setTimeout
  const deadlines = []
  global.setTimeout = (callback, ms, ...args) => {
    if (ms === 600000) { deadlines.push(ms); return original(callback, 400, ...args) }
    return original(callback, ms, ...args)
  }
  builtins['node:http'].ClientRequest.prototype.setTimeout = function(ms, cb) {
    return origSocket.call(this, ms === 15000 ? 80 : ms, cb)
  }
  try {
    f.dav.control.beforeRequest = (req, res) => {
      if (req.method !== 'GET') return
      res.writeHead(200, { ETag: '"fixture"' })
      let count = 0
      res.write('a')
      const timer = setInterval(() => {
        if (++count === 10) { clearInterval(timer); res.end('z') }
        else res.write('b')
      }, 15)
      res.on('close', () => clearInterval(timer))
      return true
    }
    assert.equal((await client.read()).content, 'a' + 'b'.repeat(9) + 'z')
    assert.deepEqual(deadlines, [600000])
    assert.equal(f.dav.requests.filter(req => req.method === 'GET').length, 1)
  } finally {
    global.setTimeout = original
    builtins['node:http'].ClientRequest.prototype.setTimeout = origSocket
  }
})

test('retired lists.json alias is never requested during connection tests or synchronization', async t => {
  const f = await fixture(t)
  const alias = '/dav/LX_Music/lists.json'
  const wrapped = JSON.stringify({ version: '3', lastModified: 1, data: { lists: playlists('retired'), playHistory: [{ id: 'old-history' }] } })
  f.dav.directories.add('/dav/LX_Music/')
  f.dav.files.set(alias, wrapped)
  assert.equal((await f.run('test')).success, true)
  assert.equal(f.dav.requests.filter(({ method, path }) => method === 'GET' && path === f.dav.playlistFile).length, 1)
  assert(!f.dav.requests.some(({ path }) => path === alias))
  f.dav.requests.length = 0
  assert.equal((await f.run('sync')).success, true)
  assert.deepEqual(playlistIds(f.local.playlists), ['1'])
  assert.deepEqual(f.dav.requests.filter(({method})=>method==='GET').map(({path})=>path), [f.dav.playlistFile, f.dav.file])
  assert.equal(f.dav.files.get(alias), wrapped)
  assert.equal(JSON.parse(f.dav.files.get(f.dav.playlistFile)).data.defaultList[0].id, 'wy_1')
  f.dav.requests.length = 0
  assert.equal((await f.run('sync')).success, true)
  assert.deepEqual(f.dav.requests.map(({method,path})=>[method,path]), [['GET', f.dav.playlistFile]])
  assert(f.dav.requests[0].headers['if-none-match'], '304 validation remains enabled')
  f.dav.files.delete(f.dav.playlistFile)
  f.dav.requests.length = 0
  assert.equal((await f.run('sync')).error, 'conflict')
  assert.deepEqual(f.dav.requests.map(({ method, path }) => [method, path]), [['GET', f.dav.playlistFile]])
  assert.deepEqual(playlistIds(f.local.playlists), ['1'])
  assert.equal(f.dav.files.get(alias), wrapped)
})

test('unversioned direct mobile playlist keeps top-level metadata and optional tempList defaults', async t => {
  const f = await fixture(t)
  const metadata = { playHistory: [{ id: 'history' }], playStats: { total: 42 }, downloadTasks: [{ id: 'task' }] }
  const data = playlists('1')
  data.defaultList[0].origin = 'mobile'
  data.defaultList[0].interval = undefined
  f.dav.seedMobile({ lastModified: 1, data, ...metadata })
  assert.equal((await f.run('upload')).success, true)
  const file = JSON.parse(f.dav.files.get(f.dav.playlistFile))
  assert.equal(file.version, '2')
  assert.deepEqual(file.data.tempList, [])
  assert.equal(file.data.defaultList[0].origin, 'mobile')
  for (const key of Object.keys(metadata)) assert.deepEqual(file[key], metadata[key])
})

test('upstream protection: removal from a remote without usable common snapshot requires confirmation; modern deletion remains automatic', async t => {
  const f = await fixture(t)
  assert.equal((await f.run('sync')).success, true)
  delete f.stores.get('webdav').playlistBases
  f.dav.seed({ playlists: playlists() })
  const guarded = await f.restart().runWebDAV('sync')
  assert.equal(guarded.error, 'conflict')
  assert.deepEqual(playlistIds(f.local.playlists), ['1'])
  const preview = await f.restart().runWebDAV('inspect')
  const resolved = await f.restart().runWebDAV('resolve', { expected: preview.conflictSnapshot, selection: { playlists: 'local' } })
  assert.equal(resolved.success, true, JSON.stringify(resolved))
  f.dav.seed({ playlists: playlists() })
  const deleted = await f.restart().runWebDAV('sync')
  assert.equal(deleted.success, true, JSON.stringify(deleted))
  assert.deepEqual(playlistIds(f.local.playlists), [])
})

test('upstream validation: testing selected malformed canonical file cannot save a sync baseline or restore content', async t => {
  const f = await fixture(t)
  f.dav.directories.add('/dav/LX_Music/')
  f.dav.files.set(f.dav.playlistFile, '{malformed')
  const result = await f.run('test')
  assert.equal(result.error, 'invalid_data')
  assert.equal(f.dav.files.get(f.dav.playlistFile), '{malformed')
  assert.equal(f.dav.files.size, 1)
  assert.deepEqual(f.local.writes, [])
  assert.equal(f.stores.get('webdav').baseline, undefined)
})

test('upstream backup rotation: preserves the previous two overwritten local snapshots', async t => {
  const f = await fixture(t)
  const before = playlistIds(f.local.playlists)
  for (let i = 2; i <= 4; i++) {
    f.dav.seed({ playlists: playlists(String(i)) })
    const result = await f.run('download')
    assert.equal(result.success, true, JSON.stringify(result))
  }
  assert.deepEqual(playlistIds(f.stores.get('webdav-local-backup').data.playlists), ['3'])
  assert.deepEqual(playlistIds(f.stores.get('webdav-local-backup-1').data.playlists), ['2'])
  assert.deepEqual(playlistIds(f.stores.get('webdav-local-backup-2').data.playlists), before)
})

test('malformed download item does not affect unrelated synchronization or overwrite the raw cloud data', async t => {
  const f = await fixture(t, ['downloadHistory', 'downloadTasks', 'dislike'])
  assert.equal((await f.run('upload')).success, true)
  const before = structuredClone(f.local.downloads)
  const baseline = structuredClone(f.stores.get('webdav').baseline.data)
  const saved = JSON.parse(f.dav.files.get(f.dav.file)).data
  const invalid = [{ invalid: true }]
  saved.downloadTasks = invalid
  saved.downloadHistory = [task('other', true)]
  f.local.dislike = 'Changed only locally'
  f.dav.seed(saved)
  const partial = await f.run('sync')
  assert.equal(partial.success, false)
  assert.deepEqual(partial.uploaded, ['dislike'])
  assert.deepEqual(f.local.downloads, before)
  assert.deepEqual(JSON.parse(f.dav.files.get(f.dav.file)).data.downloadTasks, invalid)
  assert.deepEqual(f.stores.get('webdav').baseline.data.downloadHistory, baseline.downloadHistory)
  const retry = await f.run('sync')
  assert.deepEqual(retry.uploaded, [])
  assert.deepEqual(retry.downloaded, [])
})

test('pending ordinary conflict is returned without a last result', async t => {
  const f = await fixture(t, ['dislike'])
  f.dav.seed({ dislike: 'different cloud' })
  const conflict = await f.run('sync')
  assert.equal(conflict.error, 'conflict')
  delete f.stores.get('webdav-status').lastResult
  delete f.stores.get('webdav').lastResult
  const result = await f.restart().getWebDAVLastResult()
  assert.equal(result.time, 0)
  assert.deepEqual(Object.keys(result.conflictSnapshot.items), ['dislike'])
})
