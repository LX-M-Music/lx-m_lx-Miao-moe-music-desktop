import { reactive } from '@common/utils/vueTools'
import { getMaxQuality } from './utils'
import { normalizeKwMusicInfo } from '@renderer/components/common/downloadQuality'
import { fetchBatchDetailedQuality, mergeDetails } from '@renderer/utils/qualityDetail'

// 详情接口补全后的音质元数据缓存：写入后列表徽标立即刷新。
const CACHE_TTL = 10 * 60 * 1000

interface DetailedQuality {
  _qualitys: Record<string, { size?: string | null }>
  at: number
  failed?: boolean
}

const results = reactive(new Map<string, DetailedQuality>())
const cacheResult = (key: string, value: DetailedQuality) => {
  results.set(key, value)
  if (results.size > 1000) results.delete(results.keys().next().value!)
}

const cacheKey = (musicInfo: LX.Music.MusicInfoOnline) => `${musicInfo.source}_${musicInfo.id}`

/**
 * 播放前通过官方详情接口补全 master/atmos/atmos_plus 后调用，
 * 记录结果供列表徽标读取。不发起任何音频 URL 请求。
 * 只接受补全成功的元数据，避免失败结果覆盖已有缓存。
 */
export const recordDetailedQuality = (musicInfo: LX.Music.MusicInfoOnline) => {
  const qualitys = musicInfo?.meta?._qualitys
  if (!qualitys || (!musicInfo.meta._full && musicInfo.source !== 'kw')) return
  cacheResult(cacheKey(musicInfo), { _qualitys: qualitys, at: Date.now() })
}

// 虚拟列表只为仍挂载的行补全曲目资料，快速滚动时丢弃离屏任务。
type Song = LX.Music.MusicInfoOnline
const inflight = new Map<string, Promise<void>>()
const fresh = (song: Song) => {
  const cached = results.get(cacheKey(song))
  return cached && Date.now() - cached.at < (cached.failed ? 30000 : CACHE_TTL) ? cached : null
}
export const getCachedDetailedSong = (song: Song) => {
  if (song.source !== 'kg' && song.source !== 'wy') return song
  const cached = fresh(song)
  return cached && !cached.failed ? mergeDetails(song, cached._qualitys) : song
}

// 首屏、虚拟列表和弹窗共用同曲结果；只缓存音质，不覆盖用户编辑过的歌曲字段。
export const primeQualityRows = async(songs: Song[]) => {
  const batch = new Map<string, Song>()
  const waits = new Set<Promise<void>>()
  for (const song of songs) {
    if ((song.source !== 'kg' && song.source !== 'wy') || fresh(song)) continue
    const key = cacheKey(song)
    const request = inflight.get(key)
    if (request) waits.add(request)
    else batch.set(key, song)
  }
  if (batch.size) {
    const request = fetchBatchDetailedQuality([...batch.values()]).then(updated => {
      for (const song of updated) {
        const key = cacheKey(song)
        if (song !== batch.get(key)) recordDetailedQuality(song)
      }
    }).catch(console.warn).finally(() => {
      for (const [key, song] of batch) {
        inflight.delete(key)
        if (!fresh(song)) cacheResult(key, { at: Date.now(), _qualitys: {}, failed: true })
      }
    })
    for (const key of batch.keys()) inflight.set(key, request)
    waits.add(request)
  }
  await Promise.all(waits)
}

export const prepareListQuality = async(list: Song[]) => {
  if (!list.length || !['kg', 'wy'].includes(list[0].source)) return
  // 慢网时先放行歌名，音质仅在确定后显示，不阻塞整张榜单。
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([primeQualityRows(list.slice(0, 16)), new Promise<void>(resolve => { timer = setTimeout(resolve, 1500) })])
  } finally { clearTimeout(timer) }
}

const rows = new Map<Element, Song>()
const pending = new Set<string>()
let running = false
const flush = async() => {
  try {
    while (pending.size) {
      const batch = new Map<string, Song>()
      const queued = new Set(pending)
      pending.clear()
      let wyCount = 0
      for (const song of rows.values()) {
        const key = cacheKey(song)
        if (!queued.has(key) || batch.has(key) || fresh(song) !== null || inflight.has(key)) continue
        // 每轮只取一组网易云请求，首屏不必等整页详情一起返回。
        if (song.source === 'wy' && ++wyCount > 4) pending.add(key)
        else batch.set(key, song)
      }
      if (!batch.size) break
      await primeQualityRows([...batch.values()])
    }
  } finally { running = false }
}
const trackRow = (el: Element, { value }: { value: Song }) => {
  if (rows.get(el) === value) return
  rows.delete(el)
  if (value.source !== 'kg' && value.source !== 'wy') return
  rows.set(el, value)
  pending.add(cacheKey(value))
  if (running) return
  running = true
  setTimeout(() => { void flush().catch(console.warn) }, 120)
}
export const qualityRow = {
  mounted: trackRow,
  updated: trackRow,
  unmounted(el: Element) { rows.delete(el) },
}

// 歌曲徽标反映平台曲目本身，下载选项才与已加载音源取交集。
export const getVerifiedMaxQuality = (musicInfo: LX.Music.MusicInfoOnline, sourceQualityList: readonly string[]): LX.Quality | null => {
  const catalog = musicInfo.source === 'kg' || musicInfo.source === 'wy'
  const cached = catalog ? results.get(cacheKey(musicInfo)) : fresh(musicInfo)
  if (catalog && !cached && !musicInfo.meta?._qualitys?.master) return null
  const verified = cached && !cached.failed ? cached._qualitys : null
  if (musicInfo.source === 'kw') {
    const info = normalizeKwMusicInfo(musicInfo)
    const tiers = { ...info.meta._qualitys, ...verified }
    return getMaxQuality({ ...info, meta: { ...info.meta, _qualitys: tiers } }, Object.keys(tiers))
  }
  const qualitys = verified ?? musicInfo.meta?._qualitys
  if (!qualitys) return '128k'
  try {
    const info = { ...musicInfo, meta: { ...musicInfo.meta, _qualitys: qualitys } }
    return getMaxQuality(info as LX.Music.MusicInfoOnline, catalog ? Object.keys(qualitys) : sourceQualityList)
  } catch {
    return '128k'
  }
}
