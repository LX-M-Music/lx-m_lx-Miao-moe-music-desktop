// 歌单 v2 的 img1/2/3 通常是相对路径，排行榜则通常返回完整地址。
export const miguCoverUrl = value => {
  if (typeof value !== 'string') return ''
  const url = value.trim()
  if (/^https?:\/\//i.test(url)) return url
  if (url.startsWith('//')) return `https:${url}`
  if (/^\/?data\//.test(url) || url.startsWith('/')) return `https://d.musicapp.migu.cn/${url.replace(/^\//, '')}`
  return ''
}
