import { sizeFormate } from '@common/utils/common'
import { getTxSongIdentity, toNewMusicInfo } from '@common/utils/tools'
import { mergeMatchedSearchQuality, normalizeKwMusicInfo, shouldRefreshDownloadQuality } from '@renderer/components/common/downloadQuality'
import { httpFetch } from './request'
import { throwIfRequestCancelled, withRequestDeadline } from './requestContext'
import musicSdk from './musicSdk'
import { parseTxFileQuality } from './musicSdk/tx/quality'
import { fetchAndApplyDetailedQuality } from './musicSdk/wy/musicDetail'
import { getMusicInfo as getKgMusicInfo } from './musicSdk/kg/musicInfo'
import { getMusicInfo as getMgMusicInfo } from './musicSdk/mg/musicInfo'

type Song = LX.Music.MusicInfoOnline
type Details = Record<string, { size?: string | null, hash?: string }>

export const mergeDetails = (song: Song, details: Details): Song => {
  const qualitys = [...(song.meta.qualitys ?? [])] as Array<{ type: string, size?: string | null }>
  const _qualitys: Details = { ...song.meta._qualitys }
  // 旧桌面版把 je 存成了 atmos_plus，不能在改名后把同一份文件显示两遍。
  if (song.source === 'wy' && details.atmos?.size && !details.atmos_plus && _qualitys.atmos_plus?.size === details.atmos.size) {
    delete _qualitys.atmos_plus
    for (let i = qualitys.length - 1; i >= 0; i--) if (qualitys[i].type === 'atmos_plus') qualitys.splice(i, 1)
  }
  let found = false
  for (const [type, detail] of Object.entries(details)) {
    if (!detail?.size || !(parseFloat(detail.size) > 0)) continue
    found = true
    const index = qualitys.findIndex(item => item.type === type)
    _qualitys[type] = { ..._qualitys[type], ...detail }
    const row = { ...qualitys[index], type, ...detail }
    if (index < 0) qualitys.push(row)
    else qualitys[index] = row
  }
  if (!found) return song
  const updated = { ...song, meta: { ...song.meta, qualitys, _qualitys, _full: true } }
  return updated as Song
}

// BLive 的 QQ、酷狗接口均支持每批 100 首。按标识去重，失败只影响当前分片。
const forChunks = async<T>(keys: T[], load: (chunk: T[]) => Promise<void>) => {
  const unique = [...new Set(keys)]
  for (let start = 0; start < unique.length; start += 100) {
    throwIfRequestCancelled()
    try { await load(unique.slice(start, start + 100)) } catch { throwIfRequestCancelled() }
  }
}

interface TxTrack {
  id?: number
  mid?: string
  type?: number
  album?: { mid?: string }
  file: { media_mid?: string, size_new?: number[] }
}
const getTxTracks = async(keys: Array<number | string>, byId: boolean) => {
  const types = keys.map(() => 1)
  const request = httpFetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'post',
    timeout: 5000,
    headers: { 'Content-Type': 'application/json', Referer: 'https://y.qq.com/' },
    body: {
      comm: { ct: '19', cv: '1859', uin: '0' },
      req: byId
        ? { module: 'music.trackInfo.UniformRuleCtrl', method: 'CgiGetTrackInfo', param: { ids: keys, types, ctx: 0 } }
        : { module: 'track_info.UniformRuleCtrlServer', method: 'GetTrackInfo', param: { mids: keys, types } },
    },
  })
  const { body, statusCode } = await (request as any).promise
  const tracks = body?.req?.data?.tracks
  if (statusCode !== 200 || Number(body?.code ?? 0) !== 0 || Number(body?.req?.code ?? 0) !== 0 || !Array.isArray(tracks)) return []
  return tracks.filter(track => track?.file) as TxTrack[]
}

const applyTxTrack = (song: LX.Music.MusicInfo_tx, track: TxTrack): Song => {
  const { file } = track
  const { _types, absent } = parseTxFileQuality(file)
  const resolved = mergeDetails(song, _types as Details)
  if (resolved === song && !file.media_mid) return song
  const meta = { ...song.meta, ...resolved.meta }
  // 老接口可能根本没有 size_new，不能当作 0。明确为 0 的档位则不能从旧歌单复活。
  if (absent.size) {
    meta._qualitys = Object.fromEntries(Object.entries(meta._qualitys ?? {}).filter(([key]) => !absent.has(key)))
    meta.qualitys = (meta.qualitys ?? []).filter(row => !absent.has(row.type))
  }
  meta.songId = track.mid?.trim() ? track.mid : getTxSongIdentity(song).mid
  if (file.media_mid) meta.strMediaMid = file.media_mid
  if (track.id) meta.id = Number(track.id)
  if (track.type != null) meta.songType = track.type
  if (track.album?.mid) meta.albumMid = track.album.mid
  // 基础档大小或缓存的旧 media_mid 不能证明本次详情完整。
  meta._full = !!file.media_mid && resolved !== song && !!file.size_new?.length
  return { ...song, meta }
}

const resolveTx = async(songs: LX.Music.MusicInfo_tx[], updates: Map<Song, Song>) => {
  const entries = songs.map(song => ({ song, ...getTxSongIdentity(song) }))
  const byId = new Map<number, TxTrack>()
  await forChunks(entries.flatMap(({ id }) => id ? [id] : []), async ids => {
    for (const track of await getTxTracks(ids, true)) byId.set(Number(track.id), track)
  })
  const missing = []
  for (const { song, mid, id } of entries) {
    const track = id && byId.get(id)
    if (track && (!mid || !track.mid || track.mid === mid)) updates.set(song, applyTxTrack(song, track))
    if (mid && (!updates.has(song) || !track || !track.file.media_mid)) missing.push({ song, mid })
  }
  // 旧歌单的数字 ID 可能失效；用原曲 MID 精确匹配，绝不按返回顺序或歌名套用。
  const byMid = new Map<string, TxTrack>()
  await forChunks(missing.map(item => item.mid), async mids => {
    for (const track of await getTxTracks(mids, false)) if (track.mid) byMid.set(track.mid, track)
  })
  for (const { song, mid } of missing) {
    const track = byMid.get(mid)
    if (track) updates.set(song, applyTxTrack((updates.get(song) ?? song) as LX.Music.MusicInfo_tx, track))
  }
}

const kgTiers: Record<string, string> = { 128: '128k', 320: '320k', flac: 'flac', high: 'hires', viper_clear: 'master', viper_atmos: 'atmos' }
const resolveKg = async(songs: LX.Music.MusicInfo_kg[], updates: Map<Song, Song>) => {
  const byHash = new Map<string, Details>()
  await forChunks(songs.map(song => song.meta.hash).filter(Boolean), async hashes => {
    const request = httpFetch(`https://gateway.kugou.com/goodsmstore/v1/get_res_privilege?appid=1005&clientver=20049&clienttime=${Date.now()}&mid=NeZha`, {
      method: 'post',
      timeout: 5000,
      body: {
        behavior: 'play',
        clientver: '20049',
        area_code: '1',
        quality: '128',
        resource: hashes.map(hash => ({ id: 0, type: 'audio', hash })),
        qualities: [...Object.keys(kgTiers), 'dolby', 'viper_tape'],
      },
    })
    const { body, statusCode } = await (request as any).promise
    if (statusCode !== 200 || Number(body?.error_code) !== 0 || !Array.isArray(body.data)) return
    for (const [index, track] of body.data.entries()) {
      const hash = track?.hash || (body.data.length === hashes.length && hashes[index])
      if (!hash) continue
      const details: Details = {}
      for (const item of track?.relate_goods ?? []) {
        const type = kgTiers[item?.quality]
        const bytes = Number(item?.info?.filesize)
        if (!type || !item.hash || !Number.isSafeInteger(bytes) || bytes <= 0) continue
        details[type] = { size: sizeFormate(bytes), hash: item.hash }
      }
      if (Object.keys(details).length) byHash.set(String(hash).toLowerCase(), details)
    }
  })
  for (const song of songs) {
    const hash = song.meta.hash
    if (!hash) continue
    const details = byHash.get(hash.toLowerCase())
    if (details?.hires) details.flac24bit = details.hires
    if (details) updates.set(song, mergeDetails(song, details))
  }
}

// 网易云详情是单曲接口，限制并发并按歌曲 ID 去重。列表预取不重试。
const resolveWy = async(songs: Song[], updates: Map<Song, Song>) => {
  const pending = new Map(songs.map(song => [song.id, song])).values()
  const details = new Map<string, Details>()
  await Promise.all(Array.from({ length: Math.min(4, songs.length) }, async() => {
    for (const song of pending) {
      throwIfRequestCancelled()
      const result = await fetchAndApplyDetailedQuality({ ...song, meta: { ...song.meta, _full: false, qualitys: [], _qualitys: {} } }, 2)
      if (result.meta._full) details.set(song.id, result.meta._qualitys)
    }
  }))
  for (const song of songs) {
    const tiers = details.get(song.id)
    if (tiers) updates.set(song, mergeDetails(song, tiers))
  }
}

export const fetchBatchDetailedQuality = async(list: Song[]): Promise<Song[]> => {
  const updates = new Map<Song, Song>()
  await Promise.all([
    resolveTx(list.filter((song): song is LX.Music.MusicInfo_tx => song.source === 'tx'), updates),
    resolveKg(list.filter((song): song is LX.Music.MusicInfo_kg => song.source === 'kg'), updates),
    resolveWy(list.filter(song => song.source === 'wy'), updates),
  ])
  return list.map(song => updates.get(song) ?? normalizeKwMusicInfo(song))
}

export const fetchPlatformDetailedQuality = async(song: Song, refresh = false): Promise<Song> => {
  if (!song?.meta) return song
  try {
    switch (song.source) {
      case 'wy': return await fetchAndApplyDetailedQuality(refresh ? { ...song, meta: { ...song.meta, _full: false } } : song)
      case 'tx': return (await fetchBatchDetailedQuality([song]))[0]
      case 'kg': {
        const [updated] = await fetchBatchDetailedQuality([song])
        if (updated !== song || !song.meta.hash) return updated
        const details: Details = { ...(await getKgMusicInfo(song.meta.hash))?._types }
        if (details.flac24bit) details.hires = details.flac24bit
        return mergeDetails(song, details)
      }
      case 'mg': {
        const id = song.meta.copyrightId
        if (!id) return song
        const info = await getMgMusicInfo(id, refresh)
        if (!info || String(info.copyrightId) !== String(id)) return song
        const details: Details = { ...info._types }
        if (details.flac24bit) details.hires = details.flac24bit
        return mergeDetails(song, details)
      }
      default: return song
    }
  } catch {
    return song
  }
}

// 弹窗和失败任务重试共用同一条元数据链路。只查曲目资料，不逐档申请播放地址。
export const resolveDownloadQuality = async(song: Song, signal: AbortSignal): Promise<Song> => {
  const initial: Song = normalizeKwMusicInfo(song)
  if (!shouldRefreshDownloadQuality(initial)) return initial
  const detailed = await withRequestDeadline(7500, async() => fetchPlatformDetailedQuality(initial, true), signal).catch(() => initial) as Song
  throwIfRequestCancelled(signal)
  if (detailed !== initial && detailed.meta._full) return detailed

  // 酷我专辑、旧歌单只带格式；详情缺字段时也可用相同歌曲 ID 的搜索结果补齐。
  const search = musicSdk[song.source]?.musicSearch
  if (!song.name || !search?.search) return detailed
  return withRequestDeadline(5000, async() => {
    const queries = new Set([`${song.name} ${song.singer || ''}`.trim(), song.name])
    for (const query of queries) {
      throwIfRequestCancelled()
      const result = await search.search(query, 1, 50, { refresh: true })
      const merged = mergeMatchedSearchQuality(detailed, result.list.map(toNewMusicInfo))
      if (merged !== detailed) return normalizeKwMusicInfo(merged)
    }
    return detailed
  }, signal).catch(() => detailed)
}
