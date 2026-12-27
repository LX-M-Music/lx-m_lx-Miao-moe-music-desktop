import { createHash } from 'node:crypto'
import { MUSIC_FREE_METHODS, type MusicFreeRecord } from '@common/musicFree'
import getStore from '@main/utils/store'
import { getScript, getUserApis, importApi } from '../userApi/utils'

const text = (value: unknown, max = 120) => {
  if (typeof value !== 'string' || value.length > max || /[\r\n\0]/.test(value)) throw Error('metadata')
  return value
}
const strings = (value: unknown) => {
  if (!Array.isArray(value) || value.length > 64) throw Error('metadata')
  return value.map(item => text(item))
}
const scriptText = (script: unknown) => {
  if (typeof script !== 'string' || !script.trim() || Buffer.byteLength(script) > 2 * 1024 * 1024) throw Error('script')
  return script
}
// Rebuild each record from an allowlist: no variables, credentials, URLs or enabled state.
const disabledRecord = (record: MusicFreeRecord): MusicFreeRecord => {
  const name = text(record.name, 100)
  if (!name.trim() || !Array.isArray(record.userVariables) || record.userVariables.length > 64) throw Error('metadata')
  return {
    id: `musicfree_${createHash('sha256').update(name).digest('hex').slice(0, 24)}`,
    name,
    author: text(record.author),
    version: text(record.version),
    methods: strings(record.methods).filter(method => MUSIC_FREE_METHODS.some(item => item === method)),
    primaryKey: strings(record.primaryKey),
    supportedSearchType: strings(record.supportedSearchType),
    userVariables: record.userVariables.map(item => {
      const key = text(item.key)
      if (['__proto__', 'constructor', 'prototype'].includes(key)) throw Error('metadata')
      return { key, title: text(item.title) }
    }),
    variables: {},
    enabled: false,
    script: scriptText(record.script),
  }
}

export const readSources = async(subject: 'lx' | 'musicfree') => {
  const items: Array<string | MusicFreeRecord> = []
  let size = 0
  const append = (item: string | MusicFreeRecord) => {
    size += Buffer.byteLength(typeof item === 'string' ? item : item.script)
    if (items.length >= 40 || size > 16 * 1024 * 1024) throw Error('size')
    items.push(item)
  }
  if (subject === 'musicfree') {
    for (const record of getStore('musicfree', false).get<MusicFreeRecord[]>('plugins') ?? []) append(disabledRecord(record))
  } else {
    for (const item of getUserApis()) append(scriptText(await getScript(item.id)))
  }
  return items
}

// Never call the MusicFree import/inspect path: it executes the supplied script.
export const prepareSources = async(subject: 'lx' | 'musicfree', value: unknown) => {
  if (!Array.isArray(value) || !value.length || value.length > 40) throw Error('size')
  if (subject === 'musicfree') {
    const records = value.map(disabledRecord)
    return async() => {
      let count = 0
      await getStore('musicfree', false).update(current => {
        const plugins: MusicFreeRecord[] = [...(current.plugins ?? [])]
        for (const record of records) {
          if (plugins.some(item => item.id === record.id || item.script === record.script)) continue
          if (plugins.length >= 40) throw Error('size')
          plugins.push(record)
          count++
        }
        return { ...current, plugins }
      })
      return count
    }
  }
  const scripts = new Set(value.map(scriptText))
  for (const script of scripts) if (!/^\/\*[\s\S]+?\*\//.test(script)) throw Error('format')
  for (const item of getUserApis()) scripts.delete(await getScript(item.id))
  return async() => {
    // importApi allocates a fresh ID, never selects it or starts a runtime.
    for (const script of scripts) await importApi(script)
    return scripts.size
  }
}
