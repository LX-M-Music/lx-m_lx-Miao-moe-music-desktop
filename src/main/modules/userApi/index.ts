import { closeWindow } from './main'
import { WIN_MAIN_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { getLxSourceFallback } from '@common/lxSources'
import { replaceSyncedApis, type SyncSourceSnapshot } from './utils'
import { getUserApis, importApi as handleImportApi, removeApi as handleRemoveApi, setAllowShowUpdateAlert as saveAllowShowUpdateAlert } from './utils'
import { loadApi, setAllowShowUpdateAlert as setRendererEventAllowShowUpdateAlert, init } from './rendererEvent/rendererEvent'

let userApiId: string | null

export const getApiList = getUserApis

export const importApi = async(script: string): Promise<LX.UserApi.ImportUserApi> => {
  return {
    apiInfo: await handleImportApi(script),
    apiList: getUserApis(),
  }
}
export const removeApi = async(ids: string[]): Promise<LX.UserApi.UserApiInfo[]> => {
  if (userApiId && ids.includes(userApiId)) {
    userApiId = null
    await closeWindow()
  }
  await handleRemoveApi(ids)
  return getUserApis()
}

export const setApi = async(id: string) => {
  if (userApiId) {
    userApiId = null
    await closeWindow()
  }
  const apiList = getUserApis()
  if (!apiList.some(a => a.id === id)) return
  userApiId ||= id
  await loadApi(id)
}


export const applySyncedSources = async(
  before: SyncSourceSnapshot,
  next: Parameters<typeof replaceSyncedApis>[1],
  isCurrent: () => boolean,
) => {
  const list = await replaceSyncedApis(before, next, isCurrent)
  const selected = global.lx.appSetting['common.apiSource']
  const previous = before.data.list.find(row => row.id === selected)
  const notification: LX.UserApi.SyncedUserApis = { list }
  if (previous) {
    if (!list.some(row => row.id === selected)) {
      const fallback = getLxSourceFallback(selected, list)
      const applied = await global.lx.event_app.update_config({ 'common.apiSource': fallback?.id ?? '' },
        setting => setting['common.apiSource'] === selected)
      if (applied) notification.removed = { name: previous.name, fallback: fallback?.name }
    } else if (before.data.scripts[selected] !== next.scripts[selected]) {
      notification.reloadId = selected
    }
  }
  // This notification does not carry script contents. The renderer's existing
  // selection watcher performs normal fallback initialization.
  const { sendEvent } = await import('@main/modules/winMain/main')
  sendEvent(WIN_MAIN_RENDERER_EVENT_NAME.user_api_list_synced, notification)
}

export const setAllowShowUpdateAlert = async(id: string, enable: boolean) => {
  await saveAllowShowUpdateAlert(id, enable)
  setRendererEventAllowShowUpdateAlert(id, enable)
}


export * from './rendererEvent/rendererEvent'

export default () => {
  init()

  global.lx.event_app.on('main_window_close', () => {
    void closeWindow()
  })
}
