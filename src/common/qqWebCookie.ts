export type QQLoginType = 'qq' | 'wechat'
export type QQLoginState = 'none' | 'incomplete' | 'checking' | 'valid' | 'expired' | 'unverified'
export interface QQLoginSnapshot { state: QQLoginState, version: number, sequence: number }
export interface QQLoginContext extends QQLoginSnapshot { cookieTag: string, pending: boolean }

// eslint-disable-next-line no-control-regex -- HTTP Cookie field values cannot contain control characters.
export const hasQQCookieValue = (value: string) => value && !/^(?:null|undefined|false)$/i.test(value) && !/[\x00-\x1f\x7f]/.test(value)
const normalizeNumericId = (value: string) => /^o?\d+$/i.test(value) && /[1-9]/.test(value)
  ? value.replace(/^o?0*(?=\d)/i, '')
  : ''

interface CookieField { name: string, value: string }

export const parseQQWebCookie = (raw: string) => {
  const fields = new Map<string, CookieField>()
  for (const item of raw.trim().replace(/^cookie\s*:\s*/i, '').split(';')) {
    const separator = item.indexOf('=')
    if (separator < 1) continue
    const name = item.slice(0, separator).trim()
    const value = item.slice(separator + 1).trim()
    if (/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) && hasQQCookieValue(value)) fields.set(name.toLowerCase(), { name, value })
  }
  const get = (name: string) => fields.get(name.toLowerCase())?.value ?? ''
  const key = get('qqmusic_key') || get('qm_keyst')
  const musicId = normalizeNumericId(get('qqmusic_uin'))
  const uin = normalizeNumericId(get('uin'))
  const qqId = musicId || uin
  const wxId = get('wxuin')
  const wechat = /^W_X/i.test(key) || /^(?:wx|wechat)$/i.test(get('login_type')) || (!!wxId && !qqId)
  const platform: QQLoginType = wechat ? 'wechat' : 'qq'
  const accountId = wechat
    ? (normalizeNumericId(wxId) || (/^[A-Za-z0-9_-]+$/.test(wxId) && !/^0+$/.test(wxId) ? wxId : '') || qqId)
    : qqId
  const complete = !!accountId && !!key
  const hasQQWebGrant = ['psrf_qqopenid', 'psrf_qqaccess_token', 'psrf_qqrefresh_token'].every(get)
  const loginSource = wechat || hasQQWebGrant ? 'web' : get('refresh_key') ? 'native' : 'unknown'
  const explicitType = get('tmeLoginType')
  const webType = wechat ? 1 : 2
  // QQ and music IDs may come from different sessions. Do not pick a write target silently.
  const conflictingAccount = !wechat && !!musicId && !!uin && musicId !== uin
  const conflictingType = loginSource === 'web' && /^[12]$/.test(explicitType) && Number(explicitType) !== webType
  const identityUncertain = conflictingAccount || conflictingType
  const tmeLoginType = identityUncertain ? undefined : /^[12]$/.test(explicitType) ? Number(explicitType) : loginSource === 'web' ? webType : undefined
  const canRenew = complete && !wechat && hasQQWebGrant && !identityUncertain
  return { fields, get, key, platform, accountId, complete, canRenew, loginSource, tmeLoginType, identityUncertain }
}

const formatFields = (fields: Map<string, CookieField>) => Array.from(fields.values(), ({ name, value }) => `${name}=${value}`).join('; ')
export const normalizeQQWebCookie = (raw: string) => formatFields(parseQQWebCookie(raw).fields)

export const mergeQQWebCookie = (raw: string, changes: Record<string, unknown>, drop: string[] = []) => {
  const { fields } = parseQQWebCookie(raw)
  for (const name of drop) fields.delete(name.toLowerCase())
  for (const [name, value] of Object.entries(changes)) {
    const text = typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : ''
    if (!hasQQCookieValue(text) || text === '0' || text.includes(';')) continue
    const key = name.toLowerCase()
    fields.set(key, { name: fields.get(key)?.name ?? name, value: text })
  }
  return formatFields(fields)
}

// Keep manually imported aliases usable by web endpoints that expect the canonical field.
export const qqWebRequestCookie = (raw: string) => {
  const { key, accountId, platform, get } = parseQQWebCookie(raw)
  return mergeQQWebCookie(raw, {
    qqmusic_key: key,
    qm_keyst: key,
    ...(platform === 'qq' ? { uin: get('uin') || accountId, qqmusic_uin: get('qqmusic_uin') || accountId } : {}),
  })
}
