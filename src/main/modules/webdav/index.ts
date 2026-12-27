/* eslint-disable require-atomic-updates */
// runWebDAV admits only one operation at a time through state.busy.
import getStore, { flushStores, withStoreExclusive, protectStoreRecovery } from '@main/utils/store'
import { mergeSetting } from '@main/utils'
import { serializePublicConfig, writeProtectedConfig } from '@main/utils/credentials'
import { STORE_NAMES } from '@common/constants'
import { BackupError } from '@common/backup'
import { hash, mergeDownloadedSettings, normalizeData, normalizePlaylists, parseSnapshot, readCookieValues, selectedSections, validateData } from './data'
import { COOKIE_PLATFORMS } from './portableData'
import { playlistDiff, SYNC_DIFF_PLAYLIST_SCOPE } from '@common/syncDiff'
import { createClient, resolveConfig, type RemoteFile } from './client'
import { planPlaylists, planSync, type Baseline } from './plan'
import { WebDAVError } from './errors'
import { errorForTransport, getErrorInfo } from '@common/utils/errorMessage'
import { retainPrivatePlaylists, sharedPlaylistData } from '@common/privatePlaylists'
import { buildMobilePlaylists, parseMobilePlaylists } from './mobilePlaylists'
import { getUserApisForSync, replaceUserApisForSync } from '@main/modules/userApi/utils'
import { listMusicFreeRecordsForSync, replaceMusicFreeRecordsForSync } from '@main/modules/musicFree'
import type { MusicFreeRecord } from '@common/musicFree'
import { randomUUID } from 'node:crypto'
import { type PlaylistBase } from './playlistMerge'
import { type AppliedPlaylistWrite, type PendingPlaylistWrite } from './playlistRecovery'

// Sections that live outside the worker database. Their local change detection
// uses content fingerprints captured together with the worker revision.
const EXTRA_SECTIONS: LX.WebDAV.Section[] = ['cookies', 'userApi', 'musicfree']
const isExtra = (section: LX.WebDAV.Section) => EXTRA_SECTIONS.includes(section)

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
export const getWebDAVLastResult = (): LX.WebDAV.Result | null => {
  const result = lastResult()
  try {
    const settings = global.lx.appSetting
    const { identity, targets } = syncTargets(settings)
    const pending = getStore('webdav').get<Pending>('pending') ?? {}
    const items: LX.WebDAV.ConflictSnapshot['items'] = {}
    for (const section of selectedSections(settings)) {
      const item = pending[targets[section]]?.[section]
      if (item) items[section] = item
    }
    // A crash may leave a durable pending choice before the small status file is saved.
    if (!result) {
      if (!Object.keys(items).length) return null
      return { success: false, operation: 'sync', time: 0, uploaded: [], downloaded: [], error: 'conflict', conflictSnapshot: { identity, items } }
    }
    return { ...result, conflictSnapshot: { identity, items } }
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

const notify = (action: () => void) => {
  try { action() } catch (error) { console.error('WebDAV committed notification failed', errorForTransport(error)) }
}

// Account cookies are credential-vault settings; source records live in their
// own stores. Reading them for capture and for the local-change fingerprint is
// read-only and never executes a script.
const captureExtras = async(sections: LX.WebDAV.Section[], setting: LX.AppSetting): Promise<LX.WebDAV.Data> => {
  const data: LX.WebDAV.Data = {}
  if (sections.includes('cookies')) data.cookies = readCookieValues(setting)
  if (sections.includes('userApi')) data.userApi = await getUserApisForSync()
  if (sections.includes('musicfree')) data.musicfree = await listMusicFreeRecordsForSync()
  return data
}
const readSourceSection = async(section: LX.WebDAV.Section): Promise<LX.WebDAV.Data> => {
  if (section === 'userApi') return { userApi: await getUserApisForSync() }
  if (section === 'musicfree') return { musicfree: await listMusicFreeRecordsForSync() }
  throw new Error('not a source section')
}
const sectionHash = (section: LX.WebDAV.Section, value: unknown) => {
  const sectionData: LX.WebDAV.Data = {}
  Object.assign(sectionData, { [section]: value })
  return hash(normalizeData(sectionData, [section])[section])
}

const rollbackFailure = (error: unknown): never => {
  protectStoreRecovery(error instanceof Error ? error : new Error(String(error)))
  throw new BackupError('rollback_failed')
}

const replaceSources = async(section: LX.WebDAV.Section, value: unknown) => {
  if (section === 'userApi') await replaceUserApisForSync(value as LX.UserApi.UserApiInfoFull[])
  else if (section === 'musicfree') await replaceMusicFreeRecordsForSync(value as MusicFreeRecord[])
  else throw new Error('not a source section')
}

interface ApplyContext {
  revision: string
  playlistWrite?: AppliedPlaylistWrite & { target: string }
  local: LX.WebDAV.Data
  localPlaylists?: LX.Sync.List.ListData
  localHashes: Partial<Record<LX.WebDAV.Section, string>>
  checkLocal: () => Promise<void>
  checkSettings: () => void
  // Source sections whose runtime may have been unloaded even if this attempt
  // fails later and the records are rolled back. Renderers rebuild them.
  touched: LX.WebDAV.Section[]
}
const applyLocal = async(data: LX.WebDAV.Data, sections: LX.WebDAV.Section[], context: ApplyContext) => {
  // The source helpers persist through `getStore(...).update`, which itself
  // takes `withStoreExclusive`. They must run outside our exclusive section or
  // they would wait for the very lock we hold. Everything here is still
  // serialized: runWebDAV is single-flight and all writers use the same store
  // queue. The state is re-verified read-only after taking the lock below.
  await context.checkLocal()
  const restoreData = data.playlists && context.localPlaylists ? { ...data, playlists: retainPrivatePlaylists(data.playlists, context.localPlaylists) } : data
  const config = getStore(STORE_NAMES.APP_SETTINGS)

  // 1) Replace source sections outside the store lock (their helpers use the queue).
  const appliedSources: LX.WebDAV.Section[] = []
  try {
    if (data.userApi !== undefined) { await replaceUserApisForSync(data.userApi); appliedSources.push('userApi'); context.touched.push('userApi') }
    if (data.musicfree !== undefined) { await replaceMusicFreeRecordsForSync(data.musicfree); appliedSources.push('musicfree'); context.touched.push('musicfree') }
  } catch (error) {
    for (const section of appliedSources) {
      try { await replaceSources(section, context.local[section]) } catch { rollbackFailure(error) }
    }
    throw error
  }

  let configTouched = false
  let previousConfig: Record<string, any> | undefined
  let change: ReturnType<typeof mergeSetting> | undefined
  let cookieChanged = false
  let configRollbackError: unknown
  let workerRollbackError: unknown
  let restored: Restored
  try {
    // 2) Serialize DB/config commits with every other store writer.
    restored = await withStoreExclusive(async() => {
      try {
        // Read-only re-check after taking the lock. Any change since capture is a conflict.
        context.checkSettings()
        if (sections.includes('cookies')) {
          const currentCookies = readCookieValues(global.lx.appSetting)
          if (hash(normalizeData({ cookies: currentCookies }, ['cookies']).cookies) !== context.localHashes.cookies) throw new WebDAVError('local_changed')
        }
        for (const section of appliedSources) {
          const current = await readSourceSection(section)
          if (sectionHash(section, current[section]) !== sectionHash(section, data[section])) throw new WebDAVError('local_changed')
        }
        // Read the setting only after the lock and the checks: a concurrent
        // edit to an unrelated setting must survive our merge.
        previousConfig = config.snapshot()
        const base = config.get<LX.AppSetting>('setting') ?? global.lx.appSetting
        const targetSetting = mergeDownloadedSettings(data.settings, data.cookies)
        change = targetSetting ? mergeSetting(base, targetSetting) : undefined
        const next = change ? { ...previousConfig, setting: change.setting } : undefined
        // A credential key may only reach disk through writeProtectedConfig,
        // which splits the vault from the public config with its own journal.
        cookieChanged = data.cookies !== undefined && COOKIE_PLATFORMS.some(platform => change!.setting[`cookie.${platform}`] !== base[`cookie.${platform}`])
        if (next && cookieChanged) {
          configTouched = true
          await writeProtectedConfig(config.filePath, next)
        }
        let result: Restored
        try {
          result = await global.lx.worker.dbService.webdavRestore(global.lxDataPath, restoreData, next && !cookieChanged ? [{ name: 'config_v2.json', data: serializePublicConfig(next) }] : [], sections, context.revision, context.playlistWrite)
          protectStoreRecovery(null)
        } catch (error) {
          // Do not lock the stores just yet: the source records still need a
          // chance to be compensated outside this lock. Protection is applied
          // after that attempt below.
          if (String(error).includes('backup:rollback_failed')) workerRollbackError = error
          throw error
        }
        if (next && change) {
          config.acceptCommitted(next)
          result.hashes = { ...result.hashes, settings: hash(normalizeData({ settings: change.setting }, ['settings']).settings) }
          if (data.cookies !== undefined) result.hashes.cookies = hash(normalizeData({ cookies: readCookieValues(change.setting) }, ['cookies']).cookies)
        }
        configTouched = false
        // Baselines use what actually lives on disk after the helper's own
        // canonicalisation, not merely what we intended to write.
        for (const section of appliedSources) {
          try {
            const actual = await readSourceSection(section)
            result.hashes = { ...result.hashes, [section]: sectionHash(section, actual[section]) }
          } catch { /* Fall back to the intended value's hash. */ }
        }
        return result
      } catch (error) {
        // Still inside the store lock: put the protected config back before
        // releasing it. Memory was never switched to `next`.
        if (configTouched) {
          configTouched = false
          try { await writeProtectedConfig(config.filePath, previousConfig!) } catch (rollbackError) { configRollbackError = rollbackError }
        }
        throw error
      }
    })
  } catch (error) {
    // DB/config were not committed (or the worker rolled itself back and the
    // protected config was already restored inside the lock). Restore sources.
    let failed = false
    for (const section of appliedSources) {
      try {
        // Do not overwrite a newer concurrent edit: only revert records that
        // still equal what this operation wrote.
        const current = await readSourceSection(section)
        if (sectionHash(section, current[section]) !== sectionHash(section, data[section])) continue
        await replaceSources(section, context.local[section])
      } catch { failed = true }
    }
    // A protected-config or worker rollback failure is fatal, but the sources
    // are still restored first. Only then are further store writes blocked.
    if (configRollbackError || workerRollbackError) {
      const fatal = configRollbackError ?? workerRollbackError
      protectStoreRecovery(fatal instanceof Error ? fatal : new Error(String(fatal)))
      throw new BackupError('rollback_failed')
    }
    if (failed) rollbackFailure(error)
    throw error
  }

  // 3) Notify renderers only after every selected section has committed.
  const committedChange = change
  if (committedChange) notify(() => { global.lx.event_app.config_committed(committedChange.setting, committedChange.updatedSettingKeys, committedChange.updatedSetting) })
  if (restoreData.playlists) notify(() => { global.lx.event_list.list_data_restored(restoreData.playlists!) })
  if (restored.dislike !== undefined) notify(() => { global.lx.event_dislike.dislike_data_restored(restored.dislike!) })
  return restored
}

const connection = (settings: LX.AppSetting, directory: string): LX.WebDAV.Config => ({
  url: settings['sync.webdav.url'],
  username: settings['sync.webdav.username'],
  password: settings['sync.webdav.password'],
  directory,
})

// A one-off GET must not create directories, run a sync or update its baseline.
export const readWebDAVSourceBackup = async(draft?: LX.WebDAV.ConnectionConfig): Promise<string> => {
  const settings = global.lx.appSetting
  const config = draft ? { ...draft, directory: draft.playlistsDirectory } : connection(settings, settings['sync.webdav.playlistsDirectory'])
  const client = createClient(config, 'user_apis.json')
  const { content } = await client.read().catch((error: unknown) => {
    // IPC normally unwraps the socket cause, which can include the server address.
    if (error instanceof WebDAVError && error.cause) throw new WebDAVError(error.code)
    throw error
  })
  if (content == null) throw new WebDAVError('missing_remote')
  return content
}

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
const syncTargets = (settings: LX.AppSetting) => {
  const primary = connection(settings, settings['sync.webdav.directory'])
  const mobile = connection(settings, settings['sync.webdav.playlistsDirectory'])
  const primaryIdentity = targetIdentity(primary)
  const mobileIdentity = targetIdentity(mobile, 'playlists.json')
  const targets = Object.fromEntries(selectedSections(settings).map(section => [section, hash(section === 'playlists' ? mobileIdentity : primaryIdentity)])) as Record<LX.WebDAV.Section, string>
  return { primary, mobile, primaryIdentity, mobileIdentity, targets, identity: hash([primaryIdentity, mobileIdentity]) }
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
      case 'cookies':
        return COOKIE_PLATFORMS.filter(platform => local.cookies?.[platform] !== remote.cookies?.[platform] && data.cookies?.[platform])
      case 'userApi':
      case 'musicfree':
        return (data[section] ?? []).slice(0, 15).map(item => item.name.slice(0, 120))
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

const recordError = (result: LX.WebDAV.Result, error: unknown, sections?: LX.WebDAV.Section[]) => {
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

export const runWebDAV = async(operation: LX.WebDAV.Operation, resolution?: LX.WebDAV.Resolution, skipDownloadRestore = false, testConfig?: LX.WebDAV.ConnectionConfig): Promise<LX.WebDAV.Result> => {
  const result: LX.WebDAV.Result = { success: false, operation, time: Date.now(), uploaded: [], downloaded: [] }
  if (state.busy) return { ...result, error: 'busy' }
  state.busy = true
  const touchedSources: LX.WebDAV.Section[] = []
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
    const { primary, mobile, primaryIdentity, mobileIdentity, targets, identity } = syncTargets(settings)
    if (operation === 'test') {
      const testPrimary = selectedSections(settings).some(section => section !== 'playlists') || !settings['sync.webdav.playlists']
      const client = testPrimary ? createClient(primary) : undefined
      const mobileClient = settings['sync.webdav.playlists'] ? createClient(mobile, 'playlists.json') : undefined
      await client?.test()
      if (mobileClient && mobileClient.directory !== client?.directory) await mobileClient.test()
      const sections = selectedSections(settings)
      const primarySections = sections.filter(section => section !== 'playlists')
      if (mobileClient) {
        let remote = await mobileClient.read()
        if (remote.content == null) remote = await createClient(mobile, 'lists.json').read()
        if (remote.content != null) parseMobilePlaylists(remote.content)
      }
      if (client && primarySections.length) {
        const remote = await client.read()
        if (remote.content != null) validateData(parseSnapshot(remote.content).data, primarySections)
      }
    } else {
      let primaryClient: ReturnType<typeof createClient> | undefined
      let playlistClient: ReturnType<typeof createClient> | undefined
      const client = () => primaryClient ??= createClient(primary)
      const mobileClient = () => playlistClient ??= createClient(mobile, 'playlists.json')
      let sections = selectedSections(settings)
      const configuredSections = sections
      if (!sections.length) throw new WebDAVError('empty_selection')
      let primarySections = sections.filter(section => section !== 'playlists')
      let syncPlaylists = sections.includes('playlists')
      const manual = operation === 'upload' || operation === 'download'
      const independent = operation === 'sync' || operation === 'resolve'
      const verifyFresh = operation === 'inspect' || operation === 'resolve'
      const storage = getStore('webdav')
      const cacheIdentity = hash([primaryIdentity, settings['sync.webdav.password']])
      const mobileCacheIdentity = hash([mobileIdentity, settings['sync.webdav.password']])
      if (cached?.identity !== cacheIdentity) cached = undefined
      if (mobileCached?.identity !== mobileCacheIdentity) mobileCached = undefined
      const baseline = storage.get<{ identity: string, data: Baseline }>('baseline')
      const legacy = baseline?.identity === identity || baseline?.identity === hash(primaryIdentity) ? baseline.data : {}
      const baselines = storage.get<Record<string, Baseline>>('baselineTargets') ?? {}
      const pending = storage.get<Pending>('pending') ?? {}
      const previous: Baseline = Object.fromEntries(sections.map(section => [
        section, baselines[targets[section]]?.[section] ?? legacy[section],
      ]))
      const next = { ...previous }
      const dirty = new Set<'baseline' | 'baselineTargets' | 'pending' | 'playlistBases'>()
      const samePair = (a: Baseline[LX.WebDAV.Section], b: Baseline[LX.WebDAV.Section]) =>
        a?.local === b?.local && a?.remote === b?.remote
      if (baseline?.identity !== identity || Object.keys({ ...baseline?.data, ...next }).some(key =>
        !samePair(baseline?.data[key as LX.WebDAV.Section], next[key as LX.WebDAV.Section]))) dirty.add('baseline')
      const setBaseline = (section: LX.WebDAV.Section, value: NonNullable<Baseline[LX.WebDAV.Section]>) => {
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
      const extras = await captureExtras(sections.filter(isExtra), settings)
      const raw = { ...captured.data, ...(sections.includes('settings') ? { settings } : {}), ...extras }
      const sharedRaw = raw.playlists ? { ...raw, playlists: sharedPlaylistData(raw.playlists) } : raw
      // A malformed section in a readable document need not block unrelated items.
      // Explicit replacement remains all-or-nothing at validation time.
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
      sections = sections.filter(section => validSection(sharedRaw, section))
      primarySections = primarySections.filter(section => sections.includes(section))
      syncPlaylists = sections.includes('playlists')
      const local = normalizeData(sharedRaw, sections)
      const localHashes = Object.fromEntries(sections.map(section => [section, hash(local[section])]))
      const allowLegacy = !previous.playlists && (!playlistWrite || (!playlistWrite.confirmed && playlistWrite.beforeRemoteMissing && !playlistWrite.retry))
      let mobileFile: RemoteFile | undefined
      let mobileParsed: ReturnType<typeof parseMobilePlaylists> | undefined
      if (syncPlaylists) {
        try {
          mobileFile = await mobileClient().read(verifyFresh || playlistWrite ? undefined : mobileCached?.remoteFile)
          const source = mobileFile.content == null && allowLegacy
            ? await createClient(mobile, 'lists.json').read() : mobileFile
          mobileParsed = mobileFile.unchanged && mobileCached ? mobileCached.parsed : source.content == null ? undefined : parseMobilePlaylists(source.content)
          mobileCached = mobileFile.content != null && mobileParsed ? {
            identity: mobileCacheIdentity,
            remoteFile: mobileFile,
            parsed: mobileParsed,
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
      const canReadLegacy = syncPlaylists && !mobileParsed && allowLegacy
      const readPrimary = primarySections.length > 0 || canReadLegacy
      if (readPrimary) {
        try {
          remoteFile = await client().read(verifyFresh ? undefined : cached?.file)
          remote = remoteFile.unchanged && cached ? cached.snapshot : remoteFile.content == null ? remote : parseSnapshot(remoteFile.content)
          normalized = remoteFile.unchanged && cached ? cached.normalized : {}
          validated = remoteFile.unchanged && cached ? cached.validated : new Set<LX.WebDAV.Section>()
          primarySections = primarySections.filter(section => validated.has(section) || validSection(remote.data, section))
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
      const missingPrimary = primarySections.length > 0 && remoteFile.content == null
      const missingPlaylists = syncPlaylists && !remoteData.playlists && primarySections.length === 0
      if (operation === 'download' && (missingPrimary || missingPlaylists)) throw new WebDAVError('missing_remote')
      const remoteHashes = remoteFile.unchanged && cached ? { ...cached.hashes } : {}
      if (syncPlaylists) remoteHashes.playlists = mobileCached?.hash ?? hash(remoteData.playlists)
      for (const section of sections) remoteHashes[section] ??= hash(remoteData[section])
      if (readPrimary && cached) {
        const { playlists: _playlists, ...primaryHashes } = remoteHashes
        cached.hashes = primaryHashes
      }
      const hashes: Baseline = Object.fromEntries(sections.map(section => [section, { local: localHashes[section], remote: remoteHashes[section]! }]))
      const plan = planSync(manual ? operation : 'sync', local, remoteData, previous, primarySections, hashes)
      const base = playlistBases[playlistTarget]
      const usableBase = base && base.local === previous.playlists?.local && base.remote === previous.playlists?.remote ? base : undefined
      const playlistVersion = () => hash([usableBase, playlistWrite, captured.appliedPlaylistWrite?.id])
      const playlist = syncPlaylists && local.playlists ? planPlaylists({
        operation,
        local: local.playlists,
        remote: remoteData.playlists,
        hashes: hashes.playlists!,
        previous: previous.playlists,
        base: usableBase,
        pending: playlistWrite,
        pendingConflict: !!pending[playlistTarget]?.playlists,
        applied: captured.appliedPlaylistWrite,
        migrating: mobileFile?.content == null && remoteData.playlists !== undefined,
        containsPrivate: mobileParsed?.containsPrivate === true,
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
        ...(section === 'playlists' ? { target: playlistConfirmTarget, base: playlistVersion() } : {}),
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
          Reflect.deleteProperty(pending[target], section)
          if (!Object.keys(pending[target]).length) Reflect.deleteProperty(pending, target)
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
          if (operation === 'inspect' || operation === 'resolve') details[section] = conflictDetail(section, local, remoteData)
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
        const chosen = Object.keys(resolution.selection) as LX.WebDAV.Section[]
        if (resolution.playlistChoices && !chosen.includes('playlists')) chosen.push('playlists')
        const matches = (section: LX.WebDAV.Section, direction?: 'local' | 'remote') => {
          if (!sections.includes(section)) return false
          const expected = resolution.expected.items[section]
          const current = version(section)
          const sameTarget = section === 'playlists' && expected?.target !== undefined
            ? expected.target === current.target && expected.base === current.base
            : resolution.expected.identity === identity && (section !== 'playlists' || !fineDetails)
          return !!expected && sameTarget && expected.local === current.local && expected.remote === current.remote &&
            expected.remoteMissing === current.remoteMissing && (direction !== 'remote' || !current.remoteMissing)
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
            hash([hash(resolveConfig(connection(current, current['sync.webdav.playlistsDirectory']), 'playlists.json').identity), current['sync.webdav.password']]) !== playlistConfirmTarget) throw new WebDAVError('local_changed')
      }
      const checkGroupTarget = (group: LX.WebDAV.Section[]) => { group.length === 1 && group[0] === 'playlists' ? checkPlaylistTarget() : checkTarget() }
      const checkSettings = () => {
        checkTarget()
        if (hash(normalizeData({ settings: global.lx.appSetting }, ['settings']).settings) !== localHashes.settings) throw new WebDAVError('local_changed')
      }
      const checkLocal = async(group: LX.WebDAV.Section[]) => {
        await flushStores()
        const check = group.includes('settings') ? checkSettings : () => { checkGroupTarget(group) }
        check()
        const extraSections = group.filter(isExtra)
        if (extraSections.length) {
          const current = normalizeData(await captureExtras(extraSections, global.lx.appSetting), extraSections)
          if (extraSections.some(section => hash(current[section]) !== localHashes[section])) throw new WebDAVError('local_changed')
        }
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
                id: randomUUID(),
                confirmed: false,
                ...receipt!,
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
                file = await mobileClient().write(content, mobileFile!, async() => checkLocal(independent ? ['playlists'] : sections))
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
            const checkUpload = async() => checkLocal(independent ? unchanged : sections)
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
              const snapshot: LX.WebDAV.Snapshot = { ...remote, updatedAt: Date.now(), data: { ...remote.data, ...values } }
              const file = await client().write(JSON.stringify(snapshot), remoteFile, checkUpload)
              cached = { identity: cacheIdentity, file, snapshot, normalized: { ...normalized, ...values }, validated, hashes: { ...cached?.hashes, ...Object.fromEntries(unchanged.map(section => [section, localHashes[section]])) } }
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
                for (const section of primarySections) if (remoteHashes[section] !== hash(remoteData[section])) refreshConflict(section)
              })().catch(() => {})
            }
            if (!independent) throw error
            recordError(result, error, primaryUpload)
          }
        }
        const restoreSections = playlistApply ? [...download, 'playlists' as const] : download
        if (restoreSections.length) {
          await backupLocal(Object.fromEntries(restoreSections.map(section => [section, section === 'settings' ? local.settings : raw[section]])))
          const groups = independent
            ? [restoreSections.filter(isDownloadSection), ...restoreSections.filter(section => !isDownloadSection(section)).map(section => [section])]
            : [restoreSections]
          for (const group of groups) {
            await safeRun(group, async() => {
              const scope = independent ? group : sections
              const restored = await applyLocal(
                Object.fromEntries(group.map(section => [section, remoteData[section]])),
                scope, {
                  revision: expectedRevision(scope),
                  local,
                  localPlaylists: raw.playlists,
                  localHashes,
                  checkLocal: async() => checkLocal(scope),
                  checkSettings: scope.includes('settings') ? checkSettings : () => { checkGroupTarget(scope) },
                  touched: touchedSources,
                  playlistWrite: group.includes('playlists') ? playlistApply : undefined,
                },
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
      result.uploaded.sort((a, b) => sections.indexOf(a) - sections.indexOf(b))
      result.downloaded.sort((a, b) => sections.indexOf(a) - sections.indexOf(b))

      function refreshConflict(section: LX.WebDAV.Section) {
        remoteHashes[section] = hash(remoteData[section])
        if (localHashes[section] !== remoteHashes[section] && (conflicts.has(section) ||
          planSync('sync', local, remoteData, previous, [section]).conflicts.length)) {
          conflicts.add(section)
          setPending(section, version(section))
        } else if (localHashes[section] === remoteHashes[section]) {
          conflicts.delete(section)
          setPending(section)
        }
      }
    }
    result.success = !result.error
  } catch (error) {
    recordError(result, error)
  }
  if (touchedSources.length) result.sourcesTouched = touchedSources
  result.time = Date.now()
  try {
    result.lastSuccess = result.success && operation !== 'test' && operation !== 'inspect' ? result.time : lastResult()?.lastSuccess
    if (operation !== 'inspect') {
      const { conflictDetails: _details, conflictSnapshot: _snapshot, diff: _diff, playlistConflicts: _playlistConflicts, playlistMergeSummary: _summary, ...status } = result
      await saveLastResult(status)
    }
  } catch { /* Still returned to the caller. */ } finally { state.busy = false }
  return result
}
