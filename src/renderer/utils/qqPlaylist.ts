import { WritebackError } from './playlistWriteback/types'

// JSON booleans, null and whitespace must never be coerced to a confirmed zero.
export const qqSongCount = (value: unknown) => {
  if (value == null || value === '') return
  const count = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) throw new WritebackError('incomplete')
  return count
}

export const qqHasMore = (value: unknown) => value != null && !!value && value !== '0'

export const qqPlaylistId = (value: unknown) => {
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new WritebackError('identity')
  return id
}

export const readQQPlaylist = async(
  tid: number,
  request: (param: Record<string, unknown>) => Promise<any>,
  ownership?: { previousDirectory?: number },
) => {
  const songs: any[] = []
  const seenMids = new Set<string>()
  let directory: number | undefined
  let name = ''
  let total: number | undefined
  for (let page = 0; page < 1000; page++) {
    const data = await request({
      disstid: tid, dirid: directory ?? ownership?.previousDirectory ?? 0, song_begin: songs.length, song_num: 1000, tag: true, userinfo: true, orderlist: true, onlysonglist: false,
    })
    if (!Array.isArray(data?.songlist)) throw new WritebackError('incomplete')
    const info = data.dirinfo
    if (info) {
      if (ownership) {
        const receivedDirectory = qqPlaylistId(info.dirid ?? info.dirId)
        const expectedDirectory = directory ?? ownership.previousDirectory
        if (expectedDirectory != null && expectedDirectory !== receivedDirectory) throw new WritebackError('owner')
        directory = receivedDirectory
      }
      const receivedTid = info.tid ?? info.disstid
      if (receivedTid != null && String(receivedTid) !== '0' && qqPlaylistId(receivedTid) !== tid) throw new WritebackError('owner')
      name = String(info.title ?? info.dirName ?? info.name ?? '')
    }
    const pageTotal = qqSongCount(data.total_song_num)
    if (pageTotal === undefined || (total !== undefined && total !== pageTotal)) throw new WritebackError('incomplete')
    total = pageTotal
    for (const song of data.songlist) {
      const mid = song?.mid ?? song?.songmid
      if (typeof mid !== 'string' || !mid.trim() || seenMids.has(mid)) throw new WritebackError('incomplete')
      seenMids.add(mid)
    }
    songs.push(...data.songlist)
    if (!qqHasMore(data.hasmore)) {
      if (songs.length !== total || (ownership && (directory == null || !name))) throw new WritebackError('incomplete')
      return { directory, name, songs, total }
    }
    if (!data.songlist.length || songs.length >= total) throw new WritebackError('incomplete')
  }
  throw new WritebackError('incomplete')
}
