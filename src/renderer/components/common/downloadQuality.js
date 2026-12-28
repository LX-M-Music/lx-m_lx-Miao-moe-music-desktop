import { getCachedKwQuality, normalizeKwQualitySize, normalizeKwQualityType, normalizeKwTrackId } from '../../utils/musicSdk/kw/qualityMap.js'

const QUALITY_ORDER = ['128k', '192k', '320k', 'ape', 'wav', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master']
// A source's capabilities are not a guarantee that a particular track offers every tier.
export const getUnconfirmedQualities = (declared, options) => {
  const visible = new Set(options.map(item => item.type))
  return QUALITY_ORDER.filter(type => declared.includes(type) && !visible.has(type))
}
const EXTRA_QUALITYS = new Set(['hires', 'atmos', 'atmos_plus', 'master'])
const CATALOG_SOURCES = new Set(['kw', 'tx', 'kg', 'wy', 'mg'])
const validSize = value => Number.parseFloat(value) > 0 ? value : null
// 仅复用已发生的同曲同档请求返回的字节数，避免打开弹窗时逐档向自定义源请求音频。
const reportedSizes = new Map()
const sizeKey = (song, type) => JSON.stringify([song.source, song.id, song.meta?.strMediaMid, type])
export const rememberReportedQualitySize = (song, type, response) => {
  const bytes = response?.sizeBytes
  if (!song.id || !Number.isSafeInteger(bytes) || bytes <= 0 || response.type !== type) return
  const key = sizeKey(song, type)
  reportedSizes.delete(key)
  reportedSizes.set(key, normalizeKwQualitySize(bytes))
  if (reportedSizes.size > 300) reportedSizes.delete(reportedSizes.keys().next().value)
}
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

const kwId = item => normalizeKwTrackId(item.meta?.songId) || normalizeKwTrackId(item.id)

// 手机端旧歌单可能只有 effect/effect_plus、flac32bit 或单独的索引。弹窗、
// 批量预览和传给下载器的两种结构必须指向同一档位，不能只改按钮文字。
export const normalizeKwMusicInfo = musicInfo => {
  if (musicInfo?.source !== 'kw' || !musicInfo.meta) return musicInfo
  const { meta } = musicInfo
  const details = new Map()
  const add = (key, value) => {
    const type = normalizeKwQualityType(key)
    if (!type || !value || typeof value !== 'object') return
    const previous = details.get(type)
    const size = normalizeKwQualitySize(value.size) || previous?.size || null
    const detail = { ...previous, ...value, size }
    delete detail.type
    details.set(type, detail)
  }
  if (Array.isArray(meta.qualitys)) for (const row of meta.qualitys) add(row?.type, row)
  for (const [key, value] of Object.entries(meta._qualitys ?? {})) add(key, value)
  const songId = kwId(musicInfo)
  for (const [key, value] of Object.entries(getCachedKwQuality(songId) ?? {})) add(key, value)
  const qualitys = QUALITY_ORDER.filter(type => details.has(type)).map(type => ({ ...details.get(type), type }))
  return { ...musicInfo, meta: { ...meta, songId: songId || meta.songId, qualitys, _qualitys: Object.fromEntries(details) } }
}

export const shouldRefreshDownloadQuality = musicInfo => {
  if (!musicInfo?.meta || !musicInfo.id || !CATALOG_SOURCES.has(musicInfo.source)) return false
  // QQ 的媒体 MID 和旧列表的 _full 都可能过期，不能用现有档位数量跳过核对。
  if (musicInfo.source !== 'kw') return true
  // 最近的搜索/榜单已有带大小的高级档位时直接使用，不要求每首歌都有七档。
  const cached = getCachedKwQuality(kwId(musicInfo))
  return !cached || !Object.keys(cached).some(type => EXTRA_QUALITYS.has(type)) || getDownloadQualityOptions(musicInfo, []).some(item => !item.size)
}

export const mergeMatchedSearchQuality = (musicInfo, searchList) => {
  const match = searchList.find(item => item?.source === musicInfo.source && (musicInfo.source === 'kw'
    ? kwId(item) && kwId(item) === kwId(musicInfo)
    : item.id === musicInfo.id && (item.source !== 'tx' || !item.meta?.songId || `tx_${item.meta.songId}` === musicInfo.id)))
  if (!match?.meta || (!Array.isArray(match.meta.qualitys) && !match.meta._qualitys)) return musicInfo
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
  const meta = { ...musicInfo.meta, qualitys: [...rows.values()], _qualitys: details }
  if (musicInfo.source === 'tx') {
    for (const key of ['songId', 'strMediaMid', 'id', 'songType', 'albumMid']) {
      if (match.meta[key] != null && match.meta[key] !== '') meta[key] = match.meta[key]
    }
  }
  return { ...musicInfo, meta }
}

export const getDownloadQualityOptions = (musicInfo, sourceQualityList) => {
  musicInfo = normalizeKwMusicInfo(musicInfo)
  const declared = Array.isArray(sourceQualityList) ? sourceQualityList : []
  const supported = new Set(declared)
  const rawQualitys = Array.isArray(musicInfo?.meta?.qualitys) ? musicInfo.meta.qualitys : []
  const rows = recoverOldWyArtistQualitys(musicInfo, rawQualitys)
  const details = musicInfo?.meta?._qualitys || {}
  const songQualitys = [...rows]
  // Older lists may store additional tiers only in the index.
  if (rows === rawQualitys) {
    for (const [type, detail] of Object.entries(details)) {
      if (detail) songQualitys.push({ type, size: detail.size })
    }
  }
  const options = new Map()
  for (const quality of songQualitys) {
    if (!QUALITY_ORDER.includes(quality.type)) continue
    let type = quality.type
    if (supported.size && !supported.has(type)) {
      if (type === 'flac24bit' && supported.has('hires')) type = 'hires'
      else if (type === 'hires' && supported.has('flac24bit')) type = 'flac24bit'
      else continue
    }
    const size = validSize(quality.size) || validSize(details[quality.type]?.size) || reportedSizes.get(sizeKey(musicInfo, type)) || null
    const item = { ...quality, type, size }
    const previous = options.get(type)
    if (!previous || (!previous.size && item.size)) options.set(type, item)
  }

  // Platform adapters commonly publish the same file under both names.
  const hires = options.get('hires')
  const legacy = options.get('flac24bit')
  if (hires && legacy && (!legacy.size || !hires.size || formatQualitySize(legacy.size) === formatQualitySize(hires.size))) {
    hires.size ||= legacy.size
    options.delete('flac24bit')
  }
  return [...options.values()].sort((a, b) => QUALITY_ORDER.indexOf(a.type) - QUALITY_ORDER.indexOf(b.type))
}

export const formatQualitySize = size => String(size).trim().toUpperCase().replace(/\s*([KMGT]?B)$/, ' $1')

export const qualityLabel = (type, source) => {
  if (source === 'kw') type = normalizeKwQualityType(type) ?? type
  switch (type) {
    case 'flac24bit': return 'FLAC 24Bit'
    case 'hires': return 'Hi-Res'
    case 'atmos': return 'Atmos'
    case 'atmos_plus': return source === 'kw' ? 'Atmos+' : 'Atmos 2.0'
    case 'master': return 'Master'
    default: return type?.toUpperCase() ?? ''
  }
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
