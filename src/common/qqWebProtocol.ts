import { qqWebRequestCookie } from './qqWebCookie'

export const QQ_WEB_CGI_URL = 'https://u.y.qq.com/cgi-bin/musicu.fcg'

export const qqWebHeaders = (cookie: string) => ({
  'Content-Type': 'application/json',
  Cookie: qqWebRequestCookie(cookie),
  Origin: 'https://y.qq.com',
  Referer: 'https://y.qq.com/',
})

export const buildQQPlaylistBody = (
  ownerId: string,
  key: string,
  loginType: 1 | 2,
  module: string,
  method: string,
  param: Record<string, unknown>,
) => {
  let gtk = 5381
  for (const ch of key) gtk += (gtk << 5) + ch.charCodeAt(0)
  gtk &= 0x7fffffff
  // Playlist writeback uses a string uin and req; web authentication uses numeric uin and req_0.
  return JSON.stringify({
    comm: { ct: 24, cv: 4747474, uin: ownerId, authst: key, g_tk: gtk, g_tk_new_20200303: gtk, format: 'json', platform: 'yqq.json', tmeLoginType: loginType },
    req: { module, method, param },
  })
}

export const hasQQLoginRejection = (outer: unknown, inner: unknown) => outer === 1000 || inner === 1000
