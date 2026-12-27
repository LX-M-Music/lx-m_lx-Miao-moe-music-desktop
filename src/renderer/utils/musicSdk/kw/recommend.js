/**
 * 酷我音乐 主页「猜你喜欢」推荐歌单（个人定向）
 *
 * 登录后优先获取 Cookie 并确保 kw_token 存在；官方 rcm 接口未下发 token
 * 或返回非法请求时，自动降级到 PC 端推荐歌单（已验证公开可用），
 * 并保留每项的 digest-<digest>__<id> 形式，保证详情页能按类型正确加载。
 */
import { httpFetch } from '../../request'
import { getCookie, hasCookie, getCookieValue } from '../../cookieManager'

const formatPlayCount = (num) => {
  if (num == null) return ''
  if (num > 100000000) return `${parseInt(num / 10000000) / 10}亿`
  if (num > 10000) return `${parseInt(num / 1000) / 10}万`
  return String(num)
}

const wrapKwId = (item) => `digest-${item.digest ?? 8}__${item.id}`

const filterList = (rawList) => (rawList ?? []).map(item => ({
  id: wrapKwId(item),
  name: item.name ?? item.title ?? '',
  img: item.img ?? item.pic ?? '',
  author: item.uname ?? '',
  play_count: formatPlayCount(item.listencnt),
  total: String(item.total ?? ''),
  desc: item.desc ?? '',
  source: 'kw',
})).filter(item => item.name)

let tokenFetchPromise = null
// kw_token is issued by kuwo when visiting the homepage; cookie login on mobile or
// QQ/WeChat may only carry `userid`, so fetch a fresh token + cookie pair when absent.
const ensureKwTokenCookie = async() => {
  const current = getCookie('kw')
  if (getCookieValue(current, 'kw_token')) return current
  if (!tokenFetchPromise) {
    tokenFetchPromise = httpFetch('https://www.kuwo.cn/', {
      timeout: 8000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36' },
    }).promise.then(({ headers }) => {
      const setCookies = headers?.['set-cookie'] ?? []
      const tokens = (Array.isArray(setCookies) ? setCookies : [setCookies])
        .map(line => /kw_token=([^;]+)/i.exec(line || ''))
        .filter(Boolean)
        .map(match => match[1])
      if (!tokens.length) return ''
      const merged = current ? `${current}; kw_token=${tokens[0]}` : `kw_token=${tokens[0]}`
      return merged
    }).catch(() => '').finally(() => { tokenFetchPromise = null })
  }
  return (await tokenFetchPromise) || current
}

export default {
  limit: 30,
  successCode: 200,

  getRcmIndexList(page, limit, cookie, tryNum = 0) {
    if (tryNum > 1) return Promise.reject(new Error('try max num'))
    return httpFetch(`https://www.kuwo.cn/api/www/rcm/index/songlist?pn=${page}&rn=${limit}&httpsStatus=1&reqId=${Date.now()}`, {
      headers: {
        Referer: 'https://www.kuwo.cn/',
        Origin: 'https://www.kuwo.cn',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
        Cookie: cookie,
        csrf: getCookieValue(cookie, 'kw_token') ?? '',
      },
    }).promise.then(({ body }) => {
      if (body.code !== this.successCode || !body.data?.list?.length) return this.getRcmIndexList(page, limit, cookie, tryNum + 1)
      return {
        list: filterList(body.data.list),
        total: body.data.total ?? body.data.list.length,
        limit,
        source: 'kw',
      }
    })
  },

  getRcmPlayList(page, limit, tryNum = 0) {
    if (tryNum > 2) return Promise.reject(new Error('try max num'))
    return httpFetch(`https://wapi.kuwo.cn/api/pc/classify/playlist/getRcmPlayList?loginUid=0&loginSid=0&appUid=76039576&pn=${page}&rn=${limit}&order=hot`).promise.then(({ body }) => {
      if (body.code !== this.successCode || !body.data?.data?.length) return this.getRcmPlayList(page, limit, tryNum + 1)
      return {
        list: filterList(body.data.data),
        total: body.data.total ?? body.data.data.length,
        limit,
        source: 'kw',
      }
    })
  },

  getRecommendList(page = 1, limit = this.limit) {
    if (hasCookie('kw')) {
      return ensureKwTokenCookie()
        .then(cookie => this.getRcmIndexList(page, limit, cookie).catch(() => null))
        .then(result => result?.list?.length ? result : this.getRcmPlayList(page, limit))
    }
    return this.getRcmPlayList(page, limit)
  },
}
