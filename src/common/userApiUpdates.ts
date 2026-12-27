import type { MusicFreePlugin } from './musicFree'

export const SOURCE_UPDATE_IPC = 'customSource:update'
// Persists the update/source URL (or clears it with an empty string) on the
// source record. The main process validates both the id and the URL again.
export const SOURCE_SET_URL_IPC = 'customSource:setSourceUrl'
export const MAX_SOURCE_URL_LENGTH = 2048
export const MAX_LX_SOURCES = 50
export interface UpdateRequest {
  id: string
  url: string
  version: string
  digest?: string
  /**
   * Only set for an update started from the source's own "new version" popup.
   * Some real publishers rename a source between releases. The main process
   * still requires the explicit install confirmation, which then shows the
   * old → new name and warns about the rename. Manual checks never set this.
   */
  allowRename?: boolean
}
export interface UpdateResult {
  version: string
  digest?: string
  installed?: boolean
  plugins?: MusicFreePlugin[]
  apis?: LX.UserApi.UserApiInfo[]
}
export interface UpdateTarget {
  id: string
  version: string
  nextVersion: string
  /** Only popup-originated LX updates may change the display name. */
  allowRename?: boolean
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'local',
  'localdomain',
  'internal',
  'home.arpa',
  'lan',
  'intranet',
  'corp',
  'ip6-localhost',
  'ip6-loopback',
])
const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.localdomain', '.internal', '.home.arpa', '.lan', '.intranet', '.corp']
// Reserved/special-use TLDs never resolve to a public publisher.
const BLOCKED_TLDS = new Set(['localhost', 'local', 'localdomain', 'internal', 'arpa', 'lan', 'intranet', 'corp', 'invalid', 'test', 'example'])
const HOST_LABEL = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i
// Whitespace and C0/DEL control characters (avoids a control-character regex).
const hasWhitespaceOrControl = (value: string) => {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code <= 0x20 || code === 0x7f) return true
  }
  return false
}

// This is a syntactic check only. It runs before any network access, and the
// main process repeats it. The actual download is still done through the
// controlled sourceRequest helper (public DNS answers only, no redirects).
export const isPublicSourceHost = (hostname: string) => {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  if (!host || host.length > 253) return false
  // IPv6 literals (bracketed or not), zone ids and any other colon form.
  if (host.includes(':') || host.includes('%') || host.includes('[') || host.includes(']')) return false
  // IPv4 literals, including the decimal/hex/octal forms the URL parser
  // normalises to a dotted address.
  if (/^\d+(?:\.\d+){0,3}$/.test(host)) return false
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))) return false
  const labels = host.split('.')
  if (labels.length < 2 || !labels.every(label => HOST_LABEL.test(label))) return false
  const tld = labels[labels.length - 1]
  return !/^\d+$/.test(tld) && !BLOCKED_TLDS.has(tld)
}

// Any public HTTPS address is accepted for updates, including paths and
// query strings (for example https://updates.example.com/script/lxmusic?key=...).
// It does not need to end in .js. Credentials, non-default ports, fragments,
// localhost/private hosts and literal IP addresses are still rejected.
export const trustedUpdateUrl = (raw: string) => {
  if (typeof raw !== 'string') throw new Error('请输入完整的 HTTPS 更新地址')
  if (raw.length > MAX_SOURCE_URL_LENGTH * 2) throw new Error(`更新地址不能超过 ${MAX_SOURCE_URL_LENGTH} 个字符`)
  const value = raw.trim()
  if (!value || value.length > MAX_SOURCE_URL_LENGTH) throw new Error(`更新地址不能为空，且不能超过 ${MAX_SOURCE_URL_LENGTH} 个字符`)
  if (hasWhitespaceOrControl(value)) throw new Error('更新地址不能包含空白或控制字符')
  let url: URL
  try { url = new URL(value) } catch { throw new Error('请输入完整的 HTTPS 更新地址') }
  if (url.protocol !== 'https:') throw new Error('仅支持 HTTPS 更新地址，不支持 http、javascript、data、file 等协议')
  if (url.username || url.password) throw new Error('更新地址不能包含用户名或密码')
  if (url.port) throw new Error('更新地址仅支持默认的 HTTPS 端口')
  if (url.hash) throw new Error('更新地址不能包含 # 片段')
  if (!isPublicSourceHost(url.hostname)) throw new Error('更新地址必须指向公网域名，不能使用 localhost、私网地址或字面 IP')
  return url.href
}

// Stored source URLs for MusicFree may legitimately be http (its importer has
// always accepted public HTTP(S) links). They are never fetched directly: the
// updater still requires trustedUpdateUrl before using one for a check.
export const safeSourceUrl = (raw: string) => {
  if (typeof raw !== 'string' || raw.length > MAX_SOURCE_URL_LENGTH) throw new Error('来源地址无效或过长')
  const value = raw.trim()
  if (!value || hasWhitespaceOrControl(value)) throw new Error('来源地址无效')
  let url: URL
  try { url = new URL(value) } catch { throw new Error('来源地址无效') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('来源地址仅支持 HTTP(S)，且不能包含凭据')
  if (!isPublicSourceHost(url.hostname)) throw new Error('来源地址必须指向公网域名')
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

// ---------------------------------------------------------------------------
// "New version found" popup decisions. Pure helpers so the routing rules can
// be unit-tested without Electron. The popup gets its payload from the main
// process, which attaches the currently running source's id and version.
// ---------------------------------------------------------------------------
export interface UpdateAlertLike {
  id?: string
  name?: string
  version?: string
  log?: string
  updateUrl?: string
}
export type UpdateAlertAction = 'close' | 'open-url' | 'update'
export interface UpdateAlertPlan { id: string, version: string, url: string }
export type AlertUpdateStep = { action: 'install', digest: string, version: string } | { action: 'finish', message: string }

// Buttons offered by the alert dialog. "update" is only possible when the
// alert carries the source identity and a URL, so the update can be routed by
// id + version (never by name).
export const getUpdateAlertActions = (info: UpdateAlertLike): UpdateAlertAction[] => {
  const actions: UpdateAlertAction[] = ['close']
  // "open" accepts any public HTTP(S) link (external browser only). "update"
  // is stricter: a public HTTPS update URL plus the source id + version, so
  // the request is routed to the right record and can be downloaded safely.
  let openable = false
  try { openable = typeof info.updateUrl === 'string' && !!safeSourceUrl(info.updateUrl) } catch {}
  if (openable) {
    actions.push('open-url')
    let updatable = false
    if (typeof info.id === 'string' && info.id && typeof info.version === 'string' && info.version) {
      try { updatable = !!trustedUpdateUrl(info.updateUrl!) } catch {}
    }
    if (updatable) actions.push('update')
  }
  return actions
}

// Validates the popup's update target before any network request. Throws a
// user-readable error for a missing identity, a missing URL or an unsafe URL.
export const planUpdateAlert = (info: UpdateAlertLike): UpdateAlertPlan => {
  if (typeof info.id !== 'string' || !info.id || typeof info.version !== 'string' || !info.version) throw new Error('无法确定要更新的音源，请前往“自定义音源更新”手动检查')
  if (typeof info.updateUrl !== 'string' || !info.updateUrl.trim()) throw new Error('此音源没有提供更新地址，请前往“自定义音源更新”手动填写')
  let url: string
  try { url = trustedUpdateUrl(info.updateUrl) } catch (error) {
    throw new Error(`无法使用此更新地址：${error instanceof Error ? error.message : String(error)}`)
  }
  return { id: info.id, version: info.version, url }
}

// Decides what to do after the non-installing check request returns. A digest
// means "download again with this exact digest and ask for confirmation";
// anything else ends the flow without installing.
export const planAlertUpdateStep = (currentVersion: string, result: Pick<UpdateResult, 'version' | 'digest' | 'installed'>): AlertUpdateStep => {
  if (result.installed) return { action: 'finish', message: `已更新至 ${result.version}` }
  if (typeof result.digest === 'string' && /^[a-f\d]{64}$/.test(result.digest)) return { action: 'install', digest: result.digest, version: result.version }
  return {
    action: 'finish',
    message: result.version && result.version !== currentVersion
      ? `未发现更高版本（当前 ${currentVersion}，远端 ${result.version}）`
      : `当前已是最新版本（${currentVersion}）`,
  }
}

// Final, user-readable outcome of an install attempt. The native confirmation
// happens in the main process before anything is installed; cancelling it
// returns a digest without `installed`.
export const describeUpdateResult = (result: Pick<UpdateResult, 'version' | 'digest' | 'installed'>): string => {
  if (result.installed) return `已更新至 ${result.version}`
  if (result.digest) return `已取消更新，仍可更新至 ${result.version}`
  return '未发现更高版本'
}

export interface SourceUrlRequest { id: string, url: string }
