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
    // Manual checks require the same name. Only an update started from the
    // running source's own updateAlert popup may carry a renamed script, and
    // the native confirmation below then spells out old name → new name.
    const allowRename = params.allowRename === true && !isMusicFree
    if (active.has(id) || active.size >= 3) throw new Error('检查正在进行，请稍后重试')
    active.add(id)
    try {
      let response: Awaited<ReturnType<typeof sourceRequest>['promise']>
      try {
        response = await sourceRequest(url, { format: 'text' }, 2 * 1024 * 1024).promise
      } catch (error: any) {
        // sourceRequest follows no redirects and pins public DNS answers. Say
        // that plainly instead of surfacing the generic extension-source error.
        if (error?.code === 'SOURCE_REDIRECT_DENIED') throw new Error('更新地址发生了重定向，无法跟进；请填写重定向后的最终 HTTPS 脚本直链')
        if (error?.code === 'SOURCE_ADDRESS_DENIED') throw new Error('更新地址解析到了本机或私有网络，已拒绝访问')
        throw error
      }
      if (response.statusCode !== 200 || typeof response.body !== 'string') throw new Error(`无法获取脚本：HTTP ${response.statusCode}`)
      const script = response.body.trim()
      const preview = isMusicFree ? musicFreePreview(script) : parseScriptInfo(script)
      const renamed = preview.name !== current.name
      if (renamed && !allowRename) throw new Error('远端名称与已安装音源不同')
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
        title: renamed ? '安装自定义音源更新（名称已变化）' : '安装自定义音源更新',
        message: renamed
          ? `更新后的音源名称将从「${current.name}」变为「${preview.name}」。脚本未经签名验证，安装后可执行代码，请确认你信任新的名称、作者及下方地址。`
          : '此脚本未经签名验证，安装后可执行代码。仅在信任作者及下方地址时继续。',
        detail: `${isMusicFree ? 'MusicFree' : 'LX'} · ${renamed ? `${current.name} → ${preview.name}` : current.name}\n${version} → ${preview.version}\n${url}\nSHA-256: ${digest}`,
        buttons: ['取消', '信任并安装'],
        cancelId: 0,
        defaultId: 0,
        noLink: true,
      })
      if (button !== 1 || owner.isDestroyed()) return result
      const target: UpdateTarget = { id, version, nextVersion: preview.version, ...(allowRename ? { allowRename: true } : {}) }
      if (isMusicFree) {
        await musicFree.install(event.sender, script, url, target)
        result.plugins = musicFree.list()
      } else {
        // Always point the updated record at the URL this script was actually
        // downloaded from (also covers renames and a not-yet-saved manual edit).
        await importApi(script, target, url)
        result.apis = getUserApis()
      }
      result.installed = true
      return result
    } finally { active.delete(id) }
  })
}
