// Kuwo N_MINFO entries use encoded bitrate numbers rather than raw kbps for
// lossless / spatial tiers. Mapping follows lx-walnut (src/utils/musicSdk/kw):
// 20900 = 至臻母带(master), 20501 = 至臻全景声(atmos_plus), 20201 = 至臻音质(atmos),
// 4000 = 24bit/hires (hires), 2000 = FLAC(flac), 320 = 320k, 128 = 128k.

const KW_BITRATE_TO_TYPE = {
  20900: 'master',
  20501: 'atmos_plus',
  20201: 'atmos',
  4000: 'hires',
  2000: 'flac',
  320: '320k',
  128: '128k',
}

const KW_FORMATS = {
  master: ['ZPLY', 'MASTER', 'MFLAC'],
  atmos_plus: ['ZPGA501'],
  atmos: ['ZPGA201', 'DOLBY', 'DOLBYATMOS', 'ATMOS'],
  hires: ['HIRFLAC', 'FLAC24', 'HRFLAC'],
  flac: ['ALFLAC'],
  ape: ['AL'],
  '320k': ['MP3H'],
  '192k': ['MP3192', 'OGG192'],
  '128k': ['MP3128'],
}

export const parseKwNMInfo = (rawN_MINFO, formats = '') => {
  const _types = {}
  const tags = new Set(String(formats).toUpperCase().split('|').map(tag => tag.trim()))
  const infoArr = typeof rawN_MINFO === 'string' ? rawN_MINFO.split(';') : []
  for (const raw of infoArr) {
    const bitrate = /(?:^|,)\s*bitrate:\s*(\d+)/i.exec(raw)?.[1]
    const level = /(?:^|,)\s*level:\s*(\w+)/i.exec(raw)?.[1]?.toUpperCase()
    const type = KW_BITRATE_TO_TYPE[bitrate] || Object.keys(KW_FORMATS).find(key => KW_FORMATS[key].includes(level))
    if (!type || _types[type]?.size) continue
    const value = /(?:^|,)\s*size:\s*(\d+(?:\.\d+)?)\s*([KMG]?B)?\s*(?:,|$)/i.exec(raw)
    let size = null
    if (value && Number(value[1]) > 0) size = value[2] ? value[1] + value[2].toUpperCase() : `${(Number(value[1]) / 1048576).toFixed(2)} MB`
    _types[type] = { size }
  }
  const types = []
  for (const [type, aliases] of Object.entries(KW_FORMATS)) {
    if (!_types[type] && aliases.some(tag => tags.has(tag))) _types[type] = { size: null }
    if (_types[type]) types.push({ type, ..._types[type] })
  }
  return { types, _types }
}
