import { WIN_MAIN_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { mainHandle, mainOn } from '@common/mainIpc'
import { SOURCE_SET_URL_IPC, trustedUpdateUrl } from '@common/userApiUpdates'
import { isMusicFreeSource } from '@common/musicFree'
import {
  getApiList,
  importApi,
  removeApi,
  setApi,
  getStatus,
  request,
  cancelRequest,
  setAllowShowUpdateAlert,
  setSourceUrl as setUserApiSourceUrl,
} from '@main/modules/userApi'
import { setMusicFreeSourceUrl } from '@main/modules/musicFree'
import { sendEvent } from '@main/modules/winMain/main'

export default () => {
  // The legacy form (plain script text) is still accepted; online/link imports
  // send { script, sourceUrl } so the original link is stored with the source.
  mainHandle<string | { script: string, sourceUrl?: string }, LX.UserApi.ImportUserApi>(WIN_MAIN_RENDERER_EVENT_NAME.import_user_api, async({ params }) => {
    if (typeof params === 'string') return importApi(params)
    const sourceUrl = typeof params?.sourceUrl === 'string' && params.sourceUrl.trim() ? params.sourceUrl : undefined
    return importApi(params.script, undefined, sourceUrl)
  })

  // Persist the manually edited update URL on the source record (LX or
  // MusicFree), or clear it with an empty string. Never stores a non-HTTPS or
  // non-public URL; the renderer only sends { id, url } strings.
  mainHandle<{ id: string, url: string }, string | undefined>(SOURCE_SET_URL_IPC, async({ params }) => {
    if (!params || typeof params.id !== 'string' || typeof params.url !== 'string') throw new Error('更新地址参数无效')
    const url = params.url.trim() ? trustedUpdateUrl(params.url) : ''
    if (isMusicFreeSource(params.id)) {
      const plugins = await setMusicFreeSourceUrl(params.id, url)
      return plugins.find(plugin => plugin.id === params.id)?.sourceUrl
    }
    return setUserApiSourceUrl(params.id, url)
  })

  mainHandle<string[], LX.UserApi.UserApiInfo[]>(WIN_MAIN_RENDERER_EVENT_NAME.remove_user_api, async({ params: apiIds }) => {
    return removeApi(apiIds)
  })

  mainHandle<LX.UserApi.UserApiSetApiParams>(WIN_MAIN_RENDERER_EVENT_NAME.set_user_api, async({ params: apiId }) => {
    await setApi(apiId)
  })

  mainHandle<LX.UserApi.UserApiInfo[]>(WIN_MAIN_RENDERER_EVENT_NAME.get_user_api_list, async() => {
    return getApiList()
  })

  mainHandle<LX.UserApi.UserApiStatus>(WIN_MAIN_RENDERER_EVENT_NAME.get_user_api_status, async() => {
    return getStatus()
  })

  mainHandle<LX.UserApi.UserApiSetAllowUpdateAlertParams>(WIN_MAIN_RENDERER_EVENT_NAME.user_api_set_allow_update_alert, async({ params: { id, enable } }) => {
    await setAllowShowUpdateAlert(id, enable)
  })

  mainHandle<LX.UserApi.UserApiRequestParams>(WIN_MAIN_RENDERER_EVENT_NAME.request_user_api, async({ params }) => {
    return request(params)
  })
  mainOn<LX.UserApi.UserApiRequestCancelParams>(WIN_MAIN_RENDERER_EVENT_NAME.request_user_api_cancel, ({ params: requestKey }) => {
    cancelRequest(requestKey)
  })
}

export const sendStatusChange = (status: LX.UserApi.UserApiStatus) => {
  sendEvent(WIN_MAIN_RENDERER_EVENT_NAME.user_api_status, status)
}
export const sendShowUpdateAlert = (info: LX.UserApi.UserApiUpdateInfo) => {
  sendEvent(WIN_MAIN_RENDERER_EVENT_NAME.user_api_show_update_alert, info)
}
