import { createHash } from 'node:crypto'
import { mergeOrder } from './playlistMerge'
import { hash } from './data'
import { WebDAVError } from './errors'
import getStore from '@main/utils/store'
import type { createClient } from './client'

type WebDAVChoice = 'local' | 'remote'
interface WebDAVConflictRow { id: string, group: string, title: string, local: string, remote: string }

type SourceInfo = LX.UserApi.UserApiInfo
export type WebDAVSourceBackup = { list: SourceRecord[], scripts: Record<string, string> } & Record<string, unknown>
export type WebDAVSourceMapping = Array<{ localId: string; cloudId: string; digest?: string }>
export interface SharedWebDAVSource {
  id: string
  name: string
  script: string
}
type SourceRecord = Record<string, unknown> & { id: string }

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const own = (value: object, key: PropertyKey) => Object.prototype.hasOwnProperty.call(value, key)
const safeId = (id: unknown): id is string =>
  typeof id === 'string' && !!id && !['__proto__', 'constructor', 'prototype'].includes(id)
const normalizeScript = (script: string) => script.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
const digest = (script: string) => createHash('sha256').update(script).digest('hex')
const isShared = (source: Record<string, unknown>) =>
  source.type == null || source.type === 'lx' || source.type === 'lxmusic' || source.type === 'lx-music'
const stringValue = (value: unknown) => typeof value === 'string' ? value : ''

const parseBackup = (value: unknown) => {
  if (!object(value) || !Array.isArray(value.list) || !object(value.scripts)) throw new Error('自定义音源备份格式无效')
  const seen = new Set<string>()
  const list: SourceRecord[] = []
  const scripts: Record<string, string> = Object.create(null) as Record<string, string>
  for (const [id, script] of Object.entries(value.scripts)) {
    if (!safeId(id) || typeof script !== 'string') throw new Error('自定义音源脚本格式无效')
    scripts[id] = script
  }
  for (const item of value.list as unknown[]) {
    if (!object(item) || !safeId(item.id) || seen.has(item.id)) throw new Error('自定义音源 ID 无效或重复')
    if (isShared(item) && !own(scripts, item.id)) throw new Error('自定义音源备份缺少脚本')
    seen.add(item.id)
    list.push(item as SourceRecord)
  }
  return { ...value, list, scripts }
}


export const prepareWebDAVSources = (input: unknown) => {
  const backup = parseBackup(input)
  const rows = backup.list.filter(isShared).map(item => {
    const script = normalizeScript(backup.scripts[item.id])
    if (Buffer.byteLength(script) > 2 * 1024 * 1024 || !/^\/\*[\s\S]+?\*\//.test(script)) throw new Error('自定义音源脚本头无效')
    return { id: item.id, name: (stringValue(item.name) || item.id).slice(0, 120), script }
  })
  return { backup, rows }
}
type PreparedSources = ReturnType<typeof prepareWebDAVSources>

export function pairSources(local: SharedWebDAVSource[], cloud: SharedWebDAVSource[], mapping: WebDAVSourceMapping) {
  const localById = new Map(local.map(row => [row.id, row]))
  const cloudById = new Map(cloud.map(row => [row.id, row]))
  const localToCloud = new Map<string, string>()
  const cloudToLocal = new Map<string, string>()
  const pair = (localId: string, cloudId: string) => {
    if (localToCloud.has(localId) || cloudToLocal.has(cloudId)) return
    localToCloud.set(localId, cloudId)
    cloudToLocal.set(cloudId, localId)
  }
  for (const { localId, cloudId } of mapping) {
    if (localById.has(localId) || cloudById.has(cloudId)) pair(localId, cloudId)
  }
  for (const row of local) {
    if (cloudById.get(row.id)?.script === row.script) pair(row.id, row.id)
  }
  const groupUnused = (rows: SharedWebDAVSource[], used: Map<string, string>) => {
    const byScript = new Map<string, SharedWebDAVSource[]>()
    for (const row of rows) {
      if (used.has(row.id)) continue
      const matches = byScript.get(row.script)
      if (matches) matches.push(row)
      else byScript.set(row.script, [row])
    }
    return byScript
  }
  const localByScript = groupUnused(local, localToCloud)
  const cloudByScript = groupUnused(cloud, cloudToLocal)
  let ambiguous = false
  for (const [script, localMatches] of localByScript) {
    const cloudMatches = cloudByScript.get(script)
    if (!cloudMatches) continue
    if (localMatches.length === 1 && cloudMatches.length === 1) pair(localMatches[0].id, cloudMatches[0].id)
    else ambiguous = true
  }
  return { localToCloud, cloudToLocal, ambiguous }
}

export const sourceMapping = (rows: SharedWebDAVSource[], { localToCloud }: ReturnType<typeof pairSources>): WebDAVSourceMapping =>
  rows.flatMap(({ id }) => {
    const cloudId = localToCloud.get(id)
    return cloudId === undefined ? [] : [{ localId: id, cloudId }]
  })

function takeId(candidate: string, occupied: Set<string>, seed: string) {
  let id = candidate
  if (occupied.has(id)) {
    const stem = `user_api_sync_${digest(seed).slice(0, 24)}`
    id = stem
    let serial = 1
    while (occupied.has(id)) id = `${stem}_${serial++}`
  }
  occupied.add(id)
  return id
}

const commonFields = (row: SourceRecord, id: string): Omit<SourceInfo, 'allowShowUpdateAlert'> => ({
  id,
  name: stringValue(row.name) || id,
  description: stringValue(row.description),
  author: stringValue(row.author),
  homepage: stringValue(row.homepage),
  version: stringValue(row.version),
})

function replaceSharedRows(list: SourceRecord[], shared: SourceRecord[]) {
  let index = 0
  return [
    ...list.flatMap(row => isShared(row) ? shared.slice(index, ++index) : [row]),
    ...shared.slice(index),
  ]
}

export const buildWebDAVSourceUpload = (
  localData: PreparedSources, remoteData: PreparedSources, { localToCloud }: ReturnType<typeof pairSources>
): { data: WebDAVSourceBackup; mapping: WebDAVSourceMapping } => {
  const { rows } = localData
  const localRecords = new Map(localData.backup.list.map(row => [row.id, row]))
  const { backup: remote, rows: cloud } = remoteData
  const cloudRecords = new Map(remote.list.map(row => [row.id, row]))
  const occupied = new Set([...Object.keys(remote.scripts), ...remote.list.map(row => row.id), ...localToCloud.values()])
  const sharedIds = new Set(cloud.map(row => row.id))
  const scripts = { ...remote.scripts }
  for (const { id } of cloud) delete scripts[id]
  const nextMapping: WebDAVSourceMapping = []
  const shared = rows.map(row => {
    const mapped = localToCloud.get(row.id)
    const cloudId = mapped !== undefined && (sharedIds.has(mapped) || !cloudRecords.has(mapped) && !own(remote.scripts, mapped))
      ? mapped : takeId(row.id, occupied, `${row.id}\0${row.script}`)
    scripts[cloudId] = row.script
    nextMapping.push({ localId: row.id, cloudId })
    const priorRow = cloudRecords.get(cloudId)
    return { ...priorRow, ...commonFields(localRecords.get(row.id)!, cloudId), allowShowUpdateAlert: priorRow?.allowShowUpdateAlert ?? true }
  })
  const list = replaceSharedRows(remote.list, shared)
  return { data: { ...remote, list, scripts }, mapping: nextMapping }
}

export const buildWebDAVSourceDownload = (
  localData: PreparedSources, cloudData: PreparedSources, pairs: ReturnType<typeof pairSources>
): { data: WebDAVSourceBackup, mapping: WebDAVSourceMapping } => {
  const { backup: before, rows: localRows } = localData
  const cloudRows = cloudData.rows
  if (localRows.length === cloudRows.length && localRows.every((row, index) =>
    row.script === cloudRows[index].script && pairs.cloudToLocal.get(cloudRows[index].id) === row.id)) {
    return { data: before, mapping: sourceMapping(localRows, pairs) }
  }
  const cloudRecords = new Map(cloudData.backup.list.map(row => [row.id, row]))
  const localRecords = new Map(before.list.map(row => [row.id, row]))
  const { cloudToLocal } = pairs
  const occupied = new Set([...Object.keys(before.scripts), ...localRecords.keys(), ...cloudToLocal.values()])
  const sharedIds = new Set(localRows.map(row => row.id))
  const scripts = { ...before.scripts }
  for (const { id } of localRows) delete scripts[id]
  const nextMapping: WebDAVSourceMapping = []
  const shared = cloudRows.map(row => {
    const mapped = cloudToLocal.get(row.id)
    const localId = mapped !== undefined && (sharedIds.has(mapped) || /^user_api_[A-Za-z0-9_-]{1,180}$/.test(mapped) &&
      !localRecords.has(mapped) && !own(before.scripts, mapped)) ? mapped : takeId(
      /^user_api_[A-Za-z0-9_-]{1,180}$/.test(row.id) ? row.id : `user_api_sync_${digest(row.id).slice(0, 24)}`,
      occupied, `${row.id}\0${row.script}`)
    const existing = localRecords.get(localId)
    const unchanged = existing && normalizeScript(before.scripts[localId]) === row.script
    scripts[localId] = unchanged ? before.scripts[localId] : row.script
    nextMapping.push({ localId, cloudId: row.id })
    if (unchanged) return existing
    return { ...existing, ...commonFields(cloudRecords.get(row.id)!, localId), allowShowUpdateAlert: existing?.allowShowUpdateAlert ?? true }
  })
  const list = replaceSharedRows(before.list, shared)
  return { data: { ...before, list, scripts }, mapping: nextMapping }
}

export const sourceScriptDigests = () => {
  const memo = new Map<string, string>()
  return (script: string) => {
    let value = memo.get(script)
    if (!value) memo.set(script, value = digest(script))
    return value
  }
}

const validDigest = (value?: string) => !!value && /^[a-f0-9]{64}$/.test(value)

export const sourceMappingComplete = (mapping: WebDAVSourceMapping, rows: SharedWebDAVSource[]) =>
  mapping.length === rows.length && mapping.every((entry, i) => entry.localId === rows[i].id && validDigest(entry.digest))

// Work in cloud IDs; the upload and local apply keep their own private records and local IDs.
export const mergeWebDAVSources = (
  local: PreparedSources,
  remote: PreparedSources,
  mapping: WebDAVSourceMapping,
  paired: ReturnType<typeof pairSources>,
  hashScript: ReturnType<typeof sourceScriptDigests>,
  choices?: ReadonlyMap<string, WebDAVChoice>,
) => {
  const conflicts: WebDAVConflictRow[] = []
  const choose = (id: string, title: string, describe: () => [string, string]): WebDAVChoice => {
    id = 'userApis:' + id
    const side = choices?.get(id)
    if (side) return side
    const [local, remote] = describe()
    conflicts.push({ id, group: 'userApis', title, local, remote })
    return 'local'
  }
  const lRecords = new Map(local.backup.list.map(row => [row.id, row]))
  const rRecords = new Map(remote.backup.list.map(row => [row.id, row]))
  const remoteIds = new Set(remote.rows.map(row => row.id))
  const reserved = new Set([...rRecords.keys(), ...Object.keys(remote.backup.scripts), ...paired.localToCloud.values()])
  const localIds = new Map<string, string>()
  const remoteIdsForBase = new Map<string, string>()
  for (const row of local.rows) {
    const prior = paired.localToCloud.get(row.id)
    const cloudId = prior !== undefined && (remoteIds.has(prior) || !rRecords.has(prior) && !own(remote.backup.scripts, prior))
      ? prior : takeId(row.id, reserved, `${row.id}\0${row.script}`)
    localIds.set(row.id, cloudId)
    if (prior !== undefined) remoteIdsForBase.set(prior, cloudId)
  }
  const L = new Map(local.rows.map(row => [localIds.get(row.id)!, row]))
  const R = new Map(remote.rows.map(row => [row.id, row]))
  const base = new Map(mapping.map(row => [remoteIdsForBase.get(row.cloudId) ?? row.cloudId, row]))
  const result = new Map<string, { row: SharedWebDAVSource, info: SourceRecord }>()
  for (const id of new Set([...base.keys(), ...L.keys(), ...R.keys()])) {
    const left = L.get(id)
    const right = R.get(id)
    if (!left && !right) continue
    const previous = base.get(id)
    const leftDigest = left && hashScript(left.script)
    const rightDigest = right && hashScript(right.script)
    let side: WebDAVChoice
    if (leftDigest === rightDigest) side = 'remote'
    else if (!previous) side = left ? 'local' : 'remote'
    else if (validDigest(previous.digest) && previous.digest === leftDigest) side = 'remote'
    else if (validDigest(previous.digest) && previous.digest === rightDigest) side = 'local'
    else side = choose(hashScript(id), `自定义音源 · ${left?.name ?? right!.name}`, () => {
      const label = (row: SharedWebDAVSource | undefined, hash?: string) => row
        ? `保留「${row.name}」 · 脚本 ${hash!.slice(0, 12)}`
        : '删除此音源'
      return [label(left, leftDigest), label(right, rightDigest)]
    })
    const selected = side === 'local' ? left : right
    if (!selected) continue
    const info = (side === 'local' ? lRecords : rRecords).get(selected.id)!
    result.set(id, { row: selected, info })
  }
  const leftOrder = [...L.keys()]
  const rightOrder = [...R.keys()]
  const label = (ids: string[]) => ids.slice(0, 15).map(id => {
    const row = result.get(id)!.row
    return `${row.name} (${id})`
  }).join('、')
  const order = mergeOrder([...base.keys()], leftOrder, rightOrder, new Set(result.keys()), (l, r) =>
    choose('order', '自定义音源顺序', () => [label(l), label(r)]))
  const scripts = { ...remote.backup.scripts }
  for (const id of remoteIds) delete scripts[id]
  const shared = order.map(id => {
    const { row, info } = result.get(id)!
    const prior = rRecords.get(id)
    scripts[id] = row.script
    return prior && R.get(id)?.script === row.script ? prior
      : { ...prior, ...commonFields(info, id), allowShowUpdateAlert: prior?.allowShowUpdateAlert ?? true }
  })
  const merged = prepareWebDAVSources({
    ...remote.backup, list: replaceSharedRows(remote.backup.list, shared), scripts,
  })
  const knownPairs = [...localIds].map(([localId, cloudId]) => ({ localId, cloudId }))
  return {
    data: merged,
    pairs: pairSources(local.rows, merged.rows, [
      ...knownPairs, ...mapping.filter(row => !localIds.has(row.localId)),
    ]),
    conflicts,
  }
}

interface SourceReceipt {
  before: WebDAVSourceMapping
  beforeRemote: string
  plannedRemote: string
  recoverable: boolean
  confirmed?: boolean
  applying?: boolean
}
interface SourceRecordState {
  local?: string
  remote?: string
  mapping?: WebDAVSourceMapping
  pending?: SourceReceipt
}
type SourceOptions = {
  client: ReturnType<typeof createClient>
  target: string
  confirmTarget?: string
  operation: LX.WebDAV.Operation
  isCurrent: () => boolean
  resolution?: { side: WebDAVChoice, expected: LX.WebDAV.ConflictVersion, choices?: Record<string, WebDAVChoice> }
}
export interface SourceResult {
  uploaded: boolean
  downloaded: boolean
  conflict?: LX.WebDAV.ConflictVersion
  details?: { local: string[], remote: string[] }
  conflicts?: WebDAVConflictRow[]
}
const emptyResult = (): SourceResult => ({ uploaded: false, downloaded: false })
const sameRows = (a: SharedWebDAVSource[], b: SharedWebDAVSource[]) =>
  a.length === b.length && a.every((row, i) => row.id === b[i].id && row.script === b[i].script)
const sameOrder = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => id === b[i])
const ids = (list: SharedWebDAVSource[]) => list.map(row => row.id)
const contentHash = (rows: SharedWebDAVSource[]) => hash(rows.map(row => row.script))
const proof = (rows: SharedWebDAVSource[]) => hash([ids(rows), contentHash(rows)])
const prepare = (value: unknown) => {
  try { return prepareWebDAVSources(value) } catch { throw new WebDAVError('invalid_data') }
}
const parseEnvelope = (text: string) => {
  try {
    const result: unknown = JSON.parse(text)
    if (!object(result) || result.version !== '2' || !object(result.data)) throw Error()
    return { envelope: result, data: prepare(result.data) }
  } catch { throw new WebDAVError('invalid_data') }
}

/** Synchronize only the selected source document. Its ordered base/mapping and
 * in-flight receipt belong to this physical target, not the settings file. */
export const syncMobileSources = async({ client, target, confirmTarget, operation, isCurrent, resolution }: SourceOptions): Promise<SourceResult> => {
  const result = emptyResult()
  const storage = getStore('webdav')
  const record = storage.get<Record<string, SourceRecordState>>('sourceRecords')?.[target] ?? {}
  const save = async(value: SourceRecordState) => {
    await storage.update(data => ({ ...data, sourceRecords: { ...data.sourceRecords, [target]: value } }))
  }
  const check = () => { if (!isCurrent()) throw new WebDAVError('local_changed') }
  const file = await client.read()
  check()
  const parsed = file.content == null ? undefined : parseEnvelope(file.content)
  const { readSyncSourceSnapshot } = await import('../userApi/utils')
  const snapshot = await readSyncSourceSnapshot(!!record.mapping?.length || !!record.pending?.before.length)
  const local = prepare(snapshot.data)
  const remote = parsed?.data
  const L = local.rows
  const R = remote?.rows
  const LHash = contentHash(L)
  const RHash = R ? contentHash(R) : ''
  const pending = record.pending
  const observed = R ? proof(R) : ''
  const recovered = pending && (pending.confirmed || observed === pending.plannedRemote)
  const mapping = recovered ? pending.before : record.mapping ?? []
  const pairs = R ? pairSources(L, R, mapping) : undefined
  const identical = !!R && LHash === RHash && L.every((row, i) => pairs?.localToCloud.get(row.id) === R[i]?.id)
  const hasBase = record.local !== undefined && record.remote !== undefined && record.local === record.remote && record.mapping !== undefined
  const localUnchanged = hasBase && record.local === LHash && sameOrder(ids(L), mapping.map(row => row.localId))
  const remoteUnchanged = hasBase && R && record.remote === RHash && sameOrder(ids(R), mapping.map(row => row.cloudId))
  let direction: 'equal' | 'upload' | 'download' | 'conflict' | 'merge'
  if (!R) direction = record.remote === undefined && !pending ? 'upload' : 'conflict'
  else if (pairs?.ambiguous) direction = 'conflict'
  else if (identical) direction = 'equal'
  else if (pending && (recovered ? !pending.recoverable || pending.applying : observed !== pending.beforeRemote)) direction = 'conflict'
  else if (recovered) direction = 'merge'
  else if (hasBase) direction = localUnchanged ? 'download' : remoteUnchanged ? 'upload' : 'merge'
  else if (!L.length && record.local === undefined) direction = 'download'
  else if (record.local === LHash) direction = 'download'
  else if (record.remote === RHash) direction = 'upload'
  else direction = 'conflict'

  const hashScript = sourceScriptDigests()
  let merged = direction === 'merge' ? mergeWebDAVSources(local, remote!, mapping, pairs!, hashScript) : undefined
  const conflict = direction === 'conflict' || !!merged?.conflicts.length
  const version: LX.WebDAV.ConflictVersion = {
    local: proof(L), remote: R ? observed : hash(undefined), remoteMissing: !R, target: confirmTarget ?? target,
    base: hash(record),
  }
  const listSummary = (rows: SharedWebDAVSource[], other: SharedWebDAVSource[]) => {
    const others = new Set(other.map(row => row.script))
    const differences = rows.filter(row => !others.has(row.script))
    const firstOrderChange = Math.max(0, rows.findIndex((row, i) => row.script !== other[i]?.script))
    const visible = differences.length ? differences : rows.slice(firstOrderChange)
    return [String(rows.length), ...visible.slice(0, 15).map(row => row.name + ' (' + hashScript(row.script).slice(0, 8) + ')')]
  }
  const conflictResult = (): SourceResult => ({ ...result, conflict: version, details: merged?.conflicts.length ? {
    local: merged.conflicts.slice(0, 15).map(row => row.title + ': ' + row.local),
    remote: merged.conflicts.slice(0, 15).map(row => row.title + ': ' + row.remote),
  } : { local: listSummary(L, R ?? []), remote: R ? listSummary(R, L) : [] }, conflicts: merged?.conflicts })
  const checkLocal = async() => {
    check()
    if (!snapshot.isCurrent()) throw new WebDAVError('local_changed')
  }
  if (operation === 'inspect') return conflict ? conflictResult() : result
  if (operation === 'resolve') {
    if (!resolution || !conflict || hash(resolution.expected) !== hash(version) || (!R && resolution.side === 'remote')) return conflictResult()
    await checkLocal()
    if (direction === 'conflict') direction = resolution.side === 'local' ? 'upload' : 'download'
    else {
      const choices = new Map(merged!.conflicts.map(row => [row.id, resolution.choices?.[row.id] ?? resolution.side]))
      merged = mergeWebDAVSources(local, remote!, mapping, pairs!, hashScript, choices)
      if (merged.conflicts.length) return conflictResult()
    }
  } else if (operation === 'upload' || operation === 'download') {
    direction = operation
    merged = undefined
  } else if (conflict) return conflictResult()
  if (direction === 'download' && !R) throw new WebDAVError('missing_remote')
  await checkLocal()

  let final = merged?.data ?? remote
  let finalPairs = merged?.pairs ?? pairs
  let nextMapping: WebDAVSourceMapping
  if (direction === 'upload') {
    const previous = remote ?? prepare({ list: [], scripts: {} })
    const built = buildWebDAVSourceUpload(local, previous, finalPairs ?? pairSources(L, previous.rows, mapping))
    final = prepare(built.data)
    nextMapping = built.mapping
  } else nextMapping = sourceMapping(L, finalPairs!)
  const rows = final!.rows
  const upload = operation !== 'download' && (!R || !sameRows(rows, R))
  let receipt = pending
  if (upload) {
    const beforeIds = new Map(mapping.map(row => [row.localId, row.cloudId]))
    for (const [localId, cloudId] of finalPairs?.localToCloud ?? []) beforeIds.set(localId, cloudId)
    for (const { localId, cloudId } of nextMapping) beforeIds.set(localId, cloudId)
    const before = L.flatMap(row => {
      const cloudId = beforeIds.get(row.id)
      return cloudId === undefined ? [] : [{ localId: row.id, cloudId, digest: hashScript(row.script) }]
    })
    receipt = { before, beforeRemote: observed, plannedRemote: proof(rows), recoverable: before.length === L.length }
    await checkLocal()
    await save({ ...record, pending: receipt })
    try {
      await checkLocal()
      await client.write(JSON.stringify({
        ...parsed?.envelope, version: '2', lastModified: Date.now(), data: final!.backup,
      }), file, checkLocal)
    } catch (error) {
      if (!(error instanceof WebDAVError && error.uncertainWrite)) await save(record)
      if (error instanceof WebDAVError && error.code === 'remote_changed' && isCurrent()) {
        const refreshed = await syncMobileSources({ client, target, confirmTarget, operation: 'inspect', isCurrent })
        if (refreshed.conflict) return refreshed
      }
      throw error
    }
    receipt = { ...receipt, confirmed: true }
    await save({ ...record, pending: receipt })
    result.uploaded = true
  }
  if (direction === 'download' || direction === 'merge') {
    await checkLocal()
    const built = buildWebDAVSourceDownload(local, final!, finalPairs!)
    nextMapping = built.mapping
    if (built.data !== local.backup) {
      const { applySyncedSources } = await import('../userApi/index')
      const selected = global.lx.appSetting['common.apiSource']
      await getStore('webdav-local-backup').update(previous => ({
        ...previous, type: 'lx-music-webdav', version: 1, updatedAt: Date.now(),
        data: { ...previous.data, userApis: { ...snapshot.data, selected } },
      }))
      await checkLocal()
      if (receipt && (upload || recovered)) {
        receipt = { ...receipt, applying: true }
        await save({ ...record, pending: receipt })
      }
      await applySyncedSources(snapshot, built.data, isCurrent)
      result.downloaded = true
    }
  }
  check()
  const nextHash = final === remote ? RHash : direction === 'upload' ? LHash : contentHash(rows)
  if (record.local === nextHash && record.remote === nextHash && !pending && sourceMappingComplete(mapping, L) &&
      nextMapping.length === mapping.length && nextMapping.every((row, i) => row.localId === mapping[i].localId && row.cloudId === mapping[i].cloudId)) return result
  const rowById = new Map(rows.map(row => [row.id, row]))
  const completed: SourceRecordState = {
    local: nextHash, remote: nextHash,
    mapping: nextMapping.map(row => {
      const item = rowById.get(row.cloudId)
      if (!item) throw new WebDAVError('local_changed')
      return { ...row, digest: hashScript(item.script) }
    }),
  }
  if (hash(record) !== hash(completed)) await save(completed)
  return result
}
