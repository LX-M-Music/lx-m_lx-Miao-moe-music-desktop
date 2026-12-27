/* eslint-disable require-atomic-updates */
// runWebDAV admits only one operation at a time through state.busy.
import getStore, { flushStores, withStoreExclusive, protectStoreRecovery } from '@main/utils/store'
import { mergeSetting } from '@main/utils'
import { serializePublicConfig, writeProtectedConfig } from '@main/utils/credentials'
import { STORE_NAMES } from '@common/constants'
import { playlistDiff } from '@common/syncDiff'
import { BackupError } from '@common/backup'
import { createClient, type RemoteFile } from './client'
import { hash, mergeDownloadedSettings, normalizeData, normalizePlaylists, parseSnapshot, readCookieValues, selectedSections, validateData } from './data'
import { COOKIE_PLATFORMS } from './portableData'
import { planSync, type Baseline } from './plan'
import { WebDAVError } from './errors'
import { errorForTransport, getErrorInfo } from '@common/utils/errorMessage'
import { retainPrivatePlaylists, sharedPlaylistData } from '@common/privatePlaylists'
import { buildMobilePlaylists, parseMobilePlaylists } from './mobilePlaylists'
import { getUserApisForSync, replaceUserApisForSync } from '@main/modules/userApi/utils'
import { listMusicFreeRecordsForSync, replaceMusicFreeRecordsForSync } from '@main/modules/musicFree'
import type { MusicFreeRecord } from '@common/musicFree'

const state = { busy: false }
// Sections that live outside the worker database. Their local change detection
// uses content fingerprints captured together with the worker revision.
const EXTRA_SECTIONS: LX.WebDAV.Section[] = ['cookies', 'userApi', 'musicfree']
const isExtra = (section: LX.WebDAV.Section) => EXTRA_SECTIONS.includes(section)
interface Restored { dislike?: string, hashes?: Partial<Record<LX.WebDAV.Section, string>> }
// One bounded remote document. A 304 reuses its parsed data as well as its body.
let cached: { identity: string, file: RemoteFile, snapshot: LX.WebDAV.Snapshot, normalized: LX.WebDAV.Data, validated: Set<LX.WebDAV.Section>, hashes: Partial<Record<LX.WebDAV.Section, string>> } | undefined
let mobileCached: { identity: string, remoteFile: RemoteFile, parsed: ReturnType<typeof parseMobilePlaylists> } | undefined
export const getWebDAVLastResult = (): LX.WebDAV.Result | null => getStore('webdav').get<LX.WebDAV.Result>('lastResult') ?? null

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
        if (context.localHashes.cookies !== undefined) {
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
          result = await global.lx.worker.dbService.webdavRestore(global.lxDataPath, restoreData, next && !cookieChanged ? [{ name: 'config_v2.json', data: serializePublicConfig(next) }] : [], sections, context.revision)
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

export const runWebDAV = async(operation: LX.WebDAV.Operation): Promise<LX.WebDAV.Result> => {
  const result: LX.WebDAV.Result = { success: false, operation, time: Date.now(), uploaded: [], downloaded: [] }
  if (state.busy) return { ...result, error: 'busy' }
  state.busy = true
  const touchedSources: LX.WebDAV.Section[] = []
  try {
    const settings = { ...global.lx.appSetting }
    if (!['test', 'sync', 'upload', 'download'].includes(operation)) throw new WebDAVError('invalid_config')
    if (operation !== 'test' && !settings['sync.webdav.enable']) throw new WebDAVError('disabled')
    const config = { url: settings['sync.webdav.url'], username: settings['sync.webdav.username'], password: settings['sync.webdav.password'], directory: settings['sync.webdav.directory'] }
    const client = createClient(config)
    const mobileConfig = { ...config, directory: settings['sync.webdav.playlistsDirectory'] }
    const mobileClient = createClient(mobileConfig, 'playlists.json')
    const readPlaylists = async(previous?: RemoteFile) => {
      const file = await mobileClient.read(previous)
      // Keep the canonical file's validators separate from those of the read-only alias.
      const source = file.content == null ? await createClient(mobileConfig, 'lists.json').read() : file
      return { file, source }
    }
    const sections = selectedSections(settings)
    const primarySections = sections.filter(section => section !== 'playlists')
    const extraSections = sections.filter(isExtra)
    const syncPlaylists = sections.includes('playlists')
    if (operation === 'test') {
      if (primarySections.length || !syncPlaylists) await client.test()
      if (syncPlaylists) await mobileClient.test()
      // Exercise the real transfers as well as the tiny write probe. A new, empty
      // target is valid. Never restore, migrate or advance a baseline during a test.
      const mobile = syncPlaylists ? await readPlaylists() : undefined
      if (mobile?.source.content != null) parseMobilePlaylists(mobile.source.content)
      if (primarySections.length || (mobile && mobile.source.content == null)) {
        const remote = await client.read()
        if (remote.content != null) validateData(parseSnapshot(remote.content).data, mobile?.source.content == null ? sections : primarySections)
      }
    } else {
      if (!sections.length) throw new WebDAVError('empty_selection')
      const storage = getStore('webdav')
      const identity = hash([client.identity, mobileClient.identity])
      const cacheIdentity = hash([client.identity, settings['sync.webdav.password']])
      const mobileCacheIdentity = hash([mobileClient.identity, settings['sync.webdav.password']])
      if (cached?.identity !== cacheIdentity) cached = undefined
      if (mobileCached?.identity !== mobileCacheIdentity) mobileCached = undefined
      const baseline = storage.get<{ identity: string, data: Baseline }>('baseline')
      const previous = baseline?.identity === identity || baseline?.identity === hash(client.identity) ? baseline.data : {}
      const captured = await global.lx.worker.dbService.webdavRead(sections)
      // Account cookies and sources are not in the worker DB: capture them here,
      // together with the DB revision, so a change during transfer is detected.
      const capturedExtras = await captureExtras(extraSections, settings)
      const raw = { ...captured.data, ...(sections.includes('settings') ? { settings } : {}), ...capturedExtras }
      const sharedRaw = raw.playlists ? { ...raw, playlists: sharedPlaylistData(raw.playlists) } : raw
      validateData(sharedRaw, sections)
      const local = normalizeData(sharedRaw, sections)
      const localHashes = Object.fromEntries(sections.map(section => [section, hash(local[section])]))
      const mobile = syncPlaylists ? await readPlaylists(mobileCached?.remoteFile) : undefined
      const mobileFile = mobile?.file
      const mobileParsed = mobileFile?.unchanged && mobileCached ? mobileCached.parsed : mobile?.source.content == null ? undefined : parseMobilePlaylists(mobile.source.content)
      if (mobileFile?.content != null && mobileParsed) mobileCached = { identity: mobileCacheIdentity, remoteFile: mobileFile, parsed: mobileParsed }
      else if (mobileFile) mobileCached = undefined
      const readPrimary = primarySections.length > 0 || (syncPlaylists && !mobileParsed)
      const remoteFile: RemoteFile = readPrimary ? await client.read(cached?.file) : { content: null }
      const remote = remoteFile.unchanged && cached ? cached.snapshot : remoteFile.content == null ? { type: 'lx-music-webdav' as const, version: 1 as const, updatedAt: 0, data: {} } : parseSnapshot(remoteFile.content)
      const normalized = remoteFile.unchanged && cached ? cached.normalized : {}
      const validated = remoteFile.unchanged && cached ? cached.validated : new Set<LX.WebDAV.Section>()
      const unchecked = primarySections.filter(section => !validated.has(section))
      validateData(remote.data, unchecked)
      Object.assign(normalized, normalizeData(remote.data, unchecked))
      for (const section of unchecked) validated.add(section)
      if (readPrimary) cached = { identity: cacheIdentity, file: remoteFile, snapshot: remote, normalized, validated, hashes: remoteFile.unchanged && cached ? cached.hashes : {} }
      if (syncPlaylists && !mobileParsed && remote.data.playlists && (!Array.isArray(remote.data.playlists.userList) || remote.data.playlists.userList.some(list => !list || typeof list !== 'object'))) throw new WebDAVError('invalid_data', ['playlists'])
      let legacyPlaylists = syncPlaylists && !mobileParsed && remote.data.playlists ? sharedPlaylistData(remote.data.playlists) : undefined
      if (legacyPlaylists) {
        validateData({ playlists: legacyPlaylists }, ['playlists'])
        legacyPlaylists = normalizePlaylists(legacyPlaylists)
      }
      const remoteData: LX.WebDAV.Data = { ...Object.fromEntries(primarySections.map(section => [section, normalized[section]])), ...(syncPlaylists ? { playlists: mobileParsed?.playlists ?? legacyPlaylists } : {}) }
      const missingPrimary = primarySections.length > 0 && remoteFile.content == null
      const missingPlaylists = syncPlaylists && !remoteData.playlists && primarySections.length === 0
      if (operation === 'download' && (missingPrimary || missingPlaylists)) throw new WebDAVError('missing_remote')
      const remoteHashes = remoteFile.unchanged && cached ? { ...cached.hashes } : {}
      if (syncPlaylists) remoteHashes.playlists = hash(remoteData.playlists)
      for (const section of sections) remoteHashes[section] ??= hash(remoteData[section])
      if (readPrimary && cached) cached.hashes = remoteHashes
      const hashes: Baseline = Object.fromEntries(sections.map(section => [section, { local: localHashes[section], remote: remoteHashes[section]! }]))
      let plan: ReturnType<typeof planSync>
      try { plan = planSync(operation, local, remoteData, previous, sections, hashes) } catch (error) {
        if (error instanceof WebDAVError && (error.code === 'conflict' || error.code === 'playlist_removals') && local.playlists && remoteData.playlists) result.diff = playlistDiff(local.playlists, remoteData.playlists)
        throw error
      }
      const settingHash = hash(local.settings)
      const checkSettings = () => {
        const changed = (Object.keys(settings) as Array<keyof LX.AppSetting>).some(key => key.startsWith('sync.webdav.') && settings[key] !== global.lx.appSetting[key])
        if (changed || (sections.includes('settings') && hash(normalizeData({ settings: global.lx.appSetting }, ['settings']).settings) !== settingHash)) throw new WebDAVError('local_changed')
      }
      // Extra sections are captured in `settings`/the source stores, outside the
      // worker revision. Compare their content fingerprints with the captured ones.
      const checkExtras = async() => {
        if (!extraSections.length) return
        const current = normalizeData(await captureExtras(extraSections, global.lx.appSetting), extraSections)
        if (extraSections.some(section => hash(current[section]) !== localHashes[section])) throw new WebDAVError('local_changed')
      }
      const checkLocal = async() => {
        // Drain queued store writes first so a just-finished edit is seen here.
        await flushStores()
        checkSettings()
        await checkExtras()
        if (await global.lx.worker.dbService.webdavRevision(sections) !== captured.revision) throw new WebDAVError('local_changed')
      }
      await checkLocal()
      if (plan.download.length) await backupLocal(Object.fromEntries(plan.download.map(section => [section, section === 'settings' ? local.settings : raw[section]])))
      const playlistUpload = syncPlaylists && (plan.upload.includes('playlists') || (mobileFile?.content == null && remoteData.playlists !== undefined) || mobileParsed?.containsPrivate)
      if (playlistUpload) {
        const content = JSON.stringify(buildMobilePlaylists(mobileParsed?.file, (plan.upload.includes('playlists') ? local.playlists : remoteData.playlists)!))
        const file = await mobileClient.write(content, mobileFile!)
        mobileCached = { identity: mobileCacheIdentity, remoteFile: file, parsed: parseMobilePlaylists(content) }
        result.uploaded.push('playlists')
      }
      const primaryUpload = plan.upload.filter(section => section !== 'playlists')
      if (primaryUpload.length) {
        const upload: LX.WebDAV.Snapshot = { ...remote, updatedAt: Date.now(), data: { ...remote.data, ...Object.fromEntries(primaryUpload.map(section => [section, local[section]])) } }
        const file = await client.write(JSON.stringify(upload), remoteFile)
        cached = { identity: cacheIdentity, file, snapshot: upload, normalized: { ...normalized, ...Object.fromEntries(primaryUpload.map(section => [section, local[section]])) }, validated, hashes: { ...remoteHashes, ...Object.fromEntries(primaryUpload.map(section => [section, localHashes[section]])) } }
        result.uploaded.push(...primaryUpload)
      }
      let restored: Restored = {}
      if (plan.download.length) {
        const downloadData = Object.fromEntries(plan.download.map(section => [section, remoteData[section]])) as LX.WebDAV.Data
        restored = await applyLocal(downloadData, sections, {
          revision: captured.revision,
          local,
          localPlaylists: raw.playlists,
          localHashes,
          checkLocal,
          checkSettings,
          touched: touchedSources,
        })
        result.downloaded = plan.download
      }
      const next: Baseline = { ...previous }
      for (const section of sections) {
        next[section] = {
          local: plan.download.includes(section) ? restored.hashes?.[section] ?? (section === 'dislike' ? hash(restored.dislike) : remoteHashes[section]!) : localHashes[section],
          remote: plan.upload.includes(section) ? localHashes[section] : remoteHashes[section]!,
        }
      }
      await storage.set('baseline', { identity, data: next })
      result.uploaded.sort((a, b) => sections.indexOf(a) - sections.indexOf(b))
    }
    result.success = true
  } catch (error) {
    if (error instanceof WebDAVError) {
      result.error = error.code; result.sections = error.sections; result.statusCode = error.statusCode
      if (error.request) result.request = error.request
      else if (error.cause) result.diagnostic = errorForTransport(error.cause).message
    } else {
      // Worker exceptions cross IPC as a readable code prefix.
      const { code } = getErrorInfo(error)
      result.error = ['local_changed', 'downloads_running', 'invalid_data'].includes(code) ? code as LX.WebDAV.ErrorCode : 'local_error'
      result.diagnostic = errorForTransport(error).message
    }
  }
  if (touchedSources.length) result.sourcesTouched = touchedSources
  result.time = Date.now()
  try {
    result.lastSuccess = result.success && operation !== 'test' ? result.time : getWebDAVLastResult()?.lastSuccess
    await getStore('webdav').set('lastResult', result)
  } catch { /* Still returned to the caller. */ } finally { state.busy = false }
  return result
}
