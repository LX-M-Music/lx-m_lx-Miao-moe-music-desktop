import { apiSource, qualityList } from '@renderer/store'
import { providerStatus, loadBalanceProviderStatus } from '@renderer/core/apiSource'
import { activeApi } from '@common/sourceRoutes'
import { createUserApiSourceApis } from '@renderer/core/userApiApis'
import { assertApiSupport } from '@renderer/store/utils'
import musicSdk from '@renderer/utils/musicSdk'
import { directCover, getMusicCoverUrl } from '@renderer/utils/musicCover'
import {
  // getOtherSource as getOtherSourceFromStore,
  // saveOtherSource as saveOtherSourceFromStore,
  getMusicUrl as getStoreMusicUrl,
  getPlayerLyric as getStoreLyric,
  sendUserApiRequest,
} from '@renderer/utils/ipc'
import { appSetting } from '@renderer/store/setting'
import { langS2T, toNewMusicInfo, toOldMusicInfo } from '@renderer/utils'
import { requestMsg } from '@renderer/utils/message'
import { apis } from '@renderer/utils/musicSdk/api-source'
import { awaitRequest, shareRequest, throwIfRequestCancelled } from '@renderer/utils/requestContext'
import { createRequestCache } from '@renderer/utils/musicSdk/requestCache'
import { isMusicFreeMediaUrl, isMusicFreeSource, MUSIC_FREE_QUALITIES } from '@common/musicFree'
import { isQmcStreamUrl } from '@common/qmc'
import { getDeclaredTryQualityList, rememberReportedQualitySize } from '@renderer/components/common/downloadQuality'


const otherSourceCache = createRequestCache(60000, 20)
export const clearOtherSourceMemoryCache = () => { otherSourceCache.clear() }
export const existTimeExp = /\[\d{1,2}:.*\d{1,4}\]/

export const isEphemeralMusicUrl = (url: string | null | undefined): boolean => {
  return typeof url === 'string' && (isMusicFreeMediaUrl(url) || isQmcStreamUrl(url))
}

export const getOtherSource = async(musicInfo: LX.Music.MusicInfo | LX.Download.ListItem, isRefresh = false, excludeSources: LX.OnlineSource[] = []): Promise<LX.Music.MusicInfoOnline[]> => {
  const info = 'progress' in musicInfo ? musicInfo.metadata.musicInfo : musicInfo
  const query = { name: info.name, singer: info.singer, source: info.source, albumName: info.meta.albumName, interval: info.interval ?? '' }
  const key = JSON.stringify([apiSource.value, info.source, info.id, query, [...excludeSources].sort()])
  const result = await otherSourceCache(key, async() => {
    const matches = await musicSdk.findMusic(query, { excludeSources, refresh: isRefresh })
    return matches.filter((item: LX.Music.MusicInfoOnline) => !excludeSources.includes(item.source)).map(toNewMusicInfo)
  }, isRefresh)
  return JSON.parse(JSON.stringify(result))
}


export const buildLyricInfo = async(lyricInfo: MakeOptional<LX.Player.LyricInfo, 'rawlrcInfo'>): Promise<LX.Player.LyricInfo> => {
  if (!appSetting['player.isS2t']) {
    // @ts-expect-error
    if (lyricInfo.rawlrcInfo) return lyricInfo
    return { ...lyricInfo, rawlrcInfo: { ...lyricInfo } }
  }

  if (appSetting['player.isS2t']) {
    const tasks = [
      lyricInfo.lyric ? langS2T(lyricInfo.lyric) : Promise.resolve(''),
      lyricInfo.tlyric ? langS2T(lyricInfo.tlyric) : Promise.resolve(''),
      lyricInfo.rlyric ? langS2T(lyricInfo.rlyric) : Promise.resolve(''),
      lyricInfo.lxlyric ? langS2T(lyricInfo.lxlyric) : Promise.resolve(''),
    ]
    if (lyricInfo.rawlrcInfo) {
      tasks.push(lyricInfo.lyric ? langS2T(lyricInfo.lyric) : Promise.resolve(''))
      tasks.push(lyricInfo.tlyric ? langS2T(lyricInfo.tlyric) : Promise.resolve(''))
      tasks.push(lyricInfo.rlyric ? langS2T(lyricInfo.rlyric) : Promise.resolve(''))
      tasks.push(lyricInfo.lxlyric ? langS2T(lyricInfo.lxlyric) : Promise.resolve(''))
    }
    return Promise.all(tasks).then(([lyric, tlyric, rlyric, lxlyric, lyric_raw, tlyric_raw, rlyric_raw, lxlyric_raw]) => {
      const rawlrcInfo = lyric_raw ? {
        lyric: lyric_raw,
        tlyric: tlyric_raw,
        rlyric: rlyric_raw,
        lxlyric: lxlyric_raw,
      } : {
        lyric,
        tlyric,
        rlyric,
        lxlyric,
      }
      return {
        lyric,
        tlyric,
        rlyric,
        lxlyric,
        rawlrcInfo,
      }
    })
  }

  // @ts-expect-error
  return lyricInfo.rawlrcInfo ? lyricInfo : { ...lyricInfo, rawlrcInfo: { ...lyricInfo } }
}

export const getCachedLyricInfo = async(musicInfo: LX.Music.MusicInfo): Promise<LX.Player.LyricInfo | null> => {
  let lrcInfo = await getStoreLyric(musicInfo)
  // lrcInfo = {} as unknown as LX.Player.LyricInfo
  if (existTimeExp.test(lrcInfo.lyric)) {
    if (lrcInfo.tlyric != null) {
      // if (musicInfo.lrc.startsWith('\ufeff[id:$00000000]')) {
      //   let str = musicInfo.lrc.replace('\ufeff[id:$00000000]\n', '')
      //   commit('setLrc', { musicInfo, lyric: str, tlyric: musicInfo.tlrc, lxlyric: musicInfo.tlrc })
      // } else if (musicInfo.lrc.startsWith('[id:$00000000]')) {
      //   let str = musicInfo.lrc.replace('[id:$00000000]\n', '')
      //   commit('setLrc', { musicInfo, lyric: str, tlyric: musicInfo.tlrc, lxlyric: musicInfo.tlrc })
      // }

      if (lrcInfo.lxlyric == null) {
        switch (musicInfo.source) { // 以下源支持lxlyric 重新获取
          case 'kg':
          case 'kw':
          case 'mg':
          case 'wy':
          case 'tx':
            break
          default:
            return lrcInfo
        }
      } else if (lrcInfo.rlyric == null) {
        // 以下源支持 rlyric 重新获取
        if (!['wy', 'kg', 'tx'].includes(musicInfo.source)) return lrcInfo
      } else return lrcInfo
    }
    if (musicInfo.source == 'local') return lrcInfo
  }
  return null
}

export const getOnlineOtherSourceMusicUrlByLocal = async(musicInfo: LX.Music.MusicInfoLocal, isRefresh: boolean): Promise<{
  url: string
  quality: LX.Quality
  isFromCache: boolean
}> => {
  if (!await window.lx.apiInitPromise[0]) throw new Error('source init failed')

  const quality = '128k'

  const cachedUrl = await getStoreMusicUrl(musicInfo, quality)
  if (cachedUrl && !isRefresh) return { url: cachedUrl, quality, isFromCache: true }

  let reqPromise
  try {
    reqPromise = awaitRequest(apis('local').getMusicUrl(toOldMusicInfo(musicInfo), null))
  } catch (err: any) {
    reqPromise = Promise.reject(err)
  }

  return reqPromise.then(({ url }: { url: string }) => {
    return { url, quality, isFromCache: false }
  })
}

export const getOnlineOtherSourceLyricByLocal = async(musicInfo: LX.Music.MusicInfoLocal, isRefresh: boolean): Promise<{
  lyricInfo: LX.Music.LyricInfo
  isFromCache: boolean
}> => {
  if (!await window.lx.apiInitPromise[0]) throw new Error('source init failed')

  const lyricInfo = await getCachedLyricInfo(musicInfo)
  if (lyricInfo && !isRefresh) return { lyricInfo, isFromCache: true }

  let reqPromise
  try {
    reqPromise = awaitRequest(apis('local').getLyric(toOldMusicInfo(musicInfo)))
  } catch (err: any) {
    reqPromise = Promise.reject(err)
  }

  return reqPromise.then((lyricInfo: LX.Music.LyricInfo) => {
    return { lyricInfo, isFromCache: false }
  })
}

export const getOnlineOtherSourcePicByLocal = async(musicInfo: LX.Music.MusicInfoLocal): Promise<{
  url: string
}> => {
  if (!await window.lx.apiInitPromise[0]) throw new Error('source init failed')

  let reqPromise
  try {
    reqPromise = awaitRequest(apis('local').getPic(toOldMusicInfo(musicInfo)))
  } catch (err: any) {
    reqPromise = Promise.reject(err)
  }

  return reqPromise.then((url: string) => {
    return { url }
  })
}

export const TRY_QUALITYS_LIST = ['master', 'atmos_plus', 'atmos', 'hires', 'flac24bit', 'flac', '320k'] as const
type TryQualityType = typeof TRY_QUALITYS_LIST[number]

// 精确下载遇到降档响应时只能继续尝试同档，不能沿用播放的逐级降档策略。
const checkExactQuality = (exact: boolean, requested: LX.Quality, actual: LX.Quality) => {
  if (!exact || requested === actual) return
  throw Object.assign(new Error(window.i18n.t('download__quality_mismatch', { requested, actual })), { code: 'DOWNLOAD_QUALITY_MISMATCH' })
}

// 当前激活自定义源失败后，继续尝试其他已加载、声明支持该平台的自定义源
// （例如 QQ 平台默认用了普通源，但用户另外导入了支持 tx 的 QQ流式解密源）。
const requestOtherCustomSourceMusicUrl = async(musicInfo: LX.Music.MusicInfoOnline, quality: LX.Quality, exactQuality: boolean) => {
  const activeId = activeApi(appSetting, musicInfo.source)
  const seen = new Set<string>()
  let mismatch: Error | undefined
  const candidates = [...providerStatus.values(), ...loadBalanceProviderStatus.values()]
  for (const status of candidates) {
    if (!status.status || !status.apiInfo || seen.has(status.apiInfo.id)) continue
    seen.add(status.apiInfo.id)
    if (status.apiInfo.id === activeId) continue
    const sourceInfo = status.apiInfo.sources?.[musicInfo.source as LX.Source]
    if (!sourceInfo || sourceInfo.type !== 'music' || !sourceInfo.actions?.includes('musicUrl') || !Array.isArray(sourceInfo.qualitys)) continue
    const { apis } = createUserApiSourceApis(status.apiInfo, sendUserApiRequest, status.apiInfo.id)
    const getMusicUrl = apis[musicInfo.source]?.getMusicUrl
    if (typeof getMusicUrl !== 'function') continue
    const declared = exactQuality ? sourceInfo.qualitys.filter(type => type === quality) : getDeclaredTryQualityList(quality, sourceInfo.qualitys)
    for (const tier of declared) {
      throwIfRequestCancelled()
      try {
        const result = await awaitRequest(getMusicUrl(toOldMusicInfo(musicInfo), tier as LX.Quality))
        if (!result?.url) continue
        checkExactQuality(exactQuality, quality, result.type)
        return result as { url: string, type: LX.Quality }
      } catch (err: any) {
        throwIfRequestCancelled()
        if (err?.code === 'DOWNLOAD_QUALITY_MISMATCH') mismatch = err
        console.log('[custom source fallback] failed:', status.apiInfo.name, tier, err)
      }
    }
  }
  throw mismatch ?? new Error('all fallback custom sources failed')
}

export const getTryQualityList = (highQuality: LX.Quality, musicInfo: LX.Music.MusicInfoOnline): LX.Quality[] => {
  if (isMusicFreeSource(musicInfo.source)) {
    const index = MUSIC_FREE_QUALITIES.indexOf(highQuality as typeof MUSIC_FREE_QUALITIES[number])
    return MUSIC_FREE_QUALITIES.slice(index < 0 ? 0 : index)
  }
  const list = qualityList.value[musicInfo.source]
  // 自定义源声明了档位时，声明本身就是能力清单；不再用歌曲 meta._qualitys 过滤。
  if (list) return getDeclaredTryQualityList(highQuality, list) as LX.Quality[]
  const tryList: LX.Quality[] = TRY_QUALITYS_LIST.includes(highQuality as TryQualityType)
    ? TRY_QUALITYS_LIST
      .slice(TRY_QUALITYS_LIST.indexOf(highQuality as TryQualityType))
      .filter(q => !!musicInfo.meta._qualitys[q])
    : []
  if (!tryList.includes('128k')) tryList.push('128k')
  return tryList
}

export const getPlayQuality = (highQuality: LX.Quality, musicInfo: LX.Music.MusicInfoOnline): LX.Quality => {
  return getTryQualityList(highQuality, musicInfo)[0] ?? '128k'
}

// 记录每首歌曲最近一次成功取得 URL 的音质，用于解码失败后的降级重试
const lastTryQualityMap = new Map<string, LX.Quality>()
export const setLastTryQuality = (id: string, quality: LX.Quality) => {
  if (lastTryQualityMap.size > 200) lastTryQualityMap.clear()
  lastTryQualityMap.set(id, quality)
}
export const getLastTryQuality = (id: string): LX.Quality | null => lastTryQualityMap.get(id) ?? null

/**
 * 获取比 lastQuality 低一级的可尝试音质，没有可降级的音质时返回 null
 */
export const getNextTryQuality = (highQuality: LX.Quality, musicInfo: LX.Music.MusicInfoOnline, lastQuality: LX.Quality | null): LX.Quality | null => {
  const tryList = getTryQualityList(highQuality, musicInfo)
  if (!tryList.length) return null
  if (!lastQuality) return tryList[0]
  const index = tryList.indexOf(lastQuality)
  return index == -1 ? tryList[0] : (tryList[index + 1] ?? null)
}

const EXTRA_QUALITY_TIERS = ['master', 'atmos_plus', 'atmos', 'hires'] as const

const pendingMusicUrls = new Map()
const requestOnlineMusicUrl = async(musicInfo: LX.Music.MusicInfoOnline, quality: LX.Quality, isRefresh: boolean) => {
  const media = musicInfo.source === 'tx' ? [musicInfo.meta.strMediaMid, musicInfo.meta.id, musicInfo.meta.songType] : null
  const key = JSON.stringify([apiSource.value, musicInfo.source, musicInfo.id, media, quality, isRefresh])
  return shareRequest(pendingMusicUrls, key, async() => {
    const result = await awaitRequest(musicSdk[musicInfo.source].getMusicUrl(toOldMusicInfo(musicInfo), quality))
    rememberReportedQualitySize(musicInfo, quality, result)
    return result
  })
}

// Relay URLs and MusicFree signed URLs are session-bound. Resolve them again
// instead of persisting a dead loopback URL across application restarts.
const getCachedOnlineUrl = async(musicInfo: LX.Music.MusicInfoOnline, quality: LX.Quality) => {
  if (isMusicFreeSource(musicInfo.source)) return null
  const url = await getStoreMusicUrl(musicInfo, quality)
  return url && !isEphemeralMusicUrl(url) ? url : null
}

export const getMaxQuality = (musicInfo: LX.Music.MusicInfoOnline, sourceQualityList: readonly string[]): LX.Quality => {
  // 详情接口补全后，_qualitys 会带上这首歌真实存在的 master/atmos 档位
  for (const q of EXTRA_QUALITY_TIERS) {
    if (musicInfo.meta._qualitys[q] && sourceQualityList.includes(q)) return q as LX.Quality
  }
  if (musicInfo.meta._qualitys.flac24bit) return 'flac24bit'
  if (musicInfo.meta._qualitys.flac) return 'flac'
  if (musicInfo.meta._qualitys.ape) return 'ape'
  if (musicInfo.meta._qualitys.wav) return 'wav'
  if (musicInfo.meta._qualitys['320k']) return '320k'
  if (musicInfo.meta._qualitys['192k']) return '192k'
  return '128k'
}

export const getOnlineOtherSourceMusicUrl = async({ musicInfos, quality, onToggleSource, isRefresh, retryedSource = [], origin, exactQuality = false }: {
  musicInfos: LX.Music.MusicInfoOnline[]
  quality?: LX.Quality
  exactQuality?: boolean
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  isRefresh: boolean
  retryedSource?: LX.OnlineSource[]
  origin?: LX.Music.MusicInfo
}): Promise<{
  url: string
  musicInfo: LX.Music.MusicInfoOnline
  quality: LX.Quality
  isFromCache: boolean
}> => {
  let musicInfo: LX.Music.MusicInfoOnline | null = null
  let lastErr: any = null
  // eslint-disable-next-line no-cond-assign
  while (musicInfo = (musicInfos.shift()!)) {
    if (retryedSource.includes(musicInfo.source)) continue
    retryedSource.push(musicInfo.source)
    if (!assertApiSupport(musicInfo.source)) continue

    console.log('try toggle to: ', musicInfo.source, musicInfo.name, musicInfo.singer, musicInfo.interval)
    onToggleSource(musicInfo)

    // 该源的候选音质从高到低逐个尝试，全部失败再换下一个源
    const tryQualitys = exactQuality && quality ? [quality] : getTryQualityList(quality ?? appSetting['player.playQuality'], musicInfo)
    for (const itemQuality of tryQualitys) {
      throwIfRequestCancelled()
      const cachedUrl = isRefresh ? null : await getCachedOnlineUrl(musicInfo, itemQuality)
      if (cachedUrl) return { url: cachedUrl, musicInfo, quality: itemQuality, isFromCache: true }

      let reqPromise
      try {
        reqPromise = requestOnlineMusicUrl(musicInfo, itemQuality, isRefresh)
      } catch (err: any) {
        reqPromise = Promise.reject(err)
      }
      try {
        const { url, type } = await reqPromise as { url: string, type: LX.Quality }
        checkExactQuality(exactQuality, itemQuality, type)
        return { musicInfo, url, quality: type, isFromCache: false }
      } catch (err: any) {
        throwIfRequestCancelled()
        lastErr = err
        console.log(err)
        if (err.message == requestMsg.tooManyRequests) throw err
      }
    }
  }
  throwIfRequestCancelled()
  if (origin) {
    const next = await getOtherSource(origin, isRefresh, retryedSource)
    if (next.length) return getOnlineOtherSourceMusicUrl({ musicInfos: next, quality, onToggleSource, isRefresh, retryedSource, origin, exactQuality })
  }
  throw lastErr ?? new Error(window.i18n.t('toggle_source_failed'))
}

/**
 * 获取在线音乐URL
 */
export const handleGetOnlineMusicUrl = async({ musicInfo, quality, onToggleSource, isRefresh, allowToggleSource, exactQuality = false }: {
  musicInfo: LX.Music.MusicInfoOnline
  quality?: LX.Quality
  exactQuality?: boolean
  isRefresh: boolean
  allowToggleSource: boolean
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
}): Promise<{
  url: string
  musicInfo: LX.Music.MusicInfoOnline
  quality: LX.Quality
  isFromCache: boolean
}> => {
  if (!isMusicFreeSource(musicInfo.source) && !await window.lx.apiInitPromise[0]) throw new Error('source init failed')

  // 从目标音质开始逐级降级尝试，全部失败后才进入换源流程
  const tryQualitys = exactQuality && quality ? [quality] : getTryQualityList(quality ?? appSetting['player.playQuality'], musicInfo)
  let lastErr: any = new Error('get music url failed')
  for (const targetQuality of tryQualitys) {
    throwIfRequestCancelled()
    const cachedUrl = isRefresh ? null : await getCachedOnlineUrl(musicInfo, targetQuality)
    if (cachedUrl) return { url: cachedUrl, musicInfo, quality: targetQuality, isFromCache: true }

    let reqPromise
    try {
      reqPromise = requestOnlineMusicUrl(musicInfo, targetQuality, isRefresh)
    } catch (err: any) {
      reqPromise = Promise.reject(err)
    }
    try {
      const { url, type } = await reqPromise as { url: string, type: LX.Quality }
      checkExactQuality(exactQuality, targetQuality, type)
      return { musicInfo, url, quality: type, isFromCache: false }
    } catch (err: any) {
      throwIfRequestCancelled()
      lastErr = err
      console.log(err)
      if (err.message == requestMsg.tooManyRequests) throw err
    }
  }

  // 当前平台激活的自定义源全部失败后，先尝试其他已加载且声明支持该平台的自定义源
  // （例如 QQ 上配置了普通源，但同时导入了支持 tx 的 QQ流式解密源），再退到其他平台。
  if (!isMusicFreeSource(musicInfo.source)) {
    try {
      const fallback = await requestOtherCustomSourceMusicUrl(musicInfo, quality ?? appSetting['player.playQuality'], exactQuality)
      return { musicInfo, url: fallback.url, quality: fallback.type ?? quality ?? appSetting['player.playQuality'], isFromCache: false }
    } catch (err) {
      throwIfRequestCancelled()
      if (err instanceof Error && err.message !== 'all fallback custom sources failed') lastErr = err
    }
  }

  if (!allowToggleSource) throw lastErr
  onToggleSource()
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  return getOtherSource(musicInfo, isRefresh).then(otherSource => {
    console.log('find otherSource', otherSource)
    if (otherSource.length) {
      return getOnlineOtherSourceMusicUrl({
        origin: musicInfo,
        musicInfos: [...otherSource],
        onToggleSource,
        quality,
        exactQuality,
        isRefresh,
        retryedSource: [musicInfo.source],
      })
    }
    throw lastErr
  })
}


const getSharedOnlinePicUrl = async(musicInfo: LX.Music.MusicInfoOnline, isRefresh: boolean): Promise<string> => {
  if (isRefresh) return musicSdk[musicInfo.source].getPic(toOldMusicInfo(musicInfo))
  const url: string = await getMusicCoverUrl(musicInfo)
  if (!url) throw new Error('No artwork URL')
  return url
}

export const getOnlineOtherSourcePicUrl = async({ musicInfos, onToggleSource, isRefresh, retryedSource = [], origin }: {
  musicInfos: LX.Music.MusicInfoOnline[]
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  isRefresh: boolean
  retryedSource?: LX.OnlineSource[]
  origin?: LX.Music.MusicInfo
}): Promise<{
  url: string
  musicInfo: LX.Music.MusicInfoOnline
  isFromCache: boolean
}> => {
  let musicInfo: LX.Music.MusicInfoOnline | null = null
  // eslint-disable-next-line no-cond-assign
  while (musicInfo = (musicInfos.shift()!)) {
    if (retryedSource.includes(musicInfo.source)) continue
    retryedSource.push(musicInfo.source)
    // if (!assertApiSupport(musicInfo.source)) continue
    console.log('try toggle to: ', musicInfo.source, musicInfo.name, musicInfo.singer, musicInfo.interval)
    onToggleSource(musicInfo)
    break
  }
  if (!musicInfo) {
    throwIfRequestCancelled()
    const next = origin ? await getOtherSource(origin, isRefresh, retryedSource) : []
    if (next.length) return getOnlineOtherSourcePicUrl({ musicInfos: next, onToggleSource, isRefresh, retryedSource, origin })
    throw new Error(window.i18n.t('toggle_source_failed'))
  }

  const direct = !isRefresh && directCover(musicInfo)
  if (direct) return { musicInfo, url: direct, isFromCache: true }

  let reqPromise
  try {
    reqPromise = getSharedOnlinePicUrl(musicInfo, isRefresh)
  } catch (err: any) {
    reqPromise = Promise.reject(err)
  }
  // retryedSource.includes(musicInfo.source)
  return reqPromise.then((url: string) => {
    return { musicInfo, url, isFromCache: false }
    // eslint-disable-next-line @typescript-eslint/promise-function-async
  }).catch((err: any) => {
    console.log(err)
    return getOnlineOtherSourcePicUrl({ musicInfos, onToggleSource, isRefresh, retryedSource, origin })
  })
}

/**
 * 获取在线歌曲封面
 */
export const handleGetOnlinePicUrl = async({ musicInfo, isRefresh, onToggleSource, allowToggleSource }: {
  musicInfo: LX.Music.MusicInfoOnline
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  isRefresh: boolean
  allowToggleSource: boolean
}): Promise<{
  url: string
  musicInfo: LX.Music.MusicInfoOnline
  isFromCache: boolean
}> => {
  // console.log(musicInfo.source)
  let reqPromise
  try {
    reqPromise = getSharedOnlinePicUrl(musicInfo, isRefresh)
  } catch (err) {
    reqPromise = Promise.reject(err)
  }
  return reqPromise.then((url: string) => {
    return { musicInfo, url, isFromCache: false }
  }).catch(async(err: any) => {
    console.log(err)
    if (!allowToggleSource) throw err
    onToggleSource()
    // eslint-disable-next-line @typescript-eslint/promise-function-async
    return getOtherSource(musicInfo, isRefresh).then(otherSource => {
      console.log('find otherSource', otherSource)
      if (otherSource.length) {
        return getOnlineOtherSourcePicUrl({
          origin: musicInfo,
          musicInfos: [...otherSource],
          onToggleSource,
          isRefresh,
          retryedSource: [musicInfo.source],
        })
      }
      throw err
    })
  })
}


export const getOnlineOtherSourceLyricInfo = async({ musicInfos, onToggleSource, isRefresh, retryedSource = [], origin }: {
  musicInfos: LX.Music.MusicInfoOnline[]
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  isRefresh: boolean
  retryedSource?: LX.OnlineSource[]
  origin?: LX.Music.MusicInfo
}): Promise<{
  lyricInfo: LX.Music.LyricInfo | LX.Player.LyricInfo
  musicInfo: LX.Music.MusicInfoOnline
  isFromCache: boolean
}> => {
  let musicInfo: LX.Music.MusicInfoOnline | null = null
  // eslint-disable-next-line no-cond-assign
  while (musicInfo = (musicInfos.shift()!)) {
    if (retryedSource.includes(musicInfo.source)) continue
    retryedSource.push(musicInfo.source)
    // if (!assertApiSupport(musicInfo.source)) continue
    console.log('try toggle to: ', musicInfo.source, musicInfo.name, musicInfo.singer, musicInfo.interval)
    onToggleSource(musicInfo)
    break
  }
  if (!musicInfo) {
    throwIfRequestCancelled()
    const next = origin ? await getOtherSource(origin, isRefresh, retryedSource) : []
    if (next.length) return getOnlineOtherSourceLyricInfo({ musicInfos: next, onToggleSource, isRefresh, retryedSource, origin })
    throw new Error(window.i18n.t('toggle_source_failed'))
  }

  if (!isRefresh) {
    const lyricInfo = await getCachedLyricInfo(musicInfo)
    if (lyricInfo) return { musicInfo, lyricInfo, isFromCache: true }
  }

  let reqPromise
  try {
    // TODO: remove any type
    reqPromise = awaitRequest(musicSdk[musicInfo.source].getLyric(toOldMusicInfo(musicInfo)))
  } catch (err: any) {
    reqPromise = Promise.reject(err)
  }
  // retryedSource.includes(musicInfo.source)
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  return reqPromise.then((lyricInfo: LX.Music.LyricInfo) => {
    return existTimeExp.test(lyricInfo.lyric) ? {
      lyricInfo,
      musicInfo,
      isFromCache: false,
    } : Promise.reject(new Error('failed'))
    // eslint-disable-next-line @typescript-eslint/promise-function-async
  }).catch((err: any) => {
    console.log(err)
    return getOnlineOtherSourceLyricInfo({ musicInfos, onToggleSource, isRefresh, retryedSource, origin })
  })
}

/**
 * 获取在线歌词信息
 */
export const handleGetOnlineLyricInfo = async({ musicInfo, onToggleSource, isRefresh, allowToggleSource }: {
  musicInfo: LX.Music.MusicInfoOnline
  onToggleSource: (musicInfo?: LX.Music.MusicInfoOnline) => void
  isRefresh: boolean
  allowToggleSource: boolean
}): Promise<{
  musicInfo: LX.Music.MusicInfoOnline
  lyricInfo: LX.Music.LyricInfo | LX.Player.LyricInfo
  isFromCache: boolean
}> => {
  // console.log(musicInfo.source)
  let reqPromise
  try {
    // TODO: remove any type
    reqPromise = awaitRequest(musicSdk[musicInfo.source].getLyric(toOldMusicInfo(musicInfo)))
  } catch (err) {
    reqPromise = Promise.reject(err)
  }
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  return reqPromise.then((lyricInfo: LX.Music.LyricInfo) => {
    return existTimeExp.test(lyricInfo.lyric) ? {
      musicInfo,
      lyricInfo,
      isFromCache: false,
    } : Promise.reject(new Error('failed'))
  }).catch(async(err: any) => {
    console.log(err)
    if (!allowToggleSource) throw err

    onToggleSource()
    // eslint-disable-next-line @typescript-eslint/promise-function-async
    return getOtherSource(musicInfo, isRefresh).then(otherSource => {
      console.log('find otherSource', otherSource)
      if (otherSource.length) {
        return getOnlineOtherSourceLyricInfo({
          origin: musicInfo,
          musicInfos: [...otherSource],
          onToggleSource,
          isRefresh,
          retryedSource: [musicInfo.source],
        })
      }
      throw err
    })
  })
}
