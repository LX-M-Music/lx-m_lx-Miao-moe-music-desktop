import { userApis as defaultUserApis } from './config'
import { STORE_NAMES } from '@common/constants'
import getStore from '@main/utils/store'
import zlib from 'node:zlib'
import { MAX_LX_SOURCES, safeSourceUrl, trustedUpdateUrl, type UpdateTarget } from '@common/userApiUpdates'

let userApis: LX.UserApi.UserApiInfo[] | null
let scripts = new Map<string, string>()

const saveData = () => {
  void getStore(STORE_NAMES.USER_API).set('userApis', userApis!.map(api => {
    return {
      ...api,
      script: scripts.get(api.id),
    }
  }))
}

export const getUserApis = (): LX.UserApi.UserApiInfo[] => {
  if (userApis) return userApis

  const electronStore_userApi = getStore(STORE_NAMES.USER_API)
  let infoFull = electronStore_userApi.get<LX.UserApi.UserApiInfoFull[]>('userApis')
  let requiredUpdate = false
  if (infoFull) {
    for (let i = 0; i < infoFull.length; i++) {
      const api = infoFull[i]
      if (api.version != null) continue
      requiredUpdate ||= true
      try {
        infoFull.splice(i, 1, {
          ...parseScriptInfo(api.script),
          ...api,
        })
      } catch (e) {
        infoFull.splice(i, 1)
        i--
      }
    }
  } else {
    infoFull = defaultUserApis
    void electronStore_userApi.set('userApis', infoFull)
  }
  userApis = infoFull.map(api => {
    if (api.allowShowUpdateAlert == null) api.allowShowUpdateAlert = false
    const { script, ...info } = api
    scripts.set(api.id, script)
    return info
  })
  if (requiredUpdate) saveData()
  return userApis
}

const INFO_NAMES = {
  name: 24,
  description: 36,
  author: 56,
  homepage: 1024,
  version: 36,
} as const
type INFO_NAMES_Type = typeof INFO_NAMES
const matchInfo = (scriptInfo: string) => {
  const infoArr = scriptInfo.split(/\r?\n/)
  const rxp = /^\s?\*\s?@(\w+)\s(.+)$/
  const infos: Partial<Record<keyof typeof INFO_NAMES, string>> = {}
  for (const info of infoArr) {
    const result = rxp.exec(info)
    if (!result) continue
    const key = result[1] as keyof typeof INFO_NAMES
    if (INFO_NAMES[key] == null) continue
    infos[key] = result[2].trim()
  }

  for (const [key, len] of Object.entries(INFO_NAMES) as Array<{ [K in keyof INFO_NAMES_Type]: [K, INFO_NAMES_Type[K]] }[keyof INFO_NAMES_Type]>) {
    infos[key] ||= ''
    if (infos[key] == null) infos[key] = ''
    else if (infos[key].length > len) infos[key] = infos[key].substring(0, len) + '...'
  }

  return infos as Record<keyof typeof INFO_NAMES, string>
}
export const parseScriptInfo = (script: string) => {
  const result = /^\/\*[\S|\s]+?\*\//.exec(script)
  if (!result) throw new Error('无效的自定义源文件')

  let scriptInfo = matchInfo(result[0])

  scriptInfo.name ||= `user_api_${new Date().toLocaleString()}`
  return scriptInfo
}
const deflateScript = async(script: string) => new Promise<string>((resolve, reject) => {
  zlib.deflate(Buffer.from(script, 'utf8'), (err, buf) => {
    if (err) {
      reject(err)
      return
    }
    resolve('gz_' + buf.toString('base64'))
  })
})
const inflateScript = async(script: string) => new Promise<string>((resolve, reject) => {
  if (script.startsWith('gz_')) {
    zlib.inflate(Buffer.from(script.substring(3), 'base64'), (err, buf) => {
      if (err) {
        reject(err)
        return
      }
      resolve(buf.toString('utf8'))
    })
  } else resolve(script)
})
const changeApis = async(change: (apis: LX.UserApi.UserApiInfoFull[]) => LX.UserApi.UserApiInfoFull[]) => {
  getUserApis()
  const store = getStore(STORE_NAMES.USER_API)
  await store.update(current => ({ ...current, userApis: change(current.userApis ?? userApis!.map(api => ({ ...api, script: scripts.get(api.id)! }))) }))
  const saved = store.get<LX.UserApi.UserApiInfoFull[]>('userApis')
  scripts = new Map(saved.map(api => [api.id, api.script]))
  userApis = saved.map(({ script, ...api }) => api)
}
// Original link of a source. Stored for both manual checks and for future
// updates, so it must survive restarts (localStorage alone is not enough).
// Public HTTP(S) links may be stored; actually checking/downloading an update
// still goes through trustedUpdateUrl and therefore requires HTTPS.
const normalizeSourceUrl = (raw: unknown) => {
  if (raw == null || raw === '') return undefined
  if (typeof raw !== 'string') throw new Error('来源地址无效')
  const value = raw.trim()
  return value ? safeSourceUrl(value) : undefined
}

export const importApi = async(scriptRaw: string, target?: UpdateTarget, sourceUrl?: string): Promise<LX.UserApi.UserApiInfo> => {
  let scriptInfo = parseScriptInfo(scriptRaw)
  const script = await deflateScript(scriptRaw)
  const source = normalizeSourceUrl(sourceUrl)
  const apiInfo: LX.UserApi.UserApiInfo = {
    id: `user_api_${Math.random().toString().substring(2, 5)}_${Date.now()}`,
    ...scriptInfo,
    allowShowUpdateAlert: true,
    ...(source ? { sourceUrl: source } : {}),
  }
  await changeApis(apis => {
    const existing = apis.find(api => api.script === script)
    if (existing) throw new Error(`导入失败，脚本内容与已有的源「${existing.name}」相同`)
    if (target) {
      const matches = apis.filter(api => api.id === target.id)
      const current = matches[0]
      // A renamed script is only accepted when the popup update path explicitly
      // allowed it (the main process already showed old name → new name in its
      // confirmation). id, installed version and the remote version stay strict.
      if (matches.length !== 1 || (!target.allowRename && current.name !== apiInfo.name) || current.version !== target.version || apiInfo.version !== target.nextVersion) throw new Error('更新目标已变化，请重新检查')
      apiInfo.id = current.id
      apiInfo.allowShowUpdateAlert = current.allowShowUpdateAlert
      // The URL an update was fetched from becomes the new source URL; when
      // none is given the previous link is retained.
      const nextSourceUrl = source ?? current.sourceUrl
      if (nextSourceUrl) apiInfo.sourceUrl = nextSourceUrl
      else Reflect.deleteProperty(apiInfo, 'sourceUrl')
      return apis.map(api => api === current ? { ...api, ...apiInfo, script } : api)
    }
    return [...apis, { ...apiInfo, script }]
  })
  return apiInfo
}

// Persist (or clear, with an empty string) the update URL on an existing LX
// source record. Only the URL is changed; the script and its runtime stay as-is.
export const setSourceUrl = async(id: string, rawUrl: string) => {
  if (typeof id !== 'string' || typeof rawUrl !== 'string') throw new Error('更新地址参数无效')
  const value = rawUrl.trim() ? trustedUpdateUrl(rawUrl) : ''
  await changeApis(apis => {
    const matches = apis.filter(api => api.id === id)
    if (matches.length !== 1) throw new Error('音源不存在或已变化，请重新打开音源管理')
    return apis.map(api => {
      if (api.id !== id) return api
      if (value) return { ...api, sourceUrl: value }
      const { sourceUrl: _sourceUrl, ...rest } = api
      return rest
    })
  })
  return getUserApis().find(api => api.id === id)?.sourceUrl
}

export const removeApi = async(ids: string[]) => {
  await changeApis(apis => apis.filter(api => !ids.includes(api.id)))
}

export const setAllowShowUpdateAlert = async(id: string, enable: boolean) => {
  await changeApis(apis => apis.map(api => api.id === id ? { ...api, allowShowUpdateAlert: enable } : api))
}

export const getScript = async(id: string) => {
  return inflateScript(scripts.get(id) ?? '')
}

const plainObject = (value: unknown): value is Record<string, any> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
const optionalString = (value: unknown, field: string, max: number) => {
  if (value == null) return undefined
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) throw new Error(`LX 音源同步数据的 ${field} 字段无效`)
  return value
}

// Strict, non-executing validation used when source records come from a sync
// snapshot. Only whitelisted fields are kept; scripts are only parsed as text
// (metadata comment) and are never evaluated here.
export const validateUserApisForSync = (input: unknown): LX.UserApi.UserApiInfoFull[] => {
  if (!Array.isArray(input)) throw new Error('LX 音源同步数据格式无效')
  if (input.length > MAX_LX_SOURCES) throw new Error(`LX 音源同步数据最多包含 ${MAX_LX_SOURCES} 个源`)
  const ids = new Set<string>()
  return input.map((item, index) => {
    const label = `第 ${index + 1} 个 LX 音源`
    if (!plainObject(item)) throw new Error(`同步数据中的${label}格式无效`)
    if (typeof item.id !== 'string' || !/^user_api_[A-Za-z0-9_-]{1,80}$/.test(item.id)) throw new Error(`同步数据中的${label} ID 无效`)
    if (ids.has(item.id)) throw new Error(`LX 音源同步数据包含重复 ID：${item.id}`)
    ids.add(item.id)
    if (typeof item.name !== 'string' || !item.name.trim() || item.name.length > 256 || item.name.includes('\0')) throw new Error(`LX 音源 ${item.id} 的名称无效`)
    if (item.description != null && (typeof item.description !== 'string' || item.description.length > 4096 || item.description.includes('\0'))) throw new Error(`LX 音源 ${item.id} 的描述无效`)
    if (item.allowShowUpdateAlert != null && typeof item.allowShowUpdateAlert !== 'boolean') throw new Error(`LX 音源 ${item.id} 的更新弹窗设置无效`)
    if (typeof item.script !== 'string' || !item.script.trim() || Buffer.byteLength(item.script, 'utf8') > 2 * 1024 * 1024) throw new Error(`LX 音源 ${item.id} 的脚本为空或超过 2 MiB`)
    // Static metadata check only: the legacy format requires a leading comment.
    try { parseScriptInfo(item.script) } catch { throw new Error(`LX 音源 ${item.id} 的脚本缺少有效的元数据注释`) }
    const author = optionalString(item.author, 'author', 256)
    const homepage = optionalString(item.homepage, 'homepage', 2048)
    const version = optionalString(item.version, 'version', 64)
    const sourceUrl = item.sourceUrl == null || item.sourceUrl === '' ? undefined : normalizeSourceUrl(item.sourceUrl)
    return {
      id: item.id,
      name: item.name,
      description: typeof item.description === 'string' ? item.description : '',
      allowShowUpdateAlert: item.allowShowUpdateAlert === true,
      ...(author != null ? { author } : {}),
      ...(homepage != null ? { homepage } : {}),
      ...(version != null ? { version } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
      script: item.script,
    }
  })
}

// Full records (with decompressed scripts) for WebDAV sync. Never executes the
// scripts; only the in-memory scripts registry is read.
export const getUserApisForSync = async(): Promise<LX.UserApi.UserApiInfoFull[]> => {
  const list = getUserApis()
  return Promise.all(list.map(async api => {
    const script = await getScript(api.id)
    if (!script) throw new Error(`无法读取 LX 音源「${api.name}」的脚本`)
    let sourceUrl: string | undefined
    if (api.sourceUrl) {
      // Legacy/manually edited records may carry a link that is not a public
      // HTTP(S) URL. Omit only that link so it cannot poison a sync snapshot.
      try { sourceUrl = safeSourceUrl(api.sourceUrl) } catch {}
    }
    return {
      id: api.id,
      name: api.name,
      description: api.description ?? '',
      allowShowUpdateAlert: Boolean(api.allowShowUpdateAlert),
      ...(api.author != null ? { author: api.author } : {}),
      ...(api.homepage != null ? { homepage: api.homepage } : {}),
      ...(api.version != null ? { version: api.version } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
      script,
    }
  }))
}

// Runtime invalidation hook, registered by rendererEvent/rendererEvent so this
// module does not need to import it (which would create a cycle). After a full
// replacement, old provider windows must not keep serving the old script.
let replacedListener: (() => void) | undefined
export const setUserApisReplacedListener = (listener: (() => void) | undefined) => { replacedListener = listener }

// Replace all LX sources from a sync snapshot. Every record is validated and
// compressed before the store changes, so a bad record leaves current data
// untouched. No script is ever executed here.
export const replaceUserApisForSync = async(apis: LX.UserApi.UserApiInfoFull[]): Promise<void> => {
  const normalized = validateUserApisForSync(apis)
  const compressed = await Promise.all(normalized.map(async api => deflateScript(api.script)))
  const next: LX.UserApi.UserApiInfoFull[] = normalized.map((api, index) => ({ ...api, script: compressed[index] }))
  await changeApis(() => next)
  // Refresh `scripts` independently of the store implementation (the store
  // update is awaited, but this guarantees the cache matches the new records).
  const saved = getStore(STORE_NAMES.USER_API).get<LX.UserApi.UserApiInfoFull[]>('userApis') ?? next
  scripts = new Map(saved.map(api => [api.id, api.script]))
  userApis = saved.map(({ script, ...api }) => api)
  try { replacedListener?.() } catch {}
}
