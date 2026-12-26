import { isPrivatePlaylistId, sharedPlaylistData } from '@common/privatePlaylists'
import { WebDAVError } from './errors'
import { normalizePlaylists, validateData } from './data'

interface MobilePlaylistFile {
  version?: string
  lastModified: number
  data: LX.List.ListDataFull & Record<string, unknown>
  [key: string]: unknown
}

const record = (value: unknown): value is Record<string, unknown> => value != null && typeof value == 'object' && !Array.isArray(value)

export const parseMobilePlaylists = (content: string) => {
  let raw: unknown
  try { raw = JSON.parse(content) } catch { throw new WebDAVError('invalid_data', ['playlists']) }
  if (!record(raw) || !record(raw.data) || !Number.isSafeInteger(raw.lastModified) || (raw.lastModified as number) < 0) throw new WebDAVError('invalid_data', ['playlists'])
  // Walnut accepts both the v2 file and a backup part with the lists under data.lists.
  const wrapped = 'lists' in raw.data
  if (raw.version !== undefined && raw.version !== '2' && !(wrapped && raw.version === '3')) throw new WebDAVError('invalid_data', ['playlists'])
  const data = wrapped ? raw.data.lists : raw.data
  if (!record(data) || (data.tempList !== undefined && !Array.isArray(data.tempList)) || !Array.isArray(data.userList) || data.userList.some((list: unknown) => !record(list))) throw new WebDAVError('invalid_data', ['playlists'])
  const file = { ...raw, data: { ...data, tempList: data.tempList ?? [] } } as unknown as MobilePlaylistFile
  if (wrapped) {
    // Never copy account/settings sections from an old combined backup into playlists.json.
    for (const key of ['playHistory', 'playStats', 'downloadTasks']) {
      if (raw.data[key] !== undefined) file[key] = raw.data[key]
    }
  }
  const playlists = sharedPlaylistData({ defaultList: file.data.defaultList, loveList: file.data.loveList, userList: file.data.userList })
  validateData({ playlists }, ['playlists'])
  return { file, playlists: normalizePlaylists(playlists), containsPrivate: file.data.userList.some(list => isPrivatePlaylistId(list?.id)) }
}

// Retain mobile-only fields such as artists, alias and releaseDate on matching
// songs. Never bring removed songs back by copying the previous array wholesale.
const mobileSongs = (previous: LX.Music.MusicInfo[] | undefined, songs: LX.Music.MusicInfo[]) => {
  if (!previous?.length) return songs
  const metadata = new Map(previous.map(song => [song.id, song]))
  return songs.map(song => {
    const old = metadata.get(song.id)
    return old?.source === song.source ? { ...old, ...song } : song
  })
}

export const buildMobilePlaylists = (previous: MobilePlaylistFile | undefined, playlists: LX.Sync.List.ListData): MobilePlaylistFile => {
  const data = sharedPlaylistData(playlists)
  validateData({ playlists: data }, ['playlists'])
  if (previous?.lastModified === Number.MAX_SAFE_INTEGER) throw new WebDAVError('invalid_data', ['playlists'])
  const metadata = new Map(previous?.data.userList.map(list => [list.id, list]))
  const userList = data.userList.map(list => {
    const old = metadata.get(list.id)
    return { ...old, ...list, list: mobileSongs(old?.list, list.list) }
  })
  return {
    ...previous,
    version: '2',
    lastModified: Math.max(Date.now(), (previous?.lastModified ?? 0) + 1),
    data: {
      ...previous?.data,
      defaultList: mobileSongs(previous?.data.defaultList, data.defaultList),
      loveList: mobileSongs(previous?.data.loveList, data.loveList),
      userList,
      tempList: previous?.data.tempList ?? [],
    },
  }
}
