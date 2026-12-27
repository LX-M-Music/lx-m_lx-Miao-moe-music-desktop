import { app } from 'electron'
import { WIN_MAIN_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { mainHandle } from '@common/mainIpc'
import { isEncryptedAudio, type QmcStreamInput } from '@common/qmc'
import { getProxy } from '@main/utils'
import { QmcRelay } from './relay'

const relay = new QmcRelay({
  getProxy: () => {
    const proxy = getProxy()
    return proxy?.host && Number.isInteger(proxy.port) && proxy.port > 0 ? proxy : undefined
  },
})

export default () => {
  mainHandle<QmcStreamInput, string>(WIN_MAIN_RENDERER_EVENT_NAME.create_qmc_stream, async({ params }) => {
    if (!params || typeof params.url !== 'string' || typeof params.ekey !== 'string' || !isEncryptedAudio(params.url, params.format)) {
      throw Object.assign(new Error('QMC 加密音频参数无效'), { code: 'QMC_INPUT_INVALID' })
    }
    return await relay.register(params)
  })
  app.once('will-quit', () => {
    relay.stop()
  })
}
