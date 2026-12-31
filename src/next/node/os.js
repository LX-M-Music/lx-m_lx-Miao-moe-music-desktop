// Web 环境下的 os 替身。
//
// 路径相关的字段（tmpdir / homedir）与网卡信息从宿主桥拿真实值，
// 其余字段在渲染层只用于展示与分支判断，给出与 Windows 一致的取值。
const bridge = require('./internal/bridge')

const fallback = {
  tmpdir: 'C:\\Users\\Public\\Documents',
  homedir: 'C:\\Users\\Public',
  release: '10.0.19045',
}

let systemInfo = null

/** 取系统信息（带缓存） */
const getSystemInfo = async() => {
  if (!systemInfo) {
    try {
      systemInfo = await bridge.callSys()
    } catch {
      systemInfo = {}
    }
  }
  return systemInfo
}

module.exports = {
  EOL: '\n',
  platform: () => 'win32',
  arch: () => 'x64',
  type: () => 'Windows_NT',
  release: () => fallback.release,
  version: () => 'Windows 10',
  tmpdir: () => systemInfo?.tmpdir || fallback.tmpdir,
  homedir: () => systemInfo?.homedir || fallback.homedir,
  hostname: () => 'localhost',
  cpus: () => [],
  totalmem: () => 0,
  freemem: () => 0,
  endianness: () => 'LE',
  userInfo: () => ({ username: '', homedir: fallback.homedir, shell: null }),
  networkInterfaces: () => systemInfo?.networkInterfaces || {},
  constants: { signals: {}, errno: {} },
  getSystemInfo,
}
