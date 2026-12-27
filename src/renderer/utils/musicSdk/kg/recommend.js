/**
 * 酷狗音乐 推荐歌单
 *
 * 使用公开可用的精选集广场接口（返回 JSON special_db），
 * 列表 ID 统一带 `id_` 前缀，避免数字 specialid 被详情路由误判为分享口令。
 */
import { httpFetch } from '../../request'
import { getCookie } from '../../cookieManager'
import songList from './songList'

export default {
  limit: 30,

  getRecommendList(page = 1, limit = this.limit) {
    // sortId 5 is 推荐/精选; same JSON endpoint used by songList.getList.
    const url = songList.getSongListUrl('5', '', page)
    return httpFetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
        Referer: 'https://www.kugou.com/yy/html/songlist.html',
        Cookie: getCookie('kg'),
      },
    }).promise.then(({ body, statusCode }) => {
      const rawList = body?.special_db
      if (statusCode !== 200 || body?.status !== 1 || !Array.isArray(rawList) || !rawList.length) {
        throw new Error('酷狗推荐歌单接口无数据')
      }
      const list = songList.filterList(rawList).slice(0, limit)
      if (!list.length) throw new Error('酷狗推荐歌单为空')
      return { list, total: list.length, limit, source: 'kg' }
    }).catch(async() => {
      const result = await songList.getList('6', '', page)
      return {
        ...result,
        list: (result.list ?? []).slice(0, limit),
        limit,
      }
    })
  },
}
