/* eslint-disable require-atomic-updates */
// runWebDAV admits only one operation at a time through state.busy.
import getStore, { withStoreExclusive, protectStoreRecovery } from '@main/utils/store'
import { mergeSetting } from '@main/utils'
import { serializePublicConfig } from '@main/utils/credentials'
import { STORE_NAMES } from '@common/constants'
import { playlistDiff, SYNC_DIFF_PLAYLIST_SCOPE } from '@common/syncDiff'
import { createClient, resolveConfig, type RemoteFile } from './client'
import { hash, filterIgnoredSettings, mergeIgnoredCloudSettings, canIgnoreSetting, ignoreSettingKey, settingConflicts, normalizeData, normalizePlaylists, parseSnapshot, selectedSections, validateData } from './data'
import { planPlaylists, planSync, type Baseline } from './plan'
import { WebDAVError } from './errors'
import { errorForTransport, getErrorInfo } from '@common/utils/errorMessage'
import { retainPrivatePlaylists, sharedPlaylistData } from '@common/privatePlaylists'
import { buildMobilePlaylists, parseMobilePlaylists } from './mobilePlaylists'
import { randomUUID } from 'node:crypto'
import { type PlaylistBase } from './playlistMerge'
import { type AppliedPlaylistWrite, type PendingPlaylistWrite } from './playlistRecovery'

type Lists = LX.Sync.List.ListData

const state = { busy: false }
const downloadSections = ['downloadHistory', 'downloadTasks'] as const
const isDownloadSection = (section: LX.WebDAV.Section) => downloadSections.some(item => item === section)
const hasDownloadTransition = (local: LX.WebDAV.Data, remote: LX.WebDAV.Data) => {
  const localHistoryIds = new Set(local.downloadHistory?.map(item => item.id))
  const localTaskIds = new Set(local.downloadTasks?.map(item => item.id))
  return (remote.downloadTasks?.some(item => localHistoryIds.has(item.id)) === true) ||
    (remote.downloadHistory?.some(item => localTaskIds.has(item.id)) === true)
}
interface Restored { dislike?: string, hashes?: Partial<Record<LX.WebDAV.Section, string>> }
// One bounded remote document. A 304 reuses its parsed data as well as its body.
let cached: { identity: string, file: RemoteFile, snapshot: LX.WebDAV.Snapshot, normalized: LX.WebDAV.Data, validated: Set<LX.WebDAV.Section>, hashes: Partial<Record<LX.WebDAV.Section, string>> } | undefined
let mobileCached: { identity: string, remoteFile: RemoteFile, parsed: ReturnType<typeof parseMobilePlaylists>, hash: string } | undefined
const lastResult = (): LX.WebDAV.Result | null =>
  getStore('webdav-status').get<LX.WebDAV.Result>('lastResult') ??
  getStore('webdav').get<LX.WebDAV.Result>('lastResult') ?? null
const saveLastResult = async(status: LX.WebDAV.Result) => {
  await getStore('webdav-status').set('lastResult', status)
  const storage = getStore('webdav')
  if (storage.has('lastResult')) {
    // Remove the legacy result only once its replacement is durable.
    await storage.update(({ lastResult: _old, ...data }) => data)
  }
}
export const getWebDAVLastResult = async(): Promise<LX.WebDAV.Result | null> => {
  let result = lastResult()
  try {
    const settings = global.lx.appSetting
    const { identity, targets } = syncTargets(settings)
    const pending = getStore('webdav').get<Pending>('pending') ?? {}
    const items: LX.WebDAV.ConflictSnapshot['items'] = {}
    for (const section of selectedItems(settings)) {
      const item = pending[targets[section]]?.[section]
      if (item) items[section] = item
    }
    let cookieConflicts: LX.WebDAV.CookieConflict[] | undefined
    if (settings['sync.webdav.cookies']) {
      const { getCookieConflicts } = await import('./mobileCookies')
      cookieConflicts = getCookieConflicts(targets.cookies)
      if (cookieConflicts.length) {
        items.cookies = cookieConflictVersion(cookieConflicts, hash([targets.cookies, settings['sync.webdav.password']]))
      } else delete items.cookies
    }
    if (Object.keys(items).length) result ??= { operation: 'sync', success: false, error: 'conflict', time: 0, uploaded: [], downloaded: [] }
    return result ? { ...result, conflictSnapshot: { identity, items, ...(cookieConflicts?.length ? { cookieConflicts } : {}) } } : null
  } catch { return result }
}

const backupLocal = async(data: LX.WebDAV.Data) => {
  const name = 'webdav-local-backup'
  const latest = getStore(name)
  if (latest.get('updatedAt')) {
    const previous = getStore(name + '-1')
    if (previous.get('updatedAt')) await getStore(name + '-2').override(previous.snapshot())
    await previous.override(latest.snapshot())
  }
  await latest.override({ type: 'lx-music-webdav', version: 1, updatedAt: Date.now(), data })
}

const applyLocal = async(ignored: readonly string[], data: LX.WebDAV.Data, sections: LX.WebDAV.Section[], revision: string, checkSettings: () => void, localPlaylists?: Lists, playlistWrite?: AppliedPlaylistWrite & { target: string }) => withStoreExclusive(async() => {
  checkSettings()
  const restoreData = data.playlists && localPlaylists ? { ...data, playlists: retainPrivatePlaylists(data.playlists, localPlaylists) } : data
  const config = getStore(STORE_NAMES.APP_SETTINGS)
  const change = data.settings ? mergeSetting(config.get<LX.AppSetting>('setting') ?? global.lx.appSetting, data.settings) : undefined
  const next = change ? { ...config.snapshot(), setting: change.setting } : undefined
  let restored: Restored
  try {
    restored = await global.lx.worker.dbService.webdavRestore(global.lxDataPath, restoreData, next ? [{ name: 'config_v2.json', data: serializePublicConfig(next) }] : [], sections, revision, playlistWrite)
    protectStoreRecovery(null)
  } catch (error) {
    if (String(error).includes('backup:rollback_failed')) protectStoreRecovery(error instanceof Error ? error : new Error(String(error)))
    throw error
  }
  if (next && change) {
    config.acceptCommitted(next)
    restored.hashes = { ...restored.hashes, settings: hash(filterIgnoredSettings(normalizeData({ settings: change.setting }, ['settings']).settings, ignored)) }
  }
  // Notify renderers only after every selected section has committed.
  const notify = (action: () => void) => { try { action() } catch (error) { console.error('WebDAV committed notification failed', errorForTransport(error)) } }
  if (change) notify(() => { global.lx.event_app.config_committed(change.setting, change.updatedSettingKeys, change.updatedSetting) })
  if (restoreData.playlists) notify(() => { global.lx.event_list.list_data_restored(restoreData.playlists!) })
  if (restored.dislike !== undefined) notify(() => { global.lx.event_dislike.dislike_data_restored(restored.dislike!) })
  return restored
})

const connection = (settings: LX.AppSetting, directory: string): LX.WebDAV.Config => ({
  url: settings['sync.webdav.url'],
  username: settings['sync.webdav.username'],
  password: settings['sync.webdav.password'],
  directory,
})

type Pending = Record<string, LX.WebDAV.ConflictSnapshot['items']>
const targetIdentity = (config: LX.WebDAV.Config, fileName?: string) => {
  try {
    return resolveConfig(config, fileName).identity
  } catch {
    // An invalid target must still fence old conflict choices but should not block
    // the independent, valid target. Only the actual read/write reports errors.
    return 'invalid:' + hash([config.url, config.username, config.directory, fileName])
  }
}
const sharedSections = ['userApis', 'cookies'] as const
const selectedItems = (settings: LX.AppSetting): LX.WebDAV.Item[] => [...selectedSections(settings), ...sharedSections.filter(section => settings[`sync.webdav.${section}`])]
const sharedFiles = { playlists: 'playlists.json', userApis: 'user_apis.json', cookies: 'cookies.json' } as const
const independentFiles = { playlists: 'lxm_playlists.json', userApis: 'lxm_user_apis.json', cookies: 'lxm_cookies.json' } as const
const sharedTarget = (settings: LX.AppSetting, section: keyof typeof sharedFiles) => {
  // Older installations already synced playlists with mobile.
  const withMobile = section === 'playlists' ? settings['sync.webdav.playlistsWithMobile'] !== false : settings[`sync.webdav.${section}WithMobile`] === true
  return { config: connection(settings, settings[withMobile ? 'sync.webdav.playlistsDirectory' : 'sync.webdav.directory']), file: (withMobile ? sharedFiles : independentFiles)[section] }
}
const syncTargets = (settings: LX.AppSetting) => {
  const primary = connection(settings, settings['sync.webdav.directory'])
  const playlistTarget = sharedTarget(settings, 'playlists')
  const mobile = playlistTarget.config
  const primaryIdentity = targetIdentity(primary)
  const mobileIdentity = targetIdentity(mobile, playlistTarget.file)
  const targets = Object.fromEntries(selectedItems(settings).map(section => {
    const target = section === 'userApis' || section === 'cookies' ? sharedTarget(settings, section) : undefined
    return [section, hash(target ? targetIdentity(target.config, target.file) : section === 'playlists' ? mobileIdentity : primaryIdentity)]
  })) as Record<LX.WebDAV.Item, string>
  return { primary, mobile, playlistFile: playlistTarget.file, primaryIdentity, mobileIdentity, targets, identity: hash([primaryIdentity, mobileIdentity]) }
}

const ignoreConfig = () => getStore('webdav').get<{ keys: string[], scope?: string }>('ignoredSettings') ?? { keys: [] }
export const getWebDAVIgnoredSettings = () => ignoreConfig().keys

export const updateWebDAVIgnoredSetting = async(key: string, ignored: boolean): Promise<LX.WebDAV.IgnoreState> => {
  if (state.busy || !canIgnoreSetting(key)) throw new WebDAVError('local_changed')
  state.busy = true
  try {
    const current = ignoreConfig()
    key = ignoreSettingKey(key)
    const next = new Set(current.keys)
    if (ignored) next.add(key)
    else next.delete(key)
    const keys = [...next].sort()
    if (hash(keys) === hash([...current.keys].sort())) return { keys }
    const scope = hash(randomUUID())
    const settings = global.lx.appSetting
    const { targets, primaryIdentity } = syncTargets(settings)
    const target = targets.settings
    const storage = getStore('webdav')
    const pending = storage.get<Pending>('pending') ?? {}
    const previous = pending[target]?.settings
    const identity = hash([primaryIdentity, settings['sync.webdav.password']])
    let version: LX.WebDAV.ConflictVersion | undefined
    let rows: LX.WebDAV.SettingConflict[] | undefined
    // An inspected conflict has a local cached snapshot. Ignore requires no server request.
    if (previous && cached?.identity === identity) {
      const local = filterIgnoredSettings(normalizeData({ settings }, ['settings']).settings, keys)
      const remote = filterIgnoredSettings(cached.normalized.settings, keys)
      if (Object.keys(local ?? {}).length && hash(local) !== hash(remote)) {
        version = { local: hash(local), remote: hash(remote), remoteMissing: remote === undefined, base: scope }
        rows = settingConflicts(local, remote)
      }
    }
    for (const items of Object.values(pending)) delete items.settings
    if (version) (pending[target] ??= {}).settings = version
    await storage.update(data => ({ ...data, ignoredSettings: { keys, scope }, pending }))
    return { keys, settings: version, rows }
  } finally { state.busy = false }
}

const conflictRows = <T>(local: T[], remote: T[], key: (value: T) => string, label: (value: T) => string, detail: (value: T) => string) => {
  const left = local.map(key)
  const right = remote.map(key)
  const diff = (values: T[], keys: string[], other: string[]) => {
    const counts = new Map<string, number>()
    for (const id of other) counts.set(id, (counts.get(id) ?? 0) + 1)
    const rows: T[] = []
    for (const [index, id] of keys.entries()) {
      const count = counts.get(id) ?? 0
      if (count) counts.set(id, count - 1)
      else if (rows.length < 15) rows.push(values[index])
    }
    return rows
  }
  const localRows = diff(local, left, right)
  const remoteRows = diff(remote, right, left)
  if (!localRows.length && !remoteRows.length) {
    const first = left.findIndex((id, index) => id !== right[index])
    if (first >= 0) {
      localRows.push(local[first])
      remoteRows.push(remote[first])
    }
  }
  const result = { local: localRows.map(label), remote: remoteRows.map(label) }
  for (const [i, row] of localRows.entries()) {
    if (i >= remoteRows.length || result.local[i] !== result.remote[i]) continue
    const before = detail(row)
    const after = detail(remoteRows[i])
    let first = 0
    while (first < before.length && before[first] === after[first]) first++
    const start = Math.max(0, first - 32)
    const excerpt = (value: string) => `${start ? '…' : ''}${value.slice(start, first + 45)}${value.length > first + 45 ? '…' : ''}`
    result.local[i] += ` · ${excerpt(before)}`
    result.remote[i] += ` · ${excerpt(after)}`
  }
  return result
}

const conflictDetail = (section: LX.WebDAV.Section, local: LX.WebDAV.Data, remote: LX.WebDAV.Data) => {
  if (section === 'dislike') {
    const lines = (raw?: string) => raw ? raw.split('\n') : []
    return conflictRows(lines(local.dislike), lines(remote.dislike), value => value, value => value.slice(0, 120) || '—', value => value)
  }
  if (section === 'downloadHistory' || section === 'downloadTasks') {
    return conflictRows(local[section] ?? [], remote[section] ?? [], hash, ({ id, metadata, status }) =>
      `${metadata.musicInfo.name.slice(0, 80)} · ${metadata.musicInfo.singer.slice(0, 80)} · ${metadata.quality} · ${metadata.fileName.slice(0, 80)} · ${status} · ${id.slice(-32)}`,
    value => JSON.stringify(value),
    )
  }
  const list = (data: LX.WebDAV.Data): string[] => {
    switch (section) {
      case 'playlists':
        return data.playlists ? [
          `♫ ${data.playlists.defaultList.length} / ♥ ${data.playlists.loveList.length}`,
          ...data.playlists.userList.slice(0, 15).map(item => `${item.name.slice(0, 120)} (${item.list.length})`),
        ] : []
      case 'settings':
        return Object.entries(data.settings ?? {}).filter(([key]) => local.settings?.[key as keyof LX.AppSetting] !== remote.settings?.[key as keyof LX.AppSetting])
          .slice(0, 25).map(([key, value]) => `${key}: ${String(value).slice(0, 120)}`)
    }
  }
  return { local: list(local), remote: list(remote) }
}

const recordError = (result: LX.WebDAV.Result, error: unknown, sections?: LX.WebDAV.Item[]) => {
  const known = error instanceof WebDAVError
  const { code } = known ? { code: error.code } : getErrorInfo(error)
  const errorCode = known || ['local_changed', 'downloads_running', 'invalid_data'].includes(code) ? code as LX.WebDAV.ErrorCode : 'local_error'
  if (sections?.length) (result.failures ??= []).push({ sections, error: errorCode })
  if (result.error) return
  result.error = errorCode
  result.sections = known ? error.sections ?? sections : sections
  if (known) {
    result.statusCode = error.statusCode
    if (error.request) result.request = error.request
    else if (error.cause) result.diagnostic = errorForTransport(error.cause).message
  } else result.diagnostic = errorForTransport(error).message
}

const cookieConflictVersion = (rows: LX.WebDAV.CookieConflict[], fence: string): LX.WebDAV.ConflictVersion => ({
  local: hash(rows.map(row => [row.platform, row.localHash])),
  remote: hash(rows.map(row => [row.platform, row.remoteHash])),
  remoteMissing: false,
  target: fence,
})
const syncAdditionalItems = async(settings: LX.AppSetting, result: LX.WebDAV.Result, operation: LX.WebDAV.Operation,
  resolution: LX.WebDAV.Resolution | undefined, identity: string, targets: Record<LX.WebDAV.Item, string>) => {
  const sections = sharedSections.filter(section => settings[`sync.webdav.${section}`])
  if (!sections.length) return
  const storage = getStore('webdav')
  const items = result.conflictSnapshot?.items ?? {}
  for (const section of sections) {
    const target = targets[section]
    const { config, file } = sharedTarget(settings, section)
    const fence = hash([target, config.password])
    const isCurrent = () => {
      const current = global.lx.appSetting
      if (!current['sync.webdav.enable'] || !current[`sync.webdav.${section}`]) return false
      const next = sharedTarget(current, section)
      return fence === hash([hash(targetIdentity(next.config, next.file)), next.config.password])
    }
    const pending = storage.get<Pending>('pending')?.[target]?.[section]
    if (pending) items[section] = pending
    const side = resolution?.selection[section]
    try {
      if (operation === 'resolve' && !side && !(section === 'cookies' && Object.keys(resolution?.cookieChoices ?? {}).length)) {
        if (section === 'cookies') {
          const { getCookieConflicts } = await import('./mobileCookies')
          const remaining = getCookieConflicts(target)
          result.cookieConflicts = remaining
          if (remaining.length) items.cookies = cookieConflictVersion(remaining, fence)
        }
        continue
      }
      const expected = resolution?.expected.items[section]
      if (!isCurrent() || (operation === 'resolve' && expected?.target !== fence)) throw new WebDAVError('local_changed')
      const client = createClient(config, file)
      let conflict: LX.WebDAV.ConflictVersion | undefined
      if (section === 'userApis') {
        const { syncMobileSources } = await import('./mobileSources')
        const outcome = await syncMobileSources({client, target, confirmTarget: fence, operation, isCurrent,
          resolution: side && expected ? {side, expected} : undefined})
        if (outcome.uploaded) result.uploaded.push(section)
        if (outcome.downloaded) result.downloaded.push(section)
        if (outcome.conflict) {
          conflict = { ...outcome.conflict, target: fence }
          ;(result.conflictDetails ??= {})[section] = outcome.details ?? {local: [], remote: []}
        }
      } else {
        const { syncCookieFile, getCookieConflicts } = await import('./mobileCookies')
        const outcome = await syncCookieFile({client, target, mode: operation, isCurrent,
          choices: resolution?.cookieChoices, expected: resolution?.expected.cookieConflicts})
        if (outcome.uploaded) result.uploaded.push(section)
        if (outcome.downloaded) result.downloaded.push(section)
        const conflicts = getCookieConflicts(target)
        result.cookieConflicts = conflicts
        if (conflicts.length) conflict = cookieConflictVersion(conflicts, fence)
        if (outcome.failed) recordError(result, new WebDAVError(outcome.error ?? 'network'), [section])
        if (outcome.skipped?.length) {
          result.cookieSkipped = outcome.skipped
          recordError(result, new WebDAVError('cookie_direction', [section]), [section])
        }
      }
      if (!isCurrent()) throw new WebDAVError('local_changed')
      if (conflict) {
        items[section] = conflict
        if (operation !== 'inspect' && !result.error) recordError(result, new WebDAVError('conflict', [section]))
      } else delete items[section]
      if (hash(pending) !== hash(conflict)) await storage.update(data => {
        const next = (data.pending ?? {}) as Pending
        if (conflict) (next[target] ??= {})[section] = conflict
        else if (next[target]) delete next[target][section]
        return { ...data, pending: next }
      })
    } catch (error) {
      recordError(result, error, [section])
    }
  }
  result.conflictSnapshot = { ...result.conflictSnapshot, identity, items, ...(result.cookieConflicts?.length ? { cookieConflicts: result.cookieConflicts } : {}) }
}

export const runWebDAV = async(operation: LX.WebDAV.Operation, resolution?: LX.WebDAV.Resolution, skipDownloadRestore = false, testConfig?: LX.WebDAV.ConnectionConfig): Promise<LX.WebDAV.Result> => {
  const result: LX.WebDAV.Result = { success: false, operation, time: Date.now(), uploaded: [], downloaded: [] }
  if (state.busy) return { ...result, error: 'busy' }
  state.busy = true
  let additionalRun: (() => Promise<void>) | undefined
  try {
    const settings = { ...global.lx.appSetting }
    if (!['test', 'sync', 'upload', 'download', 'inspect', 'resolve'].includes(operation) || (operation === 'resolve' && !resolution) || (testConfig && operation !== 'test')) throw new WebDAVError('invalid_config')
    if (operation !== 'test' && !settings['sync.webdav.enable']) throw new WebDAVError('disabled')
    if (testConfig) {
      settings['sync.webdav.url'] = testConfig.url
      settings['sync.webdav.username'] = testConfig.username
      settings['sync.webdav.password'] = testConfig.password
      settings['sync.webdav.directory'] = testConfig.directory
      settings['sync.webdav.playlistsDirectory'] = testConfig.playlistsDirectory
    }
    const { primary, mobile, playlistFile, primaryIdentity, mobileIdentity, targets, identity } = syncTargets(settings)
    if (operation !== 'test' && sharedSections.some(section => settings[`sync.webdav.${section}`]))
      additionalRun = () => syncAdditionalItems(settings, result, operation, resolution, identity, targets)
    if (operation === 'test') {
      const clients = selectedItems(settings).map(section => {
        if (section === 'playlists' || section === 'userApis' || section === 'cookies') {
          const target = sharedTarget(settings, section)
          return createClient(target.config, target.file)
        }
        return createClient(primary)
      })
      if (!clients.length) clients.push(createClient(primary))
      const tested = new Set<string>()
      for (const client of clients) {
        if (tested.has(client.directory)) continue
        await client.test()
        tested.add(client.directory)
      }
      const sections = selectedSections(settings)
      const primarySections = sections.filter(section => section !== 'playlists')
      if (sections.includes('playlists')) {
        const remote = await createClient(mobile, playlistFile).read()
        if (remote.content != null) parseMobilePlaylists(remote.content)
      }
      if (primarySections.length) {
        const remote = await createClient(primary).read()
        if (remote.content != null) validateData(parseSnapshot(remote.content).data, primarySections)
      }
    } else if (selectedSections(settings).length) {
      let primaryClient: ReturnType<typeof createClient> | undefined
      let playlistClient: ReturnType<typeof createClient> | undefined
      const client = () => primaryClient ??= createClient(primary)
      const mobileClient = () => playlistClient ??= createClient(mobile, playlistFile)
      let sections = selectedSections(settings)
      const configuredSections = sections
      let primarySections = sections.filter(section => section !== 'playlists')
      let syncPlaylists = sections.includes('playlists')
      const manual = operation === 'upload' || operation === 'download'
      const independent = operation === 'sync' || operation === 'resolve'
      const verifyFresh = operation === 'inspect' || operation === 'resolve'
      const storage = getStore('webdav')
      const { keys: ignored, scope: ignoreScope } = ignoreConfig()
      const cacheIdentity = hash([primaryIdentity, settings['sync.webdav.password']])
      const mobileCacheIdentity = hash([mobileIdentity, settings['sync.webdav.password']])
      if (cached?.identity !== cacheIdentity) cached = undefined
      if (mobileCached?.identity !== mobileCacheIdentity) mobileCached = undefined
      const baseline = storage.get<{ identity: string, data: Baseline }>('baseline')
      const legacy = baseline?.identity === identity || baseline?.identity === hash(primaryIdentity) ? baseline.data : {}
      const baselines = storage.get<Record<string, Baseline>>('baselineTargets') ?? {}
      const pending = storage.get<Pending>('pending') ?? {}
      const previous: Baseline = Object.fromEntries(sections.map(section => [
        section, baselines[targets[section]]?.[section] ?? (section !== 'playlists' || playlistFile === 'playlists.json' ? legacy[section] : undefined),
      ]))
      const changedScope = ignoreScope !== previous.settings?.scope
      const next = { ...previous }
      const dirty = new Set<'baseline' | 'baselineTargets' | 'pending' | 'playlistBases'>()
      const samePair = (a: Baseline[LX.WebDAV.Section], b: Baseline[LX.WebDAV.Section]) =>
        a?.local === b?.local && a?.remote === b?.remote && a?.scope === b?.scope
      if (baseline?.identity !== identity || Object.keys({ ...baseline?.data, ...next }).some(key =>
        !samePair(baseline?.data[key as LX.WebDAV.Section], next[key as LX.WebDAV.Section]))) dirty.add('baseline')
      const setBaseline = (section: LX.WebDAV.Section, value: NonNullable<Baseline[LX.WebDAV.Section]>) => {
        if (section === 'settings' && ignoreScope) value = { ...value, scope: ignoreScope }
        if (!samePair(next[section], value)) {
          next[section] = value
          dirty.add('baseline')
        }
        const target = targets[section]
        if (!samePair(baselines[target]?.[section], value)) {
          (baselines[target] ??= {})[section] = value
          dirty.add('baselineTargets')
        }
      }
      const playlistTarget = targets.playlists
      const playlistConfirmTarget = hash([playlistTarget, settings['sync.webdav.password']])
      const playlistBases = syncPlaylists ? storage.get<Record<string, PlaylistBase>>('playlistBases') ?? {} : {}
      let playlistWrites = syncPlaylists ? storage.get<Record<string, PendingPlaylistWrite>>('playlistWrites') ?? {} : {}
      let playlistWrite: PendingPlaylistWrite | undefined = playlistWrites[playlistTarget]
      const persistWrite = async(value?: PendingPlaylistWrite) => {
        const { [playlistTarget]: _existing, ...updated } = playlistWrites
        if (value) updated[playlistTarget] = value
        await storage.set('playlistWrites', updated)
        playlistWrites = updated
        playlistWrite = value
      }
      const captured = await global.lx.worker.dbService.webdavRead(sections, playlistWrite ? playlistTarget : undefined)
      const raw = { ...captured.data, ...(sections.includes('settings') ? { settings } : {}) }
      const sharedRaw = raw.playlists ? { ...raw, playlists: sharedPlaylistData(raw.playlists) } : raw
      const validSection = (data: LX.WebDAV.Data, section: LX.WebDAV.Section) => {
        try {
          validateData(data, [section])
          return true
        } catch (error) {
          if (manual) throw error
          recordError(result, error, [section])
          return false
        }
      }
      const retainValid = <T extends LX.WebDAV.Section>(items: T[], data: LX.WebDAV.Data, alreadyValidated = new Set<LX.WebDAV.Section>()) => {
        const valid = items.filter(section => alreadyValidated.has(section) || validSection(data, section))
        // Only the paired download categories depend on each other while migrating a task to history.
        if (downloadSections.every(section => configuredSections.includes(section)) &&
          !downloadSections.every(section => valid.some(item => item === section))) {
          for (const section of valid.filter(isDownloadSection)) recordError(result, new WebDAVError('invalid_data', [section]), [section])
          return valid.filter(section => !isDownloadSection(section))
        }
        return valid
      }
      sections = retainValid(sections, sharedRaw)
      primarySections = primarySections.filter(section => sections.includes(section))
      syncPlaylists = sections.includes('playlists')
      const local = normalizeData(sharedRaw, sections)
      if (local.settings) {
        local.settings = filterIgnoredSettings(local.settings, ignored)
        if (!Object.keys(local.settings!).length) {
          primarySections = primarySections.filter(section => section !== 'settings')
          sections = sections.filter(section => section !== 'settings')
        }
      }
      const localHashes = Object.fromEntries(sections.map(section => [section, hash(local[section])]))
      let mobileFile: RemoteFile | undefined
      let mobileParsed: ReturnType<typeof parseMobilePlaylists> | undefined
      if (syncPlaylists) {
        try {
          mobileFile = await mobileClient().read(verifyFresh || playlistWrite ? undefined : mobileCached?.remoteFile)
          mobileParsed = mobileFile.unchanged && mobileCached ? mobileCached.parsed : mobileFile.content == null ? undefined : parseMobilePlaylists(mobileFile.content)
          mobileCached = mobileFile.content != null && mobileParsed ? {
            identity: mobileCacheIdentity, remoteFile: mobileFile, parsed: mobileParsed,
            hash: mobileFile.unchanged && mobileCached ? mobileCached.hash : hash(mobileParsed.playlists),
          } : undefined
        } catch (error) {
          mobileCached = undefined
          if (manual) throw error
          recordError(result, error, ['playlists'])
          syncPlaylists = false
        }
      }
      let remoteFile: RemoteFile = { content: null }
      let remote: LX.WebDAV.Snapshot = { type: 'lx-music-webdav', version: 1, updatedAt: 0, data: {} }
      let normalized: LX.WebDAV.Data = {}
      let validated = new Set<LX.WebDAV.Section>()
      let legacyPlaylists: LX.Sync.List.ListData | undefined
      const canReadLegacy = syncPlaylists && !mobileParsed && !previous.playlists && !Object.values(baselines).some(base => base.playlists) &&
        (!playlistWrite || (!playlistWrite.confirmed && playlistWrite.beforeRemoteMissing && !playlistWrite.retry))
      const readPrimary = primarySections.length > 0 || canReadLegacy
      if (readPrimary) {
        try {
          remoteFile = await client().read(verifyFresh ? undefined : cached?.file)
          remote = remoteFile.unchanged && cached ? cached.snapshot : remoteFile.content == null ? remote : parseSnapshot(remoteFile.content)
          normalized = remoteFile.unchanged && cached ? cached.normalized : {}
          validated = remoteFile.unchanged && cached ? cached.validated : new Set<LX.WebDAV.Section>()
          primarySections = retainValid(primarySections, remote.data, validated)
          const unchecked = primarySections.filter(section => !validated.has(section))
          Object.assign(normalized, normalizeData(remote.data, unchecked))
          for (const section of unchecked) validated.add(section)
          cached = { identity: cacheIdentity, file: remoteFile, snapshot: remote, normalized, validated, hashes: remoteFile.unchanged && cached ? cached.hashes : {} }
        } catch (error) {
          cached = undefined
          if (manual) throw error
          recordError(result, error, [...primarySections, ...(canReadLegacy ? ['playlists' as const] : [])])
          primarySections = []
          if (canReadLegacy) syncPlaylists = false
        }
      }
      if (syncPlaylists && canReadLegacy && remote.data.playlists !== undefined) {
        try {
          // The legacy field is only relevant while the mobile document is absent.
          const rawPlaylists = remote.data.playlists
          if (!rawPlaylists || !Array.isArray(rawPlaylists.userList) || rawPlaylists.userList.some(list => !list || typeof list !== 'object')) throw new WebDAVError('invalid_data', ['playlists'])
          legacyPlaylists = sharedPlaylistData(rawPlaylists)
          validateData({ playlists: legacyPlaylists }, ['playlists'])
          legacyPlaylists = normalizePlaylists(legacyPlaylists)
        } catch (error) {
          if (manual) throw error
          recordError(result, error, ['playlists'])
          syncPlaylists = false
        }
      }
      sections = configuredSections.filter(section => section === 'playlists' ? syncPlaylists : primarySections.includes(section))
      const remoteData: LX.WebDAV.Data = { ...Object.fromEntries(primarySections.map(section => [section, normalized[section]])), ...(syncPlaylists ? { playlists: mobileParsed?.playlists ?? legacyPlaylists } : {}) }
      remoteData.settings = filterIgnoredSettings(remoteData.settings, ignored)
      const missingPrimary = primarySections.length > 0 && remoteFile.content == null
      const missingPlaylists = syncPlaylists && !remoteData.playlists && primarySections.length === 0
      if (operation === 'download' && (missingPrimary || missingPlaylists)) throw new WebDAVError('missing_remote')
      const remoteHashes = remoteFile.unchanged && cached ? { ...cached.hashes } : {}
      if (syncPlaylists) remoteHashes.playlists = mobileCached?.hash ?? hash(remoteData.playlists)
      if (sections.includes('settings') && ignoreScope) remoteHashes.settings = hash(remoteData.settings)
      for (const section of sections) remoteHashes[section] ??= hash(remoteData[section])
      if (readPrimary && cached) {
        const { playlists: _playlists, ...primaryHashes } = remoteHashes
        cached.hashes = primaryHashes
      }
      const hashes: Baseline = Object.fromEntries(sections.map(section => [section, { local: localHashes[section], remote: remoteHashes[section]! }]))
      const plan = planSync(manual ? operation : 'sync', local, remoteData, previous, primarySections, hashes, changedScope)
      const base = playlistBases[playlistTarget]
      const usableBase = base && base.local === previous.playlists?.local && base.remote === previous.playlists?.remote ? base : undefined
      const playlistVersion = () => hash([usableBase, playlistWrite, captured.appliedPlaylistWrite?.id])
      const playlist = syncPlaylists && local.playlists ? planPlaylists({
        operation, local: local.playlists, remote: remoteData.playlists, hashes: hashes.playlists!,
        previous: previous.playlists, base: usableBase, pending: playlistWrite,
        pendingConflict: !!pending[playlistTarget]?.playlists, applied: captured.appliedPlaylistWrite,
        migrating: mobileFile?.content == null && remoteData.playlists !== undefined, containsPrivate: mobileParsed?.containsPrivate === true,
      }) : undefined
      if (playlist?.missing) plan.missing.unshift('playlists')
      if (plan.missing.length) throw new WebDAVError('missing_sections', plan.missing)
      const conflicts = new Set<LX.WebDAV.Section>()
      if (playlist?.conflict) conflicts.add('playlists')
      for (const section of primarySections) {
        if (plan.conflicts.includes(section) || (!manual && pending[targets[section]]?.[section] && localHashes[section] !== remoteHashes[section])) conflicts.add(section)
      }
      let fineDetails = playlist?.details
      let playlistExecution = playlist?.execution

      // A task can become history without changing ID. Restoring only one side
      // of that move can suppress the incoming row, then delete the retained one.
      const coupledDownloads = !manual && downloadSections.every(section => sections.includes(section)) &&
        hasDownloadTransition(local, remoteData) &&
        (downloadSections.some(section => conflicts.has(section)) ||
          ([plan.upload, plan.download].some(direction => direction.some(isDownloadSection)) &&
            ![plan.upload, plan.download].some(direction => downloadSections.every(section => direction.includes(section)))))
      if (coupledDownloads) for (const section of downloadSections) conflicts.add(section)
      const version = (section: LX.WebDAV.Section): LX.WebDAV.ConflictVersion => ({
        local: localHashes[section],
        remote: remoteHashes[section]!,
        remoteMissing: remoteData[section] === undefined,
        ...(section === 'playlists' ? { target: playlistConfirmTarget, base: playlistVersion() } : section === 'settings' && ignoreScope ? { base: ignoreScope } : {}),
      })
      const setPending = (section: LX.WebDAV.Section, value?: LX.WebDAV.ConflictVersion) => {
        const target = targets[section]
        const old = pending[target]?.[section]
        if (value) {
          if (samePair(old, value) && old?.remoteMissing === value.remoteMissing &&
            old?.target === value.target && old?.base === value.base) return
          (pending[target] ??= {})[section] = value
        } else {
          if (!old) return
          delete pending[target][section]
        }
        dirty.add('pending')
      }
      for (const section of sections) {
        if (conflicts.has(section)) setPending(section, version(section))
        else if (localHashes[section] === remoteHashes[section] || (section === 'playlists' && playlist?.clearsPending)) setPending(section)
      }
      const publishConflicts = () => {
        const items: LX.WebDAV.ConflictSnapshot['items'] = {}
        const details: NonNullable<LX.WebDAV.Result['conflictDetails']> = {}
        for (const section of configuredSections.filter(item => !sections.includes(item))) {
          const existing = pending[targets[section]]?.[section]
          if (existing) items[section] = existing
        }
        for (const section of conflicts) {
          items[section] = pending[targets[section]]?.[section] ?? version(section)
          if (operation === 'inspect' || operation === 'resolve') {
            details[section] = conflictDetail(section, local, remoteData)
            if (section === 'settings') result.settingConflicts = settingConflicts(local.settings, remoteData.settings)
          }
        }
        result.conflictSnapshot = { identity, items, ...(coupledDownloads && downloadSections.every(section => conflicts.has(section)) ? { coupledDownloads: true } : {}) }
        result.conflictDetails = details
        if (conflicts.has('playlists') && (operation === 'inspect' || operation === 'resolve')) {
          result.playlistConflicts = fineDetails
          if (playlist?.summary) result.playlistMergeSummary = playlist.summary
        }
        if ((operation === 'inspect' || operation === 'resolve') && conflicts.has('playlists') && local.playlists && remoteData.playlists) {
          result.diff = playlistDiff(local.playlists, remoteData.playlists)
          if (!result.diff.total && localHashes.playlists !== remoteHashes.playlists) {
            result.diff = { total: 1, changes: [{ kind: 'changed', scope: SYNC_DIFF_PLAYLIST_SCOPE, scopeKind: 'playlist', before: '', after: '歌曲信息存在差异', detailKind: 'metadata' }] }
          }
        }
      }
      const upload = plan.upload.filter(section => !conflicts.has(section))
      const download = plan.download.filter(section => !conflicts.has(section))
      if (operation === 'resolve' || operation === 'inspect') {
        upload.length = 0
        download.length = 0
      }
      if (operation === 'resolve' && resolution) {
        const chosen = Object.keys(resolution.selection).filter(section => section !== 'userApis' && section !== 'cookies') as LX.WebDAV.Section[]
        if (resolution.playlistChoices && !chosen.includes('playlists')) chosen.push('playlists')
        const matches = (section: LX.WebDAV.Section, direction?: 'local' | 'remote') => {
          if (!sections.includes(section)) return false
          const expected = resolution.expected.items[section]
          const current = version(section)
          const sameTarget = section === 'playlists' && expected?.target !== undefined
            ? expected.target === current.target && expected.base === current.base
            : resolution.expected.identity === identity && (section !== 'playlists' || !fineDetails)
          return !!expected && sameTarget && expected.local === current.local && expected.remote === current.remote &&
            expected.remoteMissing === current.remoteMissing && (section !== 'settings' || expected.base === current.base) && (direction !== 'remote' || !current.remoteMissing)
        }
        const linkedChoice = coupledDownloads || resolution.expected.coupledDownloads === true
        if (chosen.some(isDownloadSection) && linkedChoice) {
          const direction = resolution.selection.downloadHistory
          if (!coupledDownloads || !resolution.expected.coupledDownloads || !direction ||
            direction !== resolution.selection.downloadTasks || !downloadSections.every(section => matches(section, direction))) {
            recordError(result, new WebDAVError('remote_changed'), [...downloadSections])
          } else {
            (direction === 'local' ? upload : download).push(...downloadSections)
          }
        }
        for (const section of chosen) {
          if (linkedChoice && isDownloadSection(section)) continue
          const direction = resolution.selection[section]
          if (!matches(section, direction) || (section === 'playlists' && !conflicts.has(section))) {
            recordError(result, new WebDAVError('remote_changed'), [section])
            continue
          }
          if (!conflicts.has(section)) continue
          if (section === 'playlists') {
            playlistExecution = playlist?.resolve(direction, new Map(Object.entries(resolution.playlistChoices ?? {})))
            if (!playlistExecution) recordError(result, new WebDAVError('remote_changed'), [section])
          } else if (direction === 'local') upload.push(section)
          else if (direction === 'remote') download.push(section)
          else recordError(result, new WebDAVError('remote_changed'), [section])
        }
      }

      if (skipDownloadRestore && independent) {
        const blocked: LX.WebDAV.Section[] = download.filter(section => section === 'downloadHistory' || section === 'downloadTasks')
        if (blocked.length) {
          recordError(result, new WebDAVError('downloads_running'), blocked)
          download.splice(0, download.length, ...download.filter(section => !blocked.includes(section)))
        }
      }

      const checkTarget = () => {
        if ((Object.keys(settings) as Array<keyof LX.AppSetting>).some(key => key.startsWith('sync.webdav.') && settings[key] !== global.lx.appSetting[key])) throw new WebDAVError('local_changed')
      }
      const checkPlaylistTarget = () => {
        const current = global.lx.appSetting
        if (!current['sync.webdav.enable'] || !current['sync.webdav.playlists'] ||
            hash([hash(targetIdentity(sharedTarget(current, 'playlists').config, sharedTarget(current, 'playlists').file)), current['sync.webdav.password']]) !== playlistConfirmTarget) throw new WebDAVError('local_changed')
      }
      const checkGroupTarget = (group: LX.WebDAV.Section[]) => { group.length === 1 && group[0] === 'playlists' ? checkPlaylistTarget() : checkTarget() }
      const checkSettings = () => {
        checkTarget()
        if (hash(filterIgnoredSettings(normalizeData({ settings: global.lx.appSetting }, ['settings']).settings, ignored)) !== localHashes.settings) throw new WebDAVError('local_changed')
      }
      const checkLocal = async(group: LX.WebDAV.Section[]) => {
        const check = group.includes('settings') ? checkSettings : () => { checkGroupTarget(group) }
        check()
        if (group.some(section => section !== 'settings')) {
          if (await global.lx.worker.dbService.webdavRevision(group) !== expectedRevision(group)) throw new WebDAVError('local_changed')
          check()
        }
      }
      const expectedRevision = (group: LX.WebDAV.Section[]) => {
        if (!independent) return captured.revision
        // Each section revision is a projection of the same serialized worker revision.
        const revisions = new Set(sections.filter(section => group.includes(section)).map(section => captured.revisions[section]))
        if (revisions.size === 1) return revisions.values().next().value!
        return JSON.stringify(Object.assign({}, ...Array.from(revisions, value => JSON.parse(value))))
      }
      const safeRun = async(group: LX.WebDAV.Section[], run: () => Promise<void>) => {
        if (!group.length) return
        try {
          await checkLocal(independent ? group : sections)
          await run()
        } catch (error) {
          if (!independent) throw error
          recordError(result, error, group)
        }
      }
      const flushRecords = async() => {
        const values = { playlistBases, baselineTargets: baselines, baseline: { identity, data: next }, pending }
        const keys = [...dirty]
        await storage.update(data => {
          for (const key of keys) data[key] = values[key]
          return data
        })
        for (const key of keys) dirty.delete(key)
      }
      const completed = async(group: LX.WebDAV.Section[], restored?: Restored, snapshot?: PlaylistBase) => {
        for (const section of group) {
          const value = restored
            ? { local: restored.hashes?.[section] ?? (section === 'dislike' ? hash(restored.dislike) : remoteHashes[section]!), remote: remoteHashes[section]! }
            : { local: localHashes[section], remote: section === 'playlists' ? remoteHashes.playlists! : localHashes[section] }
          setBaseline(section, value)
          if (section === 'playlists' && snapshot && !samePair(playlistBases[playlistTarget], value)) {
            playlistBases[playlistTarget] = { ...snapshot, ...value }
            dirty.add('playlistBases')
          }
          conflicts.delete(section)
          setPending(section)
        }
        if (dirty.size) await flushRecords()
        if (group.includes('playlists')) {
          if (playlistWrite) await persistWrite()
          if (playlistExecution?.merged) result.playlistsMerged = true
        }
      }

      if (operation !== 'inspect') {
        for (const section of sections) {
          if (section === 'settings' && changedScope && localHashes.settings !== remoteHashes.settings) continue
          const value = section !== 'playlists' && localHashes[section] === remoteHashes[section] ? hashes[section] : next[section]
          if (value) setBaseline(section, value)
        }
        if (independent && dirty.size) await flushRecords()
        let playlistApply: (AppliedPlaylistWrite & { target: string }) | undefined
        if (playlistExecution) {
          const { content: chosen, contentHash, upload: write, restore, snapshot, receipt } = playlistExecution
          await safeRun(['playlists'], async() => {
            if (write) {
              const content = JSON.stringify(buildMobilePlaylists(mobileParsed?.file, chosen))
              const priorWrite = playlistWrite
              const prepared: PendingPlaylistWrite = {
                id: randomUUID(), confirmed: false, ...receipt!,
                beforeRemoteMissing: mobileFile?.content == null,
              }
              await persistWrite(prepared)
              try {
                await checkLocal(independent ? ['playlists'] : sections)
              } catch (error) {
                await persistWrite(priorWrite)
                throw error
              }
              let file: RemoteFile
              try {
                file = await mobileClient().write(content, mobileFile!, () => checkLocal(independent ? ['playlists'] : sections))
              } catch (error) {
                if (error instanceof WebDAVError && !error.uncertainWrite && (error.code === 'remote_changed' || error.code === 'missing_validator')) {
                  await persistWrite(priorWrite)
                  if (error.code === 'remote_changed') {
                    mobileCached = undefined
                    await (async() => {
                      const fresh = await mobileClient().read()
                      remoteData.playlists = fresh.content == null ? undefined : parseMobilePlaylists(fresh.content).playlists
                      refreshConflict('playlists')
                      fineDetails = undefined
                    })().catch(() => {})
                  }
                }
                throw error
              }
              await persistWrite({ ...prepared, confirmed: true })
              mobileCached = { identity: mobileCacheIdentity, remoteFile: file, parsed: parseMobilePlaylists(content), hash: contentHash }
              result.uploaded.push('playlists')
              await checkLocal(independent ? ['playlists'] : sections)
              remoteHashes.playlists = contentHash
            }
            if (restore) {
              if (!playlistWrite) {
                // The same receipt covers a committed local restore whose reply is lost.
                await persistWrite({
                  id: randomUUID(), confirmed: true, ...receipt!, beforeRemoteMissing: false,
                })
              }
              playlistApply = { id: playlistWrite!.id, target: playlistTarget, base: snapshot }
              remoteData.playlists = chosen
            } else await completed(['playlists'], undefined, snapshot)
          })
        }
        const primaryUpload = upload
        if (primaryUpload.length) {
          try {
            let unchanged = primaryUpload
            const checkUpload = () => checkLocal(independent ? unchanged : sections)
            try {
              await checkUpload()
            } catch (error) {
              if (!independent) throw error
              unchanged = []
              const groups = [primaryUpload.filter(isDownloadSection), ...primaryUpload.filter(section => !isDownloadSection(section)).map(section => [section])]
              for (const group of groups) await safeRun(group, async() => { unchanged.push(...group) })
              if (unchanged.length) await checkUpload()
            }
            if (unchanged.length) {
              const values = Object.fromEntries(unchanged.map(section => [section, local[section]]))
              if (unchanged.includes('settings') && ignored.length) values.settings = mergeIgnoredCloudSettings(local.settings!, remote.data.settings)
              const snapshot: LX.WebDAV.Snapshot = { ...remote, updatedAt: Date.now(), data: { ...remote.data, ...values } }
              const file = await client().write(JSON.stringify(snapshot), remoteFile, checkUpload)
              cached = { identity: cacheIdentity, file, snapshot, normalized: { ...normalized, ...values, ...(unchanged.includes('settings') && ignored.length ? normalizeData(snapshot.data, ['settings']) : {}) }, validated, hashes: { ...cached?.hashes, ...Object.fromEntries(unchanged.map(section => [section, localHashes[section]])) } }
              result.uploaded.push(...unchanged)
              await completed(unchanged)
            }
          } catch (error) {
            if (error instanceof WebDAVError && error.uncertainWrite) {
              cached = undefined
              // The old document cannot safely be restored; independent playlists still can.
              download.length = 0
            } else if (error instanceof WebDAVError && error.code === 'remote_changed') {
              cached = undefined
              download.length = 0
              await (async() => {
                const fresh = await client().read()
                const data = fresh.content == null ? {} : parseSnapshot(fresh.content).data
                validateData(data, primarySections)
                Object.assign(remoteData, Object.fromEntries(primarySections.map(section => [section, normalizeData(data, [section])[section]])))
                remoteData.settings = filterIgnoredSettings(remoteData.settings, ignored)
                for (const section of primarySections) if (remoteHashes[section] !== hash(remoteData[section])) refreshConflict(section)
              })().catch(() => {})
            }
            if (!independent) throw error
            recordError(result, error, primaryUpload)
          }
        }
        const restoreSections = playlistApply ? [...download, 'playlists' as const] : download
        if (restoreSections.length) {
          await backupLocal(Object.fromEntries(restoreSections.map(section => [section, section === 'settings' ? normalizeData(raw, ['settings']).settings : raw[section]])))
          const groups = independent
            ? [restoreSections.filter(isDownloadSection), ...restoreSections.filter(section => !isDownloadSection(section)).map(section => [section])]
            : [restoreSections]
          for (const group of groups) {
            await safeRun(group, async() => {
              const restored = await applyLocal(ignored,
                Object.fromEntries(group.map(section => [section, remoteData[section]])),
                independent ? group : sections, expectedRevision(independent ? group : sections),
                group.includes('settings') ? checkSettings : () => { checkGroupTarget(group) }, raw.playlists, group.includes('playlists') ? playlistApply : undefined,
              )
              result.downloaded.push(...group)
              await completed(group, restored, group.includes('playlists') ? playlistExecution?.snapshot : undefined)
            })
          }
        }
        if (dirty.size) await flushRecords()
      } else if (dirty.has('pending')) {
        await storage.set('pending', pending)
      }
      publishConflicts()
      if (conflicts.size && !result.error && operation !== 'inspect') recordError(result, new WebDAVError('conflict', Array.from(conflicts)))

      function refreshConflict(section: LX.WebDAV.Section) {
        remoteHashes[section] = hash(remoteData[section])
        if (localHashes[section] !== remoteHashes[section] && (conflicts.has(section) ||
          planSync('sync', local, remoteData, previous, [section], undefined, changedScope).conflicts.length)) {
          conflicts.add(section)
          setPending(section, version(section))
        } else if (localHashes[section] === remoteHashes[section]) {
          conflicts.delete(section)
          setPending(section)
        }
      }
      const order = selectedItems(settings)
      result.uploaded.sort((a, b) => order.indexOf(a) - order.indexOf(b))
      result.downloaded.sort((a, b) => order.indexOf(a) - order.indexOf(b))
    } else if (!additionalRun) throw new WebDAVError('empty_selection')
  } catch (error) {
    recordError(result, error)
  }
  // Dedicated files run independently of the ordinary snapshot/database.
  if (additionalRun) {
    try { await additionalRun() } catch (error) { recordError(result, error) }
  }
  result.success = !result.error
  result.time = Date.now()
  try {
    result.lastSuccess = result.success && operation !== 'test' && operation !== 'inspect' ? result.time : lastResult()?.lastSuccess
    if (operation !== 'inspect') {
      const { conflictDetails: _details, conflictSnapshot: _snapshot, diff: _diff, playlistConflicts: _playlistConflicts, playlistMergeSummary: _summary, settingConflicts: _settings, cookieConflicts: _cookies, ...status } = result
      await saveLastResult(status)
    }
  } catch { /* Still returned to the caller. */ } finally { state.busy = false }
  return result
}
