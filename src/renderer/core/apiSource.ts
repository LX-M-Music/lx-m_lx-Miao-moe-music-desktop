import { apiSource, qualityList, userApi } from '@renderer/store'
import { appSetting, setApiSource, updateSetting } from '@renderer/store/setting'
import { removeUserApi, setUserApi as setUserApiAction } from '@renderer/utils/ipc'
import musicSdk from '@renderer/utils/musicSdk'
import apiSourceInfo from '@renderer/utils/musicSdk/api-source-info'
import { isMusicFreeSource } from '@common/musicFree'
import { getLxSourceFallback as findLxSourceFallback } from '@common/lxSources'
import { formatError } from '@common/utils/errorMessage'

export const getLxSourceFallback = (id: string) =>
  findLxSourceFallback(id, userApi.list, apiSourceInfo)

export const removeLxSource = async(id: string) => {
  if (appSetting['common.apiSource'] === id) {
    const fallback = getLxSourceFallback(id)
    await updateSetting({ 'common.apiSource': fallback?.id ?? '' })
  }
  userApi.list = await removeUserApi([id])
}

let prevId = ''
export const setUserApi = async(apiId: string, force = false) => {
  if (prevId == apiId && !force && (userApi.status || userApi.message === 'initing')) return
  prevId = apiId
  if (window.lx.apiInitPromise[1]) {
    window.lx.apiInitPromise[0] = new Promise<boolean>(resolve => {
      window.lx.apiInitPromise[1] = false
      window.lx.apiInitPromise[2] = (result: boolean) => {
        window.lx.apiInitPromise[1] = true
        resolve(result)
      }
    })
  }

  if (/^user_api/.test(apiId)) {
    qualityList.value = Object.fromEntries(Object.entries(qualityList.value).filter(([id]) => isMusicFreeSource(id)))
    userApi.status = false
    userApi.message = 'initing'

    await setUserApiAction(apiId).then(() => {
      if (prevId != apiId) return
      apiSource.value = apiId
    }).catch(err => {
      if (prevId != apiId) return
      if (!window.lx.apiInitPromise[1]) window.lx.apiInitPromise[2](false)
      userApi.message = formatError(err, '', 'SOURCE_LOAD_FAILED')
      // A synchronized script replacement keeps its ID even if runtime initialization fails.
      if (force) return
      console.log(err)
      let api = apiSourceInfo.find(api => !api.disabled)
      if (!api) return
      apiSource.value = api.id
      if (api.id != appSetting['common.apiSource']) setApiSource(api.id)
    })
  } else {
    // @ts-expect-error
    qualityList.value = { ...Object.fromEntries(Object.entries(qualityList.value).filter(([id]) => isMusicFreeSource(id))), ...(musicSdk.supportQuality[apiId] ?? {}) }
    apiSource.value = apiId
    void setUserApiAction(apiId)
    if (!window.lx.apiInitPromise[1]) window.lx.apiInitPromise[2](true)
  }

  if (prevId != apiId) return
  if (apiId != appSetting['common.apiSource']) setApiSource(apiId)
}
