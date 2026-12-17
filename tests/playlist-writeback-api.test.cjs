const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { test } = require('node:test')
const createLoader = require('./helpers/load-typescript.cjs')
const md5 = text => createHash('md5').update(text).digest('hex')
const response = body => ({ statusCode: 200, body })
const cookies = {
  wy: 'MUSIC_U=test-session; __csrf=test-csrf',
  tx: 'uin=7; qqmusic_key=test-session',
  kg: 'KuGoo=KugooID=7&t=test-session; kg_mid=test-device',
  mg: 'mg_auth_uid=7; mg_auth_pacmtoken=test-session',
}

function fixture(respond, cookieOverrides = {}, getMusicInfos = async() => []) {
  const appSetting = Object.fromEntries(Object.entries({ ...cookies, ...cookieOverrides }).map(([source, cookie]) => ['cookie.' + source, cookie]))
  const imports = { '@renderer/store/setting': { appSetting } }
  const load = createLoader(imports)
  const manager = load('src/renderer/utils/cookieManager.ts')
  const requests = []
  const qqEvents = []
  const qqLoginVersion = { value: 0 }
  Object.assign(imports, {
    '@renderer/store/loginStatus': { qqLoginVersion },
    '@renderer/utils/cookieManager': manager,
    '../cookieManager': manager,
    '@renderer/utils': { deduplicationList: items => items, toNewMusicInfo: item => item },
    '@renderer/utils/musicSdk': { tx: { songList: {
      getListDetailUrl: id => 'https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?disstid=' + id,
      filterListDetail: items => items.map(item => ({ id: item.mid, source: 'tx', meta: { songId: item.mid } })),
    } } },
    '@renderer/utils/musicSdk/tx/musicInfo': { getMusicInfos },
    '@renderer/utils/musicSdk/wy/utils/crypto': { eapi: (url, params) => ({ url, params }) },
    '@renderer/utils/musicSdk/mg/musicInfo': { filterMusicInfoListV5: items => items },
    '@renderer/utils/musicSdk/utils': { toMD5: md5 },
    '../ipc': { updateSetting: async settings => { Object.assign(appSetting, settings) } },
    './cookieManager': manager,
    '@renderer/utils/request': {
      httpFetch(url, options) {
        requests.push({ url, options })
        qqEvents.push('http')
        return { promise: Promise.resolve().then(() => respond(url, options)) }
      },
    },
  })
  const authReports = []
  let qqVersion = 0
  let contextAvailable = true
  let recover
  let afterQQContext
  const qqIPC = {
    getQQLoginContext: async() => {
      if (!contextAvailable) throw new Error('IPC unavailable')
      qqEvents.push('ipc')
      const snapshot = {
        version: qqVersion,
        cookieTag: createHash('sha256').update(appSetting['cookie.tx'] ?? '').digest('hex'),
        state: 'valid',
        pending: false,
      }
      if (afterQQContext) await afterQQContext()
      return snapshot
    },
    reportQQAuthFailure: async context => {
      authReports.push(context)
      return recover?.(context) ?? null
    },
  }
  Object.assign(imports, { './ipc': qqIPC, '../ipc': { ...imports['../ipc'], ...qqIPC } })
  const { openRemotePlaylist } = load('src/renderer/utils/playlistWriteback/api.ts')
  const { getRemoteSongs } = load('src/renderer/utils/cookiePlaylistApi.ts')
  return {
    requests, appSetting, authReports, qqEvents,
    onQQRecovery: handler => { recover = handler },
    afterQQContext: handler => { afterQQContext = handler },
    getQQLoginContext: qqIPC.getQQLoginContext,
    replaceQQSession: (notifyRenderer = true) => {
      qqVersion++
      if (notifyRenderer) qqLoginVersion.value = qqVersion
    },
    disableQQContext: () => { contextAvailable = false },
    open: (source, mode) => openRemotePlaylist({ source, remoteId: '123', snapshot: { name: 'My list', tracks: [] } }, mode),
    importQQ: () => getRemoteSongs('tx', appSetting['cookie.tx'], { id: '123' }),
  }
}

const wyRead = (options, overrides = {}) => {
  if (options.form.url.endsWith('/account/get')) return response({ code: 200, account: { id: 7 } })
  return response({ code: 200, playlist: { name: 'My list', creator: { userId: 7 }, specialType: 0, trackCount: 2, trackIds: [{ id: 11 }, { id: 12 }], ...overrides } })
}
const isWyRead = url => url.endsWith('/account/get') || url.endsWith('/playlist/detail')

test('NetEase client cookies can enable writeback when the web and Linux APIs report no account', async() => {
  const { open, requests } = fixture((url, options) => {
    if (url.endsWith('/api/linux/forward')) return response({ code: 200, account: null, profile: null })
    if (url.includes('/weapi/')) return response({ code: 301 })
    assert.equal(new URL(url).origin, 'https://interfacepc.music.163.com')
    assert.equal(options.form.params.header.MUSIC_U, 'test-session')
    return wyRead(options)
  })
  const session = await open('wy')
  assert.equal(session.ownerId, '7')
  assert.equal((await session.read()).tracks.length, 2)
  assert(requests.every(({ url }) => url.endsWith('/account/get') || url.endsWith('/playlist/detail')))
})

test('NetEase writes use playlist IDs, encrypted payloads and full track identifiers', async() => {
  const { open, requests } = fixture((url, options) => isWyRead(url) ? wyRead(options) : response({ code: 200 }))
  const session = await open('wy')
  await session.read()
  await session.add([{ key: '13' }])
  await session.remove([{ key: '11' }])
  await session.rename('Renamed')
  await session.order(['12', '13'])
  const writes = requests.filter(({ url }) => !isWyRead(url))
  assert.deepEqual(writes.map(({ options }) => options.form.params.op), ['add', 'del', undefined, 'update'])
  assert.equal(writes[0].options.form.params.pid, '123')
  assert.deepEqual(JSON.parse(writes[0].options.form.params.trackIds), ['13'])
  assert.equal(writes[2].options.form.params.name, 'Renamed')
  for (const { url, options } of requests) {
    assert.equal(new URL(url).origin, 'https://interfacepc.music.163.com')
    assert.equal(new URL(url).pathname, options.form.url.replace('/api/', '/eapi/'))
    assert.equal(options.form.params.header.MUSIC_U, 'test-session')
    assert.equal(options.form.params.header.__csrf, 'test-csrf')
    assert(options.headers.Cookie.includes('MUSIC_U=test-session'))
  }
  assert.deepEqual(session.capabilities, { rename: true, order: true })
})

for (const source of ['wy', 'mg']) {
  test(`${source} immediate writeback reads one owned snapshot before writing and verifies once afterwards`, async t => {
    const calls = []
    let remote = ['11']
    const f = fixture((url, options) => {
      if (source === 'wy') {
        if (url.endsWith('/account/get')) return wyRead(options)
        if (url.endsWith('/playlist/detail')) {
          calls.push('detail')
          return wyRead(options, { trackCount: remote.length, trackIds: remote.map(id => ({ id })) })
        }
        assert.equal(options.form.params.op, 'add')
      } else {
        if (url.includes('/home-page/')) {
          calls.push('directory')
          return response({ code: '000000', data: { myCreatedMusicLists: { createdMusicLists: [{ musicListId: '123', title: 'My list' }] } } })
        }
        if (url.includes('/playlist/song/')) {
          calls.push('detail')
          return response({ code: '000000', data: { totalCount: remote.length, songList: remote.map(id => ({ songId: id, contentId: id })) } })
        }
        assert(url.includes('/add-music-list-song/'))
      }
      calls.push('add')
      remote.push('12')
      return response({ code: source === 'wy' ? 200 : '000000' })
    })
    let local = { source, remoteId: '123', snapshot: { name: 'My list', tracks: [{ key: '11', contentId: '11' }] } }
    let saved = null
    let status
    const { createWritebackEngine } = createLoader()('src/renderer/utils/playlistWriteback/engine.ts')
    const engine = createWritebackEngine({
      load: async() => saved,
      save: async state => { saved = state },
      local: async() => local,
      status: (_id, value) => { status = value },
      open: list => f.open(list.source),
    })
    t.after(() => engine.dispose())
    await engine.setEnabled('list', true)
    assert.deepEqual(saved.lists.list.capabilities, { rename: true, order: source === 'wy' })
    assert.deepEqual(calls, source === 'wy' ? ['detail'] : ['directory', 'detail'])
    calls.length = 0
    local = { ...local, snapshot: { ...local.snapshot, tracks: [...local.snapshot.tracks, { key: '12', contentId: '12' }] } }
    await engine.run('list')
    assert.equal(status.state, 'success')
    assert.deepEqual(calls, source === 'wy' ? ['detail', 'add', 'detail'] : ['directory', 'detail', 'add', 'directory', 'detail'])
    assert.deepEqual(saved.lists.list.remote.tracks.map(track => track.key), ['11', '12'])
  })
}

test('ownership, special playlists and incomplete snapshots fail before writes', async() => {
  for (const [overrides, code] of [
    [{ creator: { userId: 8 } }, 'owner'],
    [{ specialType: 5 }, 'unsupported'],
    [{ trackCount: 3 }, 'incomplete'],
  ]) {
    const { open, requests } = fixture((_url, options) => wyRead(options, overrides))
    const session = await open('wy')
    await assert.rejects(session.read(), error => error.code === code)
    await assert.rejects(session.rename('Not written'), error => error.code === 'incomplete')
    assert(requests.every(({ url }) => isWyRead(url)))
  }
})

test('all identifiers are validated before the first batch; expired sessions stop subsequent batches', async() => {
  let writes = 0
  const { open, requests, appSetting } = fixture((url, options) => {
    if (isWyRead(url)) return wyRead(options)
    writes++
    appSetting['cookie.wy'] = 'MUSIC_U=another-account'
    return response({ code: 200 })
  })
  const session = await open('wy')
  await session.read()
  const tracks = Array.from({ length: 105 }, (_, index) => ({ key: String(index + 1) }))
  await assert.rejects(session.add([...tracks, { key: 'invalid' }]), error => error.code === 'identity')
  assert.equal(writes, 0)
  await assert.rejects(session.add(tracks), error => error.code === 'login')
  assert.equal(writes, 1)
  assert.equal(JSON.parse(requests.at(-1).options.form.params.trackIds).length, 100)
})

test('NetEase server-side login expiry stops writes and does not become an empty account', async() => {
  for (const body of [{ code: 301 }, { code: 200, account: null, profile: null }]) {
    const { open, requests } = fixture(() => response(body))
    await assert.rejects(open('wy'), error => error.code === 'login')
    assert.equal(requests.length, 1)
  }
  const { open, requests } = fixture((url, options) => isWyRead(url) ? wyRead(options) : response({ code: 301 }))
  const session = await open('wy')
  await session.read()
  await assert.rejects(session.add(Array.from({ length: 105 }, (_, index) => ({ key: String(index + 1) }))), error => error.code === 'login')
  assert.equal(requests.filter(({ url }) => !isWyRead(url)).length, 1)
})

test('changing the NetEase cookie during account verification prevents any subsequent request', async() => {
  const { open, appSetting, requests } = fixture((_url, options) => {
    appSetting['cookie.wy'] = 'MUSIC_U=another-account'
    return wyRead(options)
  })
  await assert.rejects(open('wy'), error => error.code === 'login')
  assert.equal(requests.length, 1)
})

test('QQ resolves the playlist directory and uses numeric song IDs rather than mids for writes', async() => {
  const { open, requests } = fixture((url, options) => {
    if (url.includes('fcg_user_created_diss')) return response({ code: 0, data: { disslist: [{ tid: 123, diss_name: 'My list' }] } })
    const { req } = JSON.parse(options.body)
    return response({ code: 0, req: { code: 0, data: req.method === 'CgiGetDiss'
      ? { dirinfo: { dirid: 9, title: 'My list' }, songlist: [{ id: 11, mid: 'mid11', type: 0 }], total_song_num: 1, hasmore: 0 }
      : { retCode: 0 } } })
  })
  const session = await open('tx')
  await session.read()
  await session.add([{ key: 'mid12', songId: '12', songType: 1 }])
  await session.remove((await session.read()).tracks)
  const writes = requests.filter(({ options }) => options.body && JSON.parse(options.body).req.module === 'music.musicasset.PlaylistDetailWrite')
  assert.deepEqual(writes.map(({ options }) => JSON.parse(options.body).req), [
    { module: 'music.musicasset.PlaylistDetailWrite', method: 'AddSonglist', param: { dirId: 9, tid: 123, bFmtUtf8: true, v_songInfo: [{ songId: 12, songType: 1 }] } },
    { module: 'music.musicasset.PlaylistDetailWrite', method: 'DelSonglist', param: { dirId: 9, tid: 123, bFmtUtf8: true, v_songInfo: [{ songId: 11, songType: 0 }] } },
  ])
  await assert.rejects(session.rename('Name'), error => error.code === 'unsupported')
})

test('QQ write denial reports authentication without replay; a replaced session cannot dispatch a write', async() => {
  const f = fixture((url, options) => {
    if (url.includes('fcg_user_created_diss')) return response({ code: 0, data: { disslist: [{ tid: 123, diss_name: 'My list' }] } })
    const { req } = JSON.parse(options.body)
    if (req.method === 'CgiGetDiss') return response({ code: 0, req: { code: 0, data: { dirinfo: { dirid: 9, title: 'My list' }, songlist: [], total_song_num: 0 } } })
    return response({ code: 0, req: { code: 1000 } })
  })
  const session = await f.open('tx')
  await session.read()
  const track = { key: 'mid12', songId: '12', songType: 1 }
  await assert.rejects(() => session.add([track]), error => error.code === 'login')
  assert.equal(f.authReports.length, 1)
  const sends = () => f.requests.filter(record => record.options.body && JSON.parse(record.options.body).req.method === 'AddSonglist').length
  assert.equal(sends(), 1)
  f.replaceQQSession()
  await assert.rejects(() => session.add([track]), error => error.code === 'login')
  assert.equal(sends(), 1)
  f.disableQQContext()
  await assert.rejects(() => f.open('tx'), /IPC unavailable/)
  assert.equal(sends(), 1)
})

test('Kugou signs writes, adds hashes and deletes playlist-scoped file IDs', async() => {
  const hash = 'a'.repeat(32)
  const { open, requests } = fixture((url, options) => {
    const parsed = new URL(url)
    const signature = parsed.searchParams.get('signature')
    parsed.searchParams.delete('signature')
    const params = [...parsed.searchParams].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join('')
    assert.equal(signature, md5('OIlwieks28dk2k092lksi2UIkp' + params + options.body + 'OIlwieks28dk2k092lksi2UIkp'))
    assert.equal(options.headers['x-router'], 'cloudlist.service.kugou.com')
    const data = parsed.pathname.endsWith('/get_all_list') ? { list_count: 1, info: [{ listid: 123, name: 'My list', type: 0, is_def: 0 }] }
      : parsed.pathname.endsWith('/get_list_all_file') ? { count: 1, info: [{ hash, fileid: 91, name: 'Track' }] } : {}
    return response({ status: 1, error_code: 0, data })
  })
  const session = await open('kg')
  const remote = await session.read()
  await session.add([{ key: hash, hash, name: 'Singer - Track', songId: '999999' }])
  await session.remove(remote.tracks)
  const add = requests.find(({ url }) => url.includes('/v6/add_song'))
  assert.equal(JSON.parse(add.options.body).data[0].mixsongid, 0)
  assert.equal(JSON.parse(add.options.body).data[0].hash, hash)
  assert.equal(new URL(add.url).searchParams.get('last_area'), 'gztx')
  const remove = requests.find(({ url }) => url.includes('/delete_songs'))
  assert.deepEqual(JSON.parse(remove.options.body).data, [{ fileid: 91 }])
})

test('Migu preserves long content IDs, resolves older imports and persists token rotation', async() => {
  let calls = 0
  const contentId = '600919000001716438'
  const { open, requests, appSetting } = fixture((url, options) => {
    if (++calls > 1) assert.equal(options.headers.Cookie, 'pacmtoken=rotated-session')
    if (url.includes('/home-page/')) return { ...response({ code: '000000', data: { myCreatedMusicLists: { createdMusicLists: [{ musicListId: '123', title: 'My list' }] } } }), headers: { 'set-cookie': ['pacmtoken=rotated-session; Path=/; HttpOnly'] } }
    if (url.includes('/playlist/song/')) return response({ code: '000000', data: { totalCount: 1, songList: [{ songId: '11', copyrightId: 'copy11', contentId }] } })
    if (url.includes('/resourceinfo.do')) return response({ code: '000000', resource: [{ songId: '12', copyrightId: 'copy12', contentId: '600919000001716439' }] })
    return response({ code: '000000' })
  })
  const session = await open('mg')
  const remote = await session.read()
  await session.add([{ key: '12', copyrightId: 'copy12' }])
  await session.remove(remote.tracks)
  await session.rename('Renamed')
  const writes = requests.filter(({ options }) => options.method === 'post').map(({ options }) => JSON.parse(options.body))
  assert.deepEqual(writes, [
    { id: '123', contentIds: ['600919000001716439'] },
    { id: '123', channel: '23', songflag: '2', contentId },
    { id: '123', title: 'Renamed', channel: '23', songflag: '0' },
  ])
  assert(appSetting['cookie.mg'].includes('mg_auth_pacmtoken=rotated-session'))
})

test('Migu refuses rounded numeric content IDs and unknown copyright matches before posting', async() => {
  const { open, requests } = fixture(url => {
    if (url.includes('/home-page/')) return response({ code: '000000', data: { myCreatedMusicLists: { createdMusicLists: [{ musicListId: '123', title: 'My list' }] } } })
    if (url.includes('/playlist/song/')) return response({ code: '000000', data: { totalCount: 0, songList: [] } })
    return response({ code: '000000', resource: [{ songId: 'other-song', copyrightId: 'copy', contentId: '600919000001716438' }] })
  })
  const session = await open('mg')
  await session.read()
  await assert.rejects(session.add([{ key: '11', contentId: Number('600919000001716438') }]), error => error.code === 'identity')
  await assert.rejects(session.add([{ key: '11', copyrightId: 'copy' }]), error => error.code === 'identity')
  assert(requests.every(({ options }) => options.method !== 'post'))
})

test('Migu import refresh still rotates the token before the separate import reader runs', async t => {
  const calls = []
  let rotate = false
  const f = fixture((url, options) => {
    if (url.includes('/home-page/')) {
      calls.push('directory')
      const reply = response({ code: '000000', data: { myCreatedMusicLists: { createdMusicLists: [{ musicListId: '123', title: 'My list' }] } } })
      if (rotate) return { ...reply, headers: { 'set-cookie': ['pacmtoken=new-for-import; Path=/'] } }
      return reply
    }
    assert(url.includes('/playlist/song/'))
    if (rotate) assert.equal(options.headers.Cookie, 'pacmtoken=new-for-import')
    calls.push('detail')
    return response({ code: '000000', data: { totalCount: 0, songList: [] } })
  })
  const local = { source: 'mg', remoteId: '123', snapshot: { name: 'My list', tracks: [] } }
  const { createWritebackEngine } = createLoader()('src/renderer/utils/playlistWriteback/engine.ts')
  const engine = createWritebackEngine({
    load: async() => null,
    save: async() => {},
    local: async() => local,
    status: () => {},
    lockLocal: async(_id, task) => task(),
    open: (list, mode) => f.open(list.source, mode),
  })
  t.after(() => engine.dispose())
  await engine.setEnabled('list', true)
  calls.length = 0
  rotate = true
  await engine.refresh('list', async() => {
    assert(f.appSetting['cookie.mg'].includes('pacmtoken=new-for-import'))
    calls.push('import')
  }, async() => { calls.push('apply') })
  assert.deepEqual(calls, ['directory', 'import', 'directory', 'detail', 'apply'])
})

test('Migu cannot rename or change songs before validating playlist ownership', async() => {
  const { open, requests } = fixture(url => {
    assert(url.includes('/home-page/'))
    return response({ code: '000000', data: { myCreatedMusicLists: { createdMusicLists: [] } } })
  })
  const session = await open('mg')
  await assert.rejects(session.add([{ key: '11', contentId: '11' }]), error => error.code === 'incomplete')
  assert.equal(requests.length, 0)
  await assert.rejects(session.read(), error => error.code === 'owner')
  await assert.rejects(session.rename('Not written'), error => error.code === 'incomplete')
  assert.equal(requests.length, 1)
})

test('missing credentials cannot start requests', async() => {
  const { open, requests } = fixture(() => { throw Error('must not request') }, { wy: '', tx: '', kg: '', mg: '' })
  for (const source of Object.keys(cookies)) await assert.rejects(open(source), error => error.code === 'login')
  assert.equal(requests.length, 0)
})

const qqWritebackResponse = data => response({ code: 0, req: { code: 0, data } })
const qqOwnList = () => response({ code: 0, data: { disslist: [{ tid: 123, diss_name: 'My list' }] } })
const qqTrack = { key: 'mid12', songId: '12', songType: 1 }
const qqDetail = songs => qqWritebackResponse({
  dirinfo: { dirid: 9, title: 'My list' }, songlist: songs, total_song_num: songs.length,
})
const musicKey = 'test-renewed'

test('QQ truncated import and writeback use the same authenticated first detail request', async() => {
  const songs = [{ id: 11, mid: 'mid11' }, { id: 12, mid: 'mid12' }]
  for (const [cookie, loginType] of [[cookies.tx, 2], ['wxuin=7; qqmusic_key=W_X_test-session', 1]]) {
    const f = fixture(url => {
      if (url.includes('fcg_user_created_diss')) return qqOwnList()
      if (url.includes('fcg_ucc_getcdinfo_byids_cp')) return response({ code: 0, cdlist: [{ songnum: 2, songlist: songs.slice(0, 1) }] })
      return qqDetail(songs)
    }, { tx: cookie })
    assert.deepEqual((await f.importQQ()).map(song => song.meta.songId), ['mid11', 'mid12'])
    assert.deepEqual((await (await f.open('tx')).read()).tracks.map(track => track.key), ['mid11', 'mid12'])
    const [importPage, writebackPage] = f.requests.filter(({ options }) => options.body)
    assert.deepEqual(importPage, writebackPage)
    assert.equal(importPage.url, 'https://u.y.qq.com/cgi-bin/musicu.fcg')
    assert.equal(JSON.parse(importPage.options.body).comm.tmeLoginType, loginType)
    assert.equal(importPage.options.timeout, 15000)
    assert.equal(importPage.options.follow_max, 0)
    assert.equal(importPage.options.sensitive, true)
  }
})

test('QQ detail transport retains authentication classification and caller-specific invalid response errors', async() => {
  for (const [failure, auth] of [
    [{ statusCode: 401 }, true],
    [response({ code: 1000 }), true],
    [response({ code: 0, req: { code: 1000 } }), true],
    [response({ code: 0, req: { code: 0 } }), false],
  ]) {
    const f = fixture(url => {
      if (url.includes('fcg_user_created_diss')) return qqOwnList()
      if (url.includes('fcg_ucc_getcdinfo_byids_cp')) return response({ code: 0, cdlist: [{ songnum: 1, songlist: [] }] })
      return failure
    })
    await assert.rejects(f.importQQ(), auth ? /未通过登录校验/ : /tx: failed to load playlist songs/)
    const session = await f.open('tx')
    await assert.rejects(session.read(), error => error.code === (auth ? 'login' : 'failed'))
    assert.equal(f.authReports.length, auth ? 2 : 0)
    assert.equal(f.requests.filter(({ options }) => options.body).length, 2)
  }
})

test('only QQ My Likes writes sign the existing plaintext body and use musics.fcg', async() => {
  const { zzcSign } = createLoader()('src/renderer/utils/musicSdk/tx/utils/crypto.js')
  const originalUrl = 'https://u.y.qq.com/cgi-bin/musicu.fcg'
  for (const dirId of [201, 9]) {
    const f = fixture((url, options) => {
      if (url.includes('fcg_user_created_diss')) return qqOwnList()
      if (JSON.parse(options.body).req.method === 'CgiGetDiss') {
        return qqWritebackResponse({
          dirinfo: { dirid: dirId, title: 'My list' },
          songlist: [{ id: 12, mid: 'mid12', type: 0 }],
          total_song_num: 1,
        })
      }
      return qqWritebackResponse({ retCode: 0 })
    })
    const session = await f.open('tx')
    const { tracks } = await session.read()
    await session.add(tracks)
    await session.remove(tracks)
    const [read, ...writes] = f.requests.filter(({ options }) => options.body)
    assert.equal(read.url, originalUrl)
    assert.deepEqual(writes.map(({ options }) => JSON.parse(options.body).req.method), ['AddSonglist', 'DelSonglist'])
    for (const { url, options } of writes) {
      const { req } = JSON.parse(options.body)
      assert.deepEqual(req.param, { dirId, tid: 123, bFmtUtf8: true, v_songInfo: [{ songId: 12, songType: 0 }] })
      assert.equal(url, dirId === 201 ? 'https://u.y.qq.com/cgi-bin/musics.fcg?sign=' + await zzcSign(options.body) : originalUrl)
      assert.equal(options.sensitive, true)
    }
  }
})

for (const action of ['add', 'remove']) {
  test(`QQ ${action} completes after same-account renewal during the write, without replay`, async t => {
    const original = { id: 12, mid: 'mid12', type: 1 }
    let remote = action === 'add' ? [] : [original]
    let local = { source: 'tx', remoteId: '123', snapshot: { name: 'My list', tracks: action === 'add' ? [] : [qqTrack] } }
    let saved = null
    let outcome
    const calls = []
    const f = fixture((url, options) => {
      if (url.includes('fcg_user_created_diss')) return qqOwnList()
      const { comm, req } = JSON.parse(options.body)
      calls.push({ method: req.method, key: comm.authst, cookie: options.headers.Cookie })
      if (req.method === 'CgiGetDiss') return qqDetail(remote)
      assert.equal(req.method, action === 'add' ? 'AddSonglist' : 'DelSonglist')
      remote = action === 'add' ? [original] : []
      f.appSetting['cookie.tx'] = `uin=7; qqmusic_key=${musicKey}`
      return qqWritebackResponse({ retCode: 0 })
    })
    const { createWritebackEngine } = createLoader()('src/renderer/utils/playlistWriteback/engine.ts')
    const engine = createWritebackEngine({
      load: async() => saved,
      save: async state => { saved = state },
      local: async() => local,
      status: (_id, status) => { outcome = status },
      open: async list => f.open(list.source),
    })
    t.after(() => engine.dispose())
    await engine.setEnabled('list', true)
    local = { ...local, snapshot: { ...local.snapshot, tracks: action === 'add' ? [qqTrack] : [] } }
    calls.length = 0
    await engine.run('list')
    assert.deepEqual(calls.map(call => call.method), ['CgiGetDiss', action === 'add' ? 'AddSonglist' : 'DelSonglist', 'CgiGetDiss'])
    const writes = calls.filter(call => call.method !== 'CgiGetDiss')
    assert.equal(writes.length, 1)
    assert.equal(writes[0].key, 'test-session')
    assert.equal(calls.at(-1).method, 'CgiGetDiss')
    assert.equal(calls.at(-1).key, musicKey)
    assert(calls.at(-1).cookie.includes(`qqmusic_key=${musicKey}`))
    assert.equal(outcome.state, 'success')
    assert.equal(saved.lists.list.inFlight, undefined)
    assert.equal(saved.lists.list.remote.tracks.length, remote.length)
  })
}

for (const action of ['add', 'remove']) {
  test(`QQ ${action} verifies a confirmed write after delayed credential recovery`, async t => {
    const track = { id: 12, mid: 'mid12', type: 1 }
    const startingTracks = action === 'add' ? [] : [qqTrack]
    let local = { source: 'tx', remoteId: '123', snapshot: { name: 'My list', tracks: startingTracks } }
    let remote = action === 'add' ? [] : [track]
    let saved = null
    let outcome
    let written = false
    const calls = []
    const f = fixture((url, options) => {
      if (url.includes('fcg_user_created_diss')) return qqOwnList()
      const { comm, req } = JSON.parse(options.body)
      calls.push([req.method, comm.authst])
      if (req.method === 'CgiGetDiss') {
        if (written && comm.authst === 'test-session') return response({ code: 0, req: { code: 1000 } })
        return qqDetail(remote)
      }
      assert.equal(req.method, action === 'add' ? 'AddSonglist' : 'DelSonglist')
      remote = action === 'add' ? [track] : []
      written = true
      return qqWritebackResponse({ retCode: 0 })
    })
    let startRecovery, finishRecovery
    const recoveryStarted = new Promise(resolve => { startRecovery = resolve })
    const recoveryFinished = new Promise(resolve => { finishRecovery = resolve })
    f.onQQRecovery(async() => {
      startRecovery()
      await recoveryFinished
      f.appSetting['cookie.tx'] = `uin=7; qqmusic_key=${musicKey}`
      return f.getQQLoginContext()
    })
    const { createWritebackEngine } = createLoader()('src/renderer/utils/playlistWriteback/engine.ts')
    const engine = createWritebackEngine({
      load: async() => saved,
      save: async state => { saved = state },
      local: async() => local,
      status: (_id, status) => { outcome = status },
      open: async list => f.open(list.source),
    })
    t.after(() => engine.dispose())
    await engine.setEnabled('list', true)
    local = { ...local, snapshot: { ...local.snapshot, tracks: action === 'add' ? [qqTrack] : [] } }
    const job = engine.run('list')
    await recoveryStarted
    // Let the remaining request/IPC microtasks run while the recovery still owns the old key.
    await new Promise(resolve => setImmediate(resolve))
    const stateWhileRenewing = outcome.state
    finishRecovery()
    await job

    assert.equal(outcome.state, 'success')
    assert.equal(stateWhileRenewing, 'syncing')
    assert.equal(f.authReports.length, 1)
    assert.deepEqual(calls.slice(-3), [
      [action === 'add' ? 'AddSonglist' : 'DelSonglist', 'test-session'],
      ['CgiGetDiss', 'test-session'],
      ['CgiGetDiss', musicKey],
    ])
    assert.equal(calls.filter(([method]) => method !== 'CgiGetDiss').length, 1)
    assert.equal(saved.lists.list.inFlight, undefined)
    assert.equal(saved.lists.list.remote.tracks.length, remote.length)
  })
}

test('QQ retries only a read denied after a concurrent renewal already installed a new key', async() => {
  let rotateDuringRead = false
  const calls = []
  const f = fixture((url, options) => {
    if (url.includes('fcg_user_created_diss')) return qqOwnList()
    const { comm, req } = JSON.parse(options.body)
    calls.push(comm.authst)
    assert.equal(req.method, 'CgiGetDiss')
    if (rotateDuringRead && comm.authst === 'test-session') {
      f.appSetting['cookie.tx'] = `uin=7; qqmusic_key=${musicKey}`
      return response({ code: 0, req: { code: 1000 } })
    }
    return qqDetail([])
  })
  const session = await f.open('tx')
  rotateDuringRead = true
  assert.deepEqual((await session.read()).tracks, [])
  assert.deepEqual(calls, ['test-session', musicKey])
})

test('QQ read recovery does not cross a manual replacement or retry a second rejection', async() => {
  for (const manual of [true, false]) {
    let reject = false
    const keys = []
    const f = fixture((url, options) => {
      if (url.includes('fcg_user_created_diss')) return qqOwnList()
      const { comm, req } = JSON.parse(options.body)
      assert.equal(req.method, 'CgiGetDiss')
      keys.push(comm.authst)
      return reject ? response({ code: 0, req: { code: 1000 } }) : qqDetail([])
    })
    f.onQQRecovery(async() => {
      if (manual) f.replaceQQSession()
      f.appSetting['cookie.tx'] = `uin=7; qqmusic_key=${musicKey}`
      return f.getQQLoginContext()
    })
    const session = await f.open('tx')
    reject = true
    await assert.rejects(session.read(), error => error.code === 'login')
    assert.deepEqual(keys, manual ? ['test-session'] : ['test-session', musicKey])
    assert.equal(f.authReports.length, 1)
  }
})

test('QQ rejects a late write reply after the login version changed even when the old cookie is restored', async() => {
  let writes = 0
  const f = fixture((url, options) => {
    if (url.includes('fcg_user_created_diss')) return qqOwnList()
    const { req } = JSON.parse(options.body)
    if (req.method === 'CgiGetDiss') return qqDetail([])
    writes++
    f.appSetting['cookie.tx'] = 'uin=8; qqmusic_key=different-session'
    f.replaceQQSession()
    f.appSetting['cookie.tx'] = cookies.tx
    f.replaceQQSession()
    return qqWritebackResponse({ retCode: 0 })
  })
  const session = await f.open('tx')
  await session.read()
  await assert.rejects(session.add([qqTrack]), error => error.code === 'login')
  assert.equal(writes, 1)
  await assert.rejects(session.read(), error => error.code === 'login')
  assert.equal(writes, 1)
})

test('QQ writeback retains original desktop wire profile and rejects contradictory accounts before any request', async() => {
  const f = fixture(url => url.includes('fcg_user_created_diss') ? qqOwnList() : qqDetail([]))
  await (await f.open('tx')).read()
  const request = f.requests.find(({ options }) => options.body)
  assert.equal(request.url, 'https://u.y.qq.com/cgi-bin/musicu.fcg')
  let gtk = 5381
  for (const ch of 'test-session') gtk += (gtk << 5) + ch.charCodeAt(0)
  gtk &= 0x7fffffff
  assert.deepEqual(JSON.parse(request.options.body).comm, {
    ct: 24, cv: 4747474, uin: '7', authst: 'test-session',
    g_tk: gtk, g_tk_new_20200303: gtk, format: 'json', platform: 'yqq.json', tmeLoginType: 2,
  })
  assert.equal(request.options.headers.Origin, 'https://y.qq.com')
  assert.equal(request.options.headers.Referer, 'https://y.qq.com/')
  assert.equal(request.options.follow_max, 0)

  const ambiguous = fixture(() => assert.fail('ambiguous QQ credential must not reach the network'), {
    tx: 'uin=7; qqmusic_uin=8; qqmusic_key=test-session',
  })
  await assert.rejects(ambiguous.open('tx'), error => error.code === 'login')
  assert.equal(ambiguous.requests.length, 0)
})

test('QQ writeback reads a 1001-song snapshot and splits a 101-song write into two original packets', async() => {
  const source = Array.from({ length: 1001 }, (_, i) => ({ id: i + 1, mid: 'original' + i, type: 1 }))
  const pages = []
  const batches = []
  const f = fixture((url, options) => {
    if (url.includes('fcg_user_created_diss')) return qqOwnList()
    const { req } = JSON.parse(options.body)
    if (req.method === 'CgiGetDiss') {
      pages.push([req.param.song_begin, req.param.song_num, req.param.dirid])
      const songs = source.slice(req.param.song_begin, req.param.song_begin + req.param.song_num)
      return qqWritebackResponse({
        dirinfo: { dirid: 9, title: 'My list', tid: 123 }, songlist: songs, total_song_num: source.length,
        hasmore: req.param.song_begin + songs.length < source.length,
      })
    }
    batches.push(req.param)
    return qqWritebackResponse({ retCode: 0 })
  })
  const session = await f.open('tx')
  const snapshot = await session.read()
  assert.equal(snapshot.tracks.length, 1001)
  assert.deepEqual(pages, [[0, 1000, 0], [1000, 1000, 9]])
  await session.add(Array.from({ length: 101 }, (_, i) => ({ key: 'new' + i, songId: String(5000 + i), songType: 1 })))
  assert.deepEqual(batches.map(batch => [batch.dirId, batch.tid, batch.v_songInfo.length]), [[9, 123, 100], [9, 123, 1]])
  assert.equal(batches[1].v_songInfo[0].songType, 1)
})

test('QQ rejects a changed directory or an impossible final page before allowing any write', async() => {
  for (const wrongDirectory of [true, false]) {
    const f = fixture((url, options) => {
      if (url.includes('fcg_user_created_diss')) return qqOwnList()
      const { req } = JSON.parse(options.body)
      assert.equal(req.method, 'CgiGetDiss')
      const start = req.param.song_begin
      return qqWritebackResponse({
        dirinfo: { dirid: start && wrongDirectory ? 10 : 9, title: 'My list' },
        songlist: [{ id: start + 1, mid: 'mid' + start, type: 1 }],
        total_song_num: 2,
        hasmore: true,
      })
    })
    const session = await f.open('tx')
    await assert.rejects(session.read(), error => error.code === (wrongDirectory ? 'owner' : 'incomplete'))
    await assert.rejects(session.add([qqTrack]), error => error.code === 'incomplete')
  }
})

test('QQ write timeout reconciles an already-landed change by reading the remote playlist before any retry', async t => {
  let remote = []
  let writes = 0
  let local = { source: 'tx', remoteId: '123', snapshot: { name: 'My list', tracks: [] } }
  let saved = null
  const seen = []
  const f = fixture((url, options) => {
    if (url.includes('fcg_user_created_diss')) return qqOwnList()
    const { req } = JSON.parse(options.body)
    seen.push(req.method)
    if (req.method === 'CgiGetDiss') return qqDetail(remote)
    writes++
    remote = [{ id: 12, mid: 'mid12', type: 1 }]
    throw Error('fake transport timeout after platform committed')
  })
  const { createWritebackEngine } = createLoader()('src/renderer/utils/playlistWriteback/engine.ts')
  const engine = createWritebackEngine({
    load: async() => saved,
    save: async state => { saved = state },
    local: async() => local,
    status: () => {},
    open: async list => f.open(list.source),
  })
  t.after(() => engine.dispose())
  await engine.setEnabled('list', true)
  local = { ...local, snapshot: { ...local.snapshot, tracks: [qqTrack] } }
  await engine.run('list')
  assert.equal(writes, 1)
  assert(saved.lists.list.inFlight)
  const firstAttempt = seen.length
  await engine.run('list')
  assert.equal(writes, 1)
  assert(seen.slice(firstAttempt).every(method => method === 'CgiGetDiss'))
  assert.equal(saved.lists.list.inFlight, undefined)
  assert.equal(saved.lists.list.local.tracks.length, 1)
})

test('QQ defaults an existing numeric ID to type 0 and resolves only missing IDs by exact MID', async() => {
  const names = []
  const sent = []
  const f = fixture((url, options) => {
    if (url.includes('fcg_user_created_diss')) return qqOwnList()
    const { req } = JSON.parse(options.body)
    if (req.method === 'CgiGetDiss') return qqDetail([])
    sent.push(req.param.v_songInfo)
    return qqWritebackResponse({ retCode: 0 })
  }, {}, async mids => {
    names.push(...mids)
    return mids.includes('mid12') ? [{ songmid: 'mid12', songId: 12, songType: 111 }] : []
  })
  const session = await f.open('tx')
  await session.read()
  await assert.rejects(session.add([{ key: 'missing' }]), error => error.code === 'identity')
  assert.deepEqual(sent, [])
  await session.add([{ key: 'mid12', songId: '13' }, { key: 'known', songId: '14', songType: 13 }, { key: 'mid12' }])
  assert.deepEqual(names, ['missing', 'mid12'])
  assert.deepEqual(sent, [[{ songId: 13, songType: 0 }, { songId: 14, songType: 13 }, { songId: 12, songType: 111 }]])
})


test('QQ API derives the import list and writeback snapshot from the same authenticated detail response', async() => {
  const methods = []
  const f = fixture((url, options) => {
    if (url.includes('fcg_user_created_diss')) return qqOwnList()
    const { req } = JSON.parse(options.body)
    methods.push(req.method)
    return qqDetail([{ id: 12, mid: 'mid12', type: 13 }, { songid: 13, songmid: 'mid13', songtype: 0 }])
  })
  const session = await f.open('tx', 'refresh')
  const result = await session.readForRefresh()
  assert.deepEqual(methods, ['CgiGetDiss'])
  assert.deepEqual(result.songs.map(song => song.meta.songId), ['mid12', 'mid13'])
  assert.deepEqual(result.snapshot.tracks, [{ key: 'mid12', songId: '12', songType: 13 }, { key: 'mid13', songId: '13', songType: 0 }])
})


test('QQ ownership, detail and signed write make only the necessary IPC calls around each request', async() => {
  const f = fixture((url, options) => {
    if (url.includes('fcg_user_created_diss')) return qqOwnList()
    const { req } = JSON.parse(options.body)
    if (req.method === 'CgiGetDiss') return qqWritebackResponse({
      dirinfo: { dirid: 201, title: 'Likes', tid: 123 }, songlist: [], total_song_num: 0,
    })
    assert(url.includes('/musics.fcg?sign='))
    return qqWritebackResponse({ retCode: 0 })
  })
  const session = await f.open('tx')
  assert.deepEqual(f.qqEvents.splice(0), ['ipc', 'ipc', 'http', 'ipc'], 'pin version, then preflight and verify ownership')
  await session.read()
  assert.deepEqual(f.qqEvents.splice(0), ['ipc', 'http', 'ipc'])
  await session.add([qqTrack])
  assert.deepEqual(f.qqEvents.splice(0), ['ipc', 'http', 'ipc'])
})

test('QQ rejects a stale preflight or postflight IPC reply even after A → B → A', async() => {
  for (const staleCheck of [1, 2]) {
    let calls = 0
    const f = fixture(url => url.includes('fcg_user_created_diss') ? qqOwnList() : qqDetail([]))
    const session = await f.open('tx')
    f.qqEvents.length = 0
    f.afterQQContext(async() => {
      if (++calls !== staleCheck) return
      f.appSetting['cookie.tx'] = 'uin=8; qqmusic_key=different-session'
      f.replaceQQSession()
      f.appSetting['cookie.tx'] = cookies.tx
      f.replaceQQSession()
    })
    await assert.rejects(session.read(), error => error.code === 'login')
    assert.deepEqual(f.qqEvents, staleCheck === 1 ? ['ipc'] : ['ipc', 'http', 'ipc'])
    assert.equal(f.authReports.length, 0)
  }
})

test('QQ verifies the authoritative epoch before recovering an authenticated denial', async() => {
  const f = fixture(url => {
    if (url.includes('fcg_user_created_diss')) return qqOwnList()
    f.replaceQQSession(false)
    return { statusCode: 401 }
  })
  const session = await f.open('tx')
  f.qqEvents.length = 0
  await assert.rejects(session.read(), error => error.code === 'login')
  assert.deepEqual(f.qqEvents, ['ipc', 'http', 'ipc'])
  assert.equal(f.authReports.length, 0)
})


test('QQ ownership can retry after a confirmed cookie rotation with an unchanged music key', async() => {
  let requests = 0
  const f = fixture((url, options) => {
    assert(url.includes('fcg_user_created_diss'))
    if (++requests === 1) return { statusCode: 401 }
    assert(options.headers.Cookie.includes('keyExpiresIn=1234'))
    return qqOwnList()
  })
  f.onQQRecovery(async() => {
    f.appSetting['cookie.tx'] += '; keyExpiresIn=1234'
    return f.getQQLoginContext()
  })
  await f.open('tx')
  assert.equal(requests, 2)
  assert.equal(f.authReports.length, 1)
})


for (const changeOnLastPage of [false, true]) {
  test(`QQ two-page detail uses three IPCs and rejects an unannounced last-page ABA: ${changeOnLastPage}`, async() => {
    const offsets = []
    const f = fixture((url, options) => {
      if (url.includes('fcg_user_created_diss')) return qqOwnList()
      const { req } = JSON.parse(options.body)
      assert.equal(req.method, 'CgiGetDiss')
      const start = req.param.song_begin
      offsets.push(start)
      if (start === 1 && changeOnLastPage) {
        f.appSetting['cookie.tx'] = 'uin=8; qqmusic_key=different-session'
        f.replaceQQSession(false)
        f.appSetting['cookie.tx'] = cookies.tx
        f.replaceQQSession(false)
      }
      return qqWritebackResponse({
        dirinfo: { dirid: 9, tid: 123, title: 'My list' },
        songlist: [{ id: start + 1, mid: 'mid' + start }],
        total_song_num: 2,
        hasmore: start === 0,
      })
    })
    const session = await f.open('tx')
    f.qqEvents.length = 0
    if (changeOnLastPage) {
      await assert.rejects(session.readForRefresh(), error => error.code === 'login')
      await assert.rejects(session.add([qqTrack]), error => error.code === 'incomplete')
    } else {
      const result = await session.readForRefresh()
      assert.deepEqual(result.snapshot.tracks.map(track => track.key), ['mid0', 'mid1'])
      assert.deepEqual(result.songs.map(song => song.meta.songId), ['mid0', 'mid1'])
    }
    assert.deepEqual(offsets, [0, 1])
    assert.deepEqual(f.qqEvents, ['ipc', 'http', 'ipc', 'http', 'ipc'])
    assert.equal(f.authReports.length, 0)
  })
}
