// Kuwo's lossless/spatial bitrate values are identifiers, not kbps. Keep the
// album format tags and older desktop/mobile list names under one canonical tier.
const KW_TIERS = {
  master: ['20900', 'ZPLY'],
  atmos_plus: ['20501', 'ZPGA501', 'EFFECT_PLUS', 'ATMOS+'],
  atmos: ['20201', 'ZPGA201', 'EFFECT', 'DOLBY', 'DOLBYATMOS'],
  hires: ['4000', 'HIRFLAC', 'HRFLAC', 'FLAC24', 'FLAC24BIT', 'FLAC32BIT', 'HI-RES'],
  flac: ['2000', 'ALFLAC'],
  wav: [],
  ape: ['AL'],
  '320k': ['320', 'MP3H'],
  '192k': ['192', 'MP3192', 'OGG192'],
  '128k': ['128', 'MP3128'],
}
const order = Object.keys(KW_TIERS)
const aliases = new Map()
for (const type of order) {
  aliases.set(type.toUpperCase(), type)
  for (const alias of KW_TIERS[type]) aliases.set(alias, type)
}

export const normalizeKwQualityType = value => {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  return aliases.get(String(value).trim().toUpperCase()) ?? null
}

// N_MINFO normally carries a display size (e.g. 7.99Mb); audios may carry
// bytes. Never infer a size from the encoded bitrate or from track duration.
export const normalizeKwQualitySize = value => {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const match = /^(\d+(?:\.\d+)?)\s*(?:([KMGT])(?:I?B)?|B)?$/i.exec(String(value).trim())
  if (!match) return null
  const n = Number(match[1])
  if (!Number.isFinite(n) || n <= 0) return null
  if (match[2]) return `${match[1]}${match[2].toUpperCase()}B`
  if (!Number.isSafeInteger(n)) return null
  if (n < 1024) return `${n} B`
  const unit = Math.min(4, Math.floor(Math.log2(n) / 10))
  return `${(n / 1024 ** unit).toFixed(2)} ${['B', 'KB', 'MB', 'GB', 'TB'][unit]}`
}

// Search/playlist: N_MINFO. Charts: n_minfo. Bodian: audios. Albums: formats.
// Responses may include more than one, sometimes with different subsets.
const collectSizes = (infos, formats) => {
  const sizes = new Map()
  const addAudio = audio => {
    // The codec (e.g. format:mflac) is shared by several tiers, not a tier ID.
    const type = normalizeKwQualityType(audio.level ?? audio.LEVEL) ??
      normalizeKwQualityType(audio.bitrate ?? audio.bitRate ?? audio.BITRATE) ??
      normalizeKwQualityType(audio.type ?? audio.quality)
    if (!type || sizes.get(type)) return
    sizes.set(type, normalizeKwQualitySize(audio.size ?? audio.SIZE) ?? normalizeKwQualitySize(audio.fileSize ?? audio.filesize))
  }
  for (const info of infos.flat()) {
    if (!info) continue
    if (typeof info === 'object') {
      addAudio(info)
      continue
    }
    if (typeof info !== 'string') continue
    for (const raw of info.split(';')) {
      const audio = {}
      for (const [, key, value] of raw.matchAll(/(?:^|,)\s*(level|bitrate|size|filesize)\s*:\s*([^,]*)/gi)) {
        audio[key.toLowerCase()] = value
      }
      addAudio(audio)
    }
  }
  for (const tag of formats.flat().join('|').split(/[|,;\s]+/)) {
    const type = normalizeKwQualityType(tag)
    if (type && !sizes.has(type)) sizes.set(type, null)
  }
  return sizes
}

const toQuality = sizes => {
  const types = []
  const _types = {}
  for (const type of order) {
    if (!sizes.has(type)) continue
    const size = sizes.get(type)
    types.push({ type, size })
    _types[type] = { size }
  }
  return { types, _types }
}

export const parseKwNMInfo = (info, formats) => toQuality(collectSizes([info], [formats]))

const recentQuality = new Map()
export const normalizeKwTrackId = id => {
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return ''
  const key = String(id).trim().replace(/^(?:kw_)?(?:MUSIC_)?/i, '')
  return /^[1-9]\d*$/.test(key) ? key : ''
}

// Expire each tier independently: reading a sparse album must not keep a
// previously seen master size alive indefinitely. Never expose cache objects.
const readCache = key => {
  const cached = recentQuality.get(key)
  if (!cached) return null
  const cutoff = Date.now() - 30 * 60 * 1000
  for (const [type, entry] of cached) {
    if (entry.at <= cutoff) cached.delete(type)
  }
  if (cached.size) return cached
  recentQuality.delete(key)
  return null
}

export const getCachedKwQuality = id => {
  const cached = readCache(normalizeKwTrackId(id))
  return cached && Object.fromEntries(Array.from(cached, ([type, { size }]) => [type, { size }]))
}

export const parseKwTrackQuality = (item, songId) => {
  if (!item) return { types: [], _types: {} }
  const sizes = collectSizes([item.n_minfo, item.N_MINFO, item.minfo, item.MINFO, item.audios], [item.formats, item.FORMATS])
  const key = normalizeKwTrackId(songId ?? item.MUSICRID ?? item.musicrid ?? item.id ?? item.rid)
  if (!key) return toQuality(sizes)
  const cached = readCache(key) ?? new Map()
  const at = Date.now()
  for (const [type, size] of sizes) {
    if (size || !cached.get(type)?.size) cached.set(type, { size, at })
  }
  if (cached.size) {
    for (const [type, entry] of cached) sizes.set(type, entry.size)
    recentQuality.delete(key)
    recentQuality.set(key, cached)
    if (recentQuality.size > 2000) recentQuality.delete(recentQuality.keys().next().value)
  }
  return toQuality(sizes)
}
