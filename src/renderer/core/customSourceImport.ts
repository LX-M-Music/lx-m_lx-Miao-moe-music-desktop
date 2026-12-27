import { MAX_BACKUP_FILE, validateJsonTree } from '@common/backup'
import { MAX_LX_SOURCES } from '@common/userApiUpdates'
import { errorText } from '@common/utils/errorMessage'
import { basename, readFileLimited, readLxConfigFile } from '@common/utils/nodejs'
import { importUserApi } from '@renderer/utils/ipc'
import { userApi } from '@renderer/store'
import { importMusicFree } from '@renderer/store/musicFree'
import { rememberUpdateUrl } from './userApiUpdates'

export interface CustomSourceImportResult {
  imported: string[]
  errors: string[]
}

const MAX_SCRIPT_BYTES = 2 * 1024 * 1024

const normalizeScript = (raw: string) => {
  const script = raw.replace(/^\uFEFF/, '').trim()
  if (!script || Buffer.byteLength(script, 'utf8') > MAX_SCRIPT_BYTES) throw new Error('SOURCE_IMPORT_INVALID: 自定义源文件不能为空或超过 2 MiB')
  return script
}

const importLxScript = async(script: string, url?: string) => {
  if (userApi.list.length >= MAX_LX_SOURCES) throw new Error(`SOURCE_IMPORT_LIMIT: 最多导入 ${MAX_LX_SOURCES} 个 LX 自定义源`)
  // The main process validates and persists the original link on the source
  // record (`sourceUrl`); localStorage only mirrors it for the update panel.
  const { apiList, apiInfo } = await importUserApi(script, url)
  if (apiInfo.sourceUrl) rememberUpdateUrl(apiInfo.id, apiInfo.sourceUrl)
  userApi.list = apiList
  return apiInfo.name
}

export const importCustomSource = async(input: { script: string, url?: string }): Promise<CustomSourceImportResult> => {
  const script = normalizeScript(input.script)
  // LX requires a leading metadata comment. CommonJS exports take precedence
  // unless the script explicitly uses the LX bridge (including bundled LX APIs).
  const hasLxHeader = /^\/\*[\s\S]+?\*\//.test(script)
  const hasCommonJs = /\b(?:module\s*(?:\.\s*exports|\[\s*['"]exports['"]\s*\])|exports\s*(?:\.|\[))/.test(script)
  const hasLxBridge = /\b(?:window|globalThis)\s*(?:\.\s*lx|\[\s*['"]lx['"]\s*\])|\blx\s*\.\s*(?:EVENT_NAMES|on|send|request)\b/.test(script)
  if (!hasLxHeader || (hasCommonJs && !hasLxBridge)) {
    const result = await importMusicFree({ ...input, script })
    return { imported: result.imported, errors: result.errors }
  }
  return { imported: [await importLxScript(script, input.url)], errors: [] }
}

const isRecord = (value: unknown): value is Record<string, unknown> => value != null && typeof value === 'object' && !Array.isArray(value)

const importLxSourceBackup = async(data: unknown): Promise<CustomSourceImportResult> => {
  if (!isRecord(data) || !Array.isArray(data.list) || !isRecord(data.scripts)) {
    throw new Error('[SOURCE_BACKUP_INVALID] ' + errorText('user_api__backup_invalid', '未找到有效的 LX-X 音源备份'))
  }
  if (!data.list.length) return { imported: [], errors: [errorText('user_api__backup_empty', '备份中没有音源')] }
  const imported: string[] = []
  const errors: string[] = []
  const seen = new Set<string>()
  for (const entry of data.list) {
    const name = isRecord(entry) && typeof entry.name === 'string' && entry.name ? entry.name : errorText('user_api__backup_unnamed', '未命名音源')
    try {
      const id = isRecord(entry) ? entry.id : null
      if (typeof id !== 'string' || !Object.hasOwn(data.scripts, id) || typeof data.scripts[id] !== 'string') {
        throw new Error(errorText('user_api__backup_missing_script', '备份缺少歌源脚本'))
      }
      if (seen.has(id)) continue
      seen.add(id)
      // Reimport through LX to derive desktop IDs and leave the current source selected.
      imported.push(await importLxScript(normalizeScript(data.scripts[id])))
    } catch (error) { errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`) }
  }
  return { imported, errors }
}

const parseWebDAVSourceBackup = (script: string) => {
  let backup: unknown
  try { backup = JSON.parse(script.replace(/^\uFEFF/, '')) } catch { return }
  if (!isRecord(backup) || backup.version !== '2' || typeof backup.lastModified !== 'number' || !isRecord(backup.data)) return
  validateJsonTree(backup)
  return backup.data
}

export const importWebDAVSourceBackup = async(script: string) => importLxSourceBackup(parseWebDAVSourceBackup(script))

export const importLocalCustomSource = async(filePath: string): Promise<CustomSourceImportResult> => {
  const path = filePath.toLowerCase()
  if (path.endsWith('.lxmc')) {
    const backup: unknown = await readLxConfigFile(filePath)
    return importLxSourceBackup(isRecord(backup) && backup.type === 'allData_v3' && isRecord(backup.data) ? backup.data.userApis : null)
  }
  const script = (await readFileLimited(filePath, path.endsWith('.json') ? MAX_BACKUP_FILE : MAX_SCRIPT_BYTES)).toString('utf8')
  if (path.endsWith('.json')) {
    const backup = parseWebDAVSourceBackup(script)
    // A damaged mobile backup must not be interpreted as a MusicFree plugin or subscription.
    if (backup != null || basename(path) === 'user_apis.json') return importLxSourceBackup(backup)
  }
  return importCustomSource({ script })
}
