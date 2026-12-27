import { mergePlaylists, playlistContentDigest, restorePlaylistBase, type PlaylistBase } from './playlistMerge'
import { hash } from './data'

type Lists = LX.Sync.List.ListData
type Choices = ReadonlyMap<string, 'local' | 'remote'>

export interface PlaylistWrite {
  id: string
  beforeLocal: PlaylistBase
  beforeRemote: string
  beforeRemoteMissing: boolean
  planned: PlaylistBase
  confirmed: boolean
}

export interface PendingPlaylistWrite extends PlaylistWrite {
  // If the recovery PUT didn't land, keep the older unresolved decision.
  // This is one bounded predecessor, never a chain of attempts.
  retry?: PlaylistWrite
}

export interface AppliedPlaylistWrite {
  id: string
  base: PlaylistBase
}

const digest = (lists: Lists) => playlistContentDigest(lists, hash)

export const recoverPlaylistWrite = (pending: PendingPlaylistWrite, applied: AppliedPlaylistWrite | undefined, local: Lists, remote: Lists | undefined, choices?: Choices) => {
  if (!remote) return { action: !pending.confirmed && !pending.retry && pending.beforeRemoteMissing ? 'replan' as const : 'review' as const }
  const localDigest = digest(local)
  const remoteDigest = digest(remote)
  if (localDigest === remoteDigest) return { action: 'complete' as const, playlists: local }

  const write = applied?.id !== pending.id && !pending.confirmed && remoteDigest !== pending.planned.remote &&
    remoteDigest === pending.beforeRemote && pending.retry ? pending.retry : pending
  if (applied?.id === write.id) {
    return { action: 'merge' as const, ...mergePlaylists(applied.base, local, remote, hash, choices), knownWrite: { ...write, confirmed: true } }
  }
  if (!write.confirmed && remoteDigest !== write.planned.remote) {
    return { action: remoteDigest === write.beforeRemote ? 'replan' as const : 'review' as const }
  }
  const knownWrite = { ...write, confirmed: true }
  if (localDigest === write.planned.local) {
    return { action: 'merge' as const, ...mergePlaylists(write.planned, local, remote, hash, choices), knownWrite }
  }
  if (remoteDigest === write.planned.remote) {
    return { action: 'merge' as const, ...mergePlaylists(write.beforeLocal, local, remote, hash, choices), knownWrite }
  }
  const planned = restorePlaylistBase(write.planned, [local, remote], hash)
  if (!planned) return { action: 'review' as const }
  // Reconstruct the local side only. A local removal stays absent here so the
  // final merge asks about it against the live cloud copy, not the old upload.
  const replay = mergePlaylists(write.beforeLocal, local, planned, hash)
  if (replay.conflicts.some(item => item.removedOn !== 'local')) return { action: 'review' as const }
  return { action: 'merge' as const, ...mergePlaylists(write.planned, replay.playlists, remote, hash, choices), knownWrite }
}
