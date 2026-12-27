import { reactive } from '@common/utils/vueTools'
import { runWebDAV, getWebDAVLastResult, getUserApiList, getSetting } from '@renderer/utils/ipc'
import { appSetting, initSetting } from './setting'
import { withDownloadListSync } from './download/action'
import { errorForTransport } from '@common/utils/errorMessage'
import { beginSync, finishSync } from './syncStatus'
import { userApi } from './index'
import { reloadUserApis } from '@renderer/core/apiSource'
import { applyMusicFreeUpdate } from './musicFree'
import { MUSIC_FREE_IPC, type MusicFreePlugin } from '@common/musicFree'
import { rendererInvoke } from '@common/rendererIpc'

export const webdav = reactive<{ busy: boolean, operation: LX.WebDAV.Operation | null, result: LX.WebDAV.Result | null }>({
  busy: false,
  operation: null,
  result: null,
})

export const initWebDAVStatus = async() => {
  const result = await getWebDAVLastResult()
  if (!webdav.busy && !webdav.result) webdav.result = result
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

export const runWebDAVAction = async(operation: LX.WebDAV.Operation) => {
  if (webdav.busy) return
  webdav.busy = true
  webdav.operation = operation
  const key = operation === 'test' ? 'webdav:test' : 'webdav'
  beginSync(key, operation === 'test' ? 'WebDAV 连接测试' : 'WebDAV')
  try {
    const applyDownloads = (operation == 'sync' || operation == 'download') && (appSetting['sync.webdav.downloadHistory'] || appSetting['sync.webdav.downloadTasks'])
    webdav.result = await (applyDownloads ? withDownloadListSync(async() => runWebDAV(operation)) : runWebDAV(operation))
    await refreshDownloaded(webdav.result)
  } catch (error) {
    webdav.result = {
      success: false,
      operation,
      time: Date.now(),
      uploaded: [],
      downloaded: [],
      error: error instanceof Error && error.message == 'downloads_running' ? 'downloads_running' : 'local_error',
      diagnostic: errorForTransport(error).message,
    }
  } finally {
    webdav.busy = false
    webdav.operation = null
    if (webdav.result) finishSync(key, webdav.result.success ? undefined : { code: `WEBDAV_${webdav.result.error?.toUpperCase()}`, message: webdav.result.diagnostic ?? webdavErrorMessage(webdav.result) }, operation === 'test' ? undefined : webdav.result.lastSuccess)
  }
}
