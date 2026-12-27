import { computed, reactive, watch } from '@common/utils/vueTools'
import { rendererInvoke } from '@common/rendererIpc'
import { SOURCE_UPDATE_IPC, trustedUpdateUrl, type UpdateRequest, type UpdateResult } from '@common/userApiUpdates'
import { userApi } from '@renderer/store'
import { applyMusicFreeUpdate, musicFreePlugins } from '@renderer/store/musicFree'
import { reloadUserApis } from '@renderer/core/apiSource'
import toast from '@renderer/plugins/Toast'

interface Source { id: string, name: string, version?: string, sourceUrl?: string }
interface UpdateState {
  url: string
  auto: boolean
  busy: boolean
  status: string
  checked: number
  candidate?: { digest: string, version: string, current: string }
}
const states = reactive(new Map<string, UpdateState>())
const key = (id: string) => `lx.custom-source-updates.v1:${id}`
const day = 24 * 60 * 60 * 1000
const sources = computed<Source[]>(() => [...userApi.list, ...musicFreePlugins.value])

const stateFor = (api: Source) => {
  if (!states.has(api.id)) {
    const state: UpdateState = { url: '', auto: false, busy: false, status: '', checked: 0 }
    try {
      const saved = JSON.parse(localStorage.getItem(key(api.id)) ?? 'null')
      state.url = trustedUpdateUrl(saved?.url ?? api.sourceUrl ?? '')
      state.auto = saved?.auto === true
      if (Number.isFinite(saved?.checked) && saved.checked <= Date.now()) state.checked = saved.checked
      const pending = saved?.candidate
      if (pending && pending.current === api.version && typeof pending.version === 'string' && /^[a-f\d]{64}$/.test(pending.digest)) {
        state.candidate = pending
        state.status = `可更新至 ${pending.version}`
      }
    } catch { /* Untrusted or absent URL: no background checks. */ }
    states.set(api.id, state)
  }
  return states.get(api.id)!
}
export const updateRows = computed(() => sources.value.map(api => ({ api, state: stateFor(api) })))

const persist = (id: string, state: UpdateState) => {
  const { url, auto, checked, candidate } = state
  localStorage.setItem(key(id), JSON.stringify({ url, auto, checked, candidate }))
}
export const rememberUpdateUrl = (id: string, url: string) => {
  try {
    const trusted = trustedUpdateUrl(url)
    localStorage.setItem(key(id), JSON.stringify({ url: trusted, auto: false, checked: 0 }))
    states.delete(id)
  } catch { /* Import remains independent of the updater. */ }
}
export const editUpdateUrl = (api: Source, url: string) => {
  const state = stateFor(api)
  if (state.busy || url === state.url) return
  Object.assign(state, { url, auto: false, checked: 0, candidate: undefined, status: '' })
  try { localStorage.removeItem(key(api.id)) } catch { state.status = '无法保存更新设置' }
}
export const toggleAutoCheck = (api: Source, enabled: boolean) => {
  const state = stateFor(api)
  if (state.busy) return
  try {
    if (enabled) state.url = trustedUpdateUrl(state.url)
    state.auto = enabled
    persist(api.id, state)
    state.status = enabled ? '已启用每日检查，不会自动安装' : '已关闭自动检查'
    if (enabled) void checkSource(api)
  } catch (error) {
    state.auto = false
    state.status = String(error)
  }
}

export const checkSource = async(api: Source, install = false) => {
  const state = stateFor(api)
  if (state.busy) return
  state.busy = true
  state.status = install ? '正在复核文件…' : '检查中…'
  try {
    const version = api.version
    if (!version) throw new Error('此插件未声明版本，无法检查')
    const url = state.url = trustedUpdateUrl(state.url)
    const digest = install ? state.candidate?.digest : undefined
    if (install && (!digest || state.candidate?.current !== version)) throw new Error('版本已变化，请重新检查')
    state.checked = Date.now()
    persist(api.id, state)
    const result = await rendererInvoke<UpdateRequest, UpdateResult>(SOURCE_UPDATE_IPC, { id: api.id, url, version, digest })
    if (states.get(api.id) !== state) return
    state.candidate = undefined
    if (result.installed) {
      if (result.plugins) applyMusicFreeUpdate(result.plugins)
      if (result.apis) {
        userApi.list = result.apis
        try { await reloadUserApis() } catch { state.status = '已更新，请重启软件以重新加载音源'; return }
      }
      state.status = `已更新至 ${result.version}`
    } else if (result.digest) {
      state.candidate = { digest: result.digest, version: result.version, current: version }
      state.status = `${install ? '已取消安装，' : ''}可更新至 ${result.version}`
    } else state.status = '未发现更高版本'
  } catch (error) {
    state.candidate = undefined
    state.status = error instanceof Error ? error.message : String(error)
  } finally {
    state.busy = false
    if (states.get(api.id) === state && state.checked) {
      try { persist(api.id, state) } catch { state.status += '（无法保存检查记录）' }
    }
  }
}

let started = false
let checking = false
const checkDue = async() => {
  if (checking) return
  checking = true
  let count = 0
  try {
    for (const { api, state } of updateRows.value) {
      if (!state.auto || state.busy || Date.now() - state.checked < day || !sources.value.some(item => item.id === api.id)) continue
      await checkSource(api)
      if (state.candidate) count++
    }
    if (count) toast(`有 ${count} 个自定义音源可更新，请前往音源管理确认`, { autoCloseTime: 5000 })
  } finally { checking = false }
}
export const startUserApiUpdateChecks = () => {
  if (started) return
  started = true
  // MusicFree derives IDs from the platform name. Reinstalling a removed
  // source must not silently restore permission to contact a previous URL.
  watch(sources, (current, previous) => {
    for (const { id } of previous) {
      if (current.some(api => api.id === id)) continue
      states.delete(id)
      try { localStorage.removeItem(key(id)) } catch {}
    }
  })
  window.setTimeout(() => { void checkDue() }, 15000)
  window.setInterval(() => { void checkDue() }, 30 * 60 * 1000)
}
