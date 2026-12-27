const QMC_FORMATS = new Set([
  'mflac',
  'mflac0',
  'mgg',
  'mgg0',
  'mgg1',
  'mmp3',
  'mmp4',
  'qmcflac',
  'qmcogg',
  'qmc0',
  'qmc2',
  'qmc3',
])

const REAL_EXTENSION: Record<string, string> = {
  mflac: 'flac',
  mflac0: 'flac',
  qmcflac: 'flac',
  mgg: 'ogg',
  mgg0: 'ogg',
  mgg1: 'ogg',
  qmcogg: 'ogg',
  mmp3: 'mp3',
  qmc0: 'mp3',
  qmc2: 'mp3',
  qmc3: 'mp3',
  mmp4: 'm4a',
}

const QMC_FORMAT_HINT = new Set([...QMC_FORMATS, ...Object.values(REAL_EXTENSION)])
const QMC_STREAM_PATH = '/qmc/'
const QMC_RELAY_URL_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}\/qmc\/[a-f0-9]{48}(?:\.(?:flac|ogg|mp3|m4a|wav|aac))?$/

export interface QmcMeta {
  ekey: string
  format: string
}

export interface QmcStreamInput {
  url: string
  ekey: string
  format: string
  source?: string
}

export const trimQmcFormat = (value: unknown): string => {
  if (typeof value !== 'string') return ''
  return value.trim().toLowerCase().replace(/^\./, '')
}

export const extensionOfUrl = (url: string | undefined): string => {
  if (!url) return ''
  const queryIndex = url.indexOf('?')
  const path = queryIndex >= 0 ? url.substring(0, queryIndex) : url
  const slash = path.lastIndexOf('/')
  const dot = path.lastIndexOf('.')
  if (dot > slash && dot < path.length - 1) {
    const ext = trimQmcFormat(path.substring(dot + 1))
    if (/^[a-z0-9]{2,8}$/.test(ext)) return ext
  }
  if (queryIndex >= 0) {
    const query = url.substring(queryIndex + 1)
    for (const pair of query.split('&')) {
      const dollar = pair.indexOf('$')
      const eq = pair.indexOf('=')
      const split = dollar >= 0 ? dollar : eq
      if (split <= 0) continue
      const key = pair.substring(0, split).toLowerCase()
      if (key !== 'format' && key !== 'type') continue
      const value = trimQmcFormat(pair.substring(split + 1))
      if (value) return value
    }
  }
  return ''
}

export const isQmcFormat = (format: string | undefined): boolean => QMC_FORMATS.has(trimQmcFormat(format))

export const isEncryptedAudio = (url: string | undefined, format?: string): boolean => {
  if (isQmcFormat(format)) return true
  return isQmcFormat(extensionOfUrl(url))
}

export const realExtensionOf = (format: string | undefined): string => {
  const normalized = trimQmcFormat(format)
  return REAL_EXTENSION[normalized] ?? (QMC_FORMAT_HINT.has(normalized) ? 'flac' : normalized)
}

const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export const ekeyOfUrl = (url: unknown): string | undefined => {
  if (typeof url !== 'string') return undefined
  const queryIndex = url.indexOf('?')
  if (queryIndex < 0) return undefined
  for (const pair of url.substring(queryIndex + 1).split('&')) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    if (pair.substring(0, eq).toLowerCase() !== 'ekey') continue
    const value = safeDecode(pair.substring(eq + 1)).trim()
    if (value.length >= 32) return value
  }
  return undefined
}

const pickString = (...values: unknown[]): string | undefined => {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

export const extractQmcMeta = (result: unknown): QmcMeta | null => {
  if (!result || typeof result !== 'object') return null
  const root = result as Record<string, any>
  const data = root.data && typeof root.data === 'object' ? root.data as Record<string, any> : null
  const nested = data?.data && typeof data.data === 'object' ? data.data as Record<string, any> : null
  const extra = root.extra && typeof root.extra === 'object' ? root.extra : null
  const dataExtra = data?.extra && typeof data.extra === 'object' ? data.extra : null

  const url = pickString(root.url, data?.url, nested?.url) ?? ''
  const ekey = pickString(
    root.ekey,
    root.eKey,
    data?.ekey,
    data?.eKey,
    nested?.ekey,
    nested?.eKey,
    extra?.ekey,
    extra?.eKey,
    dataExtra?.ekey,
    dataExtra?.eKey,
    ekeyOfUrl(root.url),
    ekeyOfUrl(data?.url),
    ekeyOfUrl(nested?.url),
  )
  if (!ekey || ekey.length < 32) return null

  const format = trimQmcFormat(
    pickString(
      root.format,
      data?.format,
      nested?.format,
      extra?.format,
      dataExtra?.format,
      extensionOfUrl(url),
    ) ?? '',
  ) || extensionOfUrl(url)

  return { ekey, format }
}

export const qmcStreamPath = (): string => QMC_STREAM_PATH

export const isQmcStreamUrl = (url: unknown): url is string => typeof url === 'string' && QMC_RELAY_URL_RE.test(url)

export const qmcStreamExtensionOf = (url: string): string => {
  if (!isQmcStreamUrl(url)) return ''
  const pathname = new URL(url).pathname
  const dot = pathname.lastIndexOf('.')
  return dot >= 0 ? trimQmcFormat(pathname.substring(dot + 1)) : ''
}
