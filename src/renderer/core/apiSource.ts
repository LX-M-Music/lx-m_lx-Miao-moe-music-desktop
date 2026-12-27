import { reactive } from '@common/utils/vueTools'
import { activeIds, platforms, routeKey } from '@common/sourceRoutes'
import { apiSource, userApi } from '@renderer/store'
import { appSetting, updateSetting } from '@renderer/store/setting'
import { removeUserApi, setUserApi as setUserApiAction } from '@renderer/utils/ipc'
import { isLoadBalanceApiSelected } from '@common/downloadLoadBalance'

export const removeLxSource = async(id: string) => {
  const reset: Partial<LX.AppSetting> = {}
  if (appSetting['common.apiSource'] === id) reset['common.apiSource'] = 'temp'
  for (const platform of platforms) {
    const key = `common.apiSource.${platform}` as const
    if (appSetting[key] === id) reset[key] = 'temp'
  }
  const pool = appSetting['download.loadBalanceSources']
  if (Array.isArray(pool)) {
    const remaining = pool.filter(token => typeof token === 'string' && !token.endsWith(`:${id}`))
    if (remaining.length !== pool.length) reset['download.loadBalanceSources'] = remaining
  }
  if (Object.keys(reset).length) await updateSetting(reset)
  userApi.list = await removeUserApi([id])
}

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

let lastLoadBalanceKey = ''
export const setUserApi = async(force = false) => {
  const key = routeKey(appSetting)
  const lbKey = JSON.stringify([appSetting['download.loadBalance'], appSetting['download.loadBalanceSources']])
  const balanceOnly = !force && key === apiSource.value && lbKey !== lastLoadBalanceKey
  lastLoadBalanceKey = lbKey
  if (!force && apiSource.value === key && !balanceOnly) return
  const current = ++revision
  apiSource.value = key
  if (window.lx.apiInitPromise[1] && !balanceOnly) {
    window.lx.apiInitPromise[0] = new Promise<boolean>(resolve => {
      window.lx.apiInitPromise[1] = false
      window.lx.apiInitPromise[2] = (result: boolean) => {
        window.lx.apiInitPromise[1] = true
        resolve(result)
      }
    })
  }
  const keepStatus = new Map<string, LX.UserApi.UserApiStatus>()
  for (const [id, status] of providerStatus) {
    if (status.status && activeIds(appSetting).includes(id)) keepStatus.set(id, status)
  }
  providerStatus.clear()
  for (const [id, status] of keepStatus) providerStatus.set(id, status)
  for (const [id, status] of loadBalanceProviderStatus) {
    if (!status.status || (!force && !isLoadBalanceApiSelected(appSetting, id))) loadBalanceProviderStatus.delete(id)
  }
  finishApiInit()
  try {
    // When only the load-balance pool changed, never reload active provider windows.
    await setUserApiAction('sync')
  } catch (error) {
    if (current !== revision) return
    for (const id of activeIds(appSetting)) providerStatus.set(id, { status: false, message: String(error) })
    finishApiInit()
    throw error
  }
}

export const reloadUserApis = async() => setUserApi(true)
