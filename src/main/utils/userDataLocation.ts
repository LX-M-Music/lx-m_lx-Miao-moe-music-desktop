import path from 'node:path'

export interface PortableRootContext {
  platform: NodeJS.Platform
  isPackaged: boolean
  exePath: string
  edition: LX.UpdateEdition
  portableExecutableDir?: string
  portableExecutableFile?: string
  hasPortableDirectory: (portablePath: string) => boolean
}

// A portable release keeps all of its profile data next to the program. The
// green archive is expanded into a normal folder, where the launcher does not
// provide PORTABLE_EXECUTABLE_DIR, so its packaged runtime marker is the source
// of truth. The single-file launcher runs from a temporary extraction folder
// and must use the directory of the outer executable instead.
export const resolvePortableRoot = (context: PortableRootContext): string | null => {
  if (context.platform != 'win32' || !context.isPackaged) return null
  if (context.portableExecutableDir) return path.resolve(context.portableExecutableDir)
  if (context.portableExecutableFile) return path.dirname(path.resolve(context.portableExecutableFile))

  const executableDirectory = path.dirname(path.resolve(context.exePath))
  if (context.edition == 'portable') return executableDirectory
  return context.hasPortableDirectory(path.join(executableDirectory, 'portable')) ? executableDirectory : null
}

export interface LegacyAppDataCandidate {
  userDataDir: string
  lxDataDir: string
  dbModifiedMs: number
  configModifiedMs: number
  modifiedMs: number
}

export const inspectLegacyAppDataDir = (
  appDataPath: string,
  appName: string,
  deps: {
    exists: (p: string) => boolean
    isDirectory: (p: string) => boolean
    mtimeMs: (p: string) => number
  },
): LegacyAppDataCandidate | null => {
  const userDataDir = path.join(appDataPath, appName)
  const lxDataDir = path.join(userDataDir, 'LxDatas')
  try {
    if (!deps.exists(lxDataDir) || !deps.isDirectory(lxDataDir)) return null
  } catch {
    return null
  }
  const dbPath = path.join(lxDataDir, 'lx.data.db')
  const configPath = path.join(lxDataDir, 'config_v2.json')
  let dbModifiedMs = 0
  let configModifiedMs = 0
  try { if (deps.exists(dbPath)) dbModifiedMs = deps.mtimeMs(dbPath) } catch {}
  try { if (deps.exists(configPath)) configModifiedMs = deps.mtimeMs(configPath) } catch {}
  if (!dbModifiedMs && !configModifiedMs) return null
  return {
    userDataDir,
    lxDataDir,
    dbModifiedMs,
    configModifiedMs,
    modifiedMs: Math.max(dbModifiedMs, configModifiedMs),
  }
}

export interface PortableMigrationDecisionInput {
  candidate: LegacyAppDataCandidate | null
  targetLxDataDir: string
  targetDbModifiedMs: number
  targetConfigModifiedMs: number
  dismissedSourceModifiedMs?: number
}

/**
 * Prompt when portable mode is in use and the AppData profile contains data
 * newer than (or missing from) the portable profile, and the user has not
 * already dismissed migration for that exact AppData revision.
 */
export const shouldPromptAppDataMigration = (input: PortableMigrationDecisionInput): boolean => {
  if (!input.candidate) return false
  if (input.dismissedSourceModifiedMs != null && input.dismissedSourceModifiedMs >= input.candidate.modifiedMs) return false
  const targetLatest = Math.max(input.targetDbModifiedMs, input.targetConfigModifiedMs)
  // AppData has a database/config that is newer than portable data (or portable has none).
  return targetLatest === 0 || input.candidate.dbModifiedMs > input.targetDbModifiedMs || input.candidate.configModifiedMs > input.targetConfigModifiedMs
}
