import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { resolvePortableRoot } from '../src/main/utils/userDataLocation.ts'

const exe = path.resolve('D:/Apps/LX-M Music/LX-M Music.exe')
const root = path.dirname(exe)
const context = {
  platform: 'win32',
  isPackaged: true,
  exePath: exe,
  edition: 'installed',
  hasPortableDirectory: () => false,
}

test('green portable uses the program folder even without launcher variables', () => {
  assert.equal(resolvePortableRoot({ ...context, edition: 'portable' }), root)
})

test('single-file portable follows the outer launcher directory, not the temporary exe', () => {
  const launcher = path.resolve('D:/Apps/LX-M Music/LX-M Music-portable.exe')
  assert.equal(resolvePortableRoot({ ...context, edition: 'single-file', exePath: path.resolve('C:/Temp/nsis-random/LX-M Music.exe'), portableExecutableDir: path.dirname(launcher) }), path.dirname(launcher))
  assert.equal(resolvePortableRoot({ ...context, edition: 'single-file', exePath: path.resolve('C:/Temp/nsis-random/LX-M Music.exe'), portableExecutableFile: launcher }), path.dirname(launcher))
})

test('installed builds keep AppData unless the legacy portable switch exists', () => {
  assert.equal(resolvePortableRoot({ ...context, edition: 'installed', hasPortableDirectory: () => false }), null)
  assert.equal(resolvePortableRoot({ ...context, edition: 'installed', hasPortableDirectory: dir => dir.endsWith(`${path.sep}portable`) }), root)
})

test('development and non-Windows runs never select a portable data folder', () => {
  assert.equal(resolvePortableRoot({ ...context, isPackaged: false, edition: 'development' }), null)
  assert.equal(resolvePortableRoot({ ...context, platform: 'linux', edition: 'portable' }), null)
})
