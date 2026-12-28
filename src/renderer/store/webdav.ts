import { reactive } from '@common/utils/vueTools'
import { runWebDAV, getWebDAVLastResult, getUserApiList, getSetting } from '@renderer/utils/ipc'
import { appSetting, initSetting } from './setting'
import { errorForTransport } from '@common/utils/errorMessage'
import { beginSync, finishSync } from './syncStatus'
import { userApi } from './index'
import { reloadUserApis } from '@renderer/core/apiSource'
import { applyMusicFreeUpdate } from './musicFree'
import { MUSIC_FREE_IPC, type MusicFreePlugin } from '@common/musicFree'
import { rendererInvoke } from '@common/rendererIpc'

export const sections = ['playlists', 'settings', 'cookies', 'userApi', 'musicfree', 'dislike'] as const
export const selectedSections = () => sections.filter(section => appSetting[`sync.webdav.${section}`])

export const webdav = reactive<{
  busy: boolean
  operation: LX.WebDAV.Operation | null
  result: LX.WebDAV.Result | null
  pending: LX.WebDAV.ConflictSnapshot | null
}>({
  busy: false,
  operation: null,
  result: null,
  pending: null,
})

export const buildWebDAVResolution = (
  preview: LX.WebDAV.Result | undefined,
  choices: LX.WebDAV.Resolution['selection'],
  playlistChoices: Partial<Record<string, LX.WebDAV.ConflictSide>>,
): LX.WebDAV.Resolution | undefined => {
  const expected = preview?.conflictSnapshot
  if (!expected) return
  const selection = { ...choices }
  const conflicts = expected.items.playlists && preview.playlistConflicts
  if (conflicts?.length) {
    delete selection.playlists
    if (conflicts.every(({ id }) => playlistChoices[id] === 'local' || playlistChoices[id] === 'remote')) {
      return { expected, selection, playlistChoices: Object.fromEntries(conflicts.map(({ id }) => [id, playlistChoices[id]!])) }
    }
  }
  if (Object.keys(selection).length) return { expected, selection }
}

const updatePending = (result: LX.WebDAV.Result) => {
  if (result.conflictSnapshot) {
    webdav.pending = Object.keys(result.conflictSnapshot.items).length ? result.conflictSnapshot : null
  } else if (result.success && result.operation !== 'test') {
    webdav.pending = null
  }
}

export const initWebDAVStatus = async() => {
  const result = await getWebDAVLastResult()
  if (!result || webdav.busy || webdav.result) return
  webdav.result = result
  updatePending(result)
}

export const webdavErrorMessage = (result: LX.WebDAV.Result) => {
  const message = window.i18n.t(`setting__sync_webdav_error_${result.error ?? 'local_error'}`)
  return result.request ? `${message}\n${result.request}` : message
}

// A download can change settings, cookies or installed sources in the main
// process. Refresh this renderer without a restart: settings/cookies are read
// back from main, LX sources rebuild their active runtimes and MusicFree
// sources replace the store copy and its SDK providers.
const refreshDownloaded = async(result: LX.WebDAV.Result) => {
  const downloaded = result.downloaded
  // A failed attempt can still have replaced sources before rolling them back;
  // the main process reports those sections so their runtimes are rebuilt.
  const sources = [...new Set([...downloaded, ...(result.sourcesTouched ?? [])])]
  if (!downloaded.length && !sources.length) return
  if (downloaded.includes('settings') || downloaded.includes('cookies')) {
    try { initSetting(await getSetting()) } catch (error) { console.error('WebDAV settings refresh failed', errorForTransport(error)) }
  }
  if (sources.includes('userApi')) {
    try {
      userApi.list = await getUserApiList()
      await reloadUserApis()
    } catch (error) { console.error('WebDAV LX source refresh failed', errorForTransport(error)) }
  }
  if (sources.includes('musicfree')) {
    try {
      const plugins = await rendererInvoke<MusicFreePlugin[]>(MUSIC_FREE_IPC.list)
      applyMusicFreeUpdate(plugins)
    } catch (error) { console.error('WebDAV MusicFree source refresh failed', errorForTransport(error)) }
  }
}

export const runWebDAVAction = async(operation: LX.WebDAV.Operation, resolution?: Parameters<typeof runWebDAV>[1], testConfig?: LX.WebDAV.ConnectionConfig) => {
  if (webdav.busy) return
  webdav.busy = true
  webdav.operation = operation
  const key = operation === 'test' ? 'webdav:test' : 'webdav'
  if (operation !== 'inspect') beginSync(key, operation === 'test' ? 'WebDAV 连接测试' : 'WebDAV')
  let result: LX.WebDAV.Result
  try {
    result = await runWebDAV(operation, resolution, testConfig)
    await refreshDownloaded(result)
  } catch (error) {
    result = {
      success: false,
      operation,
      time: Date.now(),
      uploaded: [],
      downloaded: [],
      error: 'local_error',
      diagnostic: errorForTransport(error).message,
    }
  } finally {
    webdav.busy = false
    webdav.operation = null
  }
  updatePending(result)
  if (operation !== 'inspect') {
    webdav.result = result
    finishSync(key, result.success ? undefined : { code: `WEBDAV_${result.error?.toUpperCase()}`, message: result.diagnostic ?? webdavErrorMessage(result) }, operation === 'test' ? undefined : result.lastSuccess)
  }
  return result
}
