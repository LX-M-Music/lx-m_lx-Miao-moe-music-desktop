import { createHash } from 'node:crypto'
import defaultSetting from '@common/defaultSetting'
import { LIST_IDS } from '@common/constants'
import { WebDAVError } from './errors'
import { isMusicFreeSource } from '@common/musicFree'
import { COOKIE_PLATFORMS, normalizeCookies, normalizeMusicFreeRecords, normalizeUserApis } from './portableData'

export const SECTIONS: LX.WebDAV.Section[] = ['playlists', 'settings', 'cookies', 'userApi', 'musicfree', 'dislike']
export const selectedSections = (setting: LX.AppSetting) => SECTIONS.filter(section => setting[`sync.webdav.${section}`])
const isRecord = (value: unknown): value is Record<string, unknown> => value != null && typeof value == 'object' && !Array.isArray(value)
const finite = (value: unknown): value is number => typeof value == 'number' && Number.isFinite(value)

// Local account values live in the app setting store (and its credential vault).
// The WebDAV section is a standalone copy; settings never carries these keys.
export const readCookieValues = (setting: Partial<LX.AppSetting>): LX.WebDAV.Cookies => Object.fromEntries(COOKIE_PLATFORMS.map(platform => [platform, setting[`cookie.${platform}`] ?? ''])) as unknown as LX.WebDAV.Cookies
export const cookieSettingValues = (cookies: LX.WebDAV.Cookies): Partial<LX.AppSetting> => Object.fromEntries(COOKIE_PLATFORMS.map(platform => [`cookie.${platform}`, cookies[platform]])) as Partial<LX.AppSetting>
// The cookie section is authoritative for cookie.* keys even if a (validated)
// settings section somehow carried one; portableSettings normally strips them.
export const mergeDownloadedSettings = (settings: Partial<LX.AppSetting> | undefined, cookies: LX.WebDAV.Cookies | undefined): Partial<LX.AppSetting> | undefined => {
  if (!settings && !cookies) return undefined
  return { ...(settings ?? {}), ...(cookies ? cookieSettingValues(cookies) : {}) }
}

const deviceSettings = new Set([
  'version', 'common.apiSource', 'common.isAgreePact', 'common.windowSizeId',
  'common.windowWidth', 'common.windowHeight',
  'ui.lowPowerMode',
  'download.savePath', 'player.mediaDeviceId', 'player.soundEffect.convolution.fileName',
  'desktopLyric.x', 'desktopLyric.y',
])

export const portableSettings = (settings: Partial<LX.AppSetting>): Partial<LX.AppSetting> => {
  const result: Partial<LX.AppSetting> = {}
  for (const key of Object.keys(defaultSetting) as Array<keyof LX.AppSetting>) {
    if (deviceSettings.has(key) || /^(sync|cookie|network|openAPI|plugin|common\.apiSource|common\.accountFirst)\./.test(key)) continue
    const value = settings[key]
    if (value === undefined) continue
    const initial = defaultSetting[key]
    if (initial == null) {
      if (key == 'common.langId' && value !== null && !['zh-cn', 'zh-tw', 'en-us'].includes(String(value))) throw new WebDAVError('invalid_data', ['settings'])
    } else if (typeof value != typeof initial || (typeof value == 'number' && !Number.isFinite(value))) {
      throw new WebDAVError('invalid_data', ['settings'])
    }
    Object.assign(result, { [key]: value })
  }
  return result
}

const validMusic = (value: unknown): value is LX.Music.MusicInfo => {
  if (!isRecord(value) || typeof value.id != 'string' || !value.id || typeof value.name != 'string' || typeof value.singer != 'string') return false
  if (value.interval != null && typeof value.interval != 'string') return false
  if (!['kw', 'kg', 'tx', 'wy', 'mg', 'local'].includes(String(value.source)) && !isMusicFreeSource(value.source)) return false
  const meta = value.meta
  if (!isRecord(meta) || !['string', 'number'].includes(typeof meta.songId) || typeof meta.albumName != 'string') return false
  if (isMusicFreeSource(value.source) && !isRecord(meta.musicfree)) return false
  return value.source == 'local'
    ? typeof meta.filePath == 'string' && typeof meta.ext == 'string'
    : Array.isArray(meta.qualitys) && isRecord(meta._qualitys)
}

const validMusicList = (value: unknown): value is LX.Music.MusicInfo[] => {
  if (!Array.isArray(value) || !value.every(item => validMusic(item))) return false
  return new Set(value.map(item => item.id)).size == value.length
}

const validPlaylists = (value: unknown): value is LX.Sync.List.ListData => {
  if (!isRecord(value) || !validMusicList(value.defaultList) || !validMusicList(value.loveList) || !Array.isArray(value.userList)) return false
  const ids = new Set<string>()
  return value.userList.every(list => {
    if (!isRecord(list) || typeof list.id != 'string' || !list.id || typeof list.name != 'string' || !validMusicList(list.list)) return false
    if (Object.values(LIST_IDS).some(id => id == list.id) || ids.has(list.id)) return false
    if (list.locationUpdateTime != null && !finite(list.locationUpdateTime)) return false
    if (list.sourceListId != null && typeof list.sourceListId != 'string') return false
    if (list.source != null && !['kw', 'kg', 'tx', 'wy', 'mg'].includes(String(list.source))) return false
    ids.add(list.id)
    return true
  })
}

// Compare only the playlist columns SQLite persists. Mobile-only metadata (e.g.
// Walnut's origin) is kept in the wire document, not in the desktop baseline.
const desktopSongs = (songs: LX.Music.MusicInfo[]) => songs.map(({ id, name, singer, source, interval, meta }) => {
  const stored = { id, name, singer, source, interval: interval ?? null, meta }
  return stored as LX.Music.MusicInfo
})

export const normalizePlaylists = (playlists: LX.Sync.List.ListData): LX.Sync.List.ListData => ({
  defaultList: desktopSongs(playlists.defaultList),
  loveList: desktopSongs(playlists.loveList),
  userList: playlists.userList.map(list => ({
    id: list.id,
    name: list.name,
    list: desktopSongs(list.list),
    locationUpdateTime: list.locationUpdateTime ?? null,
    source: list.source ?? undefined,
    sourceListId: list.sourceListId ?? undefined,
  })),
})

const checkPortable = (validate: () => unknown) => {
  try { validate(); return true } catch { return false }
}

export const validateData = (data: LX.WebDAV.Data, sections: LX.WebDAV.Section[]) => {
  for (const section of sections) {
    const value = data[section]
    if (value === undefined) continue
    let valid = false
    switch (section) {
      case 'playlists': valid = validPlaylists(value); break
      case 'settings':
        valid = isRecord(value)
        if (valid) portableSettings(value as Partial<LX.AppSetting>)
        break
      case 'dislike': valid = typeof value == 'string'; break
      // Accounts and sources are validated by rebuilding them from an allowlist.
      // Scripts are only checked as text and are never evaluated while syncing.
      case 'cookies': valid = checkPortable(() => normalizeCookies(value)); break
      case 'userApi': valid = checkPortable(() => normalizeUserApis(value)); break
      case 'musicfree': valid = checkPortable(() => normalizeMusicFreeRecords(value)); break
    }
    if (!valid) throw new WebDAVError('invalid_data', [section])
  }
}

export const parseSnapshot = (content: string): LX.WebDAV.Snapshot => {
  let value: unknown
  try { value = JSON.parse(content) } catch { throw new WebDAVError('invalid_data') }
  if (!isRecord(value) || value.type != 'lx-music-webdav' || value.version != 1 || !finite(value.updatedAt) || !isRecord(value.data)) throw new WebDAVError('invalid_data')
  return value as unknown as LX.WebDAV.Snapshot
}

// Object key order must not look like edits on another device.
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (isRecord(value)) return `{${Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  return JSON.stringify(value) ?? 'undefined'
}
export const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')

export const normalizeData = (data: LX.WebDAV.Data, sections: LX.WebDAV.Section[]): LX.WebDAV.Data => {
  const result: LX.WebDAV.Data = {}
  for (const section of sections) {
    if (data[section] === undefined) continue
    switch (section) {
      case 'playlists': result.playlists = normalizePlaylists(data.playlists!); break
      case 'settings': result.settings = portableSettings(data.settings!); break
      case 'cookies': result.cookies = normalizeCookies(data.cookies!); break
      case 'userApi': result.userApi = normalizeUserApis(data.userApi!); break
      case 'musicfree': result.musicfree = normalizeMusicFreeRecords(data.musicfree!); break
      case 'dislike': result.dislike = data.dislike; break
    }
  }
  return result
}

export const isEmpty = (section: LX.WebDAV.Section, data: LX.WebDAV.Data) => {
  const value = data[section]
  if (value == null) return true
  if (section == 'playlists') {
    const lists = value as LX.Sync.List.ListData
    return !lists.defaultList.length && !lists.loveList.length && !lists.userList.length
  }
  if (section == 'settings') return hash(value) == hash(portableSettings(defaultSetting))
  if (section == 'cookies') return COOKIE_PLATFORMS.every(platform => !(value as LX.WebDAV.Cookies)[platform])
  if (Array.isArray(value) || typeof value == 'string') return !value.length
  return false
}
