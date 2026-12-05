import { reactive } from '@common/utils/vueTools'
import { qualityList } from '@renderer/store'
import { getMaxQuality } from './utils'
import { toOldMusicInfo } from '@renderer/utils'
import musicSdk from '@renderer/utils/musicSdk'
import { getAudioFileSize } from '@renderer/utils/request'

// 徽标推断出 master/atmos/hires 后，实际向音源要一次链接校验：
// 若最高音质的链接和 flac24bit 完全相同（或文件大小一致），说明音源把高级音质
// 映射成了 24bit，徽标要按真实可获取的音质显示。
const EXTRA_QUALITYS = new Set(['master', 'atmos_plus', 'atmos', 'hires'])
const CACHE_TTL = 10 * 60 * 1000
const MAX_CONCURRENT = 2

interface ProbeResult {
  quality: string
  at: number
}

// 组件渲染时读取，探测完成后自动更新徽标
const results = reactive<Record<string, ProbeResult>>({})
const pending = new Set<string>()
const queue: Array<() => void> = []
let running = 0

const cacheKey = (musicInfo: LX.Music.MusicInfoOnline) => `${musicInfo.source}_${musicInfo.id}`

const runQueued = () => {
  while (running < MAX_CONCURRENT && queue.length) {
    const task = queue.shift()
    if (!task) return
    running++
    task()
  }
}

const enqueue = async(task: () => Promise<void>): Promise<void> => new Promise<void>(resolve => {
  queue.push(() => {
    void task().catch(() => {}).finally(() => {
      running--
      resolve()
      runQueued()
    })
  })
  runQueued()
})

const fetchMusicUrl = async(oldInfo: Record<string, any>, quality: LX.Quality): Promise<string | null> => {
  try {
    const sdk = musicSdk[oldInfo.source as LX.OnlineSource]
    if (typeof sdk?.getMusicUrl != 'function') return null
    const result = await sdk.getMusicUrl(oldInfo as unknown as LX.Music.MusicInfoOnline, quality)
    return result?.url ?? null
  } catch {
    return null
  }
}

const probeQuality = async(oldInfo: Record<string, any>, candidate: string): Promise<string> => {
  const supported: readonly string[] = qualityList.value[oldInfo.source as LX.OnlineSource] ?? []
  if (!EXTRA_QUALITYS.has(candidate) || !supported.includes('flac24bit')) return candidate
  const higherUrl = await fetchMusicUrl(oldInfo, candidate as LX.Quality)
  const baseUrl = await fetchMusicUrl(oldInfo, 'flac24bit')
  // 拿不到链接时保持推断值，避免把不确定的结果当成结论
  if (!higherUrl || !baseUrl) return candidate
  if (higherUrl === baseUrl) return 'flac24bit'
  const [higherSize, baseSize] = await Promise.all([
    getAudioFileSize(higherUrl).catch(() => null),
    getAudioFileSize(baseUrl).catch(() => null),
  ])
  if (higherSize && baseSize && higherSize === baseSize) return 'flac24bit'
  return candidate
}

const startProbe = (musicInfo: LX.Music.MusicInfoOnline, fallback: string) => {
  const key = cacheKey(musicInfo)
  if (pending.has(key)) return
  let oldInfo: Record<string, any>
  try {
    oldInfo = toOldMusicInfo(musicInfo) as unknown as Record<string, any>
  } catch {
    return
  }
  pending.add(key)
  void enqueue(async() => {
    const quality = await probeQuality(oldInfo, fallback)
    pending.delete(key)
    results[key] = { quality, at: Date.now() }
  })
}

/**
 * 返回列表徽标要显示的最高音质：优先使用校验过的结果，
 * 首次调用时先返回推断值并异步校验。
 */
export const getVerifiedMaxQuality = (musicInfo: LX.Music.MusicInfoOnline, sourceQualityList: readonly string[]): LX.Quality => {
  let candidate: LX.Quality
  try {
    candidate = getMaxQuality(musicInfo, sourceQualityList)
  } catch {
    // 列表数据缺少音质信息时不要让徽标渲染把整行打断
    return '128k'
  }
  const key = cacheKey(musicInfo)
  const cached = results[key]
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached.quality as LX.Quality
  startProbe(musicInfo, candidate)
  return candidate
}
