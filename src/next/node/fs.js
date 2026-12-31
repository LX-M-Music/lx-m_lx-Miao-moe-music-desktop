// LX-M Next 的 fs 实现：走宿主桥（Rust 侧）真正读写磁盘。
//
// 与 Node 的差异：
//   - 没有同步接口（existsSync / readFileSync 等）：浏览器里没有同步 IO，
//     渲染层也没有用到，调用这些名字会直接抛错，避免静默拿到错误结果；
//   - 文件句柄（open/read/write/close）是异步的，fs.promises 与回调版共用同一套实现。
//
// 流：createReadStream 走桥的 /file 区间接口（真流式），createWriteStream
// 用桥的 open/write/close，顺序追加写。

const { Readable, Writable } = require('./stream')
const bridge = require('./internal/bridge')

const constants = {
  F_OK: 0,
  R_OK: 4,
  W_OK: 2,
  X_OK: 1,
  S_IFMT: 0o170000,
  S_IFREG: 0o100000,
  S_IFDIR: 0o040000,
  S_IFLNK: 0o120000,
}

/** 把 Buffer / 字符串统一成字节数组 */
const toBytes = (data, encoding = 'utf8') => {
  if (data == null) return new Uint8Array()
  if (typeof data === 'string') return new TextEncoder().encode(data)
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  // Buffer（渲染层里由 buffer 包提供，是 Uint8Array 的子类，上面已覆盖）
  return new Uint8Array(data)
}

const toBuffer = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)

// ============================== 基础操作 ==============================

const readFile = async(path, options) => {
  const { data } = await bridge.callFs({ op: 'readFile', path })
  const encoding = typeof options === 'string' ? options : options?.encoding
  return encoding ? Buffer.from(data).toString(encoding) : Buffer.from(data)
}

const writeFile = async(path, data, options) => {
  const encoding = typeof options === 'string' ? options : options?.encoding
  const bytes = toBytes(data, encoding)
  await bridge.callFs({
    op: 'writeFile',
    path,
    flag: typeof options === 'object' && options?.flag ? options.flag : 'w',
    dataB64: bridge.bytesToBase64(bytes),
  })
}

const appendFile = async(path, data, options) => {
  const encoding = typeof options === 'string' ? options : options?.encoding
  const bytes = toBytes(data, encoding)
  await bridge.callFs({
    op: 'appendFile',
    path,
    flag: 'a',
    dataB64: bridge.bytesToBase64(bytes),
  })
}

const mkdir = async(path, options) => {
  const recursive = typeof options === 'object' ? Boolean(options.recursive) : Boolean(options)
  const { value } = await bridge.callFs({ op: 'mkdir', path, recursive })
  return value
}

const readdir = async(path, options) => {
  const withFileTypes = typeof options === 'object' ? Boolean(options.withFileTypes) : false
  const { value } = await bridge.callFs({ op: 'readdir', path, withFileTypes })
  return value
}

const stat = async(path) => {
  const { value } = await bridge.callFs({ op: 'stat', path })
  return toStats(value)
}

const lstat = async(path) => {
  const { value } = await bridge.callFs({ op: 'lstat', path })
  return toStats(value)
}

const rename = async(oldPath, newPath) => {
  await bridge.callFs({ op: 'rename', oldPath, newPath })
}

const unlink = async(path) => {
  await bridge.callFs({ op: 'unlink', path })
}

const rm = async(path, options) => {
  await bridge.callFs({
    op: 'rm',
    path,
    recursive: Boolean(options?.recursive),
    force: Boolean(options?.force),
  })
}

const rmdir = async(path, options) => {
  await bridge.callFs({ op: 'rmdir', path, recursive: Boolean(options?.recursive) })
}

const copyFile = async(src, dest, mode) => {
  await bridge.callFs({ op: 'copyFile', src, dest, mode: mode ?? 0 })
}

const realpath = async(path) => {
  const { value } = await bridge.callFs({ op: 'realpath', path })
  return value
}

const readlink = async(path) => {
  const { value } = await bridge.callFs({ op: 'readlink', path })
  return value
}

const symlink = async(target, path, type) => {
  await bridge.callFs({ op: 'symlink', target, path, type })
}

const link = async(existingPath, newPath) => {
  await bridge.callFs({ op: 'link', existingPath, newPath })
}

const access = async(path, mode) => {
  await bridge.callFs({ op: 'access', path, mode: mode ?? 0 })
}

const mkdtemp = async(prefix) => {
  const { value } = await bridge.callFs({ op: 'mkdtemp', prefix })
  return value
}

const truncate = async(path, len) => {
  await bridge.callFs({ op: 'truncate', path, len: len ?? 0 })
}

const utimes = async(path, atime, mtime) => {
  await bridge.callFs({
    op: 'utimes',
    path,
    atimeMs: toMs(atime),
    mtimeMs: toMs(mtime),
  })
}

const toMs = (value) => {
  if (value == null) return Date.now()
  if (typeof value === 'number') return value
  if (value instanceof Date) return value.getTime()
  return Date.now()
}

/** 桥返回的是普通对象，补上 Node 里常用的方法 */
const toStats = (raw) => {
  if (!raw) return raw
  const stats = { ...raw }
  stats.isFile = () => Boolean(raw.isFile)
  stats.isDirectory = () => Boolean(raw.isDirectory)
  stats.isSymbolicLink = () => Boolean(raw.isSymbolicLink)
  return stats
}

// ============================== 文件句柄 ==============================

const open = async(path, flags, mode) => {
  const { value } = await bridge.callFs({ op: 'open', path, flags: flags || 'r', mode: mode ?? 0 })
  return createFileHandle(value.fd, path)
}

const createFileHandle = (fd, path) => {
  let closed = false
  return {
    fd,
    path,
    get closed() { return closed },
    async read(buffer, offset, length, position) {
      const { value, data } = await bridge.callFs({
        op: 'read',
        fd,
        length: length ?? buffer?.length ?? 0,
        position: position ?? null,
      })
      if (buffer) {
        const target = offset ?? 0
        buffer.set(data.subarray(0, Math.max(0, buffer.length - target)), target)
      }
      return value.bytesRead
    },
    async write(buffer, offset, length, position) {
      const bytes = toBytes(buffer).subarray(offset ?? 0, (offset ?? 0) + (length ?? toBytes(buffer).length))
      const { value } = await bridge.callFs({
        op: 'write',
        fd,
        position: position ?? null,
        dataB64: bridge.bytesToBase64(bytes),
      })
      return value.bytesWritten
    },
    async truncate(len) {
      await bridge.callFs({ op: 'ftruncate', fd, len })
    },
    async sync() {
      await bridge.callFs({ op: 'fsync', fd })
    },
    async stat() {
      const { value } = await bridge.callFs({ op: 'fstat', fd })
      return toStats(value)
    },
    async close() {
      if (closed) return
      closed = true
      await bridge.callFs({ op: 'close', fd })
    },
  }
}

// ============================== 流 ==============================

/**
 * 读文件流：走桥的 /file 区间接口，按需拉取。
 * @param {string} path 文件路径
 * @param {object} [options] {start, end, highWaterMark}
 */
const createReadStream = (path, options = {}) => {
  const start = options.start ?? 0
  const end = options.end
  const highWaterMark = options.highWaterMark ?? 64 * 1024

  let controller = null
  let started = false
  let aborted = false

  const stream = new Readable({
    highWaterMark,
    async read() {
      if (aborted || started) return
      started = true
      try {
        const response = await fetch(bridge.fileUrl(path, start, end))
        if (!response.ok) throw new Error(`[LX-M Next] 读取文件失败：${response.status}`)
        controller = response.body.getReader()
        pump()
      } catch (error) {
        stream.destroy(error)
      }
    },
  })

  const pump = async() => {
    try {
      while (true) {
        const { done, value } = await controller.read()
        if (done) break
        if (!stream.push(Buffer.from(value))) {
          // 消费者背压：等 drain 再继续
          await new Promise((resolve) => stream.once('drain', resolve))
        }
      }
      stream.push(null)
    } catch (error) {
      stream.destroy(error)
    }
  }

  stream.once('close', () => {
    aborted = true
    if (controller) controller.cancel().catch(() => {})
  })
  return stream
}

/**
 * 写文件流：打开一次，之后按顺序追加写。
 * @param {string} path 文件路径
 * @param {object} [options] {flags, start, highWaterMark}
 */
const createWriteStream = (path, options = {}) => {
  const flags = options.flags ?? 'w'
  let handle = null
  let position = options.start ?? 0
  let queue = Promise.resolve()
  let closed = false

  const stream = new Writable({
    highWaterMark: options.highWaterMark ?? 64 * 1024,
    async write(chunk, encoding, callback) {
      try {
        const bytes = toBytes(chunk, encoding)
        if (!handle) {
          handle = await open(path, flags)
          // Node 的 fs.WriteStream 在文件打开后发 'open'
          stream.emit('open', handle.fd)
        }
        queue = queue.then(async() => {
          await handle.write(bytes, 0, bytes.length, position)
          position += bytes.length
        })
        await queue
        callback()
      } catch (error) {
        callback(error)
      }
    },
    async final(callback) {
      try {
        if (handle) await handle.close()
        closed = true
        callback()
        // Node 在写完之后发 'close'（readable-stream v2 默认不会自动发）
        setTimeout(() => { stream.emit('close') }, 0)
      } catch (error) {
        callback(error)
      }
    },
    async destroy(error, callback) {
      try {
        if (handle) await handle.close()
      } catch {
        // 关闭失败不覆盖原始错误
      }
      closed = true
      callback(error)
      if (error) setTimeout(() => { stream.emit('close') }, 0)
    },
  })

  Object.defineProperty(stream, 'closed', { get: () => closed })
  Object.defineProperty(stream, 'path', { get: () => path })
  return stream
}

// ============================== 回调版封装 ==============================

/** 把 async 函数包成 Node 的回调风格（(err, value)） */
const callbackify = (fn) => (...args) => {
  const callback = args.pop()
  if (typeof callback !== 'function') {
    throw new TypeError('callback 必须是函数')
  }
  fn(...args).then(
    (value) => { callback(null, value) },
    (error) => { callback(error) },
  )
}

const exists = callbackify(async(path) => {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
})

const promises = {
  readFile,
  writeFile,
  appendFile,
  mkdir,
  readdir,
  stat,
  lstat,
  rename,
  unlink,
  rm,
  rmdir,
  copyFile,
  realpath,
  readlink,
  symlink,
  link,
  access,
  mkdtemp,
  truncate,
  utimes,
  open,
  createReadStream,
  createWriteStream,
}

module.exports = {
  constants,
  promises,
  exists,
  readFile: callbackify(readFile),
  writeFile: callbackify(writeFile),
  appendFile: callbackify(appendFile),
  mkdir: callbackify(mkdir),
  readdir: callbackify(readdir),
  stat: callbackify(stat),
  lstat: callbackify(lstat),
  rename: callbackify(rename),
  unlink: callbackify(unlink),
  rm: callbackify(rm),
  rmdir: callbackify(rmdir),
  copyFile: callbackify(copyFile),
  realpath: callbackify(realpath),
  readlink: callbackify(readlink),
  symlink: callbackify(symlink),
  link: callbackify(link),
  access: callbackify(access),
  mkdtemp: callbackify(mkdtemp),
  truncate: callbackify(truncate),
  utimes: callbackify(utimes),
  open: callbackify(open),
  createReadStream,
  createWriteStream,
  // 同步接口在浏览器里做不到，明确报错而不是给出错误结果
  readFileSync: unsupportedSync('readFileSync'),
  writeFileSync: unsupportedSync('writeFileSync'),
  existsSync: unsupportedSync('existsSync'),
  mkdirSync: unsupportedSync('mkdirSync'),
  readdirSync: unsupportedSync('readdirSync'),
  statSync: unsupportedSync('statSync'),
  lstatSync: unsupportedSync('lstatSync'),
  unlinkSync: unsupportedSync('unlinkSync'),
  rmdirSync: unsupportedSync('rmdirSync'),
  renameSync: unsupportedSync('renameSync'),
  copyFileSync: unsupportedSync('copyFileSync'),
  realpathSync: unsupportedSync('realpathSync'),
  accessSync: unsupportedSync('accessSync'),
  readlinkSync: unsupportedSync('readlinkSync'),
  mkdtempSync: unsupportedSync('mkdtempSync'),
  truncateSync: unsupportedSync('truncateSync'),
  openSync: unsupportedSync('openSync'),
  readSync: unsupportedSync('readSync'),
  writeSync: unsupportedSync('writeSync'),
  closeSync: unsupportedSync('closeSync'),
  fstatSync: unsupportedSync('fstatSync'),
}

function unsupportedSync(name) {
  return () => {
    throw new Error(`[LX-M Next] fs.${name} 是同步接口，浏览器里没有同步 IO`)
  }
}
