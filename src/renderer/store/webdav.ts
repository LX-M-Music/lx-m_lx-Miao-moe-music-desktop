import { appSetting } from './setting'
import { reactive } from '@common/utils/vueTools'
import { runWebDAV, getWebDAVLastResult } from '@renderer/utils/ipc'
import { errorForTransport } from '@common/utils/errorMessage'
import { beginSync, finishSync } from './syncStatus'

export const mobileSections = ['playlists', 'userApis', 'cookies'] as const
export const ordinarySections = ['settings', 'dislike'] as const
export const sections = [...mobileSections, ...ordinarySections] as const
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
  cookieChoices: LX.WebDAV.Resolution['cookieChoices'] = {},
): LX.WebDAV.Resolution | undefined => {
  const expected = preview?.conflictSnapshot
  if (!expected) return
  const selection = { ...choices }
  const conflicts = expected.items.playlists && preview.playlistConflicts
  const resolution: LX.WebDAV.Resolution = { expected, selection }
  if (conflicts?.length) {
    delete selection.playlists
    if (conflicts.every(({ id }) => playlistChoices[id] === 'local' || playlistChoices[id] === 'remote')) {
      resolution.playlistChoices = Object.fromEntries(conflicts.map(({ id }) => [id, playlistChoices[id]!]))
    }
  }
  delete selection.cookies
  const selectedCookies: LX.WebDAV.Resolution['cookieChoices'] = {}
  for (const row of preview?.cookieConflicts ?? []) {
    const side = cookieChoices?.[row.platform]
    if (side && !(side === 'local' ? row.localMissing : row.remoteMissing)) selectedCookies[row.platform] = side
  }
  if (Object.keys(selectedCookies).length) resolution.cookieChoices = selectedCookies
  if (Object.keys(selection).length || resolution.playlistChoices || resolution.cookieChoices) return resolution
}

const updatePending = (result: LX.WebDAV.Result) => {
  if (result.conflictSnapshot) {
    webdav.pending = Object.keys(result.conflictSnapshot.items).length ? result.conflictSnapshot : null
  } else if (result.success && result.operation !== 'test') {
    webdav.pending = null
  }
}

export const initWebDAVStatus = async(force = false) => {
  const result = await getWebDAVLastResult()
  if (!result || webdav.busy || (!force && webdav.result)) return
  webdav.result = result
  updatePending(result)
}

export const webdavErrorMessage = (result: LX.WebDAV.Result) => {
  const message = window.i18n.t(`setting__sync_webdav_error_${result.error ?? 'local_error'}`)
  return result.request ? `${message}\n${result.request}` : message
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
