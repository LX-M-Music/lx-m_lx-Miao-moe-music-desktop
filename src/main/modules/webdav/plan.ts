import { hash, isEmpty } from './data'
import { buildPlaylistBase, mergePlaylists, playlistBaseDigest, type PlaylistBase } from './playlistMerge'
import { recoverPlaylistWrite, type AppliedPlaylistWrite, type PendingPlaylistWrite, type PlaylistWrite } from './playlistRecovery'

// A Walnut scheduled backup can replace the whole cloud file without first
// reading desktop edits. Its timestamp can be newer even when its songs are older.
const removesPlaylistsOrSongs = (local: LX.Sync.List.ListData, remote: LX.Sync.List.ListData) => {
  const losesSongs = (before: LX.Music.MusicInfo[], after: LX.Music.MusicInfo[]) => {
    const ids = new Set(after.map(song => song.id))
    return before.some(song => !ids.has(song.id))
  }
  if (losesSongs(local.defaultList, remote.defaultList) || losesSongs(local.loveList, remote.loveList)) return true
  const incoming = new Map(remote.userList.map(list => [list.id, list.list]))
  return local.userList.some(list => {
    const next = incoming.get(list.id)
    return !next || losesSongs(list.list, next)
  })
}

export type Baseline = Partial<Record<LX.WebDAV.Section, { local: string, remote: string, scope?: string }>>
type Direction = 'upload' | 'download' | 'conflict' | 'missing' | 'equal' | 'none'
type Lists = LX.Sync.List.ListData
type Side = 'local' | 'remote'

const sectionDirection = (operation: 'sync' | 'upload' | 'download', local: LX.WebDAV.Data, remote: LX.WebDAV.Data,
  section: LX.WebDAV.Section, previous?: Baseline[LX.WebDAV.Section], pair?: Baseline[LX.WebDAV.Section], changedScope = false): Direction => {
  const localHash = pair?.local ?? hash(local[section])
  const remoteHash = pair?.remote ?? hash(remote[section])
  if (operation === 'download' && remote[section] === undefined) return 'missing'
  if (localHash === remoteHash) return 'equal'
  if (operation !== 'sync') return operation
  if (section === 'settings' && changedScope) {
    if (remote[section] !== undefined || (previous && previous.remote !== remoteHash)) return 'conflict'
    return 'upload'
  }
  if (!previous) {
    if (remote[section] === undefined) return 'upload'
    return isEmpty(section, local) ? 'download' : 'conflict'
  }
  const localChanged = localHash !== previous.local
  const remoteChanged = remoteHash !== previous.remote
  if ((localChanged && remoteChanged) || (remoteChanged && remote[section] === undefined)) return 'conflict'
  return localChanged ? 'upload' : remoteChanged ? 'download' : 'none'
}

export const planSync = (operation: 'sync' | 'upload' | 'download', local: LX.WebDAV.Data, remote: LX.WebDAV.Data, baseline: Baseline, sections: LX.WebDAV.Section[], hashes?: Baseline, changedScope = false) => {
  const result = { upload: [] as LX.WebDAV.Section[], download: [] as LX.WebDAV.Section[], conflicts: [] as LX.WebDAV.Section[], missing: [] as LX.WebDAV.Section[] }
  for (const section of sections) {
    const direction = sectionDirection(operation, local, remote, section, baseline[section], hashes?.[section], changedScope)
    if (direction !== 'equal' && direction !== 'none') result[direction === 'conflict' ? 'conflicts' : direction].push(section)
  }
  return result
}

export interface PlaylistExecution {
  content: Lists
  contentHash: string
  upload: boolean
  restore: boolean
  merged: boolean
  snapshot: PlaylistBase
  receipt?: { beforeLocal: PlaylistBase, beforeRemote: string, planned: PlaylistBase, retry?: PlaylistWrite }
}

export const planPlaylists = ({
  operation, local, remote, hashes, previous, base, pending, pendingConflict, applied, migrating, containsPrivate,
}: {
  operation: LX.WebDAV.Operation, local: Lists, remote?: Lists, hashes: NonNullable<Baseline['playlists']>,
  previous?: Baseline['playlists'], base?: PlaylistBase, pending?: PendingPlaylistWrite, pendingConflict: boolean,
  applied?: AppliedPlaylistWrite, migrating: boolean, containsPrivate: boolean,
}) => {
  const manual = operation === 'upload' || operation === 'download'
  const direction = sectionDirection(manual ? operation : 'sync', { playlists: local }, { playlists: remote }, 'playlists', previous, hashes)
  const snapshots = new Map<string, { base: PlaylistBase, digest: string }>()
  const snapshot = (content: Lists, contentHash: string) => {
    let value = snapshots.get(contentHash)
    if (!value) {
      const compact = buildPlaylistBase(content, contentHash, contentHash, hash)
      value = { base: compact, digest: playlistBaseDigest(compact, hash) }
      snapshots.set(contentHash, value)
    }
    return value
  }
  const localSnapshot = () => snapshot(local, hashes.local)
  const remoteSnapshot = () => remote ? snapshot(remote, hashes.remote) : undefined
  const equal = (content: Lists, contentHash: string, other: Lists | undefined, otherHash: string) =>
    contentHash === otherHash || (other !== undefined && snapshot(content, contentHash).digest === snapshot(other, otherHash).digest)

  const decide = (choices?: ReadonlyMap<string, Side>) => {
    if (manual) return
    if (pending) {
      const recovered = recoverPlaylistWrite(pending, applied, local, remote, choices)
      if (recovered.action !== 'replan') return recovered
    }
    if (!remote) return
    // Each side can have a different locationUpdateTime but already share the same playlist content.
    if (!pending && !pendingConflict && !migrating && !containsPrivate &&
      previous?.local === hashes.local && previous.remote === hashes.remote &&
      base?.local === hashes.local && base.remote === hashes.remote) return
    if (equal(local, hashes.local, remote, hashes.remote)) return { action: 'complete' as const, playlists: local }
    if (base && direction === 'conflict') {
      return { action: 'merge' as const, ...mergePlaylists(base, local, remote, hash, choices, { local: localSnapshot().base, remote: remoteSnapshot()!.base }) }
    }
  }
  const decision = decide()
  const recoveryChoice = hash('interrupted-playlist-write')
  const details: LX.WebDAV.PlaylistConflict[] | undefined = decision?.action === 'merge' && decision.conflicts.length ? decision.conflicts :
    decision?.action === 'review' && remote ? [{
      id: recoveryChoice, kind: 'recovery', title: '上次写入结果无法确认',
      local: '保留本机歌单，覆盖云端', remote: '使用当前云端歌单，覆盖本机',
    }] : undefined
  const conflict = decision ? !!details || decision.action === 'review' :
    direction === 'conflict' || (!manual && pendingConflict && hashes.local !== hashes.remote) ||
    (!manual && !base && !!remote && (direction === 'download' ? removesPlaylistsOrSongs(local, remote) : direction === 'upload' && removesPlaylistsOrSongs(remote, local)))

  const execution = (side: Direction, merged?: Lists, isMerge = false, ancestor?: PlaylistWrite): PlaylistExecution | undefined => {
    const content = merged ?? (side === 'upload' ? local : remote)
    if (!content) return
    const contentHash = content === local ? hashes.local : content === remote ? hashes.remote : hash(content)
    const upload = side === 'upload' || (operation === 'resolve' ? migrating && side === 'download' : migrating || containsPrivate) ||
      (merged !== undefined && !equal(content, contentHash, remote, hashes.remote))
    const restore = side === 'download' || (merged !== undefined && !equal(content, contentHash, local, hashes.local))
    if (!upload && !restore) {
      if (merged === undefined && direction !== 'equal') return
      if (base?.local === hashes.local && base.remote === hashes.remote && !pending && !conflict) return
    }
    const final = snapshot(content, contentHash)
    const planned = { ...final.base, local: final.digest, remote: final.digest }
    return {
      content, contentHash, upload, restore, merged: isMerge, snapshot: planned,
      ...(upload || (restore && !pending) ? { receipt: {
        beforeLocal: localSnapshot().base, beforeRemote: remoteSnapshot()?.digest ?? hashes.remote,
        planned, retry: ancestor,
      } } : {}),
    }
  }
  const selected = (value: typeof decision) => {
    if (!value || (value.action !== 'complete' && (value.action !== 'merge' || value.conflicts.length))) return
    return execution('none', value.playlists, value.action === 'merge', 'knownWrite' in value ? value.knownWrite : undefined)
  }
  return {
    conflict, details, missing: direction === 'missing', clearsPending: !!decision && !conflict,
    summary: decision?.action === 'merge' ? decision.changes : undefined,
    execution: operation !== 'inspect' && operation !== 'resolve' && !conflict
      ? decision ? selected(decision) : execution(direction) : undefined,
    resolve(side?: Side, choices?: ReadonlyMap<string, Side>) {
      if (!conflict) return
      if (!details) return side ? execution(side === 'local' ? 'upload' : 'download') : undefined
      if (side !== undefined || !choices || choices.size !== details.length || details.some(item => !['local', 'remote'].some(value => value === choices.get(item.id)))) return
      if (decision?.action === 'review') {
        let ancestor: PlaylistWrite | undefined
        if (pending) {
          const { retry, ...write } = pending
          ancestor = retry ?? write
        }
        return execution('none', choices.get(recoveryChoice) === 'remote' ? remote : local, false, ancestor)
      }
      return selected(decide(choices))
    },
  }
}
