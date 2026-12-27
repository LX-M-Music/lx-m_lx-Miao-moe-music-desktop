import { mainSend } from '@common/mainIpc'
import { registerIpcWindow } from '@main/utils/ipcPolicy'
import { BrowserWindow } from 'electron'
import fs from 'fs'
import path from 'node:path'
import { openDevTools as handleOpenDevTools } from '@main/utils'
import USER_API_RENDERER_EVENT_NAME from './rendererEvent/name'
import { getScript } from './utils'

const windows = new Map<string, BrowserWindow>()
let partition = 0

let html: string | null = null
let dir: string | null = null

const denyEvents = [
  'will-navigate',
  'will-redirect',
  'will-attach-webview',
  'will-prevent-unload',
  'media-started-playing',
] as const


export const getProxy = () => {
  if (global.lx.appSetting['network.proxy.enable'] && global.lx.appSetting['network.proxy.host']) {
    return {
      host: global.lx.appSetting['network.proxy.host'],
      port: global.lx.appSetting['network.proxy.port'],
    }
  }
  const envProxy = envParams.cmdParams['proxy-server']
  if (envProxy) {
    if (envProxy && typeof envProxy == 'string') {
      const [host, port = ''] = envProxy.split(':')
      return {
        host,
        port,
      }
    }
  }
  return {
    host: '',
    port: '',
  }
}
const handleUpdateProxy = (keys: Array<keyof LX.AppSetting>) => {
  if (keys.includes('network.proxy.enable') || (global.lx.appSetting['network.proxy.enable'] && keys.some(k => k.startsWith('network.proxy.')))) {
    for (const id of windows.keys()) sendEvent(id, USER_API_RENDERER_EVENT_NAME.proxyUpdate, getProxy())
  }
}

export const senderId = (sender: Electron.WebContents) => {
  for (const [id, win] of windows) if (win.webContents === sender) return id
}

export const createWindow = async(userApi: LX.UserApi.UserApiInfo, onClosed: () => void) => {
  dir ??= process.env.NODE_ENV !== 'production' ? webpackUserApiPath : path.join(__dirname, 'userApi')

  if (!html) {
    // eslint-disable-next-line require-atomic-updates
    html = await fs.promises.readFile(path.join(dir, 'renderer/user-api.html'), 'utf8')
  }
  const preloadUrl = process.env.NODE_ENV !== 'production'
    ? `${path.join(__dirname, '../dist/user-api-preload.js')}`
    : `${path.join(__dirname, 'user-api-preload.js')}`
  // console.log(preloadUrl)

  /**
   * Initial window options
   */
  const browserWindow = new BrowserWindow({
    // enableRemoteModule: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    roundedCorners: false,
    hasShadow: false,
    show: false,
    webPreferences: {
      partition: `user-api-${++partition}`,
      contextIsolation: true,
      // worldSafeExecuteJavaScript: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: false,

      spellcheck: false,
      autoplayPolicy: 'document-user-activation-required',
      enableWebSQL: false,
      disableDialogs: true,
      // nativeWindowOpen: false,
      webgl: false,
      images: false,

      preload: preloadUrl,
    },
  })

  for (const eventName of denyEvents) {
    // @ts-expect-error
    browserWindow.webContents.on(eventName, (event: Electron.Event) => {
      event.preventDefault()
    })
  }
  browserWindow.webContents.session.setPermissionRequestHandler((_contents, _permission, resolve) => { resolve(false) })
  browserWindow.webContents.setWindowOpenHandler(() => {
    return { action: 'deny' }
  })

  if (!windows.size) global.lx.event_app.on('updated_config', handleUpdateProxy)
  windows.set(userApi.id, browserWindow)
  browserWindow.once('closed', () => {
    if (windows.get(userApi.id) !== browserWindow) return
    windows.delete(userApi.id)
    if (!windows.size) global.lx.event_app.off('updated_config', handleUpdateProxy)
    onClosed()
  })
  browserWindow.webContents.once('render-process-gone', () => { closeWindow(userApi.id) })

  // console.log(html.replace('</body>', `<script>${userApi.script}</script></body>`))
  // const randomNum = Math.random().toString().substring(2, 10)
  const url = 'data:text/html;charset=UTF-8,' + encodeURIComponent(html)
  registerIpcWindow(browserWindow.webContents, 'userApi', url)
  const [, script] = await Promise.all([browserWindow.loadURL(url), getScript(userApi.id)])
  if (windows.get(userApi.id) === browserWindow) sendEvent(userApi.id, USER_API_RENDERER_EVENT_NAME.initEnv, { ...userApi, script, proxy: getProxy() })
}

export const closeWindow = (id: string) => {
  windows.get(id)?.destroy()
}

export const sendEvent = <T = any>(id: string, name: string, params?: T) => {
  const browserWindow = windows.get(id)
  if (!browserWindow) return
  mainSend(browserWindow, name, params)
}

export const openDevTools = (id: string) => {
  const browserWindow = windows.get(id)
  if (!browserWindow) return
  handleOpenDevTools(browserWindow.webContents)
}
