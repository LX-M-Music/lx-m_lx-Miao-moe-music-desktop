import { createHash } from 'node:crypto'
import defaultSetting from '@common/defaultSetting'
import { LIST_IDS } from '@common/constants'
import { WebDAVError } from './errors'
import { isMusicFreeSource } from '@common/musicFree'

export const SECTIONS: LX.WebDAV.Section[] = ['playlists', 'settings', 'dislike']
export const selectedSections = (setting: LX.AppSetting) => SECTIONS.filter(section => setting[`sync.webdav.${section}`])
const isRecord = (value: unknown): value is Record<string, unknown> => value != null && typeof value == 'object' && !Array.isArray(value)
const finite = (value: unknown): value is number => typeof value == 'number' && Number.isFinite(value)

const deviceSettings = new Set([
  'version', 'common.apiSource', 'common.isAgreePact', 'common.windowSizeId',
  'common.windowWidth', 'common.windowHeight',
  'ui.lowPowerMode',
  'download.savePath', 'player.mediaDeviceId', 'player.soundEffect.convolution.fileName',
  'desktopLyric.x', 'desktopLyric.y',
])

const themeKeys = ['theme.id', 'theme.lightId', 'theme.darkId'] as const
export const ignoreSettingKey = (key: string) => themeKeys.some(item => item === key) ? 'theme.id' : key
export const filterIgnoredSettings = (settings: Partial<LX.AppSetting> | undefined, ignored: readonly string[]) => settings === undefined || !ignored.length ? settings :
  Object.fromEntries(Object.entries(settings).filter(([key]) => !ignored.includes(ignoreSettingKey(key)))) as Partial<LX.AppSetting>

export const mergeIgnoredCloudSettings = (local: Partial<LX.AppSetting>, remote: Partial<LX.AppSetting> | undefined) =>
  ({ ...remote, ...local })

export const portableSettings = (settings: Partial<LX.AppSetting>): Partial<LX.AppSetting> => {
  const result: Partial<LX.AppSetting> = {}
  for (const key of Object.keys(defaultSetting) as Array<keyof LX.AppSetting>) {
    if (deviceSettings.has(key) || /^(sync|cookie|network|openAPI)\./.test(key)) continue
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

export const canIgnoreSetting = (key: string) => Object.hasOwn(portableSettings(defaultSetting), key)

export const settingConflicts = (local: Partial<LX.AppSetting> = {}, remote: Partial<LX.AppSetting> = {}): LX.WebDAV.SettingConflict[] => {
  const keys = [...new Set([...Object.keys(local), ...Object.keys(remote)])] as Array<keyof LX.AppSetting>
  const changed = keys.filter(key => hash(local[key]) !== hash(remote[key]))
  const groups = [...new Set(changed.map(ignoreSettingKey))]
  const describe = (value: unknown) => value === undefined ? '—' : String(value).slice(0, 120)
  return groups.map(key => {
    const fields = key === 'theme.id' ? themeKeys : [key as keyof LX.AppSetting]
    return { key, local: fields.map(field => describe(local[field])).join(' / '), remote: fields.map(field => describe(remote[field])).join(' / ') }
  })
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

// Mobile clients omit optional playlist metadata; SQLite restores missing columns as null.
// Compare the same representation so a restart does not look like a playlist edit.
const normalizeTracks = (list: LX.Music.MusicInfo[]): LX.Music.MusicInfo[] =>
  list.map(({ id, name, singer, source, interval, meta }) => {
    const track = { id, name, singer, source, interval: interval ?? null, meta }
    return track as LX.Music.MusicInfo
  })

export const normalizePlaylists = (playlists: LX.Sync.List.ListData): LX.Sync.List.ListData => ({
  defaultList: normalizeTracks(playlists.defaultList),
  loveList: normalizeTracks(playlists.loveList),
  userList: playlists.userList.map(list => ({
    id: list.id,
    name: list.name,
    locationUpdateTime: list.locationUpdateTime ?? null,
    source: list.source ?? undefined,
    sourceListId: list.sourceListId ?? undefined,
    list: normalizeTracks(list.list),
  })),
})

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
      default: Object.assign(result, { [section]: data[section] }); break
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
  if (typeof value == 'string') return !value.length
  return false
}
