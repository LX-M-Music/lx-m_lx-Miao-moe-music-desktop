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
