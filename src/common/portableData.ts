import { MAX_LX_SOURCES, safeSourceUrl } from './userApiUpdates'
import { MUSIC_FREE_METHODS, type MusicFreeRecord } from './musicFree'

// Strict, non-executing validation/normalisation for the account and source
// sections of portable snapshots (WebDAV sync and manual backups). The same
// rules as the source helpers are used so data written by one version is
// always accepted by the other. Nothing here reads a file, touches Electron or
// runs a script. This module is shared by the renderer and worker, so it must
// stay free of Node-only APIs (UTF-8 lengths use the platform TextEncoder).
export const COOKIE_PLATFORMS = ['wy', 'tx', 'kg', 'kw', 'mg'] as const
export type CookiePlatform = typeof COOKIE_PLATFORMS[number]
export type CookieValues = Record<CookiePlatform, string>

export const MAX_COOKIE_LENGTH = 8192
export const MAX_MUSIC_FREE_RECORDS = 40
export const MAX_SOURCE_BYTES = 2 * 1024 * 1024
// A snapshot itself is capped at 32 MiB by the WebDAV client. No single source
// section may use more than that; the client enforces the overall document size.
export const MAX_SECTION_SCRIPT_BYTES = 32 * 1024 * 1024

export class PortableDataError extends Error {
  constructor() {
    super('invalid_data')
    this.name = 'PortableDataError'
  }
}
function invalid(): never { throw new PortableDataError() }
const reserved = new Set(['__proto__', 'constructor', 'prototype'])
const isRecord = (value: unknown): value is Record<string, unknown> => value != null && typeof value === 'object' && !Array.isArray(value)
const plain = (value: unknown): value is Record<string, unknown> => {
  if (!isRecord(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
// JSON.parse turns a "__proto__" key into an own property; never hand such an
// object to a spread or an Object.assign.
const assertNoReserved = (value: Record<string, unknown>) => {
  for (const key of Object.keys(value)) if (reserved.has(key)) invalid()
}
const encoder = new TextEncoder()
const utf8ByteLength = (value: string) => encoder.encode(value).length
const stringOf = (value: unknown, max: number, nonEmptyTrim = false): string => {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) invalid()
  if (nonEmptyTrim && !value.trim()) invalid()
  return value
}
// Same http(s) rule as the source modules: public hosts only, no credentials.
// The value is only stored; it is not requested while syncing.
const optionalSourceUrl = (raw: unknown): string | undefined => {
  if (raw == null || raw === '') return undefined
  if (typeof raw !== 'string') invalid()
  if (!raw.trim()) return undefined
  try { return safeSourceUrl(raw) } catch { return invalid() }
}

export const normalizeCookies = (value: unknown): CookieValues => {
  if (!plain(value)) invalid()
  for (const key of Object.keys(value)) {
    if (reserved.has(key) || !(COOKIE_PLATFORMS as readonly string[]).includes(key)) invalid()
  }
  const result: CookieValues = { wy: '', tx: '', kg: '', kw: '', mg: '' }
  for (const platform of COOKIE_PLATFORMS) {
    const raw = value[platform]
    result[platform] = raw === undefined
      ? ''
      : typeof raw == 'string' && raw.length <= MAX_COOKIE_LENGTH && !/[\0\r\n]/.test(raw)
        ? raw
        : invalid()
  }
  return result
}

export const normalizeUserApis = (value: unknown): LX.UserApi.UserApiInfoFull[] => {
  if (!Array.isArray(value) || value.length > MAX_LX_SOURCES) invalid()
  const ids = new Set<string>()
  const result: LX.UserApi.UserApiInfoFull[] = []
  let totalBytes = 0
  for (const item of value) {
    if (!plain(item)) invalid()
    assertNoReserved(item)
    if (typeof item.id != 'string' || !/^user_api_[A-Za-z0-9_-]{1,80}$/.test(item.id) || ids.has(item.id)) invalid()
    ids.add(item.id)
    const name = stringOf(item.name, 256, true)
    const description = item.description == null ? '' : stringOf(item.description, 4096)
    if (item.allowShowUpdateAlert != null && typeof item.allowShowUpdateAlert != 'boolean') invalid()
    const script = stringOf(item.script, Number.MAX_SAFE_INTEGER, true)
    if (utf8ByteLength(script) > MAX_SOURCE_BYTES) invalid()
    // Static metadata shape only: LX sources always begin with a comment block.
    // This is a regexp on text, never an evaluation of the script.
    if (!/^\/\*[\s\S]+?\*\//.test(script)) invalid()
    totalBytes += utf8ByteLength(script)
    if (totalBytes > MAX_SECTION_SCRIPT_BYTES) invalid()
    const author = item.author == null ? undefined : stringOf(item.author, 256)
    const homepage = item.homepage == null ? undefined : stringOf(item.homepage, 2048)
    const version = item.version == null ? undefined : stringOf(item.version, 64)
    const sourceUrl = optionalSourceUrl(item.sourceUrl)
    result.push({
      id: item.id,
      name,
      description,
      allowShowUpdateAlert: item.allowShowUpdateAlert === true,
      ...(author !== undefined ? { author } : {}),
      ...(homepage !== undefined ? { homepage } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
      script,
    })
  }
  return result
}

export const normalizeMusicFreeRecords = (value: unknown): MusicFreeRecord[] => {
  if (!Array.isArray(value) || value.length > MAX_MUSIC_FREE_RECORDS) invalid()
  const ids = new Set<string>()
  const result: MusicFreeRecord[] = []
  let totalBytes = 0
  for (const item of value) {
    if (!plain(item)) invalid()
    assertNoReserved(item)
    if (typeof item.id != 'string' || !/^musicfree_[a-f\d]{24}$/.test(item.id) || ids.has(item.id)) invalid()
    ids.add(item.id)
    const name = stringOf(item.name, 100, true)
    const version = stringOf(item.version, 80)
    const author = stringOf(item.author, 100)
    if (!Array.isArray(item.methods) || !item.methods.length || item.methods.length > MUSIC_FREE_METHODS.length) invalid()
    const methods: string[] = item.methods.map((method: unknown) => {
      if (typeof method != 'string' || !(MUSIC_FREE_METHODS as readonly string[]).includes(method)) invalid()
      return method
    })
    if (new Set(methods).size !== methods.length) invalid()
    if (!Array.isArray(item.primaryKey) || !item.primaryKey.length || item.primaryKey.length > 16) invalid()
    const primaryKey: string[] = item.primaryKey.map((key: unknown) => {
      if (typeof key != 'string' || !/^[\w-]{1,80}$/.test(key) || reserved.has(key)) invalid()
      return key
    })
    if (!Array.isArray(item.supportedSearchType) || item.supportedSearchType.length > 5) invalid()
    const supportedSearchType: string[] = item.supportedSearchType.map((type: unknown) => stringOf(type, 64))
    if (supportedSearchType.some(type => !type.length)) invalid()
    if (!Array.isArray(item.userVariables) || item.userVariables.length > 40) invalid()
    const variableKeys = new Set<string>()
    const userVariables: Array<{ key: string, title: string }> = item.userVariables.map((variable: unknown) => {
      if (!plain(variable)) invalid()
      assertNoReserved(variable)
      const key = stringOf(variable.key, 100)
      if (!key.length || reserved.has(key) || variableKeys.has(key)) invalid()
      variableKeys.add(key)
      return { key, title: stringOf(variable.title, 200) }
    })
    if (!plain(item.variables)) invalid()
    const variables: Record<string, string> = {}
    for (const [key, variable] of Object.entries(item.variables)) {
      if (!variableKeys.has(key) || reserved.has(key)) invalid()
      Object.defineProperty(variables, key, { value: stringOf(variable, 8192), enumerable: true, writable: true, configurable: true })
    }
    if (typeof item.enabled != 'boolean') invalid()
    const script = stringOf(item.script, Number.MAX_SAFE_INTEGER, true)
    if (utf8ByteLength(script) > MAX_SOURCE_BYTES) invalid()
    totalBytes += utf8ByteLength(script)
    if (totalBytes > MAX_SECTION_SCRIPT_BYTES) invalid()
    const sourceUrl = optionalSourceUrl(item.sourceUrl)
    result.push({
      id: item.id as MusicFreeRecord['id'],
      name,
      version,
      author,
      methods,
      primaryKey,
      supportedSearchType,
      userVariables,
      variables,
      enabled: item.enabled,
      ...(sourceUrl ? { sourceUrl } : {}),
      script,
    })
  }
  return result
}
