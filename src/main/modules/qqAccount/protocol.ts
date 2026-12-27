import { request } from '@common/utils/request'
import { log } from '@common/utils'
import { hasQQCookieValue, mergeQQWebCookie, parseQQWebCookie } from '@common/qqWebCookie'
import { hasQQLoginRejection, QQ_WEB_CGI_URL, qqWebHeaders } from '@common/qqWebProtocol'

export type QQIdentityResult = 'valid' | 'invalid' | 'mismatch' | 'unknown'
export type QQRenewalResult = { cookie: string } | 'declined' | 'mismatch' | 'unknown'
type QQCredential = ReturnType<typeof parseQQWebCookie>
const maxRequestTime = 30_000

interface QQMusicResponse {
  code?: number
  req_0?: { code?: number, data?: Record<string, unknown> }
}

const positiveInt = (value: unknown): number => {
  const n = typeof value === 'number' || typeof value === 'string' ? Number(value) : 0
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

const matchingId = (raw: unknown, expected: string) => {
  if (!(typeof raw === 'string' || (typeof raw === 'number' && Number.isSafeInteger(raw)))) return false
  return String(raw).replace(/^o?0*(?=\d)/i, '') === expected
}

// QQ expects the numeric field as a JSON number; keep all digits, including on older Electron.
const withNumericId = (name: 'uin' | 'musicid', id: string, data: Record<string, unknown>) =>
  /^\d+$/.test(id) ? `{"${name}":${id.replace(/^0+(?=\d)/, '')},${JSON.stringify(data).slice(1)}` : JSON.stringify({ [name]: id, ...data })

// Preserve integer IDs before JSON.parse rounds them; quoted values are left untouched.
const readQQResponse = (raw: Uint8Array) => {
  if (raw.length > 512 * 1024) return
  const text = Buffer.from(raw).toString('utf8')
  try {
    return JSON.parse(text.replace(/"(?:\\.|[^"\\])*"|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
      (token, number: string | undefined) => number && /^-?\d+$/.test(number) && !Number.isSafeInteger(Number(number)) ? JSON.stringify(number) : token,
    )) as QQMusicResponse
  } catch { return undefined }
}

const safeCode = (value: unknown) => Number.isSafeInteger(value) ? value : undefined
const post = async(phase: 'verify' | 'renew', credential: QQCredential, cookie: string, text: string) => {
  const { raw, statusCode } = await request(QQ_WEB_CGI_URL, {
    method: 'POST',
    text,
    headers: qqWebHeaders(cookie),
    needRaw: true,
    timeout: maxRequestTime,
    maxRedirect: 0,
    retryNum: 0,
  })
  const body = raw ? readQQResponse(raw) : undefined
  log.info('qq-login-response', { phase, login: credential.platform, statusCode, code: safeCode(body?.code), operationCode: safeCode(body?.req_0?.code) })
  return { body, statusCode }
}

const comm = (credential: QQCredential) => ({
  ct: 24,
  cv: 0,
  format: 'json',
  authst: credential.key,
  tmeLoginType: (credential.loginSource === 'web' ? credential.tmeLoginType : undefined) ?? (credential.platform === 'wechat' ? 1 : 2),
})

export interface QQIdentityProof { result: QQIdentityResult, accountId?: string }
export const verifyQQWebIdentityProof = async(cookie: string): Promise<QQIdentityProof> => {
  const credential = parseQQWebCookie(cookie)
  if (!credential.complete) return { result: 'invalid' }
  if (credential.identityUncertain) return { result: 'unknown' }
  const req = { module: 'music.UserInfo.userInfoServer', method: 'GetLoginUserInfo', param: {} }
  const { body, statusCode } = await post('verify', credential, cookie, `{"comm":${withNumericId('uin', credential.accountId, comm(credential))},"req_0":${JSON.stringify(req)}}`)
  if (statusCode === 401) return { result: 'invalid' }
  if (statusCode !== 200) return { result: 'unknown' }
  const result = body?.req_0
  if (hasQQLoginRejection(body?.code, body?.code === 0 ? result?.code : undefined)) return { result: 'invalid' }
  if (body?.code !== 0 || result?.code !== 0) return { result: 'unknown' }
  const info = result.data?.info as Record<string, unknown> | undefined
  const suppliedId = info?.str_musicid ?? info?.uin ?? info?.musicid
  // An unsafe Number has already lost precision; do not equate a rounded ID to the account.
  if (suppliedId != null) return matchingId(suppliedId, credential.accountId)
    ? { result: 'valid', accountId: credential.accountId } : { result: 'mismatch' }
  return { result: typeof info?.nick === 'string' && info.nick.trim() ? 'valid' : 'unknown' }
}

export const verifyQQWebIdentity = async(cookie: string, requireAccountId = false): Promise<QQIdentityResult> => {
  const proof = await verifyQQWebIdentityProof(cookie)
  return requireAccountId && proof.result === 'valid' && !proof.accountId ? 'unknown' : proof.result
}

export const renewQQWebCookie = async(cookie: string): Promise<QQRenewalResult> => {
  const credential = parseQQWebCookie(cookie)
  if (!credential.canRenew) return 'declined'
  const { accountId, get } = credential
  const params = withNumericId('musicid', accountId, {
    onlyNeedAccessToken: 0,
    forceRefreshToken: 0,
    psrf_qqopenid: get('psrf_qqopenid'),
    refresh_token: get('psrf_qqrefresh_token'),
    access_token: get('psrf_qqaccess_token'),
    expired_at: positiveInt(get('psrf_access_token_expiresAt')),
    musickey: credential.key,
    musickeyCreateTime: positiveInt(get('psrf_musickey_createtime')),
    unionid: get('psrf_qqunionid'),
    str_musicid: accountId,
    encryptUin: get('euin'),
  })
  const payload = `{"comm":${withNumericId('uin', accountId, comm(credential))},"req_0":{"module":"QQConnectLogin.LoginServer","method":"QQLogin","param":${params}}}`
  const { body, statusCode } = await post('renew', credential, cookie, payload)
  const result = body?.req_0
  const data = result?.data
  const code = safeCode(body?.code === 0 ? result?.code : body?.code)
  if (statusCode === 401 || (statusCode === 200 && code !== undefined && code !== 0)) return 'declined'
  if (statusCode !== 200 || body?.code !== 0 || result?.code !== 0 || typeof data?.musickey !== 'string' || !hasQQCookieValue(data.musickey.trim()) || data.musickey.trim() === '0' || data.musickey.includes(';')) return 'unknown'
  const suppliedId = data.str_musicid ?? data.musicid
  if (suppliedId != null && !matchingId(suppliedId, accountId)) return 'mismatch'
  if (typeof data.openid === 'string' && data.openid && data.openid !== get('psrf_qqopenid')) return 'mismatch'
  const created = positiveInt(data.musickeyCreateTime)
  const lifetime = positiveInt(data.keyExpiresIn ?? data.key_expires_in)
  const renewedKey = data.musickey.trim() !== credential.key || (created > 0 && created !== positiveInt(get('psrf_musickey_createtime')))
  const refreshed = mergeQQWebCookie(cookie, {
    qqmusic_key: data.musickey,
    qm_keyst: data.musickey,
    psrf_qqopenid: data.openid,
    psrf_qqaccess_token: data.access_token,
    psrf_qqrefresh_token: data.refresh_token,
    psrf_access_token_expiresAt: data.expired_at,
    psrf_musickey_createtime: data.musickeyCreateTime,
    psrf_qqunionid: data.unionid,
    psrf_musickey_expiresAt: created && lifetime ? created + lifetime : undefined,
    euin: data.encryptUin,
  }, renewedKey ? [
    'psrf_musickey_expiresAt', 'keyExpiresIn', 'key_expires_in',
    ...(!created ? ['psrf_musickey_createtime'] : []),
  ] : [])
  return { cookie: refreshed }
}
