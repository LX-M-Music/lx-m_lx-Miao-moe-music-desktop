import { reactive } from '@common/utils/vueTools'
import { activeIds, routeKey } from '@common/sourceRoutes'
import { apiSource, qualityList, userApi } from '@renderer/store'
import { appSetting } from '@renderer/store/setting'
import { setUserApi as setUserApiAction } from '@renderer/utils/ipc'
import { isMusicFreeSource } from '@common/musicFree'

export const providerStatus = reactive(new Map<string, LX.UserApi.UserApiStatus>())
// Extra custom sources loaded only for download load balancing report their
// capabilities here; they are not used for playback/API routing.
export const loadBalanceProviderStatus = reactive(new Map<string, LX.UserApi.UserApiStatus>())
let revision = 0

export const finishApiInit = () => {
  const providers = activeIds(appSetting)
  userApi.status = providers.some(id => providerStatus.get(id)?.status)
  if (providers.some(id => !providerStatus.has(id))) return
  userApi.message = userApi.status ? '' : providerStatus.get(providers[0])?.message
  // A broken provider must not block unrelated platforms or built-in metadata.
  if (!window.lx.apiInitPromise[1]) window.lx.apiInitPromise[2](true)
}

export const setUserApi = async(force = false) => {
  const key = routeKey(appSetting)
  if (!force && apiSource.value === key) return
  const current = ++revision
  apiSource.value = key
  if (window.lx.apiInitPromise[1]) {
    window.lx.apiInitPromise[0] = new Promise<boolean>(resolve => {
      window.lx.apiInitPromise[1] = false
      window.lx.apiInitPromise[2] = (result: boolean) => {
        window.lx.apiInitPromise[1] = true
        resolve(result)
      }
    })
  }
  providerStatus.clear()
  loadBalanceProviderStatus.clear()
  userApi.apis = {}
  userApi.status = false
  userApi.message = 'initing'
  qualityList.value = Object.fromEntries(Object.entries(qualityList.value).filter(([id]) => isMusicFreeSource(id)))
  finishApiInit()
  try {
    await setUserApiAction(force ? 'reload' : 'sync')
  } catch (error) {
    if (current !== revision) return
    for (const id of activeIds(appSetting)) providerStatus.set(id, { status: false, message: String(error) })
    finishApiInit()
    throw error
  }
}

export const reloadUserApis = async() => setUserApi(true)
