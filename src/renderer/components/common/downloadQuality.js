const QUALITY_ORDER = ['128k', '192k', '320k', 'ape', 'wav', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master']
// A source's capabilities are not a guarantee that a particular track offers every tier.
export const getUnconfirmedQualities = (declared, options) => {
  const visible = new Set(options.map(item => item.type))
  return QUALITY_ORDER.filter(type => declared.includes(type) && !visible.has(type))
}
const EXTRA_QUALITYS = new Set(['hires', 'atmos', 'atmos_plus', 'master'])
export const isExtraDownloadQuality = type => EXTRA_QUALITYS.has(type)
const validSize = value => Number.parseFloat(value) > 0 ? value : null
const OLD_WY_QUALITY_ORDER = ['128k', '320k', 'flac', 'flac24bit']
const QUALITY_DOWNGRADE_ORDER = [...QUALITY_ORDER].reverse()
// 与 core/music/utils.ts 的 TRY_QUALITYS_LIST 保持同一顺序：从用户选择档位开始逐级降级。
const TRY_QUALITYS_ORDER = ['master', 'atmos_plus', 'atmos', 'hires', 'flac24bit', 'flac', '320k']

// Older artist lists contain each chargeInfoList rate followed by every higher rate
// because the singer parser's switch fell through. Recover the original rates only
// when the saved sequence matches that exact pattern.
const recoverOldWyArtistQualitys = (musicInfo, qualitys) => {
  if (musicInfo.source != 'wy' || qualitys.length == new Set(qualitys.map(q => q.type)).size) return qualitys
  const recovered = []
  for (let index = 0; index < qualitys.length;) {
    const firstType = qualitys[index]?.type
    const start = OLD_WY_QUALITY_ORDER.indexOf(firstType)
    if (start < 0) return qualitys
    const suffix = OLD_WY_QUALITY_ORDER.slice(start)
    if (!suffix.every((type, offset) => qualitys[index + offset]?.type == type)) return qualitys
    recovered.push(qualitys[index])
    index += suffix.length
  }
  return recovered
}

export const shouldRefreshDownloadQuality = (musicInfo, sourceQualityList, listId) => Boolean(
  musicInfo?.source !== 'local' && musicInfo?.name && musicInfo?.id &&
  (!listId || getDownloadQualityOptions(musicInfo, sourceQualityList).some(item => !item.size)),
)

export const mergeMatchedSearchQuality = (musicInfo, searchList) => {
  const match = searchList.find(item => item?.source === musicInfo.source && item.id === musicInfo.id)
  if (!Array.isArray(match?.meta?.qualitys) || !match.meta._qualitys) return musicInfo
  const details = { ...musicInfo.meta._qualitys }
  const rows = new Map()
  for (const meta of [musicInfo.meta, match.meta]) {
    for (const [type, detail] of Object.entries(meta._qualitys || {})) {
      details[type] = { ...details[type], ...detail, size: validSize(detail?.size) || validSize(details[type]?.size) }
    }
    for (const row of recoverOldWyArtistQualitys(musicInfo, meta.qualitys || [])) {
      const { type } = row
      const size = validSize(row.size) || details[type]?.size || rows.get(type)?.size || null
      details[type] = { ...details[type], size }
      rows.set(type, { ...rows.get(type), ...row, size })
    }
  }
  return {
    ...musicInfo,
    meta: { ...musicInfo.meta, qualitys: [...rows.values()], _qualitys: details },
  }
}

export const getDownloadQualityOptions = (musicInfo, sourceQualityList) => {
  const declared = Array.isArray(sourceQualityList) ? sourceQualityList : []
  const supported = new Set(declared)
  const rawQualitys = Array.isArray(musicInfo?.meta?.qualitys) ? musicInfo.meta.qualitys : []
  const songQualitys = rawQualitys.length
    ? recoverOldWyArtistQualitys(musicInfo, rawQualitys)
    : Object.entries(musicInfo?.meta?._qualitys || {}).map(([type, detail]) => ({ type, size: detail?.size ?? null }))
  const options = new Map()
  for (const quality of songQualitys) {
    if (!supported.has(quality.type) || !QUALITY_ORDER.includes(quality.type)) continue
    const item = { ...quality, size: validSize(quality.size) || validSize(musicInfo?.meta?._qualitys?.[quality.type]?.size) }
    const previous = options.get(quality.type)
    if (!previous || (!previous.size && item.size)) options.set(quality.type, item)
  }

  // 自定义源声明的 qualitys 就是能力清单：声明过且在下载档位表内的全部可选，
  // 不再要求歌曲元数据里也出现该档位。元数据只用于补充已有的大小等信息。
  // 如果当前平台没有加载到自定义源声明（例如内置源或音源未就绪），仍用歌曲自身
  // 元数据提供的音质档位，而不是给出空白对话框。
  if (!declared.length) {
    for (const quality of songQualitys) {
      if (!QUALITY_ORDER.includes(quality.type) || options.has(quality.type)) continue
      options.set(quality.type, { ...quality, size: validSize(quality.size) || validSize(musicInfo.meta._qualitys?.[quality.type]?.size) })
    }
  }
  for (const type of supported) {
    if (!QUALITY_ORDER.includes(type) || options.has(type)) continue
    const detail = musicInfo?.meta?._qualitys?.[type]
    options.set(type, { type, size: validSize(detail?.size) })
  }
  return [...options.values()].sort((a, b) => QUALITY_ORDER.indexOf(a.type) - QUALITY_ORDER.indexOf(b.type))
}

/**
 * 自定义源声明了某个档位就按声明档位请求；未声明时按 QUALITYS 顺序向下降级。
 * 返回的始终是源声明过的档位（没有可用声明时才退回 128k）。
 */
export const getDeclaredMusicType = (type, sourceQualityList) => {
  const declared = new Set(Array.isArray(sourceQualityList) ? sourceQualityList : [])
  const available = QUALITY_DOWNGRADE_ORDER.filter(item => declared.has(item))
  if (!available.length) return '128k'
  if (declared.has(type)) return type
  const start = QUALITY_DOWNGRADE_ORDER.indexOf(type)
  if (start >= 0) {
    const next = QUALITY_DOWNGRADE_ORDER.slice(start).find(item => declared.has(item))
    if (next) return next
  }
  // 请求档位比源声明的所有档位都低时，取源声明中最低的可用档位。
  return available[available.length - 1]
}

/**
 * 播放时的尝试列表：声明过的档位全部进入候选（从所选档位开始向下），
 * 不再因为歌曲 meta._qualitys 没标该档位而跳过；最后兜底尝试 128k。
 */
export const getDeclaredTryQualityList = (highQuality, sourceQualityList) => {
  const declared = Array.isArray(sourceQualityList) ? sourceQualityList : []
  const start = TRY_QUALITYS_ORDER.indexOf(highQuality)
  const tryList = start < 0 ? [] : TRY_QUALITYS_ORDER.slice(start).filter(type => declared.includes(type))
  if (!tryList.includes('128k')) tryList.push('128k')
  return tryList
}

/**
 * 音质检测样本：优先元数据声称支持该档位的歌曲，但不再把它当门槛。
 * 元数据没有匹配样本时，用搜索结果的前几首补齐。
 */
export const selectQualityCheckSamples = (list, quality, limit = 2) => {
  if (!Array.isArray(list) || limit <= 0) return []
  const has = (info, type) => !!info?._types?.[type] || !!info?.types?.some(item => item?.type === type)
  const matched = []
  const fallback = []
  const rest = []
  for (const info of list) {
    if (!info) continue
    if (has(info, quality)) matched.push(info)
    else if (EXTRA_QUALITYS.has(quality) && (has(info, 'flac24bit') || has(info, 'hires'))) fallback.push(info)
    else rest.push(info)
  }
  return [...matched, ...fallback, ...rest].slice(0, limit)
}

/**
 * 检测结果判定：响应必须带合法 http(s) 链接；如果响应带实际返回的档位，
 * 必须与请求档位一致（源降级返回 flac 不能算 master 支持）。
 */
export const isQualityCheckResponseSupported = (response, quality) => {
  const url = typeof response === 'string' ? response : response?.url
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false
  if (response && typeof response === 'object' && typeof response.type === 'string' && response.type && response.type !== quality) return false
  return true
}
