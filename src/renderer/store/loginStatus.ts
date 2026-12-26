import { reactive, ref, watch } from '@common/utils/vueTools'
import { COOKIE_SOURCES, hasCookie, isCookieValid, type CookieSource } from '@renderer/utils/cookieManager'
import { updateSetting, appSetting } from '@renderer/store/setting'
import { checkCookiePlaylists, type CookiePlaylistCheck } from '@renderer/utils/cookieSync'
import { clearWebDAVCookie } from '@renderer/utils/ipc'
import type { QQLoginSnapshot, QQLoginState } from '@common/qqWebCookie'

// QQ is verified by the main process. Other platforms also expose the upstream API check.
export type LoginState = QQLoginState | 'invalid'
export type AccountState = 'none' | 'unchecked' | 'checking' | 'valid' | 'expired' | 'invalid' | 'error'
export interface AccountInfo {
  status: AccountState
  name?: string
}
export const qqLoginVersion = ref(-1)
let qqSequence = -1

export const COOKIE_SETTING_KEYS: Record<CookieSource, 'cookie.wy' | 'cookie.tx' | 'cookie.kg' | 'cookie.kw' | 'cookie.mg'> = {
  wy: 'cookie.wy',
  tx: 'cookie.tx',
  kg: 'cookie.kg',
  kw: 'cookie.kw',
  mg: 'cookie.mg',
}

export const loginStatus = reactive<Record<CookieSource, LoginState>>({
  wy: 'none',
  tx: 'none',
  kg: 'none',
  kw: 'none',
  mg: 'none',
})

export const accountStatus = reactive<Record<CookieSource, AccountInfo>>({
  wy: { status: 'none' },
  tx: { status: 'none' },
  kg: { status: 'none' },
  kw: { status: 'none' },
  mg: { status: 'none' },
})

const checkedCookies = new Map<CookieSource, string>()
const checkingPromises = new Map<CookieSource, { cookie: string, promise: Promise<void> }>()
const getCookie = (source: CookieSource) => (appSetting?.[COOKIE_SETTING_KEYS[source]] ?? '').trim()

export const applyQQLoginSnapshot = ({ state, version, sequence }: QQLoginSnapshot) => {
  if (sequence < qqSequence) return
  qqSequence = sequence
  loginStatus.tx = state
  qqLoginVersion.value = version
}

export const refreshLoginStatus = () => {
  for (const source of COOKIE_SOURCES) {
    if (source === 'tx') continue
    loginStatus[source] = !hasCookie(source) ? 'none' : (isCookieValid(source) ? 'valid' : 'invalid')
    const cookie = getCookie(source)
    if (loginStatus[source] === 'none') {
      checkedCookies.delete(source)
      checkingPromises.delete(source)
      accountStatus[source] = { status: 'none' }
    } else if (checkedCookies.get(source) !== cookie && checkingPromises.get(source)?.cookie !== cookie) {
      checkedCookies.delete(source)
      checkingPromises.delete(source)
      accountStatus[source] = { status: loginStatus[source] === 'invalid' ? 'invalid' : 'unchecked' }
    }
  }
}

// WebDAV or login can change saved credentials while a status dialog is open.
watch(() => COOKIE_SOURCES.filter(source => source !== 'tx').map(getCookie), refreshLoginStatus, { flush: 'sync' })

export const countValidLogin = () => COOKIE_SOURCES.filter(source => loginStatus[source] == 'valid').length

export const clearCookie = async(source: CookieSource) => {
  if (source === 'tx' || source === 'wy' || source === 'kg') {
    if (!await clearWebDAVCookie(source)) return
  }
  else await updateSetting({ [COOKIE_SETTING_KEYS[source]]: '' })
  refreshLoginStatus()
}


// Record the result from the existing manual playlist check; do not request it again.
export const recordAccountCheck = (source: CookieSource, cookie: string, status: CookiePlaylistCheck['status']) => {
  if (source === 'tx' || getCookie(source) !== cookie.trim()) return
  checkingPromises.delete(source)
  const checked = { success: 'valid', login_expired: 'expired', invalid_cookie: 'invalid', missing_cookie: 'none', failed: 'error' } as const
  if (status === 'failed') checkedCookies.delete(source)
  else checkedCookies.set(source, cookie.trim())
  accountStatus[source] = { status: checked[status] }
}

export const checkAccount = async(source: CookieSource, force = false): Promise<void> => {
  // QQ's snapshot, validation, and expiry/renewal remain owned by the main process.
  if (source === 'tx') return
  const cookie = getCookie(source)
  if (!cookie) {
    recordAccountCheck(source, cookie, 'missing_cookie')
    return
  }
  if (!force && checkedCookies.get(source) === cookie) return
  const running = checkingPromises.get(source)
  if (running?.cookie === cookie) return running.promise
  accountStatus[source] = { status: 'checking' }
  const task = { cookie, promise: Promise.resolve() }
  checkingPromises.set(source, task)
  task.promise = (async() => {
    try {
      const result = await checkCookiePlaylists(source)
      if (checkingPromises.get(source) === task) recordAccountCheck(source, cookie, result.status)
    } catch {
      if (checkingPromises.get(source) === task) recordAccountCheck(source, cookie, 'failed')
    } finally {
      if (checkingPromises.get(source) === task) checkingPromises.delete(source)
    }
  })()
  return task.promise
}

export const checkAllAccounts = (force = false): Promise<void> =>
  Promise.all(COOKIE_SOURCES.map(source => checkAccount(source, force))).then(() => {})
