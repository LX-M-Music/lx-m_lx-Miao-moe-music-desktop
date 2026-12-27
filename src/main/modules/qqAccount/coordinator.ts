import { parseQQWebCookie, type QQLoginSnapshot, type QQLoginState } from '@common/qqWebCookie'
import type { QQIdentityResult, QQIdentityProof, QQRenewalResult } from './protocol'
import type { CookieProof } from '@common/webdavCookie'

const hour = 60 * 60_000
const day = 24 * hour
const defaultInterval = 2 * day
const backoff = 30 * 60_000

type Trigger = 'startup' | 'foreground' | 'timer' | 'cookie' | 'auth'
export interface QQAccountCredential { cookie: string, version: number, pending: boolean }
interface QQRenewalSyncContext { conflict: boolean, proof?: CookieProof, finish?: () => void, beforePersist?: (before: string, after: string, accountId?: string) => Promise<unknown>, publish: (before: string, after: string, accountId?: string) => Promise<unknown> }
interface Dependencies {
  read: () => QQAccountCredential
  verify: (cookie: string) => Promise<QQIdentityResult>
  verifyProof?: (cookie: string) => Promise<QQIdentityProof>
  prepareRenewal?: (current: QQAccountCredential, isCurrent: () => boolean) => Promise<QQRenewalSyncContext | undefined>
  renew: (cookie: string) => Promise<QQRenewalResult>
  persist: (before: QQAccountCredential, after: string) => Promise<boolean>
  notify: (snapshot: QQLoginSnapshot) => void
  log: (result: { reason: Trigger, state: QQLoginState, renewed: boolean, elapsedMs: number }) => void
  now: () => number
}

const getRenewalTime = (credential: ReturnType<typeof parseQQWebCookie>) => {
  const created = Number(credential.get('psrf_musickey_createtime'))
  const hasCreation = Number.isSafeInteger(created) && created > 0
  const explicitExpiry = Number(credential.get('psrf_musickey_expiresAt'))
  const lifetime = Number(credential.get('keyExpiresIn') || credential.get('key_expires_in'))
  const expires = Number.isSafeInteger(explicitExpiry) && explicitExpiry > 0
    ? explicitExpiry
    : hasCreation && Number.isSafeInteger(lifetime) && lifetime > 0 ? created + lifetime : 0
  if (!expires) return hasCreation ? created * 1000 + defaultInterval : 0
  const validFor = hasCreation ? (expires - created) * 1000 : 0
  // Very short keys must not be due again as soon as a renewal succeeds.
  const lead = validFor > 0 && validFor <= day ? Math.min(hour, validFor / 5) : day
  return expires * 1000 - lead
}

export const createQQAccountCoordinator = (deps: Dependencies) => {
  let snapshot: QQLoginSnapshot = { state: 'none', version: -1, sequence: 0 }
  let retryAt = 0
  let nextRenewalAt = 0
  let flight: { version: number, promise: Promise<boolean> } | undefined
  let provisional: { before: string, cookie: string, context?: QQRenewalSyncContext } | undefined

  const setState = (version: number, state: QQLoginState) => {
    if (state === snapshot.state && version === snapshot.version) return
    snapshot = { state, version, sequence: snapshot.sequence + 1 }
    deps.notify(snapshot)
  }

  const reset = (current: QQAccountCredential) => {
    if (current.version === snapshot.version) return
    retryAt = nextRenewalAt = 0
    provisional = undefined
    const state = current.pending ? 'checking' : !current.cookie ? 'none' : parseQQWebCookie(current.cookie).complete ? 'checking' : 'incomplete'
    setState(current.version, state)
  }

  const stillCurrent = (before: QQAccountCredential, cookie = before.cookie) => {
    const current = deps.read()
    return !current.pending && current.version === before.version && current.cookie === cookie
  }

  const verify = async(cookie: string): Promise<QQIdentityResult> => deps.verify(cookie).catch(() => 'unknown')

  // Return the same promise to callers joining one credential's verification.
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  const check = (reason: Trigger, expectedVersion?: number, verifiedCookie?: string): Promise<boolean> => {
    let before = deps.read()
    reset(before)
    if (before.pending || (expectedVersion !== undefined && expectedVersion !== before.version)) return Promise.resolve(false)
    if (!before.cookie || !parseQQWebCookie(before.cookie).complete) {
      setState(before.version, before.cookie ? 'incomplete' : 'none')
      return Promise.resolve(false)
    }
    if (flight?.version === before.version) return flight.promise
    const now = deps.now()
    let credential = parseQQWebCookie(before.cookie)
    let due = credential.canRenew && now >= (nextRenewalAt || getRenewalTime(credential))
    if (now < retryAt) return Promise.resolve(false)
    if (!due && !provisional && !retryAt && (reason === 'foreground' || reason === 'timer')) return Promise.resolve(false)
    const next = { version: before.version, promise: Promise.resolve(false) }
    flight = next
    let context: QQRenewalSyncContext | undefined
    next.promise = (async() => {
      const prevState = snapshot.state
      if (prevState !== 'valid') setState(before.version, 'checking')
      const retry = provisional?.before === before.cookie ? provisional : undefined
      const retryCandidate = retry?.cookie
      context = retry?.context
      provisional = undefined
      let verification: QQIdentityResult = verifiedCookie === before.cookie ? 'valid' : retryCandidate || due ? 'unknown' : await verify(before.cookie)
      if (!stillCurrent(before)) return false
      let renewed = false
      let attempted = false
      if (retryCandidate == null && (due || (credential.canRenew && verification === 'invalid')) && deps.prepareRenewal) {
        const original = before
        context = await deps.prepareRenewal(original, () => {
          const current = deps.read()
          return !current.pending && current.version === original.version
        }).catch(() => undefined)
        const selected = deps.read()
        if (selected.pending || selected.version !== original.version) return false
        if (context?.conflict) { setState(before.version, prevState === 'valid' ? 'valid' : 'unverified'); return false }
        if (selected.cookie !== before.cookie) {
          const adopted = parseQQWebCookie(selected.cookie)
          if (!selected.cookie || adopted.platform !== credential.platform || adopted.accountId !== credential.accountId) return false
          before = selected
          credential = adopted
          verification = context?.proof?.status === 'valid' ? 'valid' : await verify(before.cookie)
          if (!stillCurrent(before)) return false
          nextRenewalAt = getRenewalTime(credential)
          due = credential.canRenew && deps.now() >= nextRenewalAt
        }
      }
      if (retryCandidate != null || due || (credential.canRenew && verification === 'invalid')) {
        attempted = true
        const result = retryCandidate ? { cookie: retryCandidate } : await deps.renew(before.cookie).catch(() => 'unknown' as const)
        if (!stillCurrent(before)) return false
        if (result === 'declined' && due) {
          verification = await verify(before.cookie)
          if (!stillCurrent(before)) return false
        }
        if (result === 'unknown' && verification === 'invalid') verification = 'unknown'
        if (result === 'mismatch') verification = 'mismatch'
        if (typeof result !== 'string') {
          const candidate = result.cookie
          const proof = context && deps.verifyProof
            ? await deps.verifyProof(candidate).catch(() => ({ result: 'unknown' as const }))
            : { result: await verify(candidate), accountId: undefined }
          const nextIdentity = proof.result
          if (!stillCurrent(before)) return false
          if (nextIdentity === 'mismatch') verification = 'mismatch'
          if (nextIdentity === 'unknown' && candidate !== before.cookie) {
            // The server may already have invalidated the old key. Keep rechecking the candidate after transient errors.
            // eslint-disable-next-line require-atomic-updates -- stillCurrent() guards this exact version and cookie.
            provisional = { before: before.cookie, cookie: candidate, context }
            verification = 'unknown'
          }
          if (nextIdentity === 'valid') {
            if (candidate === before.cookie) verification = nextIdentity
            else {
              if (context?.beforePersist) await context.beforePersist(before.cookie, candidate, 'accountId' in proof ? proof.accountId : undefined).catch(() => {})
              if (!stillCurrent(before)) return false
              renewed = await deps.persist(before, candidate).catch(() => false)
              if (!stillCurrent(before, renewed ? candidate : before.cookie)) return false
              if (renewed) {
                verification = nextIdentity
                // WebDAV I/O does not block authenticated playback callers.
                if (context) void context.publish(before.cookie, candidate, 'accountId' in proof ? proof.accountId : undefined).catch(() => {})
              }
              else {
                // Keep the verified key for a later save if storage failed without a session change.
                // eslint-disable-next-line require-atomic-updates -- stillCurrent() guards this exact version and cookie.
                provisional = { before: before.cookie, cookie: candidate, context }
                verification = 'unknown'
              }
            }
          }
          if (renewed || (candidate === before.cookie && nextIdentity === 'valid')) {
            const refreshed = parseQQWebCookie(candidate)
            const checkedAt = deps.now()
            const serverTime = getRenewalTime(refreshed)
            nextRenewalAt = serverTime || (refreshed.key !== credential.key ? checkedAt + defaultInterval : 0)
            attempted = nextRenewalAt <= checkedAt
          }
        }
      }
      if (attempted || verification !== 'valid') retryAt = deps.now() + backoff
      else retryAt = 0
      const state = verification === 'invalid' ? 'expired'
        : verification === 'valid' ||
          (verification === 'unknown' && prevState === 'valid' && reason !== 'auth' && (!attempted || (due && !provisional))) ? 'valid'
          : 'unverified'
      setState(before.version, state)
      deps.log({ reason, state, renewed, elapsedMs: deps.now() - now })
      return renewed && verification === 'valid'
    })().finally(() => { context?.finish?.(); if (flight === next) flight = undefined })
    return next.promise
  }

  const getSnapshot = () => {
    reset(deps.read())
    return snapshot
  }
  return { check, getSnapshot }
}
