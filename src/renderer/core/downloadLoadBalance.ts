import { isMusicFreeSource } from '@common/musicFree'
import { getLoadBalanceSourceIds, isDownloadLoadBalanceEnabled, orderLoadBalancePoolByQuality } from '@common/downloadLoadBalance'
import { loadBalanceProviderStatus, providerStatus } from '@renderer/core/apiSource'
import { createUserApiSourceApis } from '@renderer/core/userApiApis'
import { QUALITYS } from '@common/constants'
import { appSetting } from '@renderer/store/setting'
import { checkedExtraTiers, userApi } from '@renderer/store'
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

// 与 requestOtherCustomSourceMusicUrl 一致：备用源也能提供同平台的精确档位。
export const getDownloadTiers = (source: LX.Source, active: LX.Quality[] = []) => {
  if (isMusicFreeSource(source)) return active
  const tiers = new Set(active)
  const api = userApi.apis[source]
  if (api) for (const type of checkedExtraTiers.get(api) ?? []) tiers.add(type)
  for (const status of [...providerStatus.values(), ...loadBalanceProviderStatus.values()]) {
    const info = status.status && status.apiInfo?.sources?.[source]
    if (!info || info.type !== 'music' || !info.actions?.includes('musicUrl')) continue
    for (const type of info.qualitys ?? []) tiers.add(type)
  }
  return [...tiers]
}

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

export interface DownloadLoadBalanceResult {
  url: string
  quality: LX.Quality
}

const qualityRank = (quality: string) => {
  const index = QUALITYS.indexOf(quality as typeof QUALITYS[number])
  return index < 0 ? QUALITYS.length - 1 : index
}

/**
 * Resolve a download URL by round-robin across custom sources that declare the
 * requested quality first. Sources only able to degrade are visited after every
 * full-quality peer failed. Returns the URL plus the quality actually delivered.
 */
export const getDownloadLoadBalanceResult = async({ musicInfo, quality, exactQuality = false }: {
  musicInfo: LX.Music.MusicInfoOnline
  quality: LX.Quality
  exactQuality?: boolean
}): Promise<DownloadLoadBalanceResult | null> => {
  const pool = getDownloadLoadBalancePool(musicInfo.source)
  if (!pool.length) return null
  const start = cursors.get(musicInfo.source) ?? 0
  const oldMusicInfo = toOldMusicInfo(musicInfo) as LX.Music.MusicInfo
  const ordered = orderLoadBalancePoolByQuality(pool, quality, start)

  const tryRequest = async(item: DownloadLoadBalanceSource, type: LX.Quality): Promise<DownloadLoadBalanceResult | null> => {
    try {
      const result = await withRequestDeadline(PER_SOURCE_TIMEOUT, async() => {
        const request = item.getMusicUrl(oldMusicInfo, type)
        return await awaitRequest(request)
      })
      const url = typeof result === 'string' ? result : result?.url
      if (typeof url !== 'string' || !url) return null
      const reported = typeof result?.type === 'string' && QUALITYS.includes(result.type) ? result.type as LX.Quality : type
      return { url, quality: reported }
    } catch (error) {
      throwIfRequestCancelled()
      console.log('[download load balance] source failed:', item.name, error instanceof Error ? error.message : error)
      return null
    }
  }

  const finish = (result: DownloadLoadBalanceResult, index: number): DownloadLoadBalanceResult => {
    cursors.set(musicInfo.source, (index + 1) % pool.length)
    return result
  }

  // Phase 1: sources declaring the exact requested tier, in round-robin order.
  // If a script reports a lower actual type (e.g. 128k instead of flac), keep it
  // as a last-resort fallback but continue checking peers that support FLAC.
  let degradedFallback: { result: DownloadLoadBalanceResult, index: number } | null = null
  for (const { item, index, isExact } of ordered) {
    if (!isExact) break
    const resolved = await tryRequest(item, quality)
    if (resolved && resolved.quality === quality) return finish(resolved, index)
    if (resolved && !degradedFallback) degradedFallback = { result: resolved, index }
  }
  if (exactQuality) return null

  // Phase 2: explicit lower declared tiers across pool sources, highest tier first.
  // Every source at tier X is preferred over dropping down to tier X+1.
  for (let rank = qualityRank(quality) + 1; rank < QUALITYS.length; rank++) {
    const tier = QUALITYS[rank]
    for (const { item, index } of ordered) {
      if (!item.qualitys.includes(tier)) continue
      const resolved = await tryRequest(item, tier)
      if (resolved && resolved.quality === tier) return finish(resolved, index)
    }
  }

  // Phase 3: last-resort degraded responses from Phase 1 or an explicit 128k pool pass.
  for (const { item, index } of ordered) {
    const resolved = await tryRequest(item, '128k')
    if (resolved) return finish(resolved, index)
  }
  if (degradedFallback) return finish(degradedFallback.result, degradedFallback.index)
  return null
}

export const getDownloadLoadBalanceUrl = async({ musicInfo, quality }: {
  musicInfo: LX.Music.MusicInfoOnline
  quality: LX.Quality
}): Promise<string | null> => {
  const result = await getDownloadLoadBalanceResult({ musicInfo, quality })
  return result?.url ?? null
}
