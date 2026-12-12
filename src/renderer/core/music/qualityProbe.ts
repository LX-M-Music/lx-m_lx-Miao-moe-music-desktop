import { reactive } from '@common/utils/vueTools'
import { getMaxQuality } from './utils'

// 详情接口补全后的音质元数据缓存：写入后列表徽标立即刷新。
const CACHE_TTL = 10 * 60 * 1000

interface DetailedQuality {
  _qualitys: Record<string, { size?: string | null }>
  at: number
}

const results = reactive<Record<string, DetailedQuality>>({})

const cacheKey = (musicInfo: LX.Music.MusicInfoOnline) => `${musicInfo.source}_${musicInfo.id}`

/**
 * 播放前通过官方详情接口补全 master/atmos/atmos_plus 后调用，
 * 记录结果供列表徽标读取。不发起任何音频 URL 请求。
 * 只接受补全成功的元数据，避免失败结果覆盖已有缓存。
 */
export const recordDetailedQuality = (musicInfo: LX.Music.MusicInfoOnline) => {
  const qualitys = musicInfo?.meta?._qualitys
  if (!qualitys || !musicInfo.meta._full) return
  results[cacheKey(musicInfo)] = { _qualitys: qualitys, at: Date.now() }
}

/**
 * 返回列表徽标要显示的最高音质：优先使用详情接口补全的结果，
 * 否则按列表自带元数据推断。与 lx-n / lxwalnut 一致，这里不发请求。
 */
export const getVerifiedMaxQuality = (musicInfo: LX.Music.MusicInfoOnline, sourceQualityList: readonly string[]): LX.Quality => {
  const key = cacheKey(musicInfo)
  const cached = results[key]
  const qualitys = cached && Date.now() - cached.at < CACHE_TTL ? cached._qualitys : musicInfo.meta?._qualitys
  if (!qualitys) return '128k'
  try {
    const info = { ...musicInfo, meta: { ...musicInfo.meta, _qualitys: qualitys } }
    return getMaxQuality(info as LX.Music.MusicInfoOnline, sourceQualityList)
  } catch {
    return '128k'
  }
}
