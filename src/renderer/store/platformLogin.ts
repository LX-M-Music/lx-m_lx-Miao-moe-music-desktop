import { reactive } from '@common/utils/vueTools'
import { normalizeQQWebCookie } from '@common/qqWebCookie'
import { formatError } from '@common/utils/errorMessage'
import { isCookieValid, type CookieSource } from '@renderer/utils/cookieManager'
import { cancelLoginCookieEmbedded, loginCookie, loginCookieEmbedded, type CookieLoginResult } from '@renderer/utils/ipc'
import { appSetting, updateSetting } from './setting'
import { COOKIE_SETTING_KEYS, refreshLoginStatus } from './loginStatus'
import { clearSongListCache, clearListDetail } from './songList/action'
import { listInfo, songListRefreshTick } from './songList/state'

export type PlatformLoginMode = 'embedded' | 'browser'
interface LoginState { mode?: PlatformLoginMode, error: string, success: boolean }
interface LoginTask { mode: PlatformLoginMode, superseded: boolean, promise: Promise<CookieLoginResult | undefined> }
export const platformLoginStates = reactive<Partial<Record<CookieSource, LoginState>>>({})
const tasks = new Map<CookieSource, LoginTask>()
export const clearPlatformLoginState = (source: CookieSource) => { if (!tasks.has(source)) platformLoginStates[source] = undefined }

/**
 * After platform login (or cookie save), invalidate recommendation caches and
 * reload the song-list recommendation view so a previous "加载失败" is replaced.
 */
export const refreshAfterLogin = (source: CookieSource) => {
  clearSongListCache()
  clearListDetail()
  listInfo.key = ''
  songListRefreshTick.value++
  // QQ 首页由主进程登录快照驱动，避免在新凭据生效前请求旧账号数据。
  if (source === 'tx') return
  void import('./home').then(async({ getAndSetHomeFeed }) => {
    await getAndSetHomeFeed(source as LX.OnlineSource, true)
  }).catch(() => {})
}

// Share in-flight attempts between the home modal and platform settings.
export const loginPlatform = async(source: CookieSource, mode: PlatformLoginMode): Promise<CookieLoginResult | undefined> => {
  const current = tasks.get(source)
  if (current) {
    if (mode !== 'browser' || current.mode !== 'embedded') return
    current.superseded = true
    await cancelLoginCookieEmbedded(source)
    await current.promise.catch(() => {})
    if (tasks.has(source)) return
  }
  const state: LoginState = reactive({ mode, error: '', success: false })
  const task: LoginTask = { mode, superseded: false, promise: Promise.resolve(undefined) }
  platformLoginStates[source] = state
  tasks.set(source, task)
  task.promise = (async() => {
    try {
      const result = await (mode === 'embedded' ? loginCookieEmbedded(source) : loginCookie(source))
      if (task.superseded || tasks.get(source) !== task) return
      if (!isCookieValid(source, result.cookie)) throw new Error('[COOKIE_LOGIN_INVALID] 未获取到完整登录信息，请重新登录')
      const key = COOKIE_SETTING_KEYS[source]
      if (source === 'tx') result.cookie = normalizeQQWebCookie(result.cookie)
      await updateSetting({ [key]: result.cookie })
      if (source !== 'tx') appSetting[key] = result.cookie
      refreshLoginStatus()
      refreshAfterLogin(source)
      state.success = true
      return result
    } catch (error) {
      if (task.superseded) return
      state.error = formatError(error, '', 'COOKIE_LOGIN_FAILED')
      throw error
    } finally {
      if (tasks.get(source) === task) { tasks.delete(source); state.mode = undefined }
    }
  })()
  return task.promise
}
