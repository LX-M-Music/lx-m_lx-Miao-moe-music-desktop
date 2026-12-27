import { formatError } from '@common/utils/errorMessage'
import { showLoadError } from '@common/loadErrorNotice'
import { isLoadBalanceApiSelected } from '@common/downloadLoadBalance'
import { onBeforeUnmount, watch } from '@common/utils/vueTools'
import { useI18n } from '@renderer/plugins/i18n'
import { onUserApiStatus, getUserApiList, sendUserApiRequest as sendUserApiRequestRemote, userApiRequestCancel, onShowUserApiUpdateAlert } from '@renderer/utils/ipc'
import { openUrl } from '@common/utils/electron'
import { qualityList, userApi } from '@renderer/store'
import { appSetting } from '@renderer/store/setting'
import { dialog } from '@renderer/plugins/Dialog'
import { finishApiInit, loadBalanceProviderStatus, providerStatus, setUserApi } from '@renderer/core/apiSource'
import { activeApi, activeIds, platforms } from '@common/sourceRoutes'
import { startUserApiUpdateChecks, updateSourceFromAlert } from '@renderer/core/userApiUpdates'
import { getUpdateAlertActions } from '@common/userApiUpdates'
import { createUserApiSourceApis } from '@renderer/core/userApiApis'
import toast from '@renderer/plugins/Toast'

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
    if (!apiInfo) return
    if (isLoadBalanceApiSelected(appSetting, apiInfo.id)) {
      loadBalanceProviderStatus.set(apiInfo.id, { status, message, apiInfo })
    }
    if (!activeIds(appSetting).includes(apiInfo.id)) return
    providerStatus.set(apiInfo.id, { status, message, apiInfo })
    const apis: any = { ...userApi.apis }
    const qualitys: LX.QualityList = { ...qualityList.value }
    for (const id of platforms) {
      if (activeApi(appSetting, id) !== apiInfo.id) continue
      Reflect.deleteProperty(apis, id)
      Reflect.deleteProperty(qualitys, id)
    }
    if (status) {
      const { apis: sourceApis, qualitys: sourceQualitys } = createUserApiSourceApis(apiInfo, sendUserApiRequest)
      for (const source of platforms) {
        if (activeApi(appSetting, source) !== apiInfo.id) continue
        if (sourceApis[source]) apis[source] = sourceApis[source]
        if (sourceQualitys[source]) qualitys[source] = sourceQualitys[source]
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

  const rUserApiShowUpdateAlert = onShowUserApiUpdateAlert(({ params: info }) => {
    const message = `${t('user_api__update_alert', { name: info.name })}\n${info.log ?? ''}`
    const actions = getUpdateAlertActions(info)
    const runUpdate = async() => {
      const pending = toast('正在检查并更新音源…', { autoCloseTime: 15000 })
      let outcome
      try {
        outcome = await updateSourceFromAlert(info)
      } catch (error) {
        outcome = { kind: 'error' as const, message: error instanceof Error ? error.message : String(error) }
      } finally {
        pending.cancel()
      }
      if (outcome.kind === 'updated') {
        toast(outcome.message, { autoCloseTime: 5000 })
        return
      }
      // Failures, "already up to date", a cancelled install and invalid URLs
      // must always be visible to the user (not only when error dialogs are on).
      void dialog({
        message: outcome.message || '更新失败',
        selection: true,
        confirmButtonText: t('ok'),
      })
    }
    if (actions.includes('update')) {
      // Custom action buttons: keep both "close" and "open update URL", and add
      // the update action. The main process still asks for confirmation before
      // installing anything.
      const buttons = actions.map(action => {
        if (action === 'open-url') return { text: t('user_api__update_alert_open_url'), value: action }
        if (action === 'update') return { text: '更新', value: action }
        return { text: t('close'), value: action }
      })
      void dialog({ message, selection: true, buttons }).then(choice => {
        if (choice === 'open-url') {
          window.setTimeout(() => {
            void openUrl(info.updateUrl!)
          }, 300)
        } else if (choice === 'update') {
          void runUpdate()
        }
      })
      return
    }
    // Valid URLs without a routable source identity (no id/version) keep the
    // previous "open the update URL" dialog. Anything else (no URL, or an
    // unsafe URL that getUpdateAlertActions rejected) only shows the notice.
    if (actions.includes('open-url')) {
      void dialog({
        message,
        selection: true,
        showCancel: true,
        confirmButtonText: t('user_api__update_alert_open_url'),
        cancelButtonText: t('close'),
      }).then(confirm => {
        if (!confirm) return
        window.setTimeout(() => {
          void openUrl(info.updateUrl!)
        }, 300)
      })
    } else {
      void dialog({
        message,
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
