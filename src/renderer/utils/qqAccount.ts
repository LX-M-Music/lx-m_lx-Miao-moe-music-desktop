import { createHash } from 'node:crypto'
import { getQQLoginContext, reportQQAuthFailure } from './ipc'
import { getCookie } from './cookieManager'
import type { QQLoginContext } from '@common/qqWebCookie'

export const qqCookieTag = (cookie: string) => createHash('sha256').update(cookie).digest('hex')

export class QQAuthenticationError extends Error {
  constructor() { super('QQ 音乐请求未通过登录校验') }
}

const changed = () => new Error('QQ 音乐登录信息已改变，请重新操作')

export const recoverQQCredential = async(start: QQLoginContext) => reportQQAuthFailure({
  version: start.version,
  cookieTag: start.cookieTag,
}).catch(() => null)

export const withQQReadOnlyRetry = async<T>(cookie: string, read: (credential: string) => Promise<T>): Promise<T> => {
  const start = await getQQLoginContext()
  if (start.pending || start.cookieTag !== qqCookieTag(cookie)) throw changed()
  const check = async() => {
    const current = await getQQLoginContext()
    if (current.pending || current.version !== start.version) throw changed()
  }
  try {
    const value = await read(cookie)
    await check()
    return value
  } catch (error) {
    if (!(error instanceof QQAuthenticationError)) throw error
    const result = await recoverQQCredential(start)
    const refreshed = getCookie('tx')
    if (result?.state !== 'valid' || result.cookieTag === start.cookieTag || result.cookieTag !== qqCookieTag(refreshed)) throw error
    const value = await read(refreshed)
    await check()
    return value
  }
}
