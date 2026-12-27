import { computed, reactive, watch } from '@common/utils/vueTools'
import { rendererInvoke } from '@common/rendererIpc'
import {
  SOURCE_SET_URL_IPC,
  SOURCE_UPDATE_IPC,
  describeUpdateResult,
  planAlertUpdateStep,
  planUpdateAlert,
  trustedUpdateUrl,
  type UpdateAlertLike,
  type UpdateAlertPlan,
  type UpdateRequest,
  type UpdateResult,
} from '@common/userApiUpdates'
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
// Result of a check/install request. `kind` lets the popup flow show a
// readable result without having to parse UI strings.
export interface UpdateOutcome {
  kind: 'updated' | 'available' | 'up-to-date' | 'cancelled' | 'error' | 'busy' | 'stale'
  message: string
  version?: string
}
const states = reactive(new Map<string, UpdateState>())
const key = (id: string) => `lx.custom-source-updates.v1:${id}`
const day = 24 * 60 * 60 * 1000
const sources = computed<Source[]>(() => [...userApi.list, ...musicFreePlugins.value])
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)

const stateFor = (api: Source) => {
  if (!states.has(api.id)) {
    const state: UpdateState = { url: '', auto: false, busy: false, status: '', checked: 0 }
    let saved: any = null
    try { saved = JSON.parse(localStorage.getItem(key(api.id)) ?? 'null') } catch {}
    // The link stored on the source record is authoritative (link import,
    // manual save, update install, sync). localStorage is only a fallback for
    // legacy records without sourceUrl and for daily-check bookkeeping.
    let savedUrl: string | undefined
    for (const candidate of [api.sourceUrl, saved?.url]) {
      if (typeof candidate !== 'string' || !candidate) continue
      try { savedUrl = trustedUpdateUrl(candidate); break } catch {}
    }
    state.url = savedUrl ?? ''
    try {
      // Permission to contact the saved URL (daily checks / cached candidate)
      // only carries over while localStorage still refers to the same URL.
      if (savedUrl && savedUrl === saved?.url) {
        state.auto = saved?.auto === true
        if (Number.isFinite(saved?.checked) && saved.checked <= Date.now()) state.checked = saved.checked
        const pending = saved?.candidate
        if (pending && pending.current === api.version && typeof pending.version === 'string' && /^[a-f\d]{64}$/.test(pending.digest)) {
          state.candidate = pending
          state.status = `可更新至 ${pending.version}`
        }
      }
    } catch {}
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

// Persist the URL currently in the input to the source record (LX or
// MusicFree). An empty input clears the stored link. Invalid URLs are reported
// without touching the record. The panel calls this on the input's `change`
// event (blur / Enter), so clicking a button also reaches it first.
export const saveUpdateUrl = async(api: Source): Promise<boolean> => {
  const state = stateFor(api)
  if (state.busy) return false
  try {
    const url = state.url.trim() ? trustedUpdateUrl(state.url) : ''
    if (url !== state.url) {
      Object.assign(state, { url, auto: false, checked: 0, candidate: undefined })
    }
    await rendererInvoke<{ id: string, url: string }, string | undefined>(SOURCE_SET_URL_IPC, { id: api.id, url })
    api.sourceUrl = url || undefined
    state.status = url ? '更新地址已保存' : '已清除更新地址'
    try { persist(api.id, state) } catch {}
    return true
  } catch (error) {
    state.status = errorMessage(error)
    return false
  }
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
    state.status = errorMessage(error)
  }
}

// Check (and, when `install` is true, re-download + ask for confirmation and
// install) the URL currently held by the updater state. Never executes the
// remote script in the renderer. Returns a structured outcome; the visible
// `state.status` is updated the same way as before.
export const checkSource = async(api: Source, install = false, allowRename = false): Promise<UpdateOutcome> => {
  const state = stateFor(api)
  if (state.busy) return { kind: 'busy', message: '此音源正在检查更新，请稍候' }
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
    const request: UpdateRequest = { id: api.id, url, version }
    if (digest) request.digest = digest
    // Renaming is only allowed for updates started from the source's own
    // update popup. The main process still shows the strict install confirmation.
    if (allowRename) request.allowRename = true
    const result = await rendererInvoke<UpdateRequest, UpdateResult>(SOURCE_UPDATE_IPC, request)
    if (states.get(api.id) !== state) return { kind: 'stale', message: '音源已被移除或重新导入，请重试' }
    state.candidate = undefined
    if (result.installed) {
      if (result.plugins) applyMusicFreeUpdate(result.plugins)
      if (result.apis) {
        userApi.list = result.apis
        try { await reloadUserApis() } catch { state.status = '已更新，请重启软件以重新加载音源'; return { kind: 'updated', message: state.status, version: result.version } }
      }
      state.status = `已更新至 ${result.version}`
      return { kind: 'updated', message: state.status, version: result.version }
    } else if (result.digest) {
      state.candidate = { digest: result.digest, version: result.version, current: version }
      state.status = `${install ? '已取消安装，' : ''}可更新至 ${result.version}`
      return { kind: install ? 'cancelled' : 'available', message: state.status, version: result.version }
    } else {
      state.status = '未发现更高版本'
      return { kind: 'up-to-date', message: state.status, version: result.version }
    }
  } catch (error) {
    state.candidate = undefined
    state.status = errorMessage(error)
    return { kind: 'error', message: state.status }
  } finally {
    state.busy = false
    if (states.get(api.id) === state && state.checked) {
      try { persist(api.id, state) } catch { state.status += '（无法保存检查记录）' }
    }
  }
}

// Full flow behind the "更新" button of the source's "new version found"
// popup. The URL/identity comes from the alert (main attaches the running
// source's id + version). Steps: validate → non-installing check → if a newer
// version exists, re-download with the digest so the main process can show its
// native confirmation and install → readable outcome.
export const updateSourceFromAlert = async(info: UpdateAlertLike): Promise<UpdateOutcome> => {
  let plan: UpdateAlertPlan
  try { plan = planUpdateAlert(info) } catch (error) { return { kind: 'error', message: errorMessage(error) } }
  const api = sources.value.find(item => item.id === plan.id)
  if (!api) return { kind: 'error', message: '音源已被移除，无法更新' }
  if (api.version !== plan.version) return { kind: 'error', message: '音源版本已变化，请前往“自定义音源更新”重新检查' }
  const state = stateFor(api)
  if (state.busy) return { kind: 'busy', message: '此音源正在检查更新，请稍候' }
  // Use the URL that the running source reported and remember it, both for
  // this updater state and on the source record (so later checks work after a
  // restart, without depending on localStorage).
  // Changing the URL revokes the previous daily-check permission; using the
  // already trusted URL keeps it. A previous candidate is always revalidated.
  if (state.url === plan.url) Object.assign(state, { candidate: undefined, status: '' })
  else Object.assign(state, { url: plan.url, auto: false, checked: 0, candidate: undefined, status: '' })
  try { persist(api.id, state) } catch {}
  try {
    await rendererInvoke<{ id: string, url: string }, string | undefined>(SOURCE_SET_URL_IPC, { id: plan.id, url: plan.url })
    api.sourceUrl = plan.url
  } catch { /* Saving the link is best-effort; the popup can still update now. */ }
  const checked = await checkSource(api, false, true)
  if (checked.kind === 'up-to-date') {
    // Turn the generic panel message into the popup's more specific result.
    const step = planAlertUpdateStep(plan.version, { version: checked.version ?? plan.version })
    return { ...checked, message: step.action === 'finish' ? step.message : checked.message }
  }
  if (checked.kind !== 'available') return checked
  const candidate = state.candidate
  if (!candidate || candidate.current !== plan.version) return { kind: 'error', message: '版本已变化，请重新检查' }
  const step = planAlertUpdateStep(plan.version, { version: candidate.version, digest: candidate.digest })
  if (step.action !== 'install') return { kind: 'up-to-date', message: step.message }
  const installed = await checkSource(api, true, true)
  if (installed.kind === 'updated') {
    return { ...installed, message: describeUpdateResult({ version: installed.version ?? candidate.version, installed: true }) }
  }
  if (installed.kind === 'cancelled') {
    return { ...installed, message: describeUpdateResult({ version: installed.version ?? candidate.version, digest: candidate.digest }) }
  }
  return installed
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
      const outcome = await checkSource(api)
      if (outcome.kind === 'available') count++
    }
    if (count) toast(`有 ${count} 个自定义音源可更新，请前往「自定义音源更新」确认`, { autoCloseTime: 5000 })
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
    // A source record can be replaced externally (e.g. WebDAV sync). If the
    // record's own link changed, it is authoritative: use it and revoke the old
    // URL's daily-check permission/candidate. Records without any link are left
    // alone so a legacy localStorage-only URL keeps working.
    const recordUrl = (api?: Source) => {
      if (!api?.sourceUrl) return ''
      try { return trustedUpdateUrl(api.sourceUrl) } catch { return '' }
    }
    for (const api of current) {
      const state = states.get(api.id)
      if (!state || state.busy) continue
      const before = previous.find(item => item.id === api.id)
      if (!before) continue
      const previousUrl = recordUrl(before)
      const nextUrl = recordUrl(api)
      if (previousUrl === nextUrl || nextUrl === state.url) continue
      state.url = nextUrl
      state.auto = false
      state.checked = 0
      state.candidate = undefined
      state.status = ''
      try { localStorage.removeItem(key(api.id)) } catch {}
    }
  })
  window.setTimeout(() => { void checkDue() }, 15000)
  window.setInterval(() => { void checkDue() }, 30 * 60 * 1000)
}
