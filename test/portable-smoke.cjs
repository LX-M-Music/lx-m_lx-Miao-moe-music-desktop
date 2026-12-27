// Windows-only packaged smoke test: run from the project root after packaging.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const build = path.resolve(__dirname, '../build')
const app = path.resolve(process.argv[2] || path.join(build, 'win-unpacked'))
const exe = path.join(app, 'LX-M Music.exe')
assert(fs.existsSync(exe))
const test = fs.mkdtempSync(path.join(build, 'smoke-'))
const data = path.join(test, 'portable/userData/LxDatas')
const env = { ...process.env, PORTABLE_EXECUTABLE_DIR: test, LX_M_DISABLE_APPDATA_PROMPT: '1' }
delete env.ELECTRON_RUN_AS_NODE
const run = () => {
  const result = spawnSync(exe, ['--enable-logging', '--host-resolver-rules=MAP * ~NOTFOUND'], {
    cwd: app, env, timeout: 6500, encoding: 'utf8',
  })
  const log = result.stdout + result.stderr
  assert(log.includes('db inited') && log.includes('hello main worker') && log.includes('hello download worker'), log.slice(-1200))
  assert(!/Uncaught (?:TypeError|ReferenceError)|initialize user data failed/.test(log), log.slice(-1200))
  return log
}
try {
  run()
  const configFile = path.join(data, 'config_v2.json')
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'))
  const settings = config.setting
  assert.equal(settings['common.accountFirst.tx'], false)
  assert.equal(settings['list.loadingMode'], 'progressive')
  assert.equal(settings['download.savePath'], path.join(test, 'portable/downloads'))
  assert.equal(settings['common.apiSource.local'], '')
  const userApis = ['tx', 'wy', 'kg'].map(platform => {
    const id = `user_api_test_${platform}`
    settings[`common.apiSource.${platform}`] = id
    return { id, name: id, version: '1.0', description: '', allowShowUpdateAlert: false,
      script: `console.log('BOOT_TEST_${platform}');globalThis.lx.send('inited',{sources:{${platform}:{type:'music',actions:[],qualitys:[]}}})` }
  })
  settings['common.accountFirst.kg'] = true
  fs.writeFileSync(configFile, JSON.stringify(config))
  fs.writeFileSync(path.join(data, 'user_api.json'), JSON.stringify({ userApis }))
  const log = run()
  const actual = JSON.parse(fs.readFileSync(configFile, 'utf8')).setting
  assert.equal(actual['common.apiSource.tx'], settings['common.apiSource.tx'])
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'user_api.json'), 'utf8')).userApis.length, 3)
  assert.equal(actual['common.apiSource.wy'], settings['common.apiSource.wy'])
  assert.equal(actual['common.accountFirst.kg'], true)
  console.log('PASS: local profile, restart with two configured sources and one account preference')
  // The instrumented test host forwards IPC acknowledgments. Packaged builds never log source messages.
  if (process.argv.includes('--check-ipc')) {
    const inits = log.split('\n').filter(line => line.startsWith('TEST: received userApi_init '))
    const reports = inits.map(line => JSON.parse(line.slice('TEST: received userApi_init '.length))[0])
    assert.deepEqual(reports.filter(r => r.status).flatMap(r => Object.keys(r.data.sources)).sort(), ['tx', 'wy'])
    console.log('PASS: only tx/wy sent init acknowledgments')
  }
} finally {
  if (path.dirname(test) === build && path.basename(test).startsWith('smoke-') && fs.realpathSync(test) === test) {
    fs.rmSync(test, { recursive: true, maxRetries: 4 })
  }
}
