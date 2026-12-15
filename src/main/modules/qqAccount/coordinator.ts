import { parseQQWebCookie, type QQLoginSnapshot, type QQLoginState } from '@common/qqWebCookie'
import type { QQIdentityResult, QQRenewalResult } from './protocol'

const hour = 60 * 60_000
const defaultInterval = 24 * hour
const backoff = 30 * 60_000

type Trigger = 'startup' | 'foreground' | 'timer' | 'cookie' | 'auth'
export interface QQAccountCredential { cookie: string, version: number, pending: boolean }
interface Dependencies {
  read: () => QQAccountCredential
  verify: (cookie: string) => Promise<QQIdentityResult>
  renew: (cookie: string) => Promise<QQRenewalResult>
  persist: (before: QQAccountCredential, after: string) => Promise<boolean>
  notify: (snapshot: QQLoginSnapshot) => void
  log: (result: { reason: Trigger, state: QQLoginState, renewed: boolean, elapsedMs: number }) => void
  now: () => number
}

const getRenewalTime = (credential: ReturnType<typeof parseQQWebCookie>) => {
  const age = Number(credential.get('psrf_musickey_createtime'))
  const expires = Number(credential.get('psrf_musickey_expiresAt'))
  const lifetime = Number.isSafeInteger(expires) && age > 0 && expires > age
    ? expires - age
    : Number(credential.get('keyExpiresIn') || credential.get('key_expires_in'))
  const validLifetime = Number.isSafeInteger(lifetime) && lifetime > 0
  // Reserve time for a failed request to retry before the music key expires.
  const interval = validLifetime ? lifetime * 1000 - Math.min(hour, lifetime * 200) : defaultInterval
  return Number.isSafeInteger(age) && age > 0 ? age * 1000 + interval : 0
}

export const createQQAccountCoordinator = (deps: Dependencies) => {
  let snapshot: QQLoginSnapshot = { state: 'none', version: -1, sequence: 0 }
  let retryAt = 0
  let nextRenewalAt = 0
  let lastVerifiedAt = 0
  let flight: { version: number, promise: Promise<boolean> } | undefined
  let provisional: { before: string, cookie: string } | undefined

  const setState = (version: number, state: QQLoginState) => {
    if (state === snapshot.state && version === snapshot.version) return
    snapshot = { state, version, sequence: snapshot.sequence + 1 }
    deps.notify(snapshot)
  }

  const reset = (current: QQAccountCredential) => {
    if (current.version === snapshot.version) return
    retryAt = nextRenewalAt = lastVerifiedAt = 0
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
  const check = (reason: Trigger, expectedVersion?: number): Promise<boolean> => {
    const before = deps.read()
    reset(before)
    if (before.pending || (expectedVersion !== undefined && expectedVersion !== before.version)) return Promise.resolve(false)
    if (!before.cookie || !parseQQWebCookie(before.cookie).complete) {
      setState(before.version, before.cookie ? 'incomplete' : 'none')
      return Promise.resolve(false)
    }
    if (flight?.version === before.version) return flight.promise
    const now = deps.now()
    const credential = parseQQWebCookie(before.cookie)
    const due = credential.canRenew && now >= (nextRenewalAt || getRenewalTime(credential))
    if (now < retryAt || (reason !== 'auth' && reason !== 'cookie' && reason !== 'startup' && !retryAt && !due && now - lastVerifiedAt < hour)) return Promise.resolve(false)
    const next = { version: before.version, promise: Promise.resolve(false) }
    flight = next
    next.promise = (async() => {
      const prevState = snapshot.state
      if (prevState !== 'valid') setState(before.version, 'checking')
      const retryCandidate = provisional?.before === before.cookie ? provisional.cookie : undefined
      provisional = undefined
      let verification: QQIdentityResult = retryCandidate ? 'unknown' : await verify(before.cookie)
      if (!stillCurrent(before)) return false
      let renewed = false
      let attempted = false
      lastVerifiedAt = deps.now()
      if (retryCandidate != null || (credential.canRenew && (verification === 'invalid' || (verification === 'valid' && due)))) {
        attempted = true
        const result = retryCandidate ? { cookie: retryCandidate } : await deps.renew(before.cookie).catch(() => 'unknown' as const)
        if (!stillCurrent(before)) return false
        if (result === 'unknown' && verification === 'invalid') verification = 'unknown'
        if (typeof result !== 'string') {
          const candidate = result.cookie
          const nextIdentity = await verify(candidate)
          if (!stillCurrent(before)) return false
          if (nextIdentity === 'unknown' && candidate !== before.cookie) {
            // The server may already have invalidated the old key. Keep rechecking the candidate after transient errors.
            // eslint-disable-next-line require-atomic-updates -- stillCurrent() guards this exact version and cookie.
            provisional = { before: before.cookie, cookie: candidate }
            verification = 'unknown'
          }
          if (nextIdentity === 'valid') {
            if (candidate === before.cookie) verification = nextIdentity
            else {
              renewed = await deps.persist(before, candidate).catch(() => false)
              if (!stillCurrent(before, renewed ? candidate : before.cookie)) return false
              if (renewed) verification = nextIdentity
              else {
                // Keep the verified key for a later save if storage failed without a session change.
                // eslint-disable-next-line require-atomic-updates -- stillCurrent() guards this exact version and cookie.
                provisional = { before: before.cookie, cookie: candidate }
                verification = 'unknown'
              }
            }
          }
          if (renewed || (candidate === before.cookie && nextIdentity === 'valid')) {
            const serverTime = getRenewalTime(parseQQWebCookie(candidate))
            nextRenewalAt = serverTime > deps.now() ? serverTime : deps.now() + defaultInterval
            attempted = false
          }
        }
      }
      if (attempted || verification !== 'valid') retryAt = deps.now() + backoff
      else retryAt = 0
      const state = verification === 'invalid' ? 'expired'
        : verification === 'valid' || (verification === 'unknown' && !attempted && prevState === 'valid' && reason !== 'auth') ? 'valid'
          : 'unverified'
      setState(before.version, state)
      deps.log({ reason, state, renewed, elapsedMs: deps.now() - now })
      return renewed && verification === 'valid'
    })().finally(() => { if (flight === next) flight = undefined })
    return next.promise
  }

  const getSnapshot = () => {
    reset(deps.read())
    return snapshot
  }
  return { check, getSnapshot }
}
