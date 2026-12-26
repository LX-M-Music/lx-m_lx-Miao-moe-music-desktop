import { userApis as defaultUserApis } from './config'
import { STORE_NAMES } from '@common/constants'
import getStore from '@main/utils/store'
import zlib from 'node:zlib'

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

// An absent registry is legitimate only before any populated source set has
// been synchronized. An intentional deletion is persisted as an explicit [].
const requireSourceRegistry = (stored: LX.UserApi.UserApiInfoFull[] | undefined, expectStored = false) => {
  if (stored === undefined) {
    const records = getStore('webdav', false).get<Record<string, {
      mapping?: unknown[]
      pending?: { before?: unknown[] }
    }>>('sourceRecords') ?? {}
    if (expectStored || Object.values(records).some(record => record.mapping?.length || record.pending?.before?.length)) {
      throw new Error('source registry missing')
    }
    return defaultUserApis
  }
  if (!Array.isArray(stored)) throw new Error('source registry damaged')
  return stored
}

export const getUserApis = (): LX.UserApi.UserApiInfo[] => {
  if (userApis) return userApis

  const electronStore_userApi = getStore(STORE_NAMES.USER_API, false)
  const infoFull = requireSourceRegistry(electronStore_userApi.get<LX.UserApi.UserApiInfoFull[] | undefined>('userApis'))
  let requiredUpdate = false
  for (let i = 0; i < infoFull.length; i++) {
    const api = infoFull[i]
    if (api.version != null) continue
    requiredUpdate ||= true
    try {
      infoFull.splice(i, 1, {
        ...parseScriptInfo(api.script.startsWith('gz_') ? zlib.inflateSync(Buffer.from(api.script.slice(3), 'base64')).toString('utf8') : api.script),
        ...api,
      })
    } catch {
      throw new Error('source registry damaged')
    }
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
const parseScriptInfo = (script: string) => {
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
const updateStoredApis = async(change: (apis: LX.UserApi.UserApiInfoFull[]) => LX.UserApi.UserApiInfoFull[]) => {
  const store = getStore(STORE_NAMES.USER_API, false)
  await store.update(current => ({ ...current, userApis: change(requireSourceRegistry(current.userApis)) }))
  const saved = store.get<LX.UserApi.UserApiInfoFull[]>('userApis')
  scripts = new Map(saved.map(api => [api.id, api.script]))
  userApis = saved.map(({ script, ...api }) => api)
}
const changeApis = async(change: (apis: LX.UserApi.UserApiInfoFull[]) => LX.UserApi.UserApiInfoFull[]) => {
  getUserApis()
  await updateStoredApis(change)
}
export const importApi = async(scriptRaw: string): Promise<LX.UserApi.UserApiInfo> => {
  let scriptInfo = parseScriptInfo(scriptRaw)
  const script = await deflateScript(scriptRaw)
  const apiInfo = {
    id: `user_api_${Math.random().toString().substring(2, 5)}_${Date.now()}`,
    ...scriptInfo,
    allowShowUpdateAlert: true,
  }
  await changeApis(apis => {
    const existing = apis.find(api => api.script === script)
    if (existing) throw new Error(`导入失败，脚本内容与已有的源「${existing.name}」相同`)
    return [...apis, { ...apiInfo, script }]
  })
  return apiInfo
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

// Read the persisted source collection rather than a renderer cache. A missing
// previously synchronized registry is not an intentional empty collection.
export interface SyncSourceSnapshot {
  data: { list: LX.UserApi.UserApiInfo[], scripts: Record<string, string> }
  version: string
  isCurrent: () => boolean
}
const sourceVersion = (apis: LX.UserApi.UserApiInfoFull[]) =>
  JSON.stringify(apis.map(({ id, script }) => [id, script]))

export const readSyncSourceSnapshot = async(expectStored = false): Promise<SyncSourceSnapshot> => {
  const store = getStore(STORE_NAMES.USER_API, false)
  const stored = store.get<LX.UserApi.UserApiInfoFull[] | undefined>('userApis')
  const raw = requireSourceRegistry(stored, expectStored)
  if (!Array.isArray(raw) || raw.some(row => !row || typeof row.id !== 'string' || typeof row.script !== 'string')) throw new Error('source registry damaged')
  const version = sourceVersion(raw)
  const plain = await Promise.all(raw.map(async({ script, ...info }) => ({ info, script: await inflateScript(script) })))
  return {
    data: { list: plain.map(row => row.info), scripts: Object.fromEntries(plain.map(row => [row.info.id, row.script])) },
    version,
    isCurrent: () => !store.pending && sourceVersion(requireSourceRegistry(store.get<LX.UserApi.UserApiInfoFull[] | undefined>('userApis'), expectStored)) === version,
  }
}

export const replaceSyncedApis = async(
  before: SyncSourceSnapshot,
  next: { list: Array<Record<string, unknown> & {id: string}>, scripts: Record<string, string> },
  isCurrent: () => boolean,
) => {
  const beforeIds = new Map(before.data.list.map(row => [row.id, row]))
  const prepared = await Promise.all(next.list.map(async row => {
    const previous = beforeIds.get(row.id)
    const plain = next.scripts[row.id]
    if (typeof plain !== 'string') throw new Error('source script missing')
    const unchanged = previous && plain === before.data.scripts[row.id]
    if (unchanged) return { id: row.id }
    // Retain the platform's normal metadata validation and compressed storage format.
    const info = parseScriptInfo(plain)
    for (const key of Object.keys(INFO_NAMES) as Array<keyof typeof INFO_NAMES>) {
      const value = row[key]
      if (typeof value === 'string' && (key !== 'name' || value)) {
        info[key] = value.length > INFO_NAMES[key] ? value.slice(0, INFO_NAMES[key]) + '...' : value
      }
    }
    return { id: row.id, ...info, script: await deflateScript(plain), allowShowUpdateAlert: true }
  }))
  await updateStoredApis(apis => {
    if (!isCurrent() || sourceVersion(apis) !== before.version) throw new Error('[local_changed] source registry changed')
    const remoteIds = new Map(apis.map(row => [row.id, row]))
    return prepared.map(row => {
      const existing = remoteIds.get(row.id)
      if (!('script' in row)) return existing!
      return { ...row, script: row.script, allowShowUpdateAlert: existing ? (existing.allowShowUpdateAlert ?? false) : true }
    })
  })
  return getUserApis()
}
