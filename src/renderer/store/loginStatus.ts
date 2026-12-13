import { reactive, ref } from '@common/utils/vueTools'
import { COOKIE_SOURCES, hasCookie, isCookieValid, type CookieSource } from '@renderer/utils/cookieManager'
import { updateSetting } from '@renderer/store/setting'
import { getQQLoginContext } from '@renderer/utils/ipc'
import type { QQLoginSnapshot, QQLoginState } from '@common/qqWebCookie'

// QQ is verified by the main process; other platforms retain structural checks.
export type LoginState = QQLoginState | 'invalid'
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
  }
  void getQQLoginContext().then(applyQQLoginSnapshot, () => {})
}

export const countValidLogin = () => COOKIE_SOURCES.filter(source => loginStatus[source] == 'valid').length

export const clearCookie = async(source: CookieSource) => {
  await updateSetting({ [COOKIE_SETTING_KEYS[source]]: '' })
  refreshLoginStatus()
}
