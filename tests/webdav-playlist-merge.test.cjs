const assert = require('node:assert/strict')
const { test } = require('node:test')
const { performance } = require('node:perf_hooks')
const createLoader = require('./helpers/load-typescript.cjs')
const { playlists, song } = require('./helpers/webdav-fixture.cjs')
const fixtures = require('./fixtures/webdav-playlist-merge-cases.json')
const load = createLoader()
const { hash } = load('src/main/modules/webdav/data.ts')
const { buildPlaylistBase, mergePlaylists, playlistContentDigest, restorePlaylistBase } = load('src/main/modules/webdav/playlistMerge.ts')

const list = (id, tracks, name = id, metadata = {}) => ({ id, name, list: tracks.map(track => typeof track === 'string' ? song(track) : track), locationUpdateTime: null, ...metadata })
const library = (...lists) => ({ ...playlists(), userList: lists })
const baseline = value => buildPlaylistBase(value, 'last local hash', 'last remote hash', hash)
const merge = (base, local, remote, choices) => mergePlaylists(baseline(base), local, remote, hash, choices)
const labels = songs => songs.map(song => song.meta.songId)

for (const scenario of fixtures.cases) {
  test(`${scenario.id}: shared song and directory order`, () => {
    const { base, local, remote, expected, chooseLocal, chooseRemote } = scenario
    const run = playlistsOf => {
      const b = playlistsOf(base)
      const l = playlistsOf(local)
      const r = playlistsOf(remote)
      const result = merge(b, l, r)
      if (expected) {
        assert.deepEqual(result.conflicts, [])
        return [result.playlists]
      }
      assert.deepEqual(result.conflicts.map(item => item.kind), ['order'])
      const [{ id }] = result.conflicts
      assert.match(id, /^[a-f0-9]{64}$/)
      return ['local', 'remote'].map(side => {
        const resolved = merge(b, l, r, new Map([[id, side]]))
        assert.deepEqual(resolved.conflicts, [])
        return resolved.playlists
      })
    }
    assert.deepEqual(run(items => playlists(...items)).map(result => labels(result.defaultList)), expected ? [expected] : [chooseLocal, chooseRemote])
    assert.deepEqual(run(items => library(...items.map(id => list(id, [])))).map(result => result.userList.map(list => list.id)),
      expected ? [expected] : [chooseLocal, chooseRemote])
  })
}

test('duplicates across different lists are valid and simultaneous moves are not lost', () => {
  const base = library(list('A', ['same']), list('B', []), list('C', []))
  const local = library(list('A', []), list('B', ['same']), list('C', []))
  const remote = library(list('A', []), list('B', []), list('C', ['same']))
  const result = merge(base, local, remote)
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.playlists.userList.map(list => [list.id, labels(list.list)]), [['A', []], ['B', ['same']], ['C', ['same']]])
})

test('cloud addition stays last while local changes order, despite its former last song moving', () => {
  const result = merge(playlists('A', 'B'), playlists('B', 'A'), playlists('A', 'B', 'X'))
  assert.deepEqual(labels(result.playlists.defaultList), ['B', 'A', 'X'])
})

test('select only the name and source bundle; unrelated additions survive', () => {
  const base = library(list('A', ['same'], 'original', { source: 'wy', sourceListId: 'old' }))
  const local = library(list('A', ['same', 'local'], 'local name', { source: 'tx', sourceListId: 'one', locationUpdateTime: 15 }))
  const remote = library(list('A', ['same', 'remote'], 'remote name', { source: 'kg', sourceListId: 'two', locationUpdateTime: 20 }))
  const first = merge(base, local, remote)
  const choices = new Map(first.conflicts.map(({ id, kind }) => [id, kind === 'source' ? 'remote' : 'local']))
  assert.deepEqual(first.conflicts.map(({ kind }) => kind), ['name', 'source'])
  const result = merge(base, local, remote, choices)
  assert.deepEqual(result.conflicts, [])
  const [entry] = result.playlists.userList
  assert.deepEqual({ name: entry.name, source: entry.source, sourceListId: entry.sourceListId, locationUpdateTime: entry.locationUpdateTime },
    { name: 'local name', source: 'kg', sourceListId: 'two', locationUpdateTime: 20 })
  assert.deepEqual(labels(entry.list), ['same', 'remote', 'local'])
})

test('delete versus edit only prompts once with the scoped actual effects', () => {
  const base = library(list('A', ['same']))
  const left = library()
  const right = library(list('A', ['same', 'new'], 'renamed'))
  const first = merge(base, left, right)
  assert.deepEqual(first.conflicts.map(({ kind, local, remote }) => [kind, local, remote]), [['playlist', '删除此歌单', '保留「renamed」 · 2 首']])
  const [{ id }] = first.conflicts
  assert.deepEqual(merge(base, left, right, new Map([[id, 'remote']])).playlists, right)
  assert.deepEqual(merge(base, left, right, new Map([[id, 'local']])).playlists, left)
})

test('same-ID parallel creating with same name and length previews actual difference, not the identical prefix', () => {
  const base = library()
  const prefix = Array.from({ length: 18 }, (_, i) => String(i))
  const left = library(list('A', [...prefix, 'X']))
  const right = library(list('A', [...prefix, 'Y']))
  const [{ kind, local, remote }] = merge(base, left, right).conflicts
  assert.equal(kind, 'playlist')
  assert.match(local, /#19 Song X/)
  assert.match(remote, /#19 Song Y/)
})

test('song edits show the changed field; delete-versus-edit is not auto-deleted', () => {
  const start = song('A')
  const l = { ...start, meta: { ...start.meta, albumName: 'L' } }
  const r = { ...start, meta: { ...start.meta, albumName: 'R' } }
  const b = library(list('A', [start]))
  const local = library(list('A', [l]))
  const remote = library(list('A', [r]))
  assert.deepEqual(merge(b, local, remote).conflicts.map(({ kind, local, remote }) => [kind, local, remote]),
    [['track', 'meta.albumName：L', 'meta.albumName：R']])
  assert.deepEqual(merge(b, library(list('A', [])), remote).conflicts.map(({ kind, local, remote }) => [kind, local, remote]),
    [['track', '删除此歌曲', '保留 Song A · Fixture']])
})

test('directory and song order conflicts have separate IDs and differences after common prefixes', () => {
  const initial = ['1', '2', '3', '4', '5', '6', '7']
  const left = ['1', '2', '3', '4', '7', '5', '6']
  const right = ['1', '2', '3', '4', '6', '5', '7']
  const make = order => library(...order.map(id => list(id, id === '1' ? order : [])))
  const result = merge(make(initial), make(left), make(right))
  assert.equal(result.conflicts.length, 2)
  assert.notEqual(result.conflicts[0].id, result.conflicts[1].id)
  for (const conflict of result.conflicts) {
    assert.equal(conflict.kind, 'order')
    assert.match(conflict.local, /7/)
    assert.match(conflict.remote, /6/)
    assert.notEqual(conflict.local, conflict.remote)
  }
})

test('position timestamp does not cause conflict or change semantic digest', () => {
  const initial = library(list('A', [], 'n', { locationUpdateTime: 1 }))
  const local = library(list('A', [], 'n', { locationUpdateTime: 3, source: undefined }))
  const remote = library(list('A', [], 'n', { locationUpdateTime: 4, source: null }))
  assert.equal(playlistContentDigest(initial, hash), playlistContentDigest(remote, hash))
  assert.deepEqual(merge(initial, local, remote).conflicts, [])
  assert.equal(merge(initial, local, remote).playlists.userList[0].locationUpdateTime, 4)
})

test('same platform-naked IDs across platforms remain distinct', () => {
  const wy = song('A')
  const tx = { ...wy, id: 'tx_A', source: 'tx' }
  const b = library(list('same', []))
  const l = library(list('same', [wy]))
  const r = library(list('same', [tx]))
  assert.deepEqual(merge(b, l, r).playlists.userList[0].list.map(song => song.id), ['tx_A', 'wy_A'])
})

test('restore a compact snapshot only with exact bodies, including moved tracks', () => {
  const planned = library(list('A', ['one', 'two'], 'name', { source: 'tx', sourceListId: 'upstream' }))
  const bodies = library(list('another', ['two']), list('A', ['one']))
  const restored = restorePlaylistBase(baseline(planned), [bodies], hash)
  assert.equal(playlistContentDigest(restored, hash), playlistContentDigest(planned, hash))
  assert.equal(restorePlaylistBase(baseline(planned), [library(list('A', ['one', { ...song('two'), name: 'incorrect' }]))], hash), undefined)
})

test('10,000 track merge remains bounded and retains all members', t => {
  const count = 10000
  const original = Array.from({ length: count }, (_, i) => song(String(i)))
  const b = { ...playlists(), defaultList: original }
  const l = { ...b, defaultList: [...original, song('l')] }
  const r = { ...b, defaultList: [...original, song('r')] }
  const start = performance.now()
  const beforeMemory = process.memoryUsage().heapUsed
  const result = merge(b, l, r)
  t.diagnostic(`10,002 members: ${(performance.now() - start).toFixed(0)} ms, heap delta ${((process.memoryUsage().heapUsed - beforeMemory) / 1048576).toFixed(1)} MiB`)
  assert.deepEqual(result.conflicts, [])
  assert.equal(result.playlists.defaultList.length, count + 2)
  assert.deepEqual(labels(result.playlists.defaultList.slice(-2)), ['r', 'l'])
  assert.deepEqual(original.map(song => song.meta.songId), original.map((_, i) => String(i)))
})
