import { sizeFormate } from '@common/utils/common'

// QQ 的歌单、搜索和曲目详情共用 file 结构。size_new 按母带、全景声、全景声 2.0 排列。
export const parseTxFileQuality = (file = {}) => {
  const types = []
  const _types = {}
  const absent = new Set()
  for (const [type, value] of [
    ['128k', file.size_128mp3],
    ['320k', file.size_320mp3],
    ['flac', file.size_flac],
    ['flac24bit', file.size_hires],
    ['hires', file.size_hires],
    ['atmos', Number(file.size_new?.[1]) || file.size_dolby || file.size_new?.[1]],
    ['atmos_plus', file.size_new?.[2]],
    ['master', file.size_new?.[0]],
  ]) {
    const bytes = Number(value)
    if (value === 0 || value === '0') absent.add(type)
    if (!Number.isSafeInteger(bytes) || bytes <= 0) continue
    const size = sizeFormate(bytes)
    types.push({ type, size })
    _types[type] = { size }
  }
  return { types, _types, absent }
}
