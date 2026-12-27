import { httpFetch } from '../../../request'
import { eapi, weapi } from './crypto'

// Cookie header on the outer POST is ignored by eapi/batch for some endpoints;
// NetEase reads session cookies from the inner `header` param of eapi envelope.
export const eapiRequest = (url, data, cookie) => {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/60.0.3112.90 Safari/537.36',
    origin: 'https://music.163.com',
    Referer: 'https://music.163.com/',
  }
  const mergedData = data && typeof data === 'object' ? { ...data } : data
  if (cookie && mergedData && typeof mergedData === 'object') {
    mergedData.header = {
      os: 'pc',
      appver: '3.1.17.204416',
      cookie,
    }
  }
  if (cookie) headers.Cookie = cookie
  // Use HTTPS on the primary music host (most reliable TLS endpoint).
  const body = typeof mergedData === 'object' ? eapi(url, mergedData) : eapi(url, mergedData)
  return httpFetch('https://music.163.com/eapi/batch', {
    method: 'post',
    headers,
    form: body,
  })
  // requestObj.promise = requestObj.promise.then(({ body }) => {
  //   // console.log(raw)
  //   console.log(body)
  //   // console.log(eapiDecrypt(raw))
  //   // return eapiDecrypt(raw)
  //   return body
  // })
  // return requestObj
}

export const weapiRequest = (url, data) => {
  return httpFetch(`https://music.163.com/weapi${url}`, {
    method: 'post',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
      Referer: 'https://music.163.com/',
      Origin: 'https://music.163.com',
      Cookie: 'os=pc; appver=2.9.7',
    },
    form: weapi(data),
  })
}
