import { httpFetch } from '../../request'
import { getCookie, getCookieValue } from '../../cookieManager'

export default {
  async getPic({ songmid }) {
    // 网页端歌曲信息接口（需 kw_token Cookie 作为 csrf）
    const cookie = getCookie('kw')
    const csrf = getCookieValue(cookie, 'kw_token')
    if (csrf) {
      const requestObj = httpFetch(`https://www.kuwo.cn/api/www/music/musicInfo?mid=${songmid}`, {
        timeout: 3500,
        headers: {
          Referer: 'http://www.kuwo.cn/',
          'User-Agent': 'Mozilla/5.0',
          Cookie: cookie,
          csrf,
        },
      })
      const response = await requestObj.promise.catch(() => null)
      if (response?.body?.code === 200 && response.body.data?.pic) return response.body.data.pic
    }
    // 旧接口（部分歌曲仍有效）
    const { body } = await httpFetch(`https://artistpicserver.kuwo.cn/pic.web?corp=kuwo&type=rid_pic&pictype=500&size=500&rid=${songmid}`).promise
    return /^https?:\/\//.test(body) ? body.trim() : null
  },
}
