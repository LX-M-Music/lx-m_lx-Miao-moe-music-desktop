import { importUserApi } from '@renderer/utils/ipc'
import { userApi } from '@renderer/store'
import { importMusicFree } from '@renderer/store/musicFree'
import { rememberUpdateUrl } from './userApiUpdates'

export interface CustomSourceImportResult {
  imported: string[]
  errors: string[]
}

// Upper bound for stored LX sources; MusicFree sources use their own limit in the main
// process. Kept in one place so the check and the message cannot drift apart.
export const MAX_LX_SOURCES = 50

export const importCustomSource = async(input: { script: string, url?: string }): Promise<CustomSourceImportResult> => {
  const script = input.script.replace(/^\uFEFF/, '').trim()
  if (!script || Buffer.byteLength(script, 'utf8') > 2 * 1024 * 1024) throw new Error('SOURCE_IMPORT_INVALID: 自定义源文件不能为空或超过 2 MiB')
  // LX requires a leading metadata comment. CommonJS exports take precedence
  // unless the script explicitly uses the LX bridge (including bundled LX APIs).
  const hasLxHeader = /^\/\*[\s\S]+?\*\//.test(script)
  const hasCommonJs = /\b(?:module\s*(?:\.\s*exports|\[\s*['"]exports['"]\s*\])|exports\s*(?:\.|\[))/.test(script)
  const hasLxBridge = /\b(?:window|globalThis)\s*(?:\.\s*lx|\[\s*['"]lx['"]\s*\])|\blx\s*\.\s*(?:EVENT_NAMES|on|send|request)\b/.test(script)
  if (!hasLxHeader || (hasCommonJs && !hasLxBridge)) {
    const result = await importMusicFree({ ...input, script })
    return { imported: result.imported, errors: result.errors }
  }
  if (userApi.list.length >= MAX_LX_SOURCES) throw new Error(`SOURCE_IMPORT_LIMIT: 最多导入 ${MAX_LX_SOURCES} 个 LX 自定义源`)
  // The main process validates and persists the original link on the source
  // record (`sourceUrl`); localStorage only mirrors it for the update panel.
  const { apiList, apiInfo } = await importUserApi(script, input.url)
  if (apiInfo.sourceUrl) rememberUpdateUrl(apiInfo.id, apiInfo.sourceUrl)
  userApi.list = apiList
  return { imported: [apiInfo.name], errors: [] }
}
