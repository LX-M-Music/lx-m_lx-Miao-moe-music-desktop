import { QUALITYS } from '@common/constants'
import { extractQmcMeta, isEncryptedAudio } from '@common/qmc'
import { userApiQualityOf } from '@common/userApiResponse'
import { platforms } from '@common/sourceRoutes'
import { createQmcStream, userApiRequestCancel } from '@renderer/utils/ipc'

type UserApiRequester = (params: LX.UserApi.UserApiRequestParams) => Promise<any>

/**
 * Build the runtime API functions described by one custom source's init
 * response. The active source calls the requester without an apiId (main
 * routes to the platform's selected source); download load balancing passes
 * an apiId so a request can target another loaded source explicitly.
 */
export const createUserApiSourceApis = (apiInfo: LX.UserApi.UserApiInfo, sendRequest: UserApiRequester, apiId?: string) => {
  const apis: any = {}
  const qualitys: LX.QualityList = {}
  if (!apiInfo.sources) return { apis, qualitys }
  const request = async(params: LX.UserApi.UserApiRequestParams) => apiId ? sendRequest({ ...params, apiId }) : sendRequest(params)

  for (const source of platforms) {
    const info = apiInfo.sources[source]
    if (info?.type !== 'music' || !Array.isArray(info.actions) || !Array.isArray(info.qualitys)) continue
    const { actions, type, qualitys: sourceQualitys } = info
    apis[source] = {}
    for (const action of actions) {
      switch (action) {
        case 'musicUrl':
          apis[source].getMusicUrl = (songInfo: LX.Music.MusicInfo, type: LX.Quality) => {
            const requestKey = `request__${Math.random().toString().substring(2)}`
            return {
              canceleFn() {
                userApiRequestCancel(requestKey)
              },
              promise: request({
                requestKey,
                data: {
                  source,
                  action: 'musicUrl',
                  info: {
                    type,
                    musicInfo: songInfo,
                  },
                },
                // eslint-disable-next-line @typescript-eslint/promise-function-async
              }).then(async res => {
                const data = res?.data as LX.UserApi.MusicUrlData | undefined
                if (!data || typeof data.url !== 'string') throw new Error('failed')
                let url = data.url
                const qmcMeta = extractQmcMeta(data)
                if (qmcMeta && isEncryptedAudio(url, qmcMeta.format)) {
                  url = await createQmcStream({
                    url,
                    ekey: qmcMeta.ekey,
                    format: qmcMeta.format,
                    source,
                  })
                }
                const declaredQuality = userApiQualityOf(data)
                const actualType = declaredQuality && QUALITYS.includes(declaredQuality as typeof QUALITYS[number])
                  ? declaredQuality
                  : type
                return { type: actualType, url, ...(data.sizeBytes ? { sizeBytes: data.sizeBytes } : {}) }
              }).catch(async err => {
                console.log(err.message)
                return Promise.reject(err)
              }),
            }
          }
          break
        case 'lyric':
          apis[source].getLyric = (songInfo: LX.Music.MusicInfo) => {
            const requestKey = `request__${Math.random().toString().substring(2)}`
            return {
              canceleFn() {
                userApiRequestCancel(requestKey)
              },
              promise: request({
                requestKey,
                data: {
                  source,
                  action: 'lyric',
                  info: {
                    type,
                    musicInfo: songInfo,
                  },
                },
                // eslint-disable-next-line @typescript-eslint/promise-function-async
              }).then(res => {
                // console.log(res)
                return res.data
              }).catch(async err => {
                console.log(err.message)
                return Promise.reject(err)
              }),
            }
          }
          break
        case 'pic':
          apis[source].getPic = (songInfo: LX.Music.MusicInfo) => {
            const requestKey = `request__${Math.random().toString().substring(2)}`
            return {
              canceleFn() {
                userApiRequestCancel(requestKey)
              },
              promise: request({
                requestKey,
                data: {
                  source,
                  action: 'pic',
                  info: {
                    type,
                    musicInfo: songInfo,
                  },
                },
                // eslint-disable-next-line @typescript-eslint/promise-function-async
              }).then(res => {
                // console.log(res)
                return res.data
              }).catch(async err => {
                console.log(err.message)
                return Promise.reject(err)
              }),
            }
          }
          break
        default:
          break
      }
    }
    qualitys[source] = sourceQualitys
  }
  return { apis, qualitys }
}
