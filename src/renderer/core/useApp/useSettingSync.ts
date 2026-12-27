import { watch } from '@common/utils/vueTools'
import { proxy, sync } from '@renderer/store'
import { appSetting } from '@renderer/store/setting'
import { sendSyncAction } from '@renderer/utils/ipc'
import { setLanguage } from '@root/lang'
import { setUserApi } from '../apiSource'
import { routeKey } from '@common/sourceRoutes'
import { getLoadBalanceSettingsKey } from '@common/downloadLoadBalance'
import { applyAppFont } from '@renderer/utils/fonts'
// import { applyTheme, getThemes } from '@renderer/store/utils'


export default () => {
  watch(() => appSetting['common.langId'], (id) => {
    if (!id) return
    setLanguage(id)
    window.setLang(id)
  })

  watch(() => routeKey(appSetting), () => {
    void setUserApi().catch(console.error)
  })

  // Download load balancing may load extra custom-source runtimes; sync statuses
  // incrementally so changing pool checkboxes never tears down active playback.
  watch(() => getLoadBalanceSettingsKey(appSetting), () => {
    void setUserApi().catch(console.error)
  })

  watch(() => [appSetting['common.font'], appSetting['common.langId']], () => {
    void applyAppFont(appSetting['common.font'])
  }, {
    immediate: true,
  })

  watch(() => appSetting['sync.mode'], (mode) => {
    sync.mode = mode
  })

  watch(() => appSetting['sync.enable'], enable => {
    switch (appSetting['sync.mode']) {
      case 'server':
        if (appSetting['sync.server.port']) {
          void sendSyncAction({
            action: 'enable_server',
            data: {
              enable: appSetting['sync.enable'],
              port: appSetting['sync.server.port'],
            },
          }).catch(err => {
            console.log(err)
          })
        }
        break
      case 'client':
        if (appSetting['sync.client.host']) {
          void sendSyncAction({
            action: 'enable_client',
            data: {
              enable: appSetting['sync.enable'],
              host: appSetting['sync.client.host'],
            },
          }).catch(err => {
            console.log(err)
          })
        }
        break
      default:
        break
    }
    sync.enable = enable
  })
  watch(() => appSetting['sync.server.port'], port => {
    if (appSetting['sync.mode'] == 'server') {
      void sendSyncAction({
        action: 'enable_server',
        data: {
          enable: appSetting['sync.enable'],
          port: appSetting['sync.server.port'],
        },
      })
    }
    sync.server.port = port
  })
  watch(() => appSetting['sync.client.host'], host => {
    if (appSetting['sync.mode'] == 'client') {
      void sendSyncAction({
        action: 'enable_client',
        data: {
          enable: appSetting['sync.enable'],
          host: appSetting['sync.client.host'],
        },
      })
    }
    sync.client.host = host
  })

  watch(() => appSetting['network.proxy.enable'], enable => {
    proxy.enable = enable
  })
  watch(() => appSetting['network.proxy.host'], host => {
    proxy.host = host
  })
  watch(() => appSetting['network.proxy.port'], port => {
    proxy.port = port
  })
}
