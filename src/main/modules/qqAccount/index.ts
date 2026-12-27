import { createHash } from 'node:crypto'
import { app } from 'electron'
import { mainHandle } from '@common/mainIpc'
import { WIN_MAIN_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { parseQQWebCookie, type QQLoginContext } from '@common/qqWebCookie'
import type { CookiePlatform } from '@common/webdavCookie'
import { log } from '@common/utils'
import { isExistWindow, sendEvent } from '../winMain/main'
import { createQQAccountCoordinator } from './coordinator'
import { renewQQWebCookie, verifyQQWebIdentity, verifyQQWebIdentityProof } from './protocol'
import { clearWebDAVCookie, syncConfiguredCookies, publishQQRenewal, noteQQRenewal } from '../webdav/mobileCookies'

const tag = (cookie: string) => createHash('sha256').update(cookie).digest('hex')

export default () => {
  const events = global.lx.event_app
  const account = createQQAccountCoordinator({
    read: () => events.qqCredential(),
    verify: verifyQQWebIdentity,
    renew: renewQQWebCookie,
    verifyProof: verifyQQWebIdentityProof,
    prepareRenewal: async(_before, isCurrent) => {
      const context = await syncConfiguredCookies('tx', isCurrent)
      if (!context) return
      return { conflict: context.conflict, proof: context.proof, finish: context.finish,
        beforePersist: async(before, after, accountId) => {
          if (!isCurrent()) return
          const parsed = parseQQWebCookie(after)
          await noteQQRenewal(context, before, after, { accountId: accountId ?? parsed.accountId, accountKind: parsed.platform })
        },
        publish: async(before, after, accountId) => {
          const parsed = parseQQWebCookie(after)
          if (!isCurrent() || events.qqCredential().cookie !== after) return
          await publishQQRenewal(context, before, after, { accountId: accountId ?? parsed.accountId, accountKind: parsed.platform }, !!accountId)
        } }
    },
    persist: async(before, after) => events.update_config({ 'cookie.tx': after }, current => {
      const { version, pending } = events.qqCredential()
      return !pending && version === before.version && current['cookie.tx'] === before.cookie
    }),
    notify: snapshot => {
      if (isExistWindow()) sendEvent(WIN_MAIN_RENDERER_EVENT_NAME.qq_login_changed, snapshot)
    },
    log: ({ reason, state, renewed, elapsedMs }) => { log.info('qq-login', { reason, state, renewed, elapsedMs }) },
    now: Date.now,
  })
  const context = (): QQLoginContext => {
    const { cookie, pending } = events.qqCredential()
    return { ...account.getSnapshot(), cookieTag: tag(cookie), pending }
  }

  mainHandle<CookiePlatform, boolean>(WIN_MAIN_RENDERER_EVENT_NAME.webdav_clear_cookie, async({ params }) => clearWebDAVCookie(params))
  mainHandle<QQLoginContext>(WIN_MAIN_RENDERER_EVENT_NAME.qq_login_status, async() => context())
  mainHandle<{ version: number, cookieTag: string }, QQLoginContext | null>(WIN_MAIN_RENDERER_EVENT_NAME.qq_login_auth_failed, async({ params }) => {
    const before = context()
    if (before.version !== params.version || before.pending) return null
    if (before.cookieTag === params.cookieTag) await account.check('auth', before.version)
    const after = context()
    return !after.pending && after.version === params.version ? after : null
  })
  events.on('app_inited', () => { void account.check('startup') })
  events.on('qq_cookie_committed', verifiedCookie => { void account.check('cookie', undefined, verifiedCookie) })
  events.on('main_window_focus', () => { void account.check('foreground') })
  const timer = setInterval(() => { void account.check('timer') }, 60 * 60_000)
  timer.unref()
  app.once('before-quit', () => { clearInterval(timer) })
}
