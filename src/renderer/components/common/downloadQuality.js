const QUALITY_ORDER = ['128k', '192k', '320k', 'ape', 'wav', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master']
// A source's capabilities are not a guarantee that a particular track offers every tier.
export const getUnconfirmedQualities = (declared, options) => {
  const visible = new Set(options.map(item => item.type))
  return QUALITY_ORDER.filter(type => declared.includes(type) && !visible.has(type))
}
const EXTRA_QUALITYS = new Set(['hires', 'atmos', 'atmos_plus', 'master'])
export const isExtraDownloadQuality = type => EXTRA_QUALITYS.has(type)
const HIGH_QUALITYS = new Set(['flac24bit', ...EXTRA_QUALITYS])
const OLD_WY_QUALITY_ORDER = ['128k', '320k', 'flac', 'flac24bit']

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
  listId && musicInfo?.source !== 'local' && musicInfo?.name && musicInfo?.id &&
  !musicInfo.meta?._qualitys?.flac24bit && sourceQualityList.some(type => HIGH_QUALITYS.has(type)),
)

export const mergeMatchedSearchQuality = (musicInfo, searchList) => {
  const match = searchList.find(item => item?.source === musicInfo.source && item.id === musicInfo.id)
  if (!Array.isArray(match?.meta?.qualitys) || !match.meta._qualitys) return musicInfo
  return {
    ...musicInfo,
    meta: { ...musicInfo.meta, qualitys: match.meta.qualitys, _qualitys: match.meta._qualitys },
  }
}

export const getDownloadQualityOptions = (musicInfo, sourceQualityList) => {
  const rawQualitys = Array.isArray(musicInfo.meta?.qualitys) ? musicInfo.meta.qualitys : []
  const songQualitys = rawQualitys.length
    ? recoverOldWyArtistQualitys(musicInfo, rawQualitys)
    : Object.entries(musicInfo.meta?._qualitys || {}).map(([type, detail]) => ({ type, size: detail?.size ?? null }))
  const supported = new Set(sourceQualityList)
  const options = new Map()
  for (const quality of songQualitys) {
    if (!supported.has(quality.type) || !QUALITY_ORDER.includes(quality.type)) continue
    const item = { ...quality, size: quality.size || musicInfo.meta?._qualitys?.[quality.type]?.size || null }
    const previous = options.get(quality.type)
    if (!previous || (!previous.size && item.size)) options.set(quality.type, item)
  }

  // 部分列表只在按档位索引的字段中返回详细音质，数组仍是精简版。
  for (const type of supported) {
    if (!QUALITY_ORDER.includes(type) || options.has(type)) continue
    const detail = musicInfo.meta?._qualitys?.[type]
    if (detail) options.set(type, { type, size: detail.size || null })
  }
  if (!musicInfo.meta?._full && songQualitys.some(quality => quality.type == 'flac24bit')) {
    // 未补全时沿用旧规则：有 24bit 标记就展示音源声明的高档位。
    for (const type of sourceQualityList) {
      if (!EXTRA_QUALITYS.has(type) || options.has(type)) continue
      const detail = musicInfo.meta?._qualitys?.[type]
      const size = detail?.size || (type == 'hires' ? musicInfo.meta?._qualitys?.flac24bit?.size : null) || null
      options.set(type, { type, size })
    }
  }
  // 未补全时，显式 Master 下载也接受无损歌曲；补全后只显示真实存在的档位。
  if (!musicInfo.meta?._full && supported.has('master') && songQualitys.some(quality => quality.type == 'flac') && !options.has('master')) {
    options.set('master', { type: 'master', size: musicInfo.meta?._qualitys?.master?.size || null })
  }
  if (!options.size && supported.has('128k')) options.set('128k', { type: '128k', size: null })
  return [...options.values()].sort((a, b) => QUALITY_ORDER.indexOf(a.type) - QUALITY_ORDER.indexOf(b.type))
}
