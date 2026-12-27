import { dialog } from 'electron'
import { updateSetting } from '@main/utils'
import { createClient } from './client'
import { openPrivate, sealPrivate } from './privateEnvelope'
import { prepareSources, readSources } from './privateSources'

const labels = { wy: '网易云音乐 Cookie', tx: 'QQ 音乐 Cookie', kg: '酷狗 Cookie', kw: '酷我 Cookie', mg: '咪咕 Cookie', lx: 'LX 自定义源', musicfree: 'MusicFree 插件' }
const cookie = (value: unknown) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 8192 || /[\r\n\0]/.test(value)) throw Error('invalid')
  return value
}

export const transferPrivate = async({ subject, passphrase, direction }: LX.WebDAV.PrivateAction): Promise<LX.WebDAV.PrivateResult> => {
  const settings = global.lx.appSetting
  const config = { url: settings['sync.webdav.url'], directory: settings['sync.webdav.directory'], username: settings['sync.webdav.username'], password: settings['sync.webdav.password'] }
  if (!settings['sync.webdav.enable'] || !/^https:\/\//i.test(config.url) || passphrase.trim().length < 12 || passphrase.length > 256 || passphrase.trim() === config.password.trim()) return { status: 'config' }
  const client = createClient(config, `lx-private-${subject}.json`)
  const sources = subject === 'lx' || subject === 'musicfree'
  const confirm = async(detail: string) => {
    const result = await dialog.showMessageBox({
      type: 'warning',
      title: 'WebDAV · 加密传输',
      message: `${direction === 'upload' ? '上传' : '恢复'}${labels[subject]}？`,
      detail: `${new URL(config.url).origin}\n${detail}`,
      buttons: ['取消', '确认'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    return result.response === 1
  }
  const unchanged = () => {
    const current = global.lx.appSetting
    return current['sync.webdav.enable'] && config.url === current['sync.webdav.url'] && config.directory === current['sync.webdav.directory'] && config.username === current['sync.webdav.username'] && config.password === current['sync.webdav.password']
  }
  if (direction === 'upload') {
    if (!await confirm('将替换此项云端备份。请妥善保存独立口令，遗失后无法恢复。' + (sources ? '脚本中内嵌的密钥也会随脚本加密上传。' : 'Cookie 可用于登录你的账户，请仅使用可信设备。'))) return { status: 'cancelled' }
    if (!unchanged()) return { status: 'config' }
    const value = sources ? await readSources(subject) : settings[`cookie.${subject}`]
    if (!value.length) return { status: 'empty' }
    if (!sources) cookie(value)
    const remote = await client.read()
    const encrypted = await sealPrivate(passphrase, subject, value)
    if (!unchanged()) return { status: 'config' }
    await client.write(encrypted, remote)
    return { status: 'ok', count: Array.isArray(value) ? value.length : 1 }
  }
  const remote = await client.read()
  if (remote.content === null) return { status: 'missing' }
  let apply: () => Promise<number>
  let detail: string
  try {
    const value = await openPrivate(passphrase, subject, remote.content)
    if (sources) {
      if (!Array.isArray(value)) return { status: 'invalid' }
      apply = await prepareSources(subject, value)
      detail = `备份包含 ${value.length} 个脚本。只新增未安装的脚本，不启用、不执行。请确认来自可信设备。`
    } else {
      const key = `cookie.${subject}` as const
      const next = cookie(value)
      detail = '将替换此平台当前的登录凭据，可能切换账号。请确认备份来自你自己的设备。'
      apply = async() => {
        if (global.lx.appSetting[key] !== settings[key]) throw Error('changed')
        const change = await updateSetting({ [key]: next })
        global.lx.event_app.config_committed(change.setting, change.updatedSettingKeys, change.updatedSetting)
        return 1
      }
    }
  } catch { return { status: 'invalid' } }
  if (!await confirm(detail)) return { status: 'cancelled' }
  if (!unchanged()) return { status: 'config' }
  return { status: 'ok', count: await apply() }
}
