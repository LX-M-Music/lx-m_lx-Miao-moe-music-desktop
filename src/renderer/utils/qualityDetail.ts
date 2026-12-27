import { sizeFormate } from '@common/utils/common'
import { httpFetch } from './request'
import { fetchAndApplyDetailedQuality } from './musicSdk/wy/musicDetail'
import { getMusicInfo as getKgMusicInfo } from './musicSdk/kg/musicInfo'
import { getMusicInfo as getMgMusicInfo } from './musicSdk/mg/musicInfo'

type Song = LX.Music.MusicInfoOnline
type Details = Record<string, { size?: string | null, hash?: string }>

const mergeDetails = (song: Song, details: Details): Song => {
  const qualitys = [...(song.meta.qualitys ?? [])] as Array<{ type: string, size?: string | null }>
  const _qualitys: Details = { ...song.meta._qualitys }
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
  const result = { ...song, meta: { ...song.meta, qualitys, _qualitys, _full: true } }
  return result as Song
}

const addSize = (details: Details, type: string, bytes: unknown, hash?: string) => {
  const size = Number(bytes)
  if (Number.isSafeInteger(size) && size > 0) details[type] = { size: sizeFormate(size), ...(hash ? { hash } : {}) }
}

const fetchTxDetailedQuality = async(song: Song): Promise<Song> => {
  const id = Number((song.meta as any).id)
  const mid = String(song.meta.songId ?? '').trim()
  const byId = Number.isSafeInteger(id) && id > 0
  if (!byId && !mid) return song
  const request = httpFetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'post',
    timeout: 7000,
    headers: { 'Content-Type': 'application/json', Referer: 'https://y.qq.com/' },
    body: {
      comm: { ct: '19', cv: '1859', uin: '0' },
      req: byId
        ? { module: 'music.trackInfo.UniformRuleCtrl', method: 'CgiGetTrackInfo', param: { ids: [id], types: [1], ctx: 0 } }
        : { module: 'track_info.UniformRuleCtrlServer', method: 'GetTrackInfo', param: { mids: [mid], types: [1] } },
    },
  })
  const { body, statusCode } = await (request as any).promise
  const track = body?.req?.data?.tracks?.[0]
  if (statusCode !== 200 || !track?.file || (byId ? Number(track.id) !== id : track.mid !== mid)) return song
  const file = track.file
  const details: Details = {}
  addSize(details, '128k', file.size_128mp3)
  addSize(details, '320k', file.size_320mp3)
  addSize(details, 'flac', file.size_flac)
  addSize(details, 'hires', file.size_hires)
  addSize(details, 'flac24bit', file.size_hires)
  addSize(details, 'master', file.size_new?.[0])
  addSize(details, 'atmos', Number(file.size_new?.[1]) || file.size_dolby)
  addSize(details, 'atmos_plus', file.size_new?.[2])
  return mergeDetails(song, details)
}

const kgTiers: Record<string, string> = { 128: '128k', 320: '320k', flac: 'flac', high: 'hires', viper_clear: 'master', viper_atmos: 'atmos' }
const fetchKgDetailedQuality = async(song: Song): Promise<Song> => {
  const hash = String((song.meta as any).hash ?? '').trim()
  if (!hash) return song
  const details: Details = {}
  try {
    const request = httpFetch(`https://gateway.kugou.com/goodsmstore/v1/get_res_privilege?appid=1005&clientver=20049&clienttime=${Date.now()}&mid=NeZha`, {
      method: 'post',
      timeout: 5000,
      body: {
        behavior: 'play',
        clientver: '20049',
        resource: [{ id: 0, type: 'audio', hash }],
        area_code: '1',
        quality: '128',
        qualities: Object.keys(kgTiers),
      },
    })
    const { body, statusCode } = await (request as any).promise
    if (statusCode === 200 && Number(body?.error_code) === 0) {
      for (const item of body.data?.[0]?.relate_goods ?? []) {
        const type = kgTiers[item?.quality]
        if (type) addSize(details, type, item.info?.filesize, item.hash)
      }
    }
  } catch { /* Older servers only expose the album audio endpoint. */ }
  if (!Object.keys(details).length) Object.assign(details, (await getKgMusicInfo(hash))?._types)
  if (details.hires) details.flac24bit = details.hires
  else if (details.flac24bit) details.hires = details.flac24bit
  return mergeDetails(song, details)
}

export const fetchPlatformDetailedQuality = async(song: Song, refresh = false): Promise<Song> => {
  if (!song?.meta) return song
  try {
    switch (song.source) {
      case 'wy': return await fetchAndApplyDetailedQuality(refresh ? { ...song, meta: { ...song.meta, _full: false } } : song)
      case 'tx': return await fetchTxDetailedQuality(song)
      case 'kg': return await fetchKgDetailedQuality(song)
      case 'mg': {
        const id = (song.meta as any).copyrightId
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
