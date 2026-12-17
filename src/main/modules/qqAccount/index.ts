import { createHash } from 'node:crypto'
import { app } from 'electron'
import { mainHandle } from '@common/mainIpc'
import { WIN_MAIN_RENDERER_EVENT_NAME } from '@common/ipcNames'
import type { QQLoginContext } from '@common/qqWebCookie'
import { log } from '@common/utils'
import { isExistWindow, sendEvent } from '../winMain/main'
import { createQQAccountCoordinator } from './coordinator'
import { renewQQWebCookie, verifyQQWebIdentity } from './protocol'

const tag = (cookie: string) => createHash('sha256').update(cookie).digest('hex')

export default () => {
  const events = global.lx.event_app
  const account = createQQAccountCoordinator({
    read: () => events.qqCredential(),
    verify: verifyQQWebIdentity,
    renew: renewQQWebCookie,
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

  mainHandle<QQLoginContext>(WIN_MAIN_RENDERER_EVENT_NAME.qq_login_status, async() => context())
  mainHandle<{ version: number, cookieTag: string }, QQLoginContext | null>(WIN_MAIN_RENDERER_EVENT_NAME.qq_login_auth_failed, async({ params }) => {
    const before = context()
    if (before.version !== params.version || before.pending) return null
    if (before.cookieTag === params.cookieTag) await account.check('auth', before.version)
    const after = context()
    return !after.pending && after.version === params.version ? after : null
  })
  events.on('app_inited', () => { void account.check('startup') })
  events.on('qq_cookie_committed', () => { void account.check('cookie') })
  events.on('main_window_focus', () => { void account.check('foreground') })
  const timer = setInterval(() => { void account.check('timer') }, 60 * 60_000)
  timer.unref()
  app.once('before-quit', () => { clearInterval(timer) })
}
