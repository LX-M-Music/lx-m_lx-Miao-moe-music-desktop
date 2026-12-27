import { normalizeQQWebCookie, parseQQWebCookie } from './qqWebCookie'

export const COOKIE_PLATFORMS = ['tx', 'wy', 'kg'] as const
export type CookiePlatform = typeof COOKIE_PLATFORMS[number]
export type CookieFields = Record<string, unknown>
export type CookieIdentity = { accountId: string, accountKind?: 'qq' | 'wechat' }
export type CookieProof = { status: 'valid', identity: CookieIdentity } | { status: 'invalid' | 'unknown' }
export type CookieSide = { kind: 'empty' | 'invalid' | 'native' } |
  { kind: 'logout', identity?: CookieIdentity } |
  { kind: 'cookie', cookie: string, proof?: CookieProof, issuedAt?: number, expiresAt?: number, explicitLogin?: boolean }
export const isRecord = (v: unknown): v is CookieFields => !!v && typeof v === 'object' && !Array.isArray(v)

export const parseCookieFields = (raw: string) => {
  const fields = new Map<string, string>()
  for (const item of raw.trim().replace(/^cookie\s*:\s*/i, '').split(';')) {
    const i = item.indexOf('=')
    if (i < 1) continue
    const name = item.slice(0, i).trim()
    const value = item.slice(i + 1).trim()
    // Reject control characters, placeholders and ambiguous malformed headers.
    // eslint-disable-next-line no-control-regex
    if (/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) && value && !/^(?:null|undefined|false)$/i.test(value) && !/[\x00-\x1f\x7f]/.test(value)) fields.set(name, value)
  }
  return fields
}
const format = (fields: Map<string, string>) => [...fields].map(([k, v]) => k + '=' + v).join('; ')
const validId = (id: unknown) => typeof id === 'string' && /^[a-z0-9_-]{1,40}$/i.test(id) && !/^0+$/.test(id)
const numericId = (id: string) => /^\d+$/.test(id) && /[1-9]/.test(id)

export const readKugouCredential = (raw: string) => {
  const fields = parseCookieFields(raw)
  let nested = fields.get('KuGoo') ?? ''
  // A captured browser Cookie may encode the entire account query or only each field.
  if (!nested.includes('=')) try { nested = decodeURIComponent(nested) } catch {}
  const account = new URLSearchParams(nested.replace(/^"|"$/g, '').replace(/\+/g, '%2B'))
  const nestedId = account.get('KugooID') ?? account.get('KugouID') ?? ''
  const nestedToken = account.get('t') ?? ''
  const ids = [fields.get('userid'), fields.get('KugooID'), nestedId].filter(Boolean)
  const tokens = [fields.get('token'), fields.get('t'), nestedToken].filter(Boolean)
  const userid = ids[0] ?? ''
  const token = tokens[0] ?? ''
  if (!numericId(userid) || !token || new Set(ids).size !== 1 || new Set(tokens).size !== 1) return
  const appid = Number(account.get('a_id') ?? fields.get('a_id') ?? 1005)
  return {
    fields, userid, token,
    // Both clients accept this pair; retain all original device/cookie fields.
    mid: fields.get('kg_mid') ?? fields.get('mid') ?? '-',
    dfid: fields.get('kg_dfid') ?? fields.get('dfid') ?? '-',
    appid: appid === 1010 || appid === 1014 ? appid : 1005,
  }
}

const epoch = (value: string) => /^\d{10}$/.test(value) ? Number(value) * 1000 : undefined
export const qqExpiry = (parsed: ReturnType<typeof parseQQWebCookie>) => {
  const issuedAt = epoch(parsed.get('psrf_musickey_createtime'))
  const lifetime = Number(parsed.get('key_expires_in') || parsed.get('keyExpiresIn'))
  const expiresAt = epoch(parsed.get('psrf_musickey_expiresAt')) ??
    (issuedAt && Number.isSafeInteger(lifetime) && lifetime > 0 ? issuedAt + lifetime * 1000 : undefined)
  return { issuedAt, expiresAt: Number.isSafeInteger(expiresAt) ? expiresAt : undefined }
}

export const projectCookie = (platform: CookiePlatform, raw: unknown, source?: unknown): CookieSide => {
  if (raw === undefined || raw === '') return { kind: 'empty' }
  if (typeof raw !== 'string' || !raw.trim()) return { kind: 'invalid' }
  if (platform === 'tx') {
    const parsed = parseQQWebCookie(raw)
    if (source === 'native' || parsed.get('refresh_key') || parsed.loginSource === 'native') return { kind: 'native' }
    if ((source !== undefined && source !== '' && source !== 'web') || parsed.identityUncertain ||
      !parsed.complete || !validId(parsed.accountId) || (source !== 'web' && parsed.loginSource !== 'web')) return { kind: 'invalid' }
    return { kind: 'cookie', cookie: normalizeQQWebCookie(raw), ...qqExpiry(parsed) }
  }
  const fields = parseCookieFields(raw)
  if (platform === 'wy') return fields.has('MUSIC_U') ? { kind: 'cookie', cookie: format(fields) } : { kind: 'invalid' }
  const kg = readKugouCredential(raw)
  if (!kg) return { kind: 'invalid' }
  // Mobile protocol reads the flat userid/token names. Desktop accepts either representation.
  fields.set('userid', kg.userid)
  fields.set('token', kg.token)
  if (kg.mid !== '-') fields.set('mid', kg.mid)
  if (kg.dfid !== '-') fields.set('dfid', kg.dfid)
  if (kg.appid !== 1005) fields.set('a_id', String(kg.appid))
  return { kind: 'cookie', cookie: format(fields) }
}

export const parseLogout = (platform: CookiePlatform, value: unknown): CookieIdentity | undefined => {
  if (!isRecord(value) || !validId(value.accountId)) return
  if (platform === 'tx' && value.accountKind !== 'qq' && value.accountKind !== 'wechat') return
  return { accountId: value.accountId as string, ...(platform === 'tx' ? { accountKind: value.accountKind as 'qq' | 'wechat' } : {}) }
}
export const remoteCookie = (platform: CookiePlatform, data: CookieFields, loggedOut: CookieFields) => {
  const logout = parseLogout(platform, loggedOut[platform])
  if (logout) return { kind: 'logout', identity: logout } satisfies CookieSide
  return projectCookie(platform, data[`common.${platform}_cookie`], platform === 'tx' ? data['common.tx_cookie_source'] : undefined)
}
export const sameCookieIdentity = (a?: CookieIdentity, b?: CookieIdentity) =>
  !!a && !!b && a.accountId === b.accountId && a.accountKind === b.accountKind
export const cookieIdentity = (side: CookieSide) => side.kind === 'logout' ? side.identity : side.kind === 'cookie' && side.proof?.status === 'valid' ? side.proof.identity : undefined
export const cookieSelectable = (side: CookieSide) => side.kind === 'logout' ? !!side.identity : side.kind === 'cookie' && side.proof?.status === 'valid'
export interface CookieBaseline { local: string, remote: string }
export interface RenewalIntent { before: string, after: string, observedRemote?: string }
export type CookieDirection = 'upload' | 'download' | 'equal' | 'hold' | 'conflict' | 'unavailable'
export const chooseCookieDirection = (L: CookieSide, R: CookieSide, lHash: string, rHash: string, previous?: CookieBaseline,
  mode: 'sync' | 'upload' | 'download' | 'inspect' | 'resolve' = 'sync', renewal?: RenewalIntent): CookieDirection => {
  if (L.kind === 'native' || R.kind === 'native') return 'hold'
  if (lHash === rHash && L.kind !== 'invalid') return 'equal'
  if (L.kind === 'empty' && R.kind === 'logout' && previous?.local === lHash && previous.remote === rHash) return 'equal'
  const unknown = (side: CookieSide) => side.kind === 'cookie' && (!side.proof || side.proof.status === 'unknown')
  if (unknown(L) || unknown(R)) return 'unavailable'
  const same = sameCookieIdentity(cookieIdentity(L), cookieIdentity(R))
  const invalid = (side: CookieSide) => side.kind === 'invalid' || side.kind === 'cookie' && side.proof?.status === 'invalid'
  if (L.kind === 'logout' || R.kind === 'logout') {
    if (L.kind === 'logout' && !L.identity) return cookieSelectable(R) && (previous?.local !== lHash || previous?.remote !== rHash) ? 'conflict' : 'hold'
    if (L.kind === 'logout' && R.kind === 'logout') return same ? 'equal' : 'conflict'
    if (L.kind === 'empty' || R.kind === 'empty') return L.kind === 'logout' ? 'upload' : 'download'
    if (invalid(L) || invalid(R)) return 'hold'
    if (!same) return 'conflict'
    if (L.kind === 'logout') return 'upload'
    if (R.kind === 'logout' && L.kind === 'cookie' && L.explicitLogin) return previous?.remote === rHash ? 'upload' : 'conflict'
    return 'download'
  }
  const l = cookieSelectable(L), r = cookieSelectable(R)
  if (l && r && !same) return 'conflict'
  if (l && r && renewal?.after === lHash && (rHash === renewal.before || rHash === renewal.observedRemote ||
      (renewal.observedRemote === undefined && previous?.remote === rHash))) return 'upload'
  if (mode === 'upload') return l ? 'upload' : 'hold'
  if (mode === 'download') return r ? 'download' : 'hold'
  if (!l && !r) return 'hold'
  if (!l || !r) return l ? 'upload' : 'download'
  if (L.kind !== 'cookie' || R.kind !== 'cookie') return 'hold'
  if (L.expiresAt && R.expiresAt && L.expiresAt !== R.expiresAt) return L.expiresAt > R.expiresAt ? 'upload' : 'download'
  if (previous?.remote === rHash && previous.local !== lHash) return 'upload'
  return 'download'
}
