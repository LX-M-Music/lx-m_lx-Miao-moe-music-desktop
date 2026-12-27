import { MUSIC_FREE_METHODS, type MusicFreeRecord } from '@common/musicFree'
import { safeSourceUrl } from '@common/userApiUpdates'

export const MAX_MUSIC_FREE_RECORDS = 40
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const plainObject = (value: unknown): value is Record<string, any> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
const isString = (value: unknown, max: number, allowEmpty = true): value is string => typeof value === 'string' && value.length <= max && (allowEmpty || value.length > 0) && !value.includes('\0')

// Strict validation/normalisation of complete MusicFree records, used when
// records come from a WebDAV sync snapshot. Nothing is executed here: the
// sandbox runtime is never started, scripts are treated as plain text.
export const normalizeMusicFreeRecords = (input: unknown): MusicFreeRecord[] => {
  if (!Array.isArray(input)) throw new Error('MusicFree 音源同步数据格式无效')
  if (input.length > MAX_MUSIC_FREE_RECORDS) throw new Error(`MusicFree 音源同步数据最多包含 ${MAX_MUSIC_FREE_RECORDS} 个源`)
  const ids = new Set<string>()
  return input.map((item, index) => {
    const label = `第 ${index + 1} 个 MusicFree 音源`
    if (!plainObject(item)) throw new Error(`同步数据中的${label}格式无效`)
    if (typeof item.id !== 'string' || !/^musicfree_[a-f\d]{24}$/.test(item.id) || ids.has(item.id)) throw new Error(`同步数据中的${label} ID 无效或重复`)
    ids.add(item.id)
    if (!isString(item.name, 100, false) || !item.name.trim()) throw new Error(`MusicFree 音源 ${item.id} 的名称无效`)
    if (!isString(item.version, 80)) throw new Error(`MusicFree 音源 ${item.id} 的版本无效`)
    if (!isString(item.author, 100)) throw new Error(`MusicFree 音源 ${item.id} 的作者无效`)
    if (!Array.isArray(item.methods) || !item.methods.length || item.methods.length > MUSIC_FREE_METHODS.length || item.methods.some((method: unknown) => typeof method !== 'string' || !MUSIC_FREE_METHODS.includes(method as typeof MUSIC_FREE_METHODS[number])) || new Set(item.methods).size !== item.methods.length) throw new Error(`MusicFree 音源 ${item.id} 的功能列表无效`)
    if (!Array.isArray(item.primaryKey) || !item.primaryKey.length || item.primaryKey.length > 16 || item.primaryKey.some((key: unknown) => typeof key !== 'string' || !/^[\w-]{1,80}$/.test(key) || FORBIDDEN_KEYS.has(key))) throw new Error(`MusicFree 音源 ${item.id} 的主键无效`)
    if (!Array.isArray(item.supportedSearchType) || item.supportedSearchType.length > 5 || item.supportedSearchType.some((type: unknown) => !isString(type, 64, false))) throw new Error(`MusicFree 音源 ${item.id} 的搜索类型无效`)
    if (!Array.isArray(item.userVariables) || item.userVariables.length > 40) throw new Error(`MusicFree 音源 ${item.id} 的配置项无效`)
    const variableKeys = new Set<string>()
    const userVariables: Array<{ key: string, title: string }> = item.userVariables.map((variable: unknown) => {
      if (!plainObject(variable) || !isString(variable.key, 100, false) || FORBIDDEN_KEYS.has(variable.key) || variableKeys.has(variable.key) || !isString(variable.title, 200)) throw new Error(`MusicFree 音源 ${item.id} 的配置项无效`)
      variableKeys.add(variable.key)
      return { key: variable.key, title: variable.title }
    })
    if (!plainObject(item.variables)) throw new Error(`MusicFree 音源 ${item.id} 的配置值无效`)
    const variables: Record<string, string> = {}
    for (const [key, value] of Object.entries(item.variables)) {
      if (!variableKeys.has(key) || FORBIDDEN_KEYS.has(key) || !isString(value, 8192)) throw new Error(`MusicFree 音源 ${item.id} 的配置值无效`)
      variables[key] = value
    }
    if (typeof item.enabled !== 'boolean') throw new Error(`MusicFree 音源 ${item.id} 的启用状态无效`)
    if (typeof item.script !== 'string' || !item.script.trim() || Buffer.byteLength(item.script, 'utf8') > MAX_SCRIPT_BYTES || item.script.includes('\0')) throw new Error(`MusicFree 音源 ${item.id} 的脚本为空或超过 2 MiB`)
    let sourceUrl: string | undefined
    if (item.sourceUrl != null && item.sourceUrl !== '') {
      if (typeof item.sourceUrl !== 'string') throw new Error(`MusicFree 音源 ${item.id} 的来源地址无效`)
      sourceUrl = safeSourceUrl(item.sourceUrl)
    }
    const id = item.id as MusicFreeRecord['id']
    const record: MusicFreeRecord = {
      id,
      name: item.name,
      version: item.version,
      author: item.author,
      methods: [...item.methods],
      primaryKey: [...item.primaryKey],
      supportedSearchType: [...item.supportedSearchType],
      userVariables,
      variables,
      enabled: item.enabled,
      ...(sourceUrl ? { sourceUrl } : {}),
      script: item.script,
    }
    return record
  })
}
