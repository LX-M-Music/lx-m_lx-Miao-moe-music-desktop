import type { MusicFreePlugin } from './musicFree'

export const SOURCE_UPDATE_IPC = 'customSource:update'
export interface UpdateRequest { id: string, url: string, version: string, digest?: string }
export interface UpdateResult {
  version: string
  digest?: string
  installed?: boolean
  plugins?: MusicFreePlugin[]
  apis?: LX.UserApi.UserApiInfo[]
}
export interface UpdateTarget { id: string, version: string, nextVersion: string }

// A trusted hosting service is not proof of publisher identity. Installation
// always requires a separate confirmation, even if a URL was saved earlier.
export const trustedUpdateUrl = (raw: string) => {
  let url: URL
  try { url = new URL(raw) } catch { throw new Error('请输入完整的 HTTPS 脚本直链') }
  const allowed = ['raw.githubusercontent.com', 'gist.githubusercontent.com', 'cdn.jsdelivr.net', 'gitee.com']
  if (raw.length > 2048 || !allowed.includes(url.hostname) || url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash || !url.pathname.endsWith('.js')) {
    throw new Error('仅支持 GitHub Raw、Gist Raw、jsDelivr 和 Gitee 的 HTTPS .js 直链，不含参数或凭据')
  }
  return url.href
}

export const isNewerVersion = (next: string, current: string) => {
  const parts = (v: string) => {
    if (!/^v?\d{1,9}(?:\.\d{1,9}){0,3}$/i.test(v)) throw new Error('只支持数字版本号，例如 1.2.3')
    return v.replace(/^v/i, '').split('.').map(Number)
  }
  const a = parts(next)
  const b = parts(current)
  for (let i = 0; i < 4; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0)
    if (diff) return diff > 0
  }
  return false
}

// Conservative static preview only. The sandbox's actual metadata must match
// this preview before a MusicFree replacement is committed.
export const musicFreePreview = (script: string) => {
  const preview = script.slice(0, 64 * 1024)
  const name = /(?:^|[{,\s])['"]?platform['"]?\s*:\s*['"`]([^'"`\r\n\\]{1,100})['"`]/.exec(preview)?.[1].trim()
  const version = /(?:^|[{,\s])['"]?version['"]?\s*:\s*['"`]([vV\d.]{1,40})['"`]/.exec(preview)?.[1]
  if (!name || !version || script.startsWith('{') || script.startsWith('[')) throw new Error('无法静态读取 MusicFree 的 platform 和 version，请手动导入')
  return { name, version }
}
