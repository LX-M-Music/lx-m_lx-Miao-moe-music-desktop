/**
 * 网易云音乐 主页推荐歌单
 *
 * 优先使用 eapi（客户端通道）获取个性化推荐：
 *  - 已登录：携带 MUSIC_U 与 __csrf 返回登录账号的个性化推荐
 *  - 未登录 / eapi 失败：回退到公开的 /api/personalized/playlist（普通 GET 即可用），
 *    不再因 weapi 加密体或 csrf 为空导致整个推荐页报错「加载失败」。
 */
import { httpFetch } from '../../request'
import { getCookie, getCookieValue } from '../../cookieManager'
import { eapiRequest } from './utils/index'

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

const formatPlayCount = (num) => {
  if (num == null) return ''
  if (num > 100000000) return `${parseInt(num / 10000000) / 10}亿`
  if (num > 10000) return `${parseInt(num / 1000) / 10}万`
  return String(num)
}

const filterList = (rawList) => (rawList ?? []).map(item => ({
  id: String(item.id),
  name: item.name,
  img: item.picUrl ?? item.coverImgUrl ?? '',
  author: item.creator?.nickname ?? '',
  play_count: formatPlayCount(item.playCount),
  total: '',
  desc: item.description ?? '',
  source: 'wy',
})).filter(item => item.name)

export default {
  limit: 30,
  successCode: 200,

  getPublicRecommendList(limit = this.limit) {
    return httpFetch(`https://music.163.com/api/personalized/playlist?limit=${limit}&offset=0&total=true`, {
      method: 'get',
      headers: {
        'User-Agent': BROWSER_UA,
        Origin: 'https://music.163.com',
        Referer: 'https://music.163.com/',
      },
    }).promise.then(({ body, statusCode }) => {
      if (statusCode != 200 || !body || body.code !== this.successCode || !Array.isArray(body.result)) throw new Error('获取公开推荐歌单失败')
      return {
        list: filterList(body.result),
        total: body.result?.length ?? 0,
        limit,
        source: 'wy',
      }
    })
  },

  getRecommendList(page = 1, limit = this.limit) {
    const cookie = getCookie('wy')
    const hasMusicU = !!getCookieValue(cookie, 'MUSIC_U')
    const params = { limit, total: true, n: 1000, csrf_token: getCookieValue(cookie, '__csrf') ?? '' }
    const primary = hasMusicU
      ? eapiRequest('/api/personalized/playlist', params, cookie).promise.then(({ body, statusCode }) => {
        if (statusCode != 200 || !body || body.code !== this.successCode || !Array.isArray(body.result) || !body.result.length) {
          throw new Error('获取推荐歌单失败')
        }
        return { list: filterList(body.result), total: body.result.length, limit, source: 'wy' }
      })
      : Promise.reject(new Error('no MUSIC_U'))
    return primary.catch(() => this.getPublicRecommendList(limit)).catch(() => this.getPublicRecommendList(limit))
  },
}
