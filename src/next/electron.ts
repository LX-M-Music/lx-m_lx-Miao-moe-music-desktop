/**
 * LX-M Next（WebView2）里的 `electron` 替身，只覆盖渲染层用到的 API。
 *
 * 由 build-config/next/webpack.next.js 通过 resolve.alias 注入，Electron 构建不受影响。
 *
 * IPC 模型：
 *   - invoke / send → Rust 侧 `ipc_invoke` / `ipc_send` 命令，按通道名分发
 *   - on / off      → Tauri 事件，事件名沿用原来的 IPC 通道名
 */

type Listener = (...args: any[]) => any
type UnlistenFn = () => void

interface TauriGlobal {
  core: {
    invoke: (command: string, args?: Record<string, unknown>) => Promise<any>
  }
  event: {
    listen: (name: string, handler: (event: { payload: any }) => void) => Promise<UnlistenFn>
  }
}

const tauri = (globalThis as unknown as { __TAURI__: TauriGlobal }).__TAURI__

/** 通道名 → 监听器 → Tauri 的取消订阅函数 */
const unlisteners = new Map<string, Map<Listener, Promise<UnlistenFn>>>()

export const ipcRenderer = {
  send(name: string, params?: unknown): void {
    tauri.core.invoke('ipc_send', { name, params }).catch((error) => {
      console.error('[LX-M Next] ipc_send 失败', name, error)
    })
  },

  async invoke(name: string, params?: unknown): Promise<any> {
    return await tauri.core.invoke('ipc_invoke', { name, params })
  },

  sendSync(): never {
    throw new Error('LX-M Next 不支持同步 IPC（sendSync）')
  },

  on(name: string, listener: Listener): void {
    let entries = unlisteners.get(name)
    if (!entries) unlisteners.set(name, entries = new Map())
    if (entries.has(listener)) return
    // Electron 的监听器签名是 (event, params)，Tauri 的负载在 payload 里
    entries.set(listener, tauri.event.listen(name, ({ payload }) => { listener({}, payload) }))
  },

  removeListener(name: string, listener: Listener): void {
    const entries = unlisteners.get(name)
    const unlisten = entries?.get(listener)
    if (!entries || !unlisten) return
    entries.delete(listener)
    unlisten.then((fn) => { fn() }).catch(() => {})
  },

  removeAllListeners(name: string): void {
    const entries = unlisteners.get(name)
    if (!entries) return
    unlisteners.delete(name)
    for (const unlisten of entries.values()) unlisten.then((fn) => { fn() }).catch(() => {})
  },
}

export const webFrame = {
  clearCache(): void {
    // WebView2 没有对应 API；低功耗模式下的清缓存等 Rust 侧提供命令后再接
  },
}

export const shell = {
  async openExternal(url: string): Promise<void> {
    await tauri.core.invoke('open_external', { url })
  },
  async showItemInFolder(path: string): Promise<void> {
    await tauri.core.invoke('show_item_in_folder', { path })
  },
}

export const clipboard = {
  async writeText(text: string): Promise<void> {
    await navigator.clipboard.writeText(text)
  },

  readText(): string {
    // WebView2 里没有同步读剪贴板的能力；P1 改为缓存 + 异步刷新
    return ''
  },
}
