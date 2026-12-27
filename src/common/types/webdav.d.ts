declare namespace LX {
  namespace WebDAV {
    type Section = 'playlists' | 'downloadHistory' | 'downloadTasks' | 'settings' | 'cookies' | 'userApi' | 'musicfree' | 'dislike'
    // The five platform account cookies. Every key is always present; an empty
    // string is a valid value and lets a download clear that platform's cookie.
    interface Cookies {
      wy: string
      tx: string
      kg: string
      kw: string
      mg: string
    }
    type Operation = 'test' | 'sync' | 'upload' | 'download' | 'inspect' | 'resolve'
    type ConflictSide = 'local' | 'remote'
    interface ConflictVersion { local: string, remote: string, remoteMissing: boolean, target?: string, base?: string }
    interface PlaylistConflict {
      id: string
      kind: 'playlist' | 'name' | 'source' | 'track' | 'order' | 'recovery'
      removedOn?: ConflictSide
      title: string
      local: string
      remote: string
    }
    interface ConflictSnapshot { identity: string, coupledDownloads?: boolean, items: Partial<Record<Section, ConflictVersion>> }
    interface Resolution {
      selection: Partial<Record<Section, ConflictSide>>
      expected: ConflictSnapshot
      playlistChoices?: Record<string, ConflictSide>
    }
    type Request = Exclude<Operation, 'resolve'> |
    { operation: 'test', config: ConnectionConfig } |
    { operation: 'sync', skipDownloadRestore: true } |
    { operation: 'resolve', resolution: Resolution, skipDownloadRestore?: boolean }

    interface Config {
      url: string
      username: string
      password: string
      directory: string
    }

    interface ConnectionConfig extends Config {
      playlistsDirectory: string
    }

    interface Data {
      playlists?: LX.Sync.List.ListData
      downloadHistory?: LX.Download.ListItem[]
      downloadTasks?: LX.Download.ListItem[]
      settings?: Partial<LX.AppSetting>
      cookies?: Cookies
      userApi?: LX.UserApi.UserApiInfoFull[]
      // eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Keep this file an ambient namespace declaration.
      musicfree?: Array<import('../musicFree').MusicFreeRecord>
      dislike?: LX.Dislike.DislikeRules
    }

    interface Snapshot {
      type: 'lx-music-webdav'
      version: 1
      updatedAt: number
      data: Data
    }

    type ErrorCode = 'invalid_config' | 'disabled' | 'empty_selection' | 'busy' | 'network' | 'timeout'
    | 'auth' | 'http' | 'invalid_data' | 'too_large' | 'redirect' | 'conflict' | 'playlist_removals' | 'remote_changed'
    | 'local_changed' | 'missing_remote' | 'missing_sections' | 'missing_validator' | 'downloads_running' | 'local_error'

    interface Result {
      success: boolean
      operation: Operation
      time: number
      uploaded: Section[]
      downloaded: Section[]
      error?: ErrorCode
      statusCode?: number
      diagnostic?: string
      request?: string
      sections?: Section[]
      // Source sections whose records/runtimes may have been replaced during
      // this attempt (even when it failed and was rolled back). Renderers use
      // this to rebuild LX runtimes and re-read the MusicFree store.
      sourcesTouched?: Section[]
      conflictSnapshot?: ConflictSnapshot
      playlistsMerged?: boolean
      playlistConflicts?: PlaylistConflict[]
      playlistMergeSummary?: { added: number, removed: number }
      conflictDetails?: Partial<Record<Section, { local: string[], remote: string[] }>>
      failures?: Array<{ sections: Section[], error: ErrorCode }>
      // eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Keep this file an ambient namespace declaration.
      diff?: import('../syncDiff').SyncDiff
      lastSuccess?: number
    }
  }
}
