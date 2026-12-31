// Web 环境下的 path 替身：统一按 POSIX（'/'）处理。
// 渲染层里的文件路径在 P1 改由 Rust 侧处理，这里只保证构建与启动不报错。
const normalize = (p) => {
  const isAbsolute = /^[\\/]/.test(p)
  const parts = []
  for (const part of p.split(/[\\/]+/)) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (parts.length && parts[parts.length - 1] !== '..') parts.pop()
      else if (!isAbsolute) parts.push('..')
      continue
    }
    parts.push(part)
  }
  const joined = parts.join('/')
  return isAbsolute ? `/${joined}` : joined || '.'
}

const join = (...parts) => normalize(parts.filter((part) => typeof part === 'string' && part).join('/'))

const isAbsolute = (p) => /^[\\/]/.test(p) || /^[a-zA-Z]:[\\/]/.test(p)

const resolve = (...parts) => {
  let out = ''
  for (const part of parts) {
    if (typeof part !== 'string' || !part) continue
    out = isAbsolute(part) ? part : `${out}/${part}`
  }
  return normalize(out.startsWith('/') ? out : `/${out}`)
}

const dirname = (p) => {
  const normalized = normalize(p)
  const index = normalized.lastIndexOf('/')
  if (index < 0) return '.'
  if (index === 0) return '/'
  return normalized.slice(0, index)
}

const basename = (p, ext) => {
  const normalized = normalize(p)
  const base = normalized.slice(normalized.lastIndexOf('/') + 1)
  return ext && base.endsWith(ext) && base !== ext ? base.slice(0, -ext.length) : base
}

const extname = (p) => {
  const base = basename(p)
  const index = base.lastIndexOf('.')
  return index <= 0 ? '' : base.slice(index)
}

const parse = (p) => {
  const dir = dirname(p)
  const base = basename(p)
  const ext = extname(base)
  return {
    root: isAbsolute(p) ? (p.startsWith('/') ? '/' : p.slice(0, 3)) : '',
    dir,
    base,
    ext,
    name: ext ? base.slice(0, -ext.length) : base,
  }
}

const format = ({ dir, root, base, name, ext }) => {
  const file = base ?? `${name ?? ''}${ext ?? ''}`
  if (dir) return dir === '/' ? `/${file}` : `${dir}/${file}`
  return `${root ?? ''}${file}`
}

const relative = (from, to) => {
  const a = resolve(from).split('/')
  const b = resolve(to).split('/')
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/') || '.'
}

const path = { sep: '/', delimiter: ':', join, resolve, normalize, isAbsolute, dirname, basename, extname, parse, format, relative }
path.posix = path
path.win32 = path

module.exports = path
