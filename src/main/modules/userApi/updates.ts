import { BrowserWindow, dialog } from 'electron'
import { createHash } from 'node:crypto'
import { mainHandle } from '@common/mainIpc'
import { isMusicFreeSource, type MusicFreePlugin } from '@common/musicFree'
import { SOURCE_UPDATE_IPC, isNewerVersion, musicFreePreview, trustedUpdateUrl, type UpdateRequest, type UpdateResult, type UpdateTarget } from '@common/userApiUpdates'
import { sourceRequest } from '../sourcePlugins/network'
import { getUserApis, importApi, parseScriptInfo } from './utils'

interface MusicFreeUpdates {
  list: () => MusicFreePlugin[]
  install: (owner: Electron.WebContents, script: string, url: string, target: UpdateTarget) => Promise<void>
}

export const registerSourceUpdates = (musicFree: MusicFreeUpdates) => {
  const active = new Set<string>()
  mainHandle<UpdateRequest, UpdateResult>(SOURCE_UPDATE_IPC, async({ event, params }) => {
    const { id, version, digest } = params
    const url = trustedUpdateUrl(params.url)
    const isMusicFree = isMusicFreeSource(id)
    const current = (isMusicFree ? musicFree.list() : getUserApis()).find(api => api.id === id)
    if (!current || current.version !== version) throw new Error('音源已变化，请重新检查')
    if (active.has(id) || active.size >= 3) throw new Error('检查正在进行，请稍后重试')
    active.add(id)
    try {
      const response = await sourceRequest(url, { format: 'text' }, 2 * 1024 * 1024).promise
      if (response.statusCode !== 200 || typeof response.body !== 'string') throw new Error(`无法获取脚本：HTTP ${response.statusCode}`)
      const script = response.body.trim()
      const preview = isMusicFree ? musicFreePreview(script) : parseScriptInfo(script)
      if (preview.name !== current.name) throw new Error('远端名称与已安装音源不同')
      const result: UpdateResult = { version: preview.version }
      if (!isNewerVersion(preview.version, version)) return result
      result.digest = createHash('sha256').update(script).digest('hex')
      // A check never reaches either plugin runtime. Re-download for installation
      // instead of retaining many large, untrusted scripts in memory.
      if (!digest) return result
      if (digest !== result.digest) throw new Error('脚本在检查后已变化，请重新检查')
      const owner = BrowserWindow.fromWebContents(event.sender)
      if (!owner || owner.isDestroyed()) throw new Error('音源管理窗口已关闭')
      const { response: button } = await dialog.showMessageBox(owner, {
        type: 'warning',
        title: '安装自定义音源更新',
        message: '此脚本未经签名验证，安装后可执行代码。仅在信任作者及下方地址时继续。',
        detail: `${isMusicFree ? 'MusicFree' : 'LX'} · ${current.name}\n${version} → ${preview.version}\n${url}\nSHA-256: ${digest}`,
        buttons: ['取消', '信任并安装'],
        cancelId: 0,
        defaultId: 0,
        noLink: true,
      })
      if (button !== 1 || owner.isDestroyed()) return result
      const target = { id, version, nextVersion: preview.version }
      if (isMusicFree) {
        await musicFree.install(event.sender, script, url, target)
        result.plugins = musicFree.list()
      } else {
        await importApi(script, target)
        result.apis = getUserApis()
      }
      result.installed = true
      return result
    } finally { active.delete(id) }
  })
}
