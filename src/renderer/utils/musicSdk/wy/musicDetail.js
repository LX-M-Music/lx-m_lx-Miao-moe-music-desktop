import { httpFetch } from '../../request'
import { weapi } from './utils/crypto'
import { formatPlayTime, sizeFormate } from '../../index'
import { providerError, retryProviderRequest } from '../requestErrors'
// https://github.com/Binaryify/NeteaseCloudMusicApi/blob/master/module/song_detail.js

// 详情接口的档位字段：jm=超清母带、db=杜比全景声、je=沉浸环绕声、hr=Hi-Res。
// jm/db/je 只有这个接口提供；hr 也用于给 hires 档位补尺寸。
// sq = FLAC, h = 320k, m = 192k, l = 128k; jm/db/je = 超清母带/杜比全景声/沉浸环绕声, hr = Hi-Res.
const DETAILED_QUALITY_FIELDS = [
  ['sq', 'flac'],
  ['h', '320k'],
  ['m', '192k'],
  ['l', '128k'],
  ['hr', 'hires'],
  ['hr', 'flac24bit'],
  ['jm', 'master'],
  // 与移动端一致，je 是 atmos；独立的 db 文件才占用第二个空间档。
  ['je', 'atmos'],
  ['db', 'atmos_plus'],
]

const getSongId = musicInfo => musicInfo.meta?.songId ?? musicInfo.songmid ?? String(musicInfo.id ?? '').replace(/^wy_/, '')

/**
 * 与 lx-n / lxwalnut 相同的做法：读取官方详情接口里各档位的文件大小，
 * 补全 master / atmos / atmos_plus 的元数据，不请求音频 URL 来判断。
 * 返回补全后的 musicInfo，失败重试 2 次后返回原信息。
 */
export const fetchAndApplyDetailedQuality = async(musicInfo, retryNum = 0) => {
  if (!musicInfo?.meta) return musicInfo
  if (musicInfo.meta._full) return musicInfo
  const songId = getSongId(musicInfo)
  if (!songId) return musicInfo

  try {
    // This endpoint expects form-encoded `songId` (query or JSON returns code 400 参数错误).
    const requestObj = httpFetch('https://music.163.com/api/song/music/detail/get', {
      method: 'post',
      timeout: 4500,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        origin: 'https://music.163.com',
        Referer: 'https://music.163.com/',
      },
      form: { songId: String(songId) },
    })
    const { body, statusCode } = await requestObj.promise
    if (statusCode !== 200 || body?.code !== 200) throw new Error('Failed to get song quality information')

    const data = body.data ?? {}
    if (!DETAILED_QUALITY_FIELDS.some(([field]) => Number(data[field]?.size) > 0)) return musicInfo
    const qualitys = Array.isArray(musicInfo.meta.qualitys) ? [...musicInfo.meta.qualitys] : []
    const _qualitys = { ...(musicInfo.meta._qualitys ?? {}) }
    for (const [field, type] of DETAILED_QUALITY_FIELDS) {
      const detail = data[field]
      if (!(Number(detail?.size) > 0)) continue
      const size = sizeFormate(Number(detail.size))
      const idx = qualitys.findIndex(item => item.type === type)
      if (idx >= 0) qualitys[idx] = { ...qualitys[idx], size }
      else qualitys.push({ type, size })
      _qualitys[type] = { ..._qualitys[type], size }
    }

    return {
      ...musicInfo,
      meta: {
        ...musicInfo.meta,
        qualitys,
        _qualitys,
        _full: true,
      },
    }
  } catch (err) {
    if (retryNum >= 2) return { ...musicInfo, meta: { ...musicInfo.meta, _full: false } }
    await new Promise(resolve => setTimeout(resolve, 200 * (retryNum + 1)))
    return fetchAndApplyDetailedQuality(musicInfo, retryNum + 1)
  }
}

export default {
  getSinger(singers) {
    let arr = []
    singers?.forEach(singer => {
      arr.push(singer.name)
    })
    return arr.join('、')
  },
  filterList({ songs, privileges }) {
    // console.log(songs, privileges)
    const list = []
    const privilegeMap = new Map((privileges ?? []).map(item => [item.id, item]))
    songs.forEach(item => {
      const types = []
      const _types = {}
      let size
      const privilege = privilegeMap.get(item.id)
      if (!privilege) return

      for (const [field, type] of DETAILED_QUALITY_FIELDS) {
        if (!['jm', 'je', 'db'].includes(field) || !(Number(item[field]?.size) > 0)) continue
        const size = sizeFormate(Number(item[field].size))
        types.push({ type, size })
        _types[type] = { size }
      }

      if (privilege.maxBrLevel == 'hires') {
        size = item.hr ? sizeFormate(item.hr.size) : null
        types.push({ type: 'flac24bit', size })
        _types.flac24bit = {
          size,
        }
      }
      switch (privilege.maxbr) {
        case 999000:
          size = item.sq ? sizeFormate(item.sq.size) : null
          types.push({ type: 'flac', size })
          _types.flac = {
            size,
          }
        case 320000:
          size = item.h ? sizeFormate(item.h.size) : null
          types.push({ type: '320k', size })
          _types['320k'] = {
            size,
          }
        case 192000:
        case 128000:
          size = item.l ? sizeFormate(item.l.size) : null
          types.push({ type: '128k', size })
          _types['128k'] = {
            size,
          }
      }

      types.reverse()

      if (item.pc) {
        list.push({
          singer: item.pc.ar ?? '',
          name: item.pc.sn ?? '',
          albumName: item.pc.alb ?? '',
          albumId: item.al?.id,
          source: 'wy',
          interval: formatPlayTime(item.dt / 1000),
          songmid: item.id,
          img: item.al?.picUrl ?? '',
          lrc: null,
          otherSource: null,
          types,
          _types,
          typeUrl: {},
        })
      } else {
        list.push({
          singer: this.getSinger(item.ar),
          name: item.name ?? '',
          albumName: item.al?.name,
          albumId: item.al?.id,
          source: 'wy',
          interval: formatPlayTime(item.dt / 1000),
          songmid: item.id,
          img: item.al?.picUrl,
          lrc: null,
          otherSource: null,
          types,
          _types,
          typeUrl: {},
        })
      }
    })
    // console.log(list)
    return list
  },
  async getList(ids = [], retryNum = 0) {
    if (retryNum > 2) return Promise.reject(new Error('try max num'))

    const body = await retryProviderRequest(async() => {
      const requestObj = httpFetch('https://music.163.com/weapi/v3/song/detail', {
        method: 'post',
        headers: {
          'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/60.0.3112.90 Safari/537.36',
          origin: 'https://music.163.com',
        },
        form: weapi({
          c: '[' + ids.map(id => ('{"id":' + id + '}')).join(',') + ']',
          ids: '[' + ids.join(',') + ']',
        }),
      })
      const { body, statusCode } = await requestObj.promise
      if (statusCode != 200 || body?.code !== 200) throw providerError('wy', body?.code, statusCode)
      return body
    })
    // console.log(body)
    return { source: 'wy', list: this.filterList(body) }
  },
}
