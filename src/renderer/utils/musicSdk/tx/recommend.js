/**
 * QQ 音乐 主页推荐歌单
 *
 * 公开歌单广场「推荐」分类接口（categoryId=10000000, sortId=5）实测稳定，
 * 返回的 dissid 可直接通过 getListDetail 打开歌单详情。
 * AI 定向推荐接口 aiRecommendDiss / pc_get_recommend_diss_by_tag 在未登录或
 * 部分账号下返回 500003，因此仅在广场接口失败后才作为兜底尝试。
 */
import { httpFetch } from '../../request'
import { getCookie } from '../../cookieManager'

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

const formatPlayCount = (num) => {
  if (num == null) return ''
  if (num > 100000000) return `${parseInt(num / 10000000) / 10}亿`
  if (num > 10000) return `${parseInt(num / 1000) / 10}万`
  return String(num)
}

const filterSquareList = (rawList) => (rawList ?? []).map(item => ({
  id: String(item.dissid),
  name: item.dissname,
  img: String(item.imgurl || '').replace(/^http:/, 'https:'),
  author: item.creator?.name ?? '',
  play_count: formatPlayCount(item.listennum),
  total: '',
  desc: item.diss_summary ?? '',
  source: 'tx',
}))

export default {
  limit: 20,
  successCode: 0,

  getSquareRecommendList(page, limit, tryNum = 0) {
    if (tryNum > 2) return Promise.reject(new Error('try max num'))
    const sin = (page - 1) * limit
    const ein = page * limit - 1
    return httpFetch(`https://c.y.qq.com/splcloud/fcgi-bin/fcg_get_diss_by_tag.fcg?picmid=1&rnd=${Math.random()}&g_tk=5381&loginUin=0&hostUin=0&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0&categoryId=10000000&sortId=5&sin=${sin}&ein=${ein}`, {
      headers: {
        Referer: 'https://y.qq.com/',
        'User-Agent': BROWSER_UA,
        Cookie: getCookie('tx'),
      },
    }).promise.then(({ body }) => {
      if (body.code !== this.successCode || !body.data?.list?.length) return this.getSquareRecommendList(page, limit, tryNum + 1)
      return {
        list: filterSquareList(body.data.list),
        total: body.data.sum ?? body.data.list.length,
        limit,
        source: 'tx',
      }
    })
  },

  getRecommendList(page = 1, limit = this.limit) {
    return this.getSquareRecommendList(page, limit)
  },
}
