// Web 环境下的 process 替身：只提供渲染层启动时用到的字段。
// 应用版本由 Rust 壳在页面加载前注入到 window.__LX_NEXT__。
const next = globalThis.__LX_NEXT__

module.exports = {
  platform: 'win32',
  arch: 'x64',
  type: 'renderer',
  browser: true,
  env: { NODE_ENV: 'production' },
  versions: {
    node: '22.0.0',
    app: (next && next.version) || '0.0.0',
  },
  nextTick(fn, ...args) {
    queueMicrotask(() => { fn(...args) })
  },
  cwd() {
    return '/'
  },
  on() { return this },
  once() { return this },
  off() { return this },
  emit() { return false },
}
