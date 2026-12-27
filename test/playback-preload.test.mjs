// Run with: node test/playback-preload.test.mjs
// Covers the playback preload setting logic: candidate order in the queue and
// the delayed trigger / cancellation behavior of the player composable.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { compileFunction } from 'node:vm'
import ts from 'typescript'
import { getPreloadNextCandidates } from '../src/renderer/core/player/preloadNextCandidates.ts'

const require = createRequire(import.meta.url)
const dirname = path.dirname(fileURLToPath(import.meta.url))
const srcRoot = path.resolve(dirname, '../src')

function createLoader(mocks = {}) {
  const cache = new Map()
  const exists = file => fs.existsSync(file)
  const resolveFile = base => {
    if (exists(base) && fs.statSync(base).isFile()) return base
    for (const ext of ['.ts', '.js', '.tsx', '.json']) {
      if (exists(base + ext)) return base + ext
    }
    for (const ext of ['.ts', '.js']) {
      if (exists(path.join(base, 'index' + ext))) return path.join(base, 'index' + ext)
    }
    return null
  }
  const load = full => {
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
      let base
      if (id.startsWith('@common/')) base = path.join(srcRoot, 'common', id.slice('@common/'.length))
      else if (id.startsWith('@renderer/')) base = path.join(srcRoot, 'renderer', id.slice('@renderer/'.length))
      else if (id.startsWith('.')) base = path.resolve(path.dirname(full), id)
      else return require(id)
      const resolved = resolveFile(base)
      if (!resolved) throw new Error(`Cannot resolve ${id} from ${full}`)
      return load(resolved)
    }
    compileFunction(outputText, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: full })(exports, req, { exports }, full, path.dirname(full))
    return exports
  }
  return load
}

const song = (id, source = 'wy') => ({ id, source, name: id, singer: 's', meta: {} })
const downloadItem = id => ({ id, progress: 0, metadata: { musicInfo: song(id) } })

test('queue candidates follow playback order, skip local/download items and wrap only when requested', () => {
  const list = [song('a'), song('b'), song('c', 'local'), song('d'), downloadItem('e'), song('f')]
  assert.deepEqual(getPreloadNextCandidates({ list, currentId: 'a', currentIndex: 0, count: 2, wrap: false }).map(item => item.id), ['b', 'd'])
  assert.deepEqual(getPreloadNextCandidates({ list, currentId: 'd', currentIndex: 3, count: 2, wrap: false }).map(item => item.id), ['f'])
  assert.deepEqual(getPreloadNextCandidates({ list, currentId: 'f', currentIndex: 5, count: 2, wrap: false }), [])
  assert.deepEqual(getPreloadNextCandidates({ list, currentId: 'f', currentIndex: 5, count: 2, wrap: true }).map(item => item.id), ['a', 'b'])
  assert.deepEqual(getPreloadNextCandidates({ list, currentId: 'a', currentIndex: 0, count: 10, wrap: true }).map(item => item.id), ['b', 'd', 'f'])
  assert.deepEqual(getPreloadNextCandidates({ list, currentId: 'b', currentIndex: -1, count: 1, wrap: false }).map(item => item.id), ['d'])
  assert.deepEqual(getPreloadNextCandidates({ list: [song('a')], currentId: 'a', currentIndex: 0, count: 2, wrap: true }), [])
  assert.deepEqual(getPreloadNextCandidates({ list, currentId: 'missing', currentIndex: 0, count: 2, wrap: false }), [])
  assert.deepEqual(getPreloadNextCandidates({ list: [song('a'), song('a'), song('b')], currentId: 'a', currentIndex: 0, count: 3, wrap: false }).map(item => item.id), ['b'])
})

// ---------------------------------------------------------------------------
// delayed trigger behavior of usePreloadNextUrls (mocked player modules)
// ---------------------------------------------------------------------------

const state = {
  currentTime: 0,
  canAdvance: true,
  playMusicInfo: { musicInfo: song('a') },
  playInfo: { playerListId: 'list_1', playerPlayIndex: 0 },
  list: [song('a'), song('b'), song('c'), song('d')],
  appSetting: {
    'player.preloadNext': true,
    'player.preloadNextCount': 2,
    'player.preloadNextDelay': 10,
    'player.togglePlayMethod': 'listLoop',
  },
  timeupdate: null,
  unmount: null,
  watchers: [],
  sessionListeners: [],
  windowHandlers: {},
  calls: [],
  getMusicUrlImpl: null,
}

const loader = createLoader({
  '@common/utils/vueTools': {
    watch: (source, callback) => {
      state.watchers.push({ source, callback })
      return () => {}
    },
    onBeforeUnmount: callback => { state.unmount = callback },
  },
  '@renderer/plugins/player': {
    onTimeupdate: callback => {
      state.timeupdate = callback
      return () => { state.timeupdate = null }
    },
    getCurrentTime: () => state.currentTime,
  },
  '@renderer/store/player/state': { playMusicInfo: state.playMusicInfo, playInfo: state.playInfo },
  '@renderer/store/player/action': { getList: () => state.list },
  '@renderer/store/setting': { appSetting: state.appSetting },
  '@renderer/core/player/playbackSession': {
    playbackSession: {
      canAdvance: () => state.canAdvance,
      subscribe: listener => {
        state.sessionListeners.push(listener)
        return () => {
          state.sessionListeners = state.sessionListeners.filter(item => item !== listener)
        }
      },
    },
  },
  '@renderer/core/music': {
    getMusicUrl: params => {
      state.calls.push(params)
      return state.getMusicUrlImpl ? state.getMusicUrlImpl(params) : Promise.resolve(`url:${params.musicInfo.id}`)
    },
  },
})
const usePreloadNextUrls = loader(path.join(srcRoot, 'renderer/core/useApp/usePlayer/usePreloadNextUrls.ts')).default

globalThis.window = {
  app_event: {
    on: (name, handler) => { state.windowHandlers[name] = handler },
    off: (name, handler) => { if (state.windowHandlers[name] === handler) delete state.windowHandlers[name] },
  },
}

const resetEnv = (overrides = {}) => {
  state.currentTime = 0
  state.canAdvance = true
  state.playMusicInfo.musicInfo = song('a')
  state.playInfo.playerListId = 'list_1'
  state.playInfo.playerPlayIndex = 0
  state.list = [song('a'), song('b'), song('c'), song('d')]
  Object.assign(state.appSetting, {
    'player.preloadNext': true,
    'player.preloadNextCount': 2,
    'player.preloadNextDelay': 10,
    'player.togglePlayMethod': 'listLoop',
  }, overrides)
  state.timeupdate = null
  state.unmount = null
  state.watchers = []
  state.sessionListeners = []
  state.windowHandlers = {}
  state.calls = []
  state.getMusicUrlImpl = null
  usePreloadNextUrls()
  state.timeupdate() // anchor lastTime at 0
}
const tick = delta => {
  state.currentTime += delta
  state.timeupdate()
}
const emitSession = (reason, canAdvance = state.canAdvance) => {
  state.canAdvance = canAdvance
  for (const listener of [...state.sessionListeners]) listener(reason)
}

test('playback preload does not fetch until the song has played normally for the delay', () => {
  resetEnv()
  // A seek right after start must not count as played time.
  state.currentTime = 120
  state.timeupdate()
  assert.equal(state.calls.length, 0)

  tick(0.5)
  for (let i = 0; i < 18; i++) tick(0.5) // 9.5s total
  assert.equal(state.calls.length, 0)
  tick(0.5) // 10s total
  assert.deepEqual(state.calls.map(call => call.musicInfo.id), ['b', 'c'])
  assert.ok(state.calls.every(call => call.allowToggleSource === false && call.isRefresh === false && call.signal instanceof AbortSignal && !call.signal.aborted))
  // Once triggered, later timeupdates do not duplicate the batch.
  tick(1)
  assert.equal(state.calls.length, 2)
  state.unmount()
})

test('pause cancels an in-flight prefetch and resuming can trigger again', () => {
  resetEnv()
  for (let i = 0; i < 10; i++) tick(1)
  assert.equal(state.calls.length, 2)
  const firstSignals = state.calls.map(call => call.signal)
  emitSession('pause', false)
  assert.ok(firstSignals.every(signal => signal.aborted))
  state.currentTime += 5
  state.timeupdate()
  assert.equal(state.calls.length, 2)

  emitSession('resume', true)
  state.canAdvance = true
  tick(0.5)
  assert.equal(state.calls.length, 4)
  assert.deepEqual(state.calls.slice(2).map(call => call.musicInfo.id), ['b', 'c'])
  state.unmount()
})

test('changing tracks resets elapsed time and queue edits re-prefetch for the new next songs', () => {
  resetEnv()
  for (let i = 0; i < 9; i++) tick(1)
  assert.equal(state.calls.length, 0)
  emitSession('track', true)
  state.currentTime = 0
  state.playMusicInfo.musicInfo = song('b')
  state.playInfo.playerPlayIndex = 1
  state.timeupdate() // anchor new track
  for (let i = 0; i < 9; i++) tick(1)
  assert.equal(state.calls.length, 0)
  tick(1)
  assert.deepEqual(state.calls.map(call => call.musicInfo.id), ['c', 'd'])

  const firstBatch = state.calls.map(call => call.signal)
  emitSession('queue', true)
  assert.ok(firstBatch.every(signal => signal.aborted))
  state.list = [song('a'), song('b'), song('x'), song('y'), song('z')]
  tick(0.5)
  assert.deepEqual(state.calls.slice(2).map(call => call.musicInfo.id), ['x', 'y'])
  state.unmount()
})

test('disabled preload never fetches and enabling it starts counting from that point', () => {
  resetEnv({ 'player.preloadNext': false })
  for (let i = 0; i < 40; i++) tick(1)
  assert.equal(state.calls.length, 0)

  state.appSetting['player.preloadNext'] = true
  for (const watcher of state.watchers) watcher.callback()
  state.timeupdate() // anchor after enabling
  for (let i = 0; i < 9; i++) tick(1)
  assert.equal(state.calls.length, 0)
  tick(1)
  assert.deepEqual(state.calls.map(call => call.musicInfo.id), ['b', 'c'])
  state.unmount()
})
