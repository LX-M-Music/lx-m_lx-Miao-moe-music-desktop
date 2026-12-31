// LX-M Next 渲染层构建变体的公共部分：脱离 Electron / Node，产物输出到 dist-next。
//
// 与 Electron 构建的差别：
//   - target 改为 web：electron 和 Node 内置模块不再留成运行时 require()
//   - electron 换成 src/next/electron.ts（IPC 走 Tauri）
//   - Node 内置模块换成 src/next/node 下的 Web 实现或占位（P1 逐个补齐）
// Electron 构建（webpack.config.prod.js）完全不受影响。

const path = require('path')
const webpack = require('webpack')

const ROOT = path.join(__dirname, '../..')
const NODE_SHIMS = path.join(ROOT, 'src/next/node')

// Web 语义下可用的实现
const IMPLEMENTED = {
  path: 'path.js',
  os: 'os.js',
  url: 'url.js',
  querystring: 'querystring.js',
  util: 'util.js',
  assert: 'assert.js',
  async_hooks: 'async_hooks.js',
  // P1：走宿主桥（Rust）的真实实现
  fs: 'fs.js',
  'fs/promises': 'fs/promises.js',
  http: 'http.js',
  https: 'https.js',
  crypto: 'crypto.js',
  zlib: 'zlib.js',
  dns: 'dns.js',
  stream: 'stream.js',
  'stream/promises': 'stream/promises.js',
  'stream/web': 'stream/web.js',
  net: 'net.js',
  tls: 'tls.js',
}

// 还没有实现的：先用占位，调用即抛错
const STUBBED = [
  'child_process',
  'worker_threads',
  'vm',
  'tty',
  'module',
  'perf_hooks',
  'timers',
  'timers/promises',
  'constants',
  'readline',
  'v8',
  'inspector',
]

// node_modules 里现成的浏览器实现
const FROM_NODE_MODULES = ['events', 'buffer', 'string_decoder']

const alias = {
  electron: path.join(ROOT, 'src/next/electron.ts'),
  // 本地文件（可播地址 / 读标签）在 Tauri 下走壳的本地文件服务
  '@renderer/utils/localFile': path.join(ROOT, 'src/next/localFile.ts'),
  // iconv-lite 在 node_modules 里有多份嵌套副本（needle / node-id3 / body-parser 各带一份），
  // 它的流式编解码接口是按模块实例开启的，只在顶层那份开启的话别的副本用不了。
  // 统一到顶层这一份，needle 等库再 require('iconv-lite') 时拿到的就是同一个实例。
  'iconv-lite$': path.join(ROOT, 'node_modules/iconv-lite/lib/index.js'),
}
const fallback = {}
const targets = new Map()

const register = (name, target) => {
  targets.set(name, target)
  fallback[name] = target
}

for (const [name, file] of Object.entries(IMPLEMENTED)) register(name, path.join(NODE_SHIMS, file))
register('path/posix', path.join(NODE_SHIMS, IMPLEMENTED.path))
register('path/win32', path.join(NODE_SHIMS, IMPLEMENTED.path))

for (const name of STUBBED) register(name, path.join(NODE_SHIMS, 'stubs', `${name}.js`))

for (const name of FROM_NODE_MODULES) register(name, require.resolve(`${name}/`))

// `node:` 前缀的请求在 webpack 5 里按 URI scheme 处理，resolve.alias / fallback 都拦不到
// （UnhandledSchemeError），只能在解析前把请求换成绝对路径；没登记的落到兜底占位。
const nodeProtocol = new webpack.NormalModuleReplacementPlugin(/^node:/, (resource) => {
  const name = resource.request.slice('node:'.length)
  resource.request = targets.get(name) ?? `${path.join(NODE_SHIMS, 'stub-entry.js')}?name=${name}`
})

module.exports = {
  target: 'web',
  output: {
    path: path.join(ROOT, 'dist-next'),
    // base 里是 commonjs2，浏览器里没有 module；worker 里也没有 window，所以用 var
    library: { type: 'var', name: '__LX_NEXT__' },
  },
  resolve: {
    alias,
    fallback,
  },
  node: { __dirname: 'mock', __filename: 'mock' },
  plugins: [
    new webpack.ProvidePlugin({
      Buffer: ['buffer', 'Buffer'],
      process: path.join(NODE_SHIMS, 'process.js'),
    }),
    nodeProtocol,
  ],
}
