const UNIT_BYTES: Record<string, number> = {
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 * 1024,
  mb: 1024 * 1024,
  mib: 1024 * 1024,
  g: 1024 * 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  gib: 1024 * 1024 * 1024,
}

/**
 * Parse a formatted quality size string ("23.25 MB", "3.48Mb", "9.43MB") or a raw
 * byte count into bytes. Returns null when the value is missing/placeholder.
 */
export const parseExpectedSizeBytes = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.round(value) : null
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || /未知|null/i.test(text)) return null
  const match = /^([\d.]+)\s*([a-zA-Z]+)?$/.exec(text)
  if (!match) return null
  const num = Number(match[1])
  const unit = (match[2] || 'b').toLowerCase()
  const multiplier = UNIT_BYTES[unit]
  if (!multiplier || !Number.isFinite(num) || num <= 0) return null
  const bytes = Math.round(num * multiplier)
  return bytes > 0 && Number.isSafeInteger(bytes) ? bytes : null
}

export interface SizeCheckResult {
  ok: boolean
  expectedBytes: number
  actualBytes: number
  diffPercent: number
}

/**
 * Compare a probed download size against the expected size with a relative
 * tolerance (default 2%). Both sizes must be positive finite byte counts.
 */
export const checkExpectedSize = (expectedBytes: unknown, actualBytes: unknown, tolerancePercent = 2): SizeCheckResult | null => {
  const expected = parseExpectedSizeBytes(expectedBytes)
  const actual = parseExpectedSizeBytes(actualBytes)
  if (expected == null || actual == null) return null
  const diffPercent = Math.abs(actual - expected) / expected * 100
  return {
    ok: diffPercent <= Math.max(0, tolerancePercent),
    expectedBytes: expected,
    actualBytes: actual,
    diffPercent: Number(diffPercent.toFixed(3)),
  }
}

export const findExpectedQualitySizeBytes = (musicInfo: LX.Music.MusicInfoOnline | LX.Music.MusicInfo, quality: LX.Quality): number | null => {
  const meta = musicInfo?.meta as Record<string, any> | undefined
  if (!meta) return null
  const direct = meta._qualitys?.[quality]?.size
  const fromMeta = parseExpectedSizeBytes(direct)
  if (fromMeta) return fromMeta
  const list = (meta as any).qualitys
  if (Array.isArray(list)) {
    for (const item of list) {
      if (item?.type === quality) {
        const parsed = parseExpectedSizeBytes(item.size)
        if (parsed) return parsed
      }
    }
  }
  return null
}
