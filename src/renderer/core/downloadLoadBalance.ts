import { isMusicFreeSource } from '@common/musicFree'
import { getLoadBalanceSourceIds, isDownloadLoadBalanceEnabled } from '@common/downloadLoadBalance'
import { loadBalanceProviderStatus } from '@renderer/core/apiSource'
import { createUserApiSourceApis } from '@renderer/core/userApiApis'
import { getDeclaredMusicType } from '@renderer/components/common/downloadQuality'
import { appSetting } from '@renderer/store/setting'
import { sendUserApiRequest } from '@renderer/utils/ipc'
import { toOldMusicInfo } from '@renderer/utils'
import { awaitRequest, throwIfRequestCancelled, withRequestDeadline } from '@renderer/utils/requestContext'

export interface DownloadLoadBalanceSource {
  apiId: string
  name: string
  qualitys: LX.Quality[]
  getMusicUrl: (songInfo: LX.Music.MusicInfo, type: LX.Quality) => { promise?: Promise<any>, canceleFn?: () => void } | Promise<any>
}

const apisCache = new Map<string, { status: LX.UserApi.UserApiStatus, apis: any }>()
const cursors = new Map<string, number>()
const PER_SOURCE_TIMEOUT = 10000

/**
 * Sources currently eligible for download load balancing on one platform:
 * enabled in settings + loaded runtime reports `musicUrl` for that platform.
 */
export const getDownloadLoadBalancePool = (source: string): DownloadLoadBalanceSource[] => {
  if (!isDownloadLoadBalanceEnabled(appSetting) || isMusicFreeSource(source)) return []
  const pool: DownloadLoadBalanceSource[] = []
  for (const apiId of getLoadBalanceSourceIds(appSetting, source)) {
    const status = loadBalanceProviderStatus.get(apiId)
    if (!status?.status || !status.apiInfo?.sources) continue
    const info = status.apiInfo.sources[source as LX.Source]
    if (!info || !Array.isArray(info.qualitys) || !info.actions?.includes('musicUrl')) continue
    let cached = apisCache.get(apiId)
    if (cached?.status !== status) {
      cached = { status, apis: createUserApiSourceApis(status.apiInfo, sendUserApiRequest, apiId).apis }
      apisCache.set(apiId, cached)
    }
    const getMusicUrl = cached.apis?.[source]?.getMusicUrl
    if (typeof getMusicUrl !== 'function') continue
    pool.push({
      apiId,
      name: status.apiInfo.name,
      qualitys: info.qualitys,
      getMusicUrl,
    })
  }
  return pool
}

export const resetDownloadLoadBalanceRuntime = () => {
  cursors.clear()
  apisCache.clear()
}

/**
 * Resolve a download URL by round-robin across the platform's custom source
 * pool. Each call advances the cursor once; a failed/timed-out source tries
 * the next pool member; the first valid URL wins. Returns null when load
 * balancing is off, no pool is available, or every candidate failed.
 */
export const getDownloadLoadBalanceUrl = async({ musicInfo, quality }: {
  musicInfo: LX.Music.MusicInfoOnline
  quality: LX.Quality
}): Promise<string | null> => {
  const pool = getDownloadLoadBalancePool(musicInfo.source)
  if (!pool.length) return null
  const start = cursors.get(musicInfo.source) ?? 0
  cursors.set(musicInfo.source, (start + 1) % pool.length)
  const oldMusicInfo = toOldMusicInfo(musicInfo) as LX.Music.MusicInfo
  for (let offset = 0; offset < pool.length; offset++) {
    const index = (start + offset) % pool.length
    const item = pool[index]
    const requestType = getDeclaredMusicType(quality, item.qualitys) as LX.Quality
    try {
      const result = await withRequestDeadline(PER_SOURCE_TIMEOUT, async() => {
        const request = item.getMusicUrl(oldMusicInfo, requestType)
        return await awaitRequest(request)
      })
      const url = typeof result === 'string' ? result : result?.url
      if (typeof url === 'string' && url) {
        cursors.set(musicInfo.source, (index + 1) % pool.length)
        return url
      }
    } catch (error) {
      throwIfRequestCancelled()
      console.log('[download load balance] source failed:', item.name, error instanceof Error ? error.message : error)
    }
  }
  return null
}
