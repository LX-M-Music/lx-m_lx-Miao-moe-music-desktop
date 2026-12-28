// Local Windows build. Verify the native binding in Electron, not the host Node ABI.
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const assert = require('node:assert/strict')
process.chdir(path.resolve(__dirname, '..'))
assert.equal(process.platform, 'win32')
assert.equal(process.arch, 'x64')
const sqlite = path.resolve('node_modules/better-sqlite3')
const backup = path.resolve('backup/before-release-2113/build/win-unpacked/resources/app.asar.unpacked/node_modules/better-sqlite3')
const binding = dir => path.join(dir, 'build/Release/better_sqlite3.node')
const probe = dir => {
  if (!fs.existsSync(binding(dir))) return null
  const result = spawnSync(require('electron'), ['-e', [
    "const db = new (require('better-sqlite3'))(':memory:', {nativeBinding: process.env.LX_BINDING})",
    "if (db.prepare('SELECT 1 AS ok').get().ok !== 1) process.exit(1)",
    'db.close()',
    "console.log(process.arch + '--' + process.versions.modules)",
  ].join(';')], { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', LX_BINDING: binding(dir) } })
  if (result.error) throw result.error
  const tag = result.stdout.trim()
  return result.status === 0 && /^x64--\d+$/.test(tag) ? tag : null
}
let tag = probe(sqlite)
if (!tag && fs.existsSync(binding(backup)) && require(path.join(backup, 'package.json')).version === require('better-sqlite3/package.json').version) {
  tag = probe(backup)
  if (tag) {
    console.log('Restoring verified SQLite binding:', tag)
    fs.mkdirSync(path.dirname(binding(sqlite)), { recursive: true })
    fs.copyFileSync(binding(backup), binding(sqlite))
    assert.equal(probe(sqlite), tag)
  }
}
if (tag) {
  // @electron/rebuild reads this exact arch/ABI marker before rebuilding.
  fs.writeFileSync(path.join(path.dirname(binding(sqlite)), '.forge-meta'), tag)
} else {
  throw new Error('No compatible SQLite binding. Run npm run postinstall with Electron prebuild access or Visual Studio C++ tools, then retry.')
}
if (process.argv.includes('--check-only')) {
  console.log('SQLite OK:', tag)
  process.exit(0)
}
const { productName, version } = require('../package.json')
if (process.argv.includes('--setup-worker')) {
  // On this PC the temporary NSIS stub writes the uninstaller but exits 2.
  // Use builder's own extractor only for that stub in this child process.
  const { WineVmManager } = require('app-builder-lib/out/vm/WineVm')
  const { UninstallerReader } = require('app-builder-lib/out/targets/nsis/nsisUtil')
  const original = WineVmManager.prototype.exec
  const setup = path.resolve('build', `${productName}-v${version}-x64-Setup.exe`)
  WineVmManager.prototype.exec = function(file, args, options) {
    if (path.resolve(file) === setup && args.length === 0 && options?.env?.__COMPAT_LAYER === 'RunAsInvoker') {
      return UninstallerReader.exec(file, setup.slice(0, -3) + '__uninstaller.exe')
    }
    return original.apply(this, arguments)
  }
  process.argv = [process.execPath, require.resolve('./build-pack.js'), 'target=win', 'arch=x64', 'type=setup']
  require('./build-pack.js')
  return
}
const pack = ['build-config/build-pack.js', 'target=win', 'arch=x64']
const stages = [
  [['build-config/pack.js'], null],
  [[__filename, '--setup-worker'], 'x64-Setup.exe'],
  [[...pack, 'type=portable'], 'x64-portable.exe'],
  [[...pack, 'type=green'], 'win_x64-green.7z'],
]
for (const [args, suffix] of stages) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' })
  if (!suffix && result.status === 0) continue
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status || 1)
  const file = path.resolve('build', `${productName}-v${version}-${suffix}`)
  assert.ok(fs.statSync(file).size > 10 * 1024 * 1024, `Missing full application payload: ${file}`)
  console.log('OK:', file)
}
