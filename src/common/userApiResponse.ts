const MAX_URL_LENGTH = 2048
const MIN_EKEY_LENGTH = 32

const isObject = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value)

const pickEkey = (...sources: unknown[]): string | null => {
  for (const source of sources) {
    if (!isObject(source)) continue
    const value = source.ekey || source.eKey
    if (typeof value === 'string' && value.length >= MIN_EKEY_LENGTH) return value
  }
  return null
}

/**
 * 将 LX 自定义源 musicUrl 的返回值归一化为 LX-X 2.0.0 相同的结果结构。
 * 兼容纯 URL 字符串、扁平对象和 `{ data: { url, ekey } }` 包装，保留实际音质、
 * QMC ekey 与 format；不保留 headers/cookie/vkey 等非标准字段。
 */
export const normalizeUserApiMusicUrlResponse = (response: unknown, requestedType: LX.Quality): LX.UserApi.MusicUrlData => {
  const payload = typeof response === 'string' ? { url: response } : isObject(response) ? response : null
  if (!payload) throw new Error('failed')
  const nested = isObject(payload.data) && typeof payload.data.url === 'string' ? payload.data : null
  const musicUrl = nested ?? payload
  if (typeof musicUrl.url !== 'string' || musicUrl.url.length > MAX_URL_LENGTH || !/^https?:/.test(musicUrl.url)) throw new Error('failed')

  // Prefer explicit `type` over scripts that only echo the requested `quality`.
  // When a script (like qq源all.js) downgrades 128k -> flac, it reports both
  // type:'flac' and quality:'flac'; older scripts may echo quality while setting type.
  const explicitType = typeof musicUrl.type === 'string' ? musicUrl.type : null
  const declaredQuality = typeof musicUrl.quality === 'string' ? musicUrl.quality : null
  const extraQuality = isObject(musicUrl.extra) && typeof musicUrl.extra.quality === 'string' ? musicUrl.extra.quality : null
  const quality = explicitType ?? declaredQuality ?? extraQuality ?? payload.type ?? payload.quality ?? payload.extra?.quality

  const ekey = pickEkey(musicUrl, payload, musicUrl.extra, payload.extra)
  const format = [musicUrl, payload, musicUrl.extra, payload.extra].find(item => isObject(item) && typeof item.format === 'string' && item.format)?.format as string | undefined
  const result: LX.UserApi.MusicUrlData = {
    type: requestedType,
    url: musicUrl.url,
  }
  if (ekey) result.ekey = ekey
  if (format) result.format = format
  if (typeof quality === 'string' && quality) result.extra = { quality: quality as LX.Quality }
  for (const item of [musicUrl, musicUrl.extra, payload, payload.extra]) {
    if (!isObject(item)) continue
    const value = item.sizeBytes ?? item.fileSize ?? item.filesize ?? item.size
    if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) continue
    if (!Number.isSafeInteger(Number(value)) || Number(value) <= 0) continue
    result.sizeBytes = Number(value)
    break
  }
  return result
}

export const userApiQualityOf = (data: LX.UserApi.MusicUrlData | undefined): LX.Quality | null => {
  const declared = data?.extra?.quality ?? data?.type ?? data?.quality
  return typeof declared === 'string' && declared.length > 0 ? declared as LX.Quality : null
}
