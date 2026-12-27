const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { gzipSync } = require('node:zlib')
const loader = require('./helpers/load-typescript.cjs')

const fixture = (lxCount = 0, musicFreeError) => {
  const calls = []
  const userApi = { list: Array.from({ length: lxCount }, (_, index) => ({ id: `lx-${index}` })) }
  const load = loader({
    '@common/utils': { log: {} },
    '@common/utils/errorMessage': { errorText: (_key, fallback) => fallback },
    'electron-log/node': {},
    '@renderer/store': { userApi },
    '@renderer/utils/ipc': { importUserApi: async script => {
      calls.push({ type: 'lx', script })
      const apiInfo = { id: 'lx-imported', name: 'LX fixture' }
      return { apiInfo, apiList: [...userApi.list, apiInfo] }
    } },
    '@renderer/store/musicFree': { importMusicFree: async input => {
      calls.push({ type: 'musicfree', ...input })
      if (musicFreeError) throw musicFreeError
      return { imported: ['MusicFree fixture'], errors: [], plugins: [] }
    } },
  })
  return { ...load('src/renderer/core/customSourceImport.ts'), calls, userApi }
}

test('existing import detects commented/minified CommonJS plugins and JSON subscriptions without treating them as LX', async() => {
  const { importCustomSource, calls, userApi } = fixture()
  for (const script of [
    "module.exports={platform:'Fixture',search(){}}",
    "/**\n * @name MusicFree fixture\n */\nmodule.exports={platform:'Fixture',search(){}}",
    "/* metadata */ module['exports']={default:{platform:'Fixture',search(){}}}",
    "/* metadata */ exports.default={platform:'Fixture',search(){}}",
    '{"plugins":[{"url":"plugin.js"}]}',
    '["https://example.com/plugin.js"]',
  ]) assert.deepEqual((await importCustomSource({ script })).imported, ['MusicFree fixture'])
  assert(calls.every(call => call.type === 'musicfree'))
  assert.equal(userApi.list.length, 0)
  const input = { script: '{"plugins":[{"url":"./plugin.js"}]}', url: 'https://example.com/sub/list.json' }
  await importCustomSource(input)
  assert.deepEqual(calls.at(-1), { type: 'musicfree', ...input })
})

test('existing LX imports preserve metadata, bundled dependencies and store updates', async() => {
  const { importCustomSource, calls, userApi } = fixture()
  for (const script of [
    '/**\n * @name LX fixture\n */\nlx.send(lx.EVENT_NAMES.inited, {sources:{}})',
    '/**\n * @name Bundled LX\n */\n(function(module){module.exports=1})({exports:{}}); const {send}=window.lx;',
    '/* legacy metadata */ console.log("legacy")',
  ]) assert.deepEqual((await importCustomSource({ script })).imported, ['LX fixture'])
  assert(calls.every(call => call.type === 'lx'))
  assert.equal(userApi.list.length, 3)
})

test('LX imports keep working after the former 20-source limit', async() => {
  const { importCustomSource, calls, userApi } = fixture(20)
  await importCustomSource({ script: '/* LX */ lx.on(lx.EVENT_NAMES.request,()=>{})' })
  await importCustomSource({ script: "/* MusicFree */module.exports={platform:'Fixture',search(){}}" })
  assert.deepEqual(calls.map(call => call.type), ['lx', 'musicfree'])
  assert.equal(userApi.list.length, 21)
})

test('LX-X local and WebDAV backups add only the listed LX scripts', async t => {
  const { importLocalCustomSource, calls, userApi } = fixture(20)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-source-import-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const backup = {
    list: [{ id: 'mobile-2', name: 'Second' }, { id: 'missing', name: 'Missing' }, { id: 'mobile-1', name: 'First' }],
    scripts: { 'mobile-1': '/* First */', 'mobile-2': '/* Second */', orphan: '/* Orphan */' },
  }
  const local = path.join(dir, 'lx_backup.lxmc')
  const webdav = path.join(dir, 'user_apis.json')
  const subscription = path.join(dir, 'subscription.json')
  await fs.writeFile(local, gzipSync(JSON.stringify({ type: 'allData_v3', data: { userApis: backup, setting: { 'common.apiSource': 'mobile-2' } } })))
  await fs.writeFile(webdav, JSON.stringify({ version: '2', lastModified: 1, data: backup }))
  await fs.writeFile(subscription, '["https://example.com/plugin.js"]')
  for (const file of [local, webdav]) {
    const result = await importLocalCustomSource(file)
    assert.equal(result.imported.length, 2)
    assert.deepEqual(result.errors, ['Missing: 备份缺少歌源脚本'])
  }
  assert.deepEqual(calls.map(call => call.script), ['/* Second */', '/* First */', '/* Second */', '/* First */'])
  assert(calls.every(call => call.type === 'lx'))
  assert.equal(userApi.list.length, 24)
  assert.deepEqual((await importLocalCustomSource(subscription)).imported, ['MusicFree fixture'])
})

test('failed MusicFree inspection never falls back to LX and invalid files do not reach either backend', async() => {
  const { importCustomSource, calls, userApi } = fixture(0, new Error('MusicFree plugin invalid'))
  await assert.rejects(importCustomSource({ script: '/* metadata */module.exports={}' }), /MusicFree plugin invalid/)
  for (const script of ['', ' '.repeat(10), '中'.repeat(2 * 1024 * 1024 / 3 + 1)]) await assert.rejects(importCustomSource({ script }), /SOURCE_IMPORT_INVALID/)
  assert.deepEqual(calls.map(call => call.type), ['musicfree'])
  assert.equal(userApi.list.length, 0)
})

test('empty or damaged named LX-X backups do not enter the MusicFree importer', async t => {
  const { importLocalCustomSource, calls } = fixture()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-source-import-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'user_apis.json')
  await fs.writeFile(file, JSON.stringify({ version: '2', lastModified: 1, data: { list: [], scripts: {} } }))
  assert.deepEqual(await importLocalCustomSource(file), { imported: [], errors: ['备份中没有音源'] })
  await fs.writeFile(file, '{bad')
  await assert.rejects(importLocalCustomSource(file), /SOURCE_BACKUP_INVALID/)
  assert.equal(calls.length, 0)
})
