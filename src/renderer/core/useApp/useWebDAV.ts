import { onBeforeUnmount, watch } from '@common/utils/vueTools'
import { appSetting } from '@renderer/store/setting'
import { initWebDAVStatus, runWebDAVAction, selectedSections, webdav } from '@renderer/store/webdav'

export default () => {
  let timer: ReturnType<typeof setTimeout> | null = null
  let started = false
  const interval = () => Math.max(1, Math.min(1440, Number(appSetting['sync.webdav.interval']) || 5)) * 60_000
  const schedule = (delay = 10_000) => {
    if (timer) clearTimeout(timer)
    timer = null
    if (!started || !appSetting['sync.webdav.enable'] || !appSetting['sync.webdav.autoSync'] || !appSetting['sync.webdav.url'].trim() || !selectedSections().length) return
    timer = setTimeout(async() => {
      timer = null
      if (!navigator.onLine || webdav.busy) schedule(interval())
      else await runWebDAVAction('sync')
    }, delay)
  }
  const unwatch = watch(() => Object.entries(appSetting).filter(([key]) => key.startsWith('sync.webdav.')).map(([, value]) => value), () => { schedule() })
  const unwatchOperation = watch(() => webdav.operation, (operation, previous) => {
    if (operation === null && (previous === 'sync' || previous === 'upload' || previous === 'download')) schedule(interval())
  }, { flush: 'sync' })
  const handleOnline = () => { schedule() }
  window.addEventListener('online', handleOnline)
  onBeforeUnmount(() => {
    started = false
    schedule()
    unwatch()
    unwatchOperation()
    window.removeEventListener('online', handleOnline)
  })
  return () => {
    started = true
    void initWebDAVStatus().catch(console.error)
    schedule()
  }
}
