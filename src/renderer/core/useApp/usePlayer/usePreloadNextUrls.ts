import { onBeforeUnmount, watch } from '@common/utils/vueTools'
import { onTimeupdate, getCurrentTime } from '@renderer/plugins/player'
import { playMusicInfo, playInfo } from '@renderer/store/player/state'
import { getList } from '@renderer/store/player/action'
import { appSetting } from '@renderer/store/setting'
import { playbackSession } from '@renderer/core/player/playbackSession'
import { getMusicUrl } from '@renderer/core/music'
import { getPreloadNextCandidates } from '@renderer/core/player/preloadNextCandidates'

const MIN_COUNT = 1
const MAX_COUNT = 5
const MIN_DELAY = 1
const MAX_DELAY = 120

const getPreloadSettings = () => ({
  enabled: appSetting['player.preloadNext'],
  count: Math.min(MAX_COUNT, Math.max(MIN_COUNT, Math.trunc(Number(appSetting['player.preloadNextCount']) || 2))),
  delay: Math.min(MAX_DELAY, Math.max(MIN_DELAY, Number(appSetting['player.preloadNextDelay']) || 10)),
})

/**
 * Prefetch URLs for the next songs in the playback queue only after the
 * current track has been playing normally for the configured delay. Only
 * URLs are resolved (not audio files); getMusicUrl stores them in the normal
 * URL cache so the next track's playback can reuse them immediately.
 */
export default () => {
  let elapsed = 0
  let lastTime: number | null = null
  let triggered = false
  let requestId = 0
  let controller: AbortController | null = null

  const abortPrefetch = () => {
    requestId++
    controller?.abort()
    controller = null
  }
  const resetTrack = () => {
    abortPrefetch()
    elapsed = 0
    lastTime = null
    triggered = false
  }
  const startPrefetch = () => {
    const { enabled, count } = getPreloadSettings()
    if (!enabled) return
    const current = playMusicInfo.musicInfo
    const listId = playInfo.playerListId
    if (!current?.id || !listId) return
    const list = getList(listId)
    if (!list.length) return
    const candidates = getPreloadNextCandidates({
      list,
      currentId: current.id,
      currentIndex: playInfo.playerPlayIndex,
      count,
      wrap: appSetting['player.togglePlayMethod'] === 'listLoop',
    })
    if (!candidates.length) return
    abortPrefetch()
    const currentRequestId = requestId
    const batchController = new AbortController()
    controller = batchController
    for (const musicInfo of candidates) {
      void getMusicUrl({
        musicInfo,
        isRefresh: false,
        allowToggleSource: false,
        signal: batchController.signal,
      }).catch(error => {
        if (currentRequestId !== requestId || batchController.signal.aborted) return
        console.log('[preload next urls] failed:', musicInfo.name, error instanceof Error ? error.message : error)
      })
    }
  }

  const unsubscribe = playbackSession.subscribe(reason => {
    switch (reason) {
      case 'track':
      case 'navigation':
      case 'stop':
        resetTrack()
        break
      case 'pause':
      case 'timed-stop':
      case 'queue':
        // A pause keeps the accumulated play time; a queue edit keeps the
        // current track too. Both cancel in-flight prefetches and allow the
        // next timeupdate to trigger again for the new state.
        abortPrefetch()
        triggered = false
        break
    }
  })
  const handleMusicToggled = () => { resetTrack() }
  window.app_event.on('musicToggled', handleMusicToggled)

  const rOnTimeupdate = onTimeupdate(() => {
    const { enabled, delay } = getPreloadSettings()
    if (!enabled || !playMusicInfo.musicInfo || !playbackSession.canAdvance()) return
    const time = getCurrentTime()
    if (lastTime == null) {
      lastTime = time
      return
    }
    const delta = time - lastTime
    lastTime = time
    // Ignore seeks and gaps (e.g. sleep/resume): only normal small progress
    // steps count toward "played normally for N seconds".
    if (delta > 0 && delta <= 2) elapsed += delta
    if (!triggered && elapsed >= delay) {
      triggered = true
      startPrefetch()
    }
  })

  watch(() => [
    appSetting['player.preloadNext'],
    appSetting['player.preloadNextCount'],
    appSetting['player.preloadNextDelay'],
  ], () => {
    abortPrefetch()
    triggered = false
    if (!appSetting['player.preloadNext']) {
      elapsed = 0
      lastTime = null
    }
  })
  watch(() => appSetting['player.togglePlayMethod'], () => {
    abortPrefetch()
    triggered = false
  })

  onBeforeUnmount(() => {
    unsubscribe()
    rOnTimeupdate()
    window.app_event.off('musicToggled', handleMusicToggled)
    resetTrack()
  })
}
