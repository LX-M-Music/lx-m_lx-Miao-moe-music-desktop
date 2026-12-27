import { mainOn } from '@common/mainIpc'
import { activeApi, activeIds } from '@common/sourceRoutes'
import { getLoadBalanceApiIds } from '@common/downloadLoadBalance'
import USER_API_RENDERER_EVENT_NAME from './name'
import { closeWindow, createWindow, getProxy, openDevTools, sendEvent, senderId } from '../main'
import { getUserApis, setUserApisReplacedListener } from '../utils'
import { safeSourceUrl } from '@common/userApiUpdates'
import { sendShowUpdateAlert, sendStatusChange } from '@main/modules/winMain'

interface Runtime {
  api: LX.UserApi.UserApiInfo
  status?: LX.UserApi.UserApiStatus
  timeout?: NodeJS.Timeout
}
interface Pending {
  owner: Runtime
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timeout: NodeJS.Timeout
}
const runtimes = new Map<string, Runtime>()
const requests = new Map<string, Pending>()

const ownerOf = (event: Electron.IpcMainEvent) => {
  const id = senderId(event.sender)
  return id ? runtimes.get(id) : undefined
}
const finish = (key: string, req: Pending) => {
  clearTimeout(req.timeout)
  requests.delete(key)
}
const report = (runtime: Runtime, status: LX.UserApi.UserApiStatus) => {
  clearTimeout(runtime.timeout)
  runtime.status = status
  sendStatusChange(status)
}
const dispose = (runtime: Runtime) => {
  clearTimeout(runtime.timeout)
  for (const [key, req] of requests) {
    if (req.owner !== runtime) continue
    finish(key, req)
    req.reject(new Error('source changed'))
  }
  closeWindow(runtime.api.id)
}
export const unloadApi = (id: string) => {
  const runtime = runtimes.get(id)
  if (!runtime) return
  runtimes.delete(id)
  dispose(runtime)
}
export const unloadAll = () => {
  for (const id of runtimes.keys()) unloadApi(id)
}
const fail = (runtime: Runtime, message: string) => {
  if (runtimes.get(runtime.api.id) !== runtime || runtime.status?.status === false) return
  report(runtime, { apiInfo: runtime.api, status: false, message })
  dispose(runtime)
}

export const init = () => {
  // A full replacement (WebDAV sync) invalidates every window that is still
  // running a previously loaded script. The following reload (setApi('reload'))
  // creates fresh windows from the new records.
  setUserApisReplacedListener(() => { unloadAll() })
  // Only the registered WebContents identifies the provider, never script input.
  mainOn<{ status: boolean, message?: string, data?: LX.UserApi.UserApiInfo }>(USER_API_RENDERER_EVENT_NAME.init, ({ event, params }) => {
    const owner = ownerOf(event)
    if (!owner || owner.status) return
    if (!params.status || !params.data?.sources) {
      fail(owner, params.message ?? 'source init failed')
      return
    }
    report(owner, { status: true, apiInfo: { ...owner.api, sources: params.data.sources } })
  })
  mainOn<{ status: boolean, message?: string, data: { requestKey: string, result: unknown } }>(USER_API_RENDERER_EVENT_NAME.response, ({ event, params }) => {
    const key = params.data.requestKey
    const req = requests.get(key)
    if (!req || req.owner !== ownerOf(event)) return
    finish(key, req)
    if (params.status) req.resolve(params.data.result)
    else req.reject(new Error(params.message))
  })
  mainOn(USER_API_RENDERER_EVENT_NAME.openDevTools, ({ event }) => {
    const owner = ownerOf(event)
    if (owner) openDevTools(owner.api.id)
  })
  mainOn<{ data: { log: string, updateUrl?: string } }>(USER_API_RENDERER_EVENT_NAME.showUpdateAlert, ({ event, params }) => {
    const api = ownerOf(event)?.api
    if (!api?.allowShowUpdateAlert) return
    // Defence in depth: the preload already validated it, but only a public
    // HTTP(S) URL is ever forwarded to the renderer. The UI's update button is
    // stricter (trustedUpdateUrl: HTTPS only) and the update handler rechecks.
    let updateUrl: string | undefined
    try { if (params.data.updateUrl) updateUrl = safeSourceUrl(params.data.updateUrl) } catch { updateUrl = undefined }
    sendShowUpdateAlert({ id: api.id, version: api.version, name: api.name, description: api.description, log: params.data.log, updateUrl })
  })
  mainOn(USER_API_RENDERER_EVENT_NAME.getProxy, ({ event }) => {
    const owner = ownerOf(event)
    if (owner) sendEvent(owner.api.id, USER_API_RENDERER_EVENT_NAME.proxyUpdate, getProxy())
  })
}

const loadApi = async(id: string) => {
  const existing = runtimes.get(id)
  if (existing) {
    if (existing.status) sendStatusChange(existing.status)
    return
  }
  const api = getUserApis().find(item => item.id === id)
  if (!api) {
    sendStatusChange({ status: false, message: 'api not found', apiInfo: { id, name: id, description: '', allowShowUpdateAlert: false } })
    return
  }
  const runtime: Runtime = { api }
  runtimes.set(id, runtime)
  runtime.timeout = setTimeout(() => { fail(runtime, 'source init timeout') }, 20000)
  try {
    await createWindow(api, () => { fail(runtime, 'source window closed') })
  } catch (error) {
    fail(runtime, String(error))
  }
}

// Serialize window lifecycle transitions, but initialize independent providers in parallel.
let changing = Promise.resolve()
export const setApi = async(mode: string) => {
  changing = changing.catch(() => {}).then(async() => {
    const ids = [...new Set([...activeIds(global.lx.appSetting), ...getLoadBalanceApiIds(global.lx.appSetting)])]
    // Keep already-running provider windows alive during incremental changes:
    // destroying every runtime on each load-balance toggle interrupts in-flight playback.
    if (mode === 'reload') {
      for (const id of runtimes.keys()) unloadApi(id)
    } else {
      for (const id of runtimes.keys()) if (!ids.includes(id)) unloadApi(id)
    }
    await Promise.all(ids.map(loadApi))
  })
  await changing
}

export const cancelRequest = (key: string) => {
  const req = requests.get(key)
  if (!req) return
  finish(key, req)
  req.reject(new Error('Cancel request'))
  sendEvent(req.owner.api.id, USER_API_RENDERER_EVENT_NAME.cancelRequest, key)
}

export const request = async({ requestKey, data, apiId }: LX.UserApi.UserApiRequestParams): Promise<any> => {
  const id = apiId ?? activeApi(global.lx.appSetting, data.source)
  if (apiId != null && !runtimes.has(apiId)) {
    // An explicitly targeted custom source (load-balance pool or fallback) may not be
    // running yet (e.g. balanceOnly reload skipped or window crashed). Lazily start it
    // and reuse its cached init status so callers never get 'source unavailable'.
    await loadApi(apiId).catch(() => {})
  }
  const owner = runtimes.get(id)
  if (!owner?.status?.status || !owner.status.apiInfo?.sources?.[data.source as LX.Source]?.actions?.includes(data.action)) throw new Error('source unavailable')
  if (requests.has(requestKey)) throw new Error('duplicate request')
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { cancelRequest(requestKey) }, 20000)
    requests.set(requestKey, { owner, resolve, reject, timeout })
    sendEvent(id, USER_API_RENDERER_EVENT_NAME.request, { requestKey, data })
  })
}

export const getStatus = (): LX.UserApi.UserApiStatus => [...runtimes.values()].find(item => item.status?.status)?.status ?? { status: false }
export const setAllowShowUpdateAlert = (id: string, enable: boolean) => {
  const runtime = runtimes.get(id)
  if (runtime) runtime.api.allowShowUpdateAlert = enable
}
