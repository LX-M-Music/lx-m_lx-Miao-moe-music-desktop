/**
 * QQ 音乐 主页推荐歌单
 *
 * 公开歌单广场「推荐」分类接口（categoryId=10000000, sortId=5）实测稳定，
 * 返回的 dissid 可直接通过 getListDetail 打开歌单详情。
 * AI 定向推荐接口 aiRecommendDiss / pc_get_recommend_diss_by_tag 在未登录或
 * 部分账号下返回 500003，因此仅在广场接口失败后才作为兜底尝试。
 */
import { qqWebRequestCookie } from '@common/qqWebCookie'
import { QQAuthenticationError, withQQReadOnlyRetry } from '../../qqAccount'
import { httpFetch } from '../../request'
import { getCookie, hasCookie } from '../../cookieManager'

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

const formatPlayCount = (num) => {
  if (num == null) return ''
  if (num > 100000000) return `${parseInt(num / 10000000) / 10}亿`
  if (num > 10000) return `${parseInt(num / 1000) / 10}万`
  return String(num)
}

const filterList = (rawList) => (rawList ?? []).map(item => ({
  id: String(item.dissid),
  name: item.dissname,
  img: String(item.imgurl || item.picUrl || '').replace(/^http:/, 'https:'),
  author: item.creator?.name ?? '',
  play_count: formatPlayCount(item.listennum ?? item.listen_num),
  total: '',
  desc: item.diss_summary ?? '',
  source: 'tx',
}))

export default {
  limit: 20,
  successCode: 0,

  // 个人定向推荐（需登录 Cookie）
  async getAiRecommendList(limit) {
    return withQQReadOnlyRetry(getCookie('tx'), async(cookie, beforeSend) => this.requestAiRecommendList(limit, cookie, 0, beforeSend))
  },

  async requestAiRecommendList(limit, cookie, tryNum = 0, beforeSend = undefined) {
    if (tryNum > 2) return Promise.reject(new Error('try max num'))
    if (tryNum && beforeSend) await beforeSend()
    const data = JSON.stringify({
      comm: { ct: 24, cv: 0 },
      req_1: { module: 'music.srfDissInfo.aiRecommendDiss', method: 'pc_get_recommend_diss_by_tag', param: { start: 0, num: limit } },
    })
    return httpFetch(`https://u.y.qq.com/cgi-bin/musicu.fcg?format=json&data=${encodeURIComponent(data)}`, {
      sensitive: true,
      follow_max: 0,
      headers: {
        Referer: 'https://y.qq.com/',
        'User-Agent': 'Mozilla/5.0',
        Cookie: qqWebRequestCookie(cookie),
      },
    }).promise.then(({ body, statusCode }) => {
      if (statusCode === 401 || body?.code === 1000 || body?.req_1?.code === 1000) throw new QQAuthenticationError()
      if (body?.code !== this.successCode || body.req_1?.code !== this.successCode || !body.req_1?.data?.songList) {
        return this.requestAiRecommendList(limit, cookie, tryNum + 1, beforeSend)
      }
      return {
        list: filterList(body.req_1.data.songList),
        total: body.req_1.data.songList.length,
        limit,
        source: 'tx',
      }
    })
  },

  // 歌单广场「推荐」分类（公开接口，不发送登录凭据）
  getSquareRecommendList(page, limit, tryNum = 0) {
    if (tryNum > 2) return Promise.reject(new Error('try max num'))
    const sin = (page - 1) * limit
    const ein = page * limit - 1
    return httpFetch(`https://c.y.qq.com/splcloud/fcgi-bin/fcg_get_diss_by_tag.fcg?picmid=1&rnd=${Math.random()}&g_tk=5381&loginUin=0&hostUin=0&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0&categoryId=10000000&sortId=5&sin=${sin}&ein=${ein}`, {
      headers: {
        Referer: 'https://y.qq.com/',
        'User-Agent': BROWSER_UA,
      },
    }).promise.then(({ body }) => {
      if (body.code !== this.successCode || !body.data?.list?.length) return this.getSquareRecommendList(page, limit, tryNum + 1)
      return {
        list: filterList(body.data.list),
        total: body.data.sum ?? body.data.list.length,
        limit,
        source: 'tx',
      }
    })
  },

  getRecommendList(page = 1, limit = this.limit) {
    return this.getSquareRecommendList(page, limit).catch(error => {
      if (page !== 1 || !hasCookie('tx')) throw error
      return this.getAiRecommendList(limit)
    })
  },
}
