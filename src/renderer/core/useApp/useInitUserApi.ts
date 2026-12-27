import { formatError } from '@common/utils/errorMessage'
import { showLoadError } from '@common/loadErrorNotice'
import { QUALITYS } from '@common/constants'
import { extractQmcMeta, isEncryptedAudio } from '@common/qmc'
import { userApiQualityOf } from '@common/userApiResponse'
import { onBeforeUnmount, watch } from '@common/utils/vueTools'
import { useI18n } from '@renderer/plugins/i18n'
import { createQmcStream, onUserApiStatus, getUserApiList, sendUserApiRequest as sendUserApiRequestRemote, userApiRequestCancel, onShowUserApiUpdateAlert } from '@renderer/utils/ipc'
import { openUrl } from '@common/utils/electron'
import { qualityList, userApi } from '@renderer/store'
import { appSetting } from '@renderer/store/setting'
import { dialog } from '@renderer/plugins/Dialog'
import { finishApiInit, providerStatus, setUserApi } from '@renderer/core/apiSource'
import { activeApi, activeIds, platforms } from '@common/sourceRoutes'
import { startUserApiUpdateChecks } from '@renderer/core/userApiUpdates'

const sendUserApiRequest: typeof sendUserApiRequestRemote = async(data) => {
  let stop: () => void
  return new Promise<void>((resolve, reject) => {
    stop = watch(() => activeApi(appSetting, data.data.source), () => {
      userApiRequestCancel(data.requestKey)
      reject(new Error('source changed'))
    })
    void sendUserApiRequestRemote(data).then(resolve).catch(reject)
  }).finally(() => {
    stop()
  })
}

export default () => {
  const t = useI18n()

  const rUserApiStatus = onUserApiStatus(({ params: { status, message, apiInfo } }) => {
    if (!apiInfo || !activeIds(appSetting).includes(apiInfo.id)) return
    providerStatus.set(apiInfo.id, { status, message, apiInfo })
    const apis: any = { ...userApi.apis }
    const qualitys: LX.QualityList = { ...qualityList.value }
    for (const id of platforms) {
      if (activeApi(appSetting, id) !== apiInfo.id) continue
      Reflect.deleteProperty(apis, id)
      Reflect.deleteProperty(qualitys, id)
    }
    if (status) {
      if (apiInfo.sources) {
        for (const source of platforms) {
          if (activeApi(appSetting, source) !== apiInfo.id) continue
          const info = apiInfo.sources[source]
          if (info?.type !== 'music' || !Array.isArray(info.actions) || !Array.isArray(info.qualitys)) continue
          const { actions, type, qualitys: sourceQualitys } = info
          apis[source as LX.Source] = {}
          for (const action of actions) {
            switch (action) {
              case 'musicUrl':
                apis[source].getMusicUrl = (songInfo: LX.Music.MusicInfo, type: LX.Quality) => {
                  const requestKey = `request__${Math.random().toString().substring(2)}`
                  return {
                    canceleFn() {
                      userApiRequestCancel(requestKey)
                    },
                    promise: sendUserApiRequest({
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
                      return { type: actualType, url }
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
                    promise: sendUserApiRequest({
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
                    promise: sendUserApiRequest({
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
          qualitys[source as LX.Source] = sourceQualitys
        }
      }
    } else {
      if (message) {
        void dialog.error({
          message: formatError(message, t('user_api__init_failed_alert', { name: apiInfo.name }), 'SOURCE_LOAD_FAILED'),
          selection: true,
          confirmButtonText: t('ok'),
        })
      }
    }
    qualityList.value = qualitys
    userApi.apis = apis
    finishApiInit()
  })

  const rUserApiShowUpdateAlert = onShowUserApiUpdateAlert(({ params: { name, log, updateUrl } }) => {
    if (updateUrl) {
      void dialog({
        message: `${t('user_api__update_alert', { name })}\n${log}`,
        selection: true,
        showCancel: true,
        confirmButtonText: t('user_api__update_alert_open_url'),
        cancelButtonText: t('close'),
      }).then(confirm => {
        if (!confirm) return
        window.setTimeout(() => {
          void openUrl(updateUrl)
        }, 300)
      })
    } else {
      void dialog({
        message: `${t('user_api__update_alert', { name })}\n${log}`,
        selection: true,
        confirmButtonText: t('ok'),
      })
    }
  })

  onBeforeUnmount(() => {
    rUserApiStatus()
    rUserApiShowUpdateAlert()
  })

  return async() => {
    await setUserApi()
    void getUserApiList().then(list => {
      userApi.list = list
      startUserApiUpdateChecks()
    }).catch(err => {
      console.log(err)
      showLoadError(err, 'SOURCE_LIST_LOAD_FAILED')
    })
  }
}
