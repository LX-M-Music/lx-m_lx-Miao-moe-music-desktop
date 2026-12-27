import { getUserApis, importApi as handleImportApi, removeApi as handleRemoveApi, setAllowShowUpdateAlert as saveAllowShowUpdateAlert, setSourceUrl as saveSourceUrl } from './utils'
import { unloadApi, unloadAll, setAllowShowUpdateAlert as setRendererEventAllowShowUpdateAlert, init } from './rendererEvent/rendererEvent'
import type { UpdateTarget } from '@common/userApiUpdates'

export const getApiList = getUserApis

export const importApi = async(script: string, target?: UpdateTarget, sourceUrl?: string): Promise<LX.UserApi.ImportUserApi> => {
  return {
    apiInfo: await handleImportApi(script, target, sourceUrl),
    apiList: getUserApis(),
  }
}
export const removeApi = async(ids: string[]): Promise<LX.UserApi.UserApiInfo[]> => {
  await handleRemoveApi(ids)
  ids.forEach(unloadApi)
  return getUserApis()
}

export const setAllowShowUpdateAlert = async(id: string, enable: boolean) => {
  await saveAllowShowUpdateAlert(id, enable)
  setRendererEventAllowShowUpdateAlert(id, enable)
}


export const setSourceUrl = async(id: string, url: string) => saveSourceUrl(id, url)

// WebDAV sync helpers. Kept on the module entry as well as in ./utils so main
// process callers can import them from either place.
export { getUserApisForSync, replaceUserApisForSync, setUserApisReplacedListener } from './utils'

export * from './rendererEvent/rendererEvent'

export default () => {
  init()

  global.lx.event_app.on('main_window_close', unloadAll)
}
