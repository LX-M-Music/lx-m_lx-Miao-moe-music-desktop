import { reactive, ref } from '@common/utils/vueTools'
import type { QQLoginSnapshot, QQLoginState } from '@common/qqWebCookie'
import { COOKIE_SOURCES, hasCookie, isCookieValid, type CookieSource } from '@renderer/utils/cookieManager'
import { updateSetting, appSetting } from '@renderer/store/setting'
import { checkCookiePlaylists } from '@renderer/utils/cookiePlaylistApi'

/**
 * 各平台登录状态
 *
 * QQ 登录由主进程校验并推送快照。其他平台保留两层状态。
 * - loginStatus（启发式）：基于已保存 Cookie 的字段级校验，同步计算，用于即时渲染
 *   - valid:   Cookie 存在且包含平台必需的登录字段
 *   - invalid: Cookie 存在但缺少必需字段（过期或复制不完整）
 *   - none:    未保存 Cookie
 * - accountStatus（真实校验，对齐 LX-X 手机版 platformAccount）：
 *   调用平台接口实测 Cookie 是否仍然有效，带结果缓存（Cookie 未变化不重复请求）。
 *   - none:      未保存 Cookie
 *   - unchecked: 已保存但尚未实测
 *   - checking:  实测中
 *   - valid:     实测有效（name 为平台昵称，可能为空）
 *   - expired:   实测登录已过期
 *   - invalid:   Cookie 缺少必需字段
 *   - error:     网络等原因检查失败（不代表 Cookie 无效）
 */

export type LoginState = QQLoginState | 'invalid'
export const qqLoginVersion = ref(-1)
let qqSequence = -1

export type AccountState = 'none' | 'unchecked' | 'checking' | 'valid' | 'expired' | 'invalid' | 'error'

export interface AccountInfo {
  status: AccountState
  name?: string
}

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

export const applyQQLoginSnapshot = ({ state, version, sequence }: QQLoginSnapshot) => {
  if (sequence <= qqSequence) return
  qqSequence = sequence
  loginStatus.tx = state
  qqLoginVersion.value = version
}

export const refreshLoginStatus = () => {
  for (const source of COOKIE_SOURCES) {
    if (source === 'tx') continue
    loginStatus[source] = !hasCookie(source) ? 'none' : (isCookieValid(source) ? 'valid' : 'invalid')
    // 启发式结果同步到真实状态层：未实测前以字段级结果预填充
    const account = accountStatus[source]
    if (loginStatus[source] == 'none') {
      account.status = 'none'
      account.name = undefined
    } else if (account.status == 'none') {
      account.status = 'unchecked'
    }
  }
}

export const countValidLogin = () => COOKIE_SOURCES.filter(source => loginStatus[source] == 'valid').length

export const clearCookie = async(source: CookieSource) => {
  await updateSetting({ [COOKIE_SETTING_KEYS[source]]: '' })
  refreshLoginStatus()
}

// ---------------------------------------------------------------------------
// 真实校验（调用平台接口，结果按 Cookie 指纹缓存）
// ---------------------------------------------------------------------------

const checkedCookieFingerprints = new Map<CookieSource, string>()
const checkingPromises = new Map<CookieSource, Promise<void>>()

const fingerprint = (cookie: string) => {
  let hash = 5381
  for (let i = 0; i < cookie.length; i++) hash = ((hash << 5) + hash + cookie.charCodeAt(i)) | 0
  return String(hash)
}

const getCookie = (source: CookieSource) => appSetting[COOKIE_SETTING_KEYS[source]] ?? ''

/** 实测单个平台的 Cookie 有效性（Cookie 未变化时直接返回缓存结果） */
export const checkAccount = async(source: CookieSource, force = false): Promise<void> => {
  if (source === 'tx') return
  const cookie = getCookie(source).trim()
  if (!cookie) {
    accountStatus[source] = { status: 'none' }
    checkedCookieFingerprints.delete(source)
    return
  }
  const fp = fingerprint(cookie)
  if (!force && checkedCookieFingerprints.get(source) === fp) return
  const running = checkingPromises.get(source)
  if (running) return running

  accountStatus[source] = { status: 'checking', name: accountStatus[source].name }
  const task = (async() => {
    try {
      const result = await checkCookiePlaylists(source)
      checkedCookieFingerprints.set(source, fp)
      switch (result.status) {
        case 'success':
          accountStatus[source] = { status: 'valid' }
          break
        case 'login_expired':
          accountStatus[source] = { status: 'expired' }
          break
        case 'invalid_cookie':
          accountStatus[source] = { status: 'invalid' }
          break
        case 'missing_cookie':
          accountStatus[source] = { status: 'none' }
          break
        default:
          accountStatus[source] = { status: 'error' }
      }
    } catch {
      accountStatus[source] = { status: 'error' }
    } finally {
      checkingPromises.delete(source)
    }
  })()
  checkingPromises.set(source, task)
  return task
}

/** 实测所有已保存 Cookie 的平台（启动 / 打开登录弹窗时调用） */
export const checkAllAccounts = async(force = false): Promise<void> => {
  await Promise.all(COOKIE_SOURCES.map(async(source) => { await checkAccount(source, force).catch(() => {}) }))
}
