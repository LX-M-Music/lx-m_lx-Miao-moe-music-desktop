import { createHash } from 'node:crypto'
import getStore from '@main/utils/store'
import {
  COOKIE_PLATFORMS, parseCookieFields, projectCookie, remoteCookie, isRecord, cookieIdentity, cookieSelectable, sameCookieIdentity, chooseCookieDirection,
  type CookiePlatform, type CookieFields, type CookieSide, type CookieIdentity, type CookieProof, type CookieBaseline, type RenewalIntent,
} from '@common/webdavCookie'
import { createClient, type RemoteFile } from './client'
import { hash } from './data'
import { WebDAVError } from './errors'
import { verifyCookieIdentity } from './cookieIdentity'

type Client = ReturnType<typeof createClient>
type Mode = LX.WebDAV.Operation
type Conflict = LX.WebDAV.CookieConflict
type Choices = Partial<Record<CookiePlatform, 'local' | 'remote'>>
type Intent = { kind: 'login', after: string } | { kind: 'logout', identity?: CookieIdentity } | ({ kind: 'renewal', identity: CookieIdentity, explicitLogin?: boolean } & RenewalIntent)
interface PlatformRecord { pair?: CookieBaseline, conflicts?: Conflict, identity?: CookieIdentity, intent?: Intent, webRaw?: string }
interface FileRecord { seen?: boolean, platforms: Partial<Record<CookiePlatform, PlatformRecord>> }
interface Outcome {
  localHash: string
  remoteHash?: string
  proof?: CookieProof
  conflict: boolean
  read?: RemoteFile
  deferredUpload?: boolean
}
interface Result {
  uploaded: boolean
  downloaded: boolean
  conflicts: Conflict[]
  failed: boolean
  skipped?: CookiePlatform[]
  error?: LX.WebDAV.ErrorCode
  outcomes: Partial<Record<CookiePlatform, Outcome>>
}
interface Options {
  client: Client
  target: string
  mode: Mode
  isCurrent: () => boolean
  choices?: Choices
  expected?: Conflict[]
  platform?: CookiePlatform
  preflight?: boolean
  read?: RemoteFile
  publication?: { identity: CookieIdentity, cookie: string, read?: RemoteFile }
}

const field = (p: CookiePlatform) => `cookie.${p}` as const
const mobileField = (p: CookiePlatform) => `common.${p}_cookie` as const
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const sideHash = (side: CookieSide) => side.kind === 'cookie' ? digest(['cookie', [...parseCookieFields(side.cookie)].sort(([a],[b]) => a.localeCompare(b))]) :
  side.kind === 'logout' ? digest(['logout', side.identity?.accountId, side.identity?.accountKind]) : digest([side.kind])
const store = () => getStore('webdav', false)
const getFileRecord = (target: string): FileRecord => store().get<Record<string, FileRecord>>('cookieTargets')?.[target] ?? { platforms: {} }
const getPlatformRecord = (target: string, p: CookiePlatform): PlatformRecord => getFileRecord(target).platforms[p] ?? {}
const commitRecord = (target: string, p: CookiePlatform, changes: Partial<PlatformRecord>, seen?: boolean) => {
  const existing = getFileRecord(target)
  const prior = existing.platforms[p] ?? {}
  if ((!seen || existing.seen) && JSON.stringify(prior) === JSON.stringify({ ...prior, ...changes })) return Promise.resolve()
  return store().update(data => {
  const targets = data.cookieTargets ?? {}
  const previous = targets[target] ?? { platforms: {} }
  return { ...data, cookieTargets: { ...targets, [target]: {
    ...previous, ...(seen ? { seen: true } : {}), platforms: { ...previous.platforms, [p]: { ...previous.platforms[p], ...changes } },
  } } }
  })
}
const markSeen = (target: string) => store().update(data => {
  const targets = data.cookieTargets ?? {}
  return { ...data, cookieTargets: { ...targets, [target]: { platforms: {}, ...targets[target], seen: true } } }
})
const localRaw = (p: CookiePlatform) => global.lx.appSetting[field(p)]
const readLocal = (p: CookiePlatform, record: PlatformRecord): CookieSide => {
  const raw = localRaw(p)
  if (!raw && record.intent?.kind === 'logout') return { kind: 'logout', identity: record.intent.identity }
  const side = projectCookie(p, raw, p === 'tx' && record.webRaw === digest(raw) ? 'web' : undefined)
  if (side.kind === 'cookie') side.explicitLogin = (record.intent?.kind === 'login' ||
    (record.intent?.kind === 'renewal' && !!record.intent.explicitLogin)) && record.intent.after === sideHash(side)
  return side
}
const check = (current: () => boolean) => { if (!current()) throw new WebDAVError('local_changed') }

const parse = (remote: RemoteFile) => {
  if (remote.content === null) return { envelope: {} as CookieFields, data: {} as CookieFields, cookies: {} as CookieFields, logout: {} as CookieFields }
  let envelope: unknown
  try { envelope = JSON.parse(remote.content) } catch { throw new WebDAVError('invalid_data') }
  if (!isRecord(envelope) || (envelope.version !== undefined && envelope.version !== '3') || !isRecord(envelope.data)) throw new WebDAVError('invalid_data')
  const { cookies, loggedOut } = envelope.data
  if (cookies !== undefined && !isRecord(cookies) || loggedOut !== undefined && !isRecord(loggedOut)) throw new WebDAVError('invalid_data')
  return { envelope, data: envelope.data, cookies: (cookies ?? {}) as CookieFields, logout: (loggedOut ?? {}) as CookieFields }
}
const label = { tx: 'QQ 音乐', wy: '网易云音乐', kg: '酷狗音乐' }
const describe = (p: CookiePlatform, side: CookieSide) => {
  const identity = cookieIdentity(side)
  const account = identity ? ' · 尾号 ' + identity.accountId.slice(-Math.min(4, Math.max(2, identity.accountId.length - 1))) : ''
  const kind = identity?.accountKind ? identity.accountKind === 'qq' ? ' · QQ 登录' : ' · 微信登录' : ''
  if (side.kind === 'logout') return label[p] + ' · 已退出' + (side.identity ? kind + account : ' · 仅保持本机退出，不修改云端')
  if (side.kind !== 'cookie') return label[p] + ' · 无可同步凭证'
  const expiry = side.expiresAt ? ' · 到期 ' + new Date(side.expiresAt).toLocaleDateString() : ''
  const issued = side.issuedAt ? ' · 签发 ' + new Date(side.issuedAt).toLocaleDateString() : ''
  const state = side.proof?.status === 'invalid' ? ' · 登录失效' : side.proof?.status === 'unknown' ? ' · 未验证' : ''
  return label[p] + kind + account + issued + expiry + state
}
const failure = (result: Result, error: LX.WebDAV.ErrorCode) => {
  result.failed = true
  result.error ??= error
}
const freshResult = (): Result => ({ uploaded: false, downloaded: false, failed: false, conflicts: [], outcomes: {} })

// This is the only Cookie file executor, used for ordinary sync and renewal. Do not log raw credentials.
// A due QQ renewal owns only QQ, never all Cookie platforms. Ordinary work may compare
// the predecessor for a joining preflight, but cannot publish it while renewal is pending.
let qqRenewal: { target: string, current: () => boolean, ready: boolean, publishing: boolean } | undefined
const renewalClaim = (options: Options, p: CookiePlatform) =>
  p === 'tx' && options.mode === 'sync' && !options.preflight && !options.publication &&
    qqRenewal?.target === options.target && qqRenewal.current() ? qqRenewal : undefined

const execute = async(options: Options, retried = false): Promise<Result> => {
  const { target, client, mode, isCurrent } = options
  const result = freshResult()
  check(isCurrent)
  const beforeFile = getFileRecord(target)
  const remote = options.publication?.read ?? options.read ?? await client.read()
  check(isCurrent)
  if (remote.content === null && (beforeFile.seen && mode !== 'upload' || mode === 'download')) throw new WebDAVError('missing_remote')
  const parsed = parse(remote)
  const cookies = { ...parsed.cookies }
  const logout = { ...parsed.logout }
  const uploads: Array<{ p: CookiePlatform, side: CookieSide, hash: string, current: () => boolean }> = []
  const perPlatform = options.platform ? [options.platform] : COOKIE_PLATFORMS
  const verify = async(p: CookiePlatform, side: CookieSide) => side.kind !== 'cookie' ? side :
    { ...side, proof: await verifyCookieIdentity(p, side.cookie) } satisfies CookieSide

  for (const p of perPlatform) {
    check(isCurrent)
    if (renewalClaim(options, p)?.ready) continue
    const record = getPlatformRecord(target, p)
    const raw = localRaw(p)
    const credential = global.lx.event_app.cookieCredential(p)
    const stillCurrent = () => isCurrent() && global.lx.event_app.cookieCredential(p).version === credential.version &&
      !global.lx.event_app.cookieCredential(p).pending && localRaw(p) === raw
    if (!stillCurrent()) { failure(result, 'local_changed'); continue }
    let L = readLocal(p, record)
    let R = remoteCookie(p, parsed.cookies, parsed.logout)
    const lHash = sideHash(L), rHash = sideHash(R)
    const outcome: Outcome = result.outcomes[p] = { localHash: lHash, conflict: false, read: remote }
    const renewal = record.intent?.kind === 'renewal' ? record.intent : undefined
    const publication = options.publication
    if (L.kind === 'native' || R.kind === 'native') {
      if (record.conflicts) await commitRecord(target, p, { conflicts: undefined }, remote.content !== null)
      continue
    }
    const observed = L.kind === 'cookie' && renewal?.after === lHash && renewal.observedRemote === rHash &&
      (R.kind === 'empty' || R.kind === 'cookie')
    if (lHash !== rHash && !(L.kind === 'empty' && R.kind === 'logout' && record.pair?.local === lHash && record.pair.remote === rHash)) {
      const left = L.kind === 'cookie' && publication?.cookie === L.cookie
        ? Promise.resolve({ ...L, proof: { status: 'valid', identity: publication.identity } } satisfies CookieSide) : verify(p, L)
      // An explicitly verified renewal of the observed predecessor need not query the old key again.
      if (observed) {
        L = await left
        if (L.kind !== 'cookie' || L.proof?.status !== 'valid') R = await verify(p, R)
      } else [L, R] = await Promise.all([left, verify(p, R)])
    }
    if (!stillCurrent()) { failure(result, 'local_changed'); continue }
    if (L.kind === 'cookie') outcome.proof = L.proof
    let direction = observed && L.kind === 'cookie' && L.proof?.status === 'valid' ? 'upload' as const :
      chooseCookieDirection(L, R, lHash, rHash, record.pair, mode === 'test' ? 'sync' : mode, renewal)
    if (direction === 'unavailable') {
      // An old choice is not proof that both current sessions can still be safely compared.
      // Keep a previous conflict rather than letting a selected, newly verified side overwrite the other.
      if (record.conflicts) { result.conflicts.push(record.conflicts); outcome.conflict = true }
      failure(result, 'network')
      continue
    }
    // A no-longer-actionable conflict must not survive when credentials are both expired, native, or equal.
    if (direction === 'hold' || (direction === 'equal' && (mode === 'inspect' || mode === 'resolve'))) {
      if (record.conflicts) await commitRecord(target, p, { conflicts: undefined }, remote.content !== null)
      continue
    }
    const localOnlyLogout = L.kind === 'logout' && !L.identity
    const localSelectable = localOnlyLogout || cookieSelectable(L)
    const row = (): Conflict => ({ platform: p, local: describe(p, L), remote: describe(p, R),
      localHash: lHash, remoteHash: rHash, localMissing: !localSelectable, remoteMissing: !cookieSelectable(R) })
    if (mode === 'resolve' && options.choices?.[p]) {
      const chosen = options.choices[p]
      const expected = options.expected?.find(item => item.platform === p)
      if (!expected || expected.localHash !== lHash || expected.remoteHash !== rHash ||
        !(chosen === 'local' ? localSelectable : cookieSelectable(R))) {
        result.conflicts.push(row()); outcome.conflict = true; failure(result, 'remote_changed')
        await commitRecord(target, p, { conflicts: row() }, remote.content !== null)
        continue
      }
      if (chosen === 'local' && localOnlyLogout) {
        // No verified account to log out remotely. Remember this exact pair while keeping the local logout intent.
        await commitRecord(target, p, { pair: { local: lHash, remote: rHash }, conflicts: undefined, identity: undefined }, remote.content !== null)
        continue
      }
      direction = chosen === 'local' ? 'upload' : 'download'
    } else if (direction === 'conflict') {
      result.conflicts.push(row()); outcome.conflict = true
      await commitRecord(target, p, { conflicts: row() }, remote.content !== null)
      continue
    }
    if ((mode === 'upload' && direction === 'download') || (mode === 'download' && direction === 'upload')) {
      (result.skipped ??= []).push(p)
      if (record.conflicts) await commitRecord(target, p, { conflicts: undefined }, remote.content !== null)
      continue
    }
    if ((publication && direction === 'download') || mode === 'inspect' || (mode === 'resolve' && !options.choices?.[p])) continue

    try {
      if (direction === 'equal') {
        outcome.remoteHash = rHash
        if (record.pair?.local !== lHash || record.pair?.remote !== rHash || record.intent || record.conflicts)
          await commitRecord(target, p, { pair: { local: lHash, remote: rHash }, conflicts: undefined, intent: undefined,
            identity: cookieIdentity(L) ?? cookieIdentity(R) ?? (record.pair?.local === lHash ? record.identity : undefined) }, remote.content !== null)
      } else if (direction === 'download' && cookieSelectable(R)) {
        const remoteIdentity = cookieIdentity(R)
        const same = sameCookieIdentity(cookieIdentity(L) ?? (record.pair?.local === lHash ? record.identity : undefined), remoteIdentity)
        const replacement = R.kind === 'cookie' ? R.cookie : ''
        const success = await global.lx.event_app.update_config({ [field(p)]: replacement }, current =>
          stillCurrent() && current[field(p)] === raw, p === 'tx' && !same,
          p === 'tx' && (!same || !options.preflight) && R.kind === 'cookie' && R.proof?.status === 'valid' ? replacement : undefined)
        if (!success || !isCurrent() || localRaw(p) !== replacement) throw new WebDAVError('local_changed')
        const localHash = sideHash(projectCookie(p, replacement, p === 'tx' && replacement ? 'web' : undefined))
        await commitRecord(target, p, { pair: { local: localHash, remote: rHash }, conflicts: undefined, intent: undefined, identity: remoteIdentity, ...(p === 'tx' ? { webRaw: replacement ? digest(replacement) : undefined } : {}) }, remote.content !== null)
        result.downloaded = true
        Object.assign(outcome, { localHash, proof: R.kind === 'cookie' ? R.proof : undefined, remoteHash: rHash })
      } else if (direction === 'upload' && cookieSelectable(L)) {
        outcome.remoteHash = rHash
        if ((options.preflight || renewalClaim(options, p)) && L.kind === 'cookie') { outcome.deferredUpload = true; continue }
        uploads.push({ p, side: L, hash: lHash, current: stillCurrent })
        if (L.kind === 'cookie') {
          cookies[mobileField(p)] = L.cookie
          if (p === 'tx') cookies['common.tx_cookie_source'] = 'web'
          delete logout[p]
        } else if (L.kind === 'logout' && L.identity) {
          delete cookies[mobileField(p)]
          if (p === 'tx') delete cookies['common.tx_cookie_source']
          logout[p] = L.identity
        }
      }
    } catch (error) { failure(result, error instanceof WebDAVError ? error.code : 'local_error') }
  }
  if (uploads.length) {
    const ready = () => check(() => isCurrent() && uploads.every(item => item.current()))
    try {
      ready()
      const written = await client.write(JSON.stringify({
        ...parsed.envelope, version: '3', lastModified: Date.now(),
        data: { ...parsed.data, cookies, loggedOut: logout },
      }), remote, async() => ready())
      ready()
      for (const item of uploads) {
        const pair = { local: item.side.kind === 'logout' ? sideHash({ kind: 'empty' }) : item.hash, remote: item.hash }
        await commitRecord(target, item.p, { pair, conflicts: undefined, intent: undefined, identity: cookieIdentity(item.side) }, true)
        Object.assign(result.outcomes[item.p]!, { localHash: sideHash(readLocal(item.p, getPlatformRecord(target, item.p))), remoteHash: item.hash, read: written })
        if (item.p === 'tx' && mode === 'resolve') global.lx.event_app.qq_cookie_committed(item.side.kind === 'cookie' ? item.side.cookie : undefined)
      }
      result.uploaded = true
    } catch (error) {
      if (error instanceof WebDAVError && error.code === 'remote_changed' && isCurrent() && !retried) {
        // Re-read and compare once; never replay a stale user choice or stale predecessor.
        const latest = await execute({ ...options, mode: mode === 'resolve' ? 'inspect' : mode, read: undefined, publication: options.publication ? { ...options.publication, read: undefined } : undefined }, true)
        return { ...latest, downloaded: result.downloaded || latest.downloaded,
          ...(mode === 'resolve' ? { failed: true, error: 'remote_changed' as const } : {}) }
      }
      failure(result, error instanceof WebDAVError ? error.code : 'local_error')
    }
  } else if (remote.content !== null && !beforeFile.seen && mode !== 'inspect') await markSeen(target)
  return result
}

let active: { target: string, current: () => boolean, full: boolean, platform?: CookiePlatform, task: Promise<Result> } | undefined
export const syncCookieFile = async(options: Options): Promise<Result> => {
  while (active) {
    const previous = active
    let readError: unknown
    const result = await previous.task.catch(error => { readError = error; return undefined })
    if (!result && options.mode === 'sync' && !options.platform && previous.platform &&
      previous.target === options.target && previous.current() && options.isCurrent() &&
      readError instanceof WebDAVError && ['network', 'timeout', 'http', 'auth', 'redirect', 'too_large'].includes(readError.code)) {
      // Both callers were waiting on this exact file read; its bounded transport retry already ran.
      return { ...freshResult(), failed: true, error: readError.code }
    }
    if (!options.read && options.mode === 'sync' && !options.preflight && !options.publication && !options.platform &&
      previous.target === options.target && previous.current() && previous.platform && result && !result.failed) {
      options = { ...options, read: result.outcomes[previous.platform]?.read }
    }
    if (options.preflight && previous.target === options.target && previous.current() && (previous.full || previous.platform === options.platform)) {
      // A failed read is also a completed attempt, not a reason to issue another one.
      if (!result) return { ...freshResult(), failed: true, error: 'network' }
      const p = options.platform!
      const outcome = result.outcomes[p]
      if (options.isCurrent() && (!outcome || outcome.localHash === sideHash(readLocal(p, getPlatformRecord(options.target, p))))) return result
    }
  }
  const task = Promise.resolve().then(() => execute(options))
  const current = { target: options.target, current: options.isCurrent, full: (options.mode === 'sync' || options.mode === 'resolve') && !options.platform, platform: options.platform, task }
  active = current
  try { return await task } finally { if (active === current) active = undefined }
}

const configured = (automatic: boolean, rememberOnly = false) => {
  const s = global.lx.appSetting
  if (!s['sync.webdav.url'] || !rememberOnly && (!s['sync.webdav.enable'] || !s['sync.webdav.cookies'] || automatic && !s['sync.webdav.autoSync'])) return
  const mobile = s['sync.webdav.cookiesWithMobile']
  const config = { url: s['sync.webdav.url'], username: s['sync.webdav.username'], password: s['sync.webdav.password'],
    directory: s[mobile ? 'sync.webdav.playlistsDirectory' : 'sync.webdav.directory'] }
  const client = createClient(config, mobile ? 'cookies.json' : 'lxm_cookies.json')
  const target = hash(client.identity)
  const isCurrent = () => {
    try {
      const now = global.lx.appSetting
      return (rememberOnly || now['sync.webdav.enable'] && now['sync.webdav.cookies'] && (!automatic || now['sync.webdav.autoSync'])) &&
        now['sync.webdav.cookiesWithMobile'] === mobile && now['sync.webdav.url'] === config.url &&
        now['sync.webdav.username'] === config.username && now['sync.webdav.password'] === config.password &&
        now[mobile ? 'sync.webdav.playlistsDirectory' : 'sync.webdav.directory'] === config.directory
    } catch { return false }
  }
  return { client, target, isCurrent }
}
export interface RenewalContextValue {
  client: Client, target: string, isCurrent: () => boolean
  conflict: boolean, observedRemote?: string, proof?: CookieProof, read?: RemoteFile, deferredUpload?: boolean
  finish: () => void, beginPublish: () => void, endPublish: () => void
}
export const getCookieConflicts = (target: string) => Object.values(getFileRecord(target).platforms).flatMap(item => item?.conflicts ? [item.conflicts] : [])
export const syncConfiguredCookies = async(platform: CookiePlatform, before: () => boolean): Promise<RenewalContextValue | undefined> => {
  const scope = configured(true)
  if (!scope || !before()) return
  const claim = { target:scope.target, current: () => scope.isCurrent() && before(), ready:false, publishing:false }
  if (platform === 'tx') qqRenewal = claim
  const finish = () => { if (qqRenewal === claim && !claim.publishing) qqRenewal = undefined }
  const beginPublish = () => { claim.publishing = true }
  const endPublish = () => { claim.publishing = false; finish() }
  try {
    const result = await syncCookieFile({ ...scope, mode: 'sync', platform, preflight: true,
      // scope fencing + exact account guarding happens inside executor.
      isCurrent: claim.current })
    const outcome = result.outcomes[platform]
    return { ...scope, isCurrent: claim.current, conflict: outcome?.conflict ?? false, ...outcome,
      observedRemote: outcome?.remoteHash, read: outcome?.read, finish, beginPublish, endPublish }
  } catch { return { ...scope, isCurrent: claim.current, conflict: false, finish, beginPublish, endPublish } }
  finally { claim.ready = true }
}
export type RenewalContext = RenewalContextValue | undefined
export const noteQQRenewal = async(context: RenewalContext, before: string, after: string, identity: CookieIdentity) => {
  if (!context?.isCurrent() || before === after || localRaw('tx') !== before) return
  const old = getPlatformRecord(context.target, 'tx')
  const beforeHash = sideHash(projectCookie('tx', before))
  const afterHash = sideHash(projectCookie('tx', after))
  const lineage = old.intent?.kind === 'renewal' && old.intent.after === beforeHash ? old.intent : undefined
  // Persist the exact future hash before committing the new credential. A round that sees the
  // old credential cannot mistake this intention for a completed renewal.
  await commitRecord(context.target, 'tx', { intent: { kind: 'renewal', identity,
    before: lineage?.before ?? beforeHash, after: afterHash, observedRemote: context.observedRemote ?? lineage?.observedRemote,
    explicitLogin: old.intent?.kind === 'login' || lineage?.explicitLogin } })
}
export const publishQQRenewal = async(context: RenewalContext, before: string, after: string, identity: CookieIdentity, verified = true) => {
  if (!context?.isCurrent() || !verified || before === after || localRaw('tx') !== after) return
  // The executor revalidates a changed document; an original read is reusable only if still the exact observed predecessor.
  context.beginPublish()
  try {
    return await syncCookieFile({ ...context, mode: 'sync', platform: 'tx', publication: { identity, cookie: after, read: context.read },
      isCurrent: () => context.isCurrent() && localRaw('tx') === after })
  } finally {
    context.endPublish()
  }
}
export const noteManualCookie = async(platform: CookiePlatform, cookie: string) => {
  let scope
  try { scope = configured(false, true) } catch { return }
  if (!scope || !cookie || localRaw(platform) !== cookie) return
  const side = projectCookie(platform, cookie)
  if (side.kind !== 'cookie') return
  await commitRecord(scope.target, platform, { intent: { kind: 'login', after: sideHash(side) } })
}
export const clearWebDAVCookie = async(platform: CookiePlatform) => {
  const raw = localRaw(platform)
  const credential = global.lx.event_app.cookieCredential(platform)
  const current = () => !global.lx.event_app.cookieCredential(platform).pending &&
    global.lx.event_app.cookieCredential(platform).version === credential.version && localRaw(platform) === raw
  let scope
  try { scope = configured(false, true) } catch { /* Invalid WebDAV config must not block logout. */ }
  if (raw && scope) {
    const record = getPlatformRecord(scope.target, platform)
    const side = readLocal(platform, record)
    const remembered = record.pair?.local === sideHash(side) ? record.identity : undefined
    // Only a verified exact snapshot can identify a logout. Never borrow another account environment.
    const proof = !remembered && side.kind === 'cookie' && global.lx.appSetting['sync.webdav.cookies'] && global.lx.appSetting['sync.webdav.enable'] ? await verifyCookieIdentity(platform, side.cookie) : undefined
    if (!current()) return false
    const identity = remembered ?? (proof?.status === 'valid' ? proof.identity : undefined)
    if (scope.isCurrent()) await commitRecord(scope.target, platform, { intent: { kind: 'logout', identity } })
  }
  if (!current()) return false
  return global.lx.event_app.update_config({ [field(platform)]: '' }, setting =>
    current() && setting[field(platform)] === raw, true)
}
