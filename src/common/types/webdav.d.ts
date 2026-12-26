declare namespace LX {
  namespace WebDAV {
    type Section = 'playlists' | 'downloadHistory' | 'downloadTasks' | 'settings' | 'dislike'
    type SharedSection = 'userApis' | 'cookies'
    type Item = Section | SharedSection
    type CookiePlatform = 'tx' | 'wy' | 'kg'
    interface CookieConflict { platform: CookiePlatform, local: string, remote: string, localHash: string, remoteHash: string, remoteMissing: boolean, localMissing?: boolean }
    type Operation = 'test' | 'sync' | 'upload' | 'download' | 'inspect' | 'resolve'
    type ConflictSide = 'local' | 'remote'
    interface ConflictVersion { local: string, remote: string, remoteMissing: boolean, target?: string, base?: string }
    interface PlaylistConflict {
      id: string
      kind: 'playlist' | 'name' | 'source' | 'track' | 'order' | 'recovery'
      title: string
      local: string
      remote: string
    }
    interface SettingConflict { key: string, local: string, remote: string }
    interface IgnoreState { keys: string[], settings?: ConflictVersion, rows?: SettingConflict[] }
    interface ConflictSnapshot { identity: string, coupledDownloads?: boolean, items: Partial<Record<Item, ConflictVersion>>, cookieConflicts?: CookieConflict[] }
    interface Resolution {
      selection: Partial<Record<Item, ConflictSide>>
      expected: ConflictSnapshot
      playlistChoices?: Record<string, ConflictSide>
      cookieChoices?: Partial<Record<CookiePlatform, ConflictSide>>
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
    | 'local_changed' | 'cookie_direction' | 'missing_remote' | 'missing_sections' | 'missing_validator' | 'downloads_running' | 'local_error'

    interface Result {
      success: boolean
      operation: Operation
      time: number
      uploaded: Item[]
      downloaded: Item[]
      error?: ErrorCode
      statusCode?: number
      diagnostic?: string
      request?: string
      sections?: Item[]
      conflictSnapshot?: ConflictSnapshot
      playlistsMerged?: boolean
      playlistConflicts?: PlaylistConflict[]
      playlistMergeSummary?: { added: number, removed: number }
      settingConflicts?: SettingConflict[]
      cookieConflicts?: CookieConflict[]
      cookieSkipped?: CookiePlatform[]
      conflictDetails?: Partial<Record<Item, { local: string[], remote: string[] }>>
      failures?: Array<{ sections: Item[], error: ErrorCode }>
      // eslint-disable-next-line @typescript-eslint/consistent-type-imports -- Keep this file an ambient namespace declaration.
      diff?: import('../syncDiff').SyncDiff
      lastSuccess?: number
    }
  }
}
