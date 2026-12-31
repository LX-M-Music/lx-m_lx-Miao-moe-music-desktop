// LX-M Next 的 zlib 实现：用 pako（纯 JS）补齐 Node 的压缩接口。
//
// 覆盖渲染层用到的能力：
//   - 流：Gunzip / Inflate / Gzip / Deflate（needle 解压响应体要用）
//   - 回调版：deflateRaw / inflate / gzip / gunzip
//   - 同步版：gzipSync / gunzipSync / deflateSync / inflateSync
//
// 与 Node 的差异：不支持 Brotli（needle 会因此不再声明 accept-encoding: br）。

const { Transform } = require('./stream')
const pako = require('pako')

const isWindows = typeof navigator !== 'undefined'
  ? /win/i.test(navigator.platform || navigator.userAgent || '')
  : process.platform === 'win32'

const Z_NO_FLUSH = pako.Z_NO_FLUSH
const Z_SYNC_FLUSH = pako.Z_SYNC_FLUSH
const Z_FINISH = pako.Z_FINISH

const constants = {
  Z_NO_FLUSH,
  Z_PARTIAL_FLUSH: pako.Z_PARTIAL_FLUSH,
  Z_SYNC_FLUSH,
  Z_FULL_FLUSH: pako.Z_FULL_FLUSH,
  Z_FINISH,
  Z_BLOCK: pako.Z_BLOCK,
  Z_TREES: pako.Z_TREES,
  Z_OK: pako.Z_OK,
  Z_STREAM_END: pako.Z_STREAM_END,
  Z_NEED_DICT: pako.Z_NEED_DICT,
  Z_ERRNO: pako.Z_ERRNO,
  Z_STREAM_ERROR: pako.Z_STREAM_ERROR,
  Z_DATA_ERROR: pako.Z_DATA_ERROR,
  Z_BUF_ERROR: pako.Z_BUF_ERROR,
  Z_NO_COMPRESSION: pako.Z_NO_COMPRESSION,
  Z_BEST_SPEED: pako.Z_BEST_SPEED,
  Z_BEST_COMPRESSION: pako.Z_BEST_COMPRESSION,
  Z_DEFAULT_COMPRESSION: pako.Z_DEFAULT_COMPRESSION,
  Z_FILTERED: pako.Z_FILTERED,
  Z_HUFFMAN_ONLY: pako.Z_HUFFMAN_ONLY,
  Z_RLE: pako.Z_RLE,
  Z_FIXED: pako.Z_FIXED,
  Z_DEFAULT_STRATEGY: pako.Z_DEFAULT_STRATEGY,
  Z_DEFLATED: pako.Z_DEFLATED,
}

/** pako 的选项 → 内部参数（level / memLevel / strategy / windowBits） */
const toPakoOptions = (options = {}) => {
  const result = {}
  if (options.level != null) result.level = options.level
  if (options.memLevel != null) result.memLevel = options.memLevel
  if (options.strategy != null) result.strategy = options.strategy
  if (options.windowBits != null) result.windowBits = options.windowBits
  if (options.dictionary != null) result.dictionary = options.dictionary
  return result
}

/**
 * 把 pako 的压缩/解压对象包成 Node 风格的 Transform 流。
 * @param {Function} Ctor pako.Deflate / pako.Inflate
 * @param {object} options pako 选项
 */
const createTransform = (Ctor, options) => {
  const instance = new Ctor(options)
  const stream = new Transform({
    transform(chunk, encoding, callback) {
      try {
        instance.push(chunk, Z_SYNC_FLUSH)
        if (instance.err) throw new Error(instance.msg || `zlib 错误 ${instance.err}`)
        callback()
      } catch (error) {
        callback(error)
      }
    },
    flush(callback) {
      try {
        instance.push(null, Z_FINISH)
        if (instance.err) throw new Error(instance.msg || `zlib 错误 ${instance.err}`)
        callback()
      } catch (error) {
        callback(error)
      }
    },
  })
  instance.onData = (chunk) => {
    stream.push(chunk)
  }
  return stream
}

const Deflate = (options) => createTransform(pako.Deflate, { ...toPakoOptions(options) })
const DeflateRaw = (options) => createTransform(pako.Deflate, { ...toPakoOptions(options), raw: true })
const Gzip = (options) => createTransform(pako.Deflate, { ...toPakoOptions(options), gzip: true })
const Inflate = (options) => createTransform(pako.Inflate, { ...toPakoOptions(options) })
const InflateRaw = (options) => createTransform(pako.Inflate, { ...toPakoOptions(options), raw: true })
const Unzip = (options) => createTransform(pako.Inflate, { ...toPakoOptions(options) })

/** 同步压缩 / 解压（pako 返回 Uint8Array，Node 返回 Buffer，这里统一成 Buffer） */
const deflateSync = (buffer, options) => Buffer.from(pako.deflate(toBuffer(buffer), toPakoOptions(options)))
const deflateRawSync = (buffer, options) => Buffer.from(pako.deflateRaw(toBuffer(buffer), toPakoOptions(options)))
const gzipSync = (buffer, options) => {
  const result = Buffer.from(pako.gzip(toBuffer(buffer), toPakoOptions(options)))
  // gzip 头第 10 个字节是「操作系统」：pako 固定写 3（Unix），
  // Node 的 zlib 按平台写，这里对齐，免得和 Electron 版产出的字节不一致。
  if (result.length > 9) result[9] = isWindows ? 0x0a : 0x03
  return result
}
const inflateSync = (buffer, options) => Buffer.from(pako.inflate(toBuffer(buffer), toPakoOptions(options)))
const inflateRawSync = (buffer, options) => Buffer.from(pako.inflateRaw(toBuffer(buffer), toPakoOptions(options)))
const gunzipSync = (buffer, options) => Buffer.from(pako.ungzip(toBuffer(buffer), toPakoOptions(options)))
const unzipSync = (buffer, options) => Buffer.from(pako.unzip(toBuffer(buffer), toPakoOptions(options)))

const toBuffer = (data) => {
  if (data == null) return Buffer.alloc(0)
  if (Buffer.isBuffer(data)) return data
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (typeof data === 'string') return Buffer.from(data, 'binary')
  return Buffer.from(data)
}

/** 检查输出大小上限（Node 的 maxOutputLength） */
const checkOutputSize = (result, options) => {
  const limit = options?.maxOutputLength
  if (limit != null && result.length > limit) {
    throw new Error(`Cannot create a Buffer larger than ${limit} bytes`)
  }
  return result
}

/**
 * 回调版压缩 / 解压：zlib.inflate(buf, [options], callback)
 */
const makeAsync = (fn) => (buffer, options, callback) => {
  if (typeof options === 'function') {
    callback = options
    options = undefined
  }
  // 同步计算，但通过微任务回调，保证是异步语义
  Promise.resolve().then(() => {
    try {
      callback(null, checkOutputSize(fn(buffer, options), options))
    } catch (error) {
      callback(error)
    }
  })
}

module.exports = {
  // 流
  Deflate,
  DeflateRaw,
  Gzip,
  Inflate,
  InflateRaw,
  Unzip,
  createDeflate: Deflate,
  createDeflateRaw: DeflateRaw,
  createGzip: Gzip,
  createInflate: Inflate,
  createInflateRaw: InflateRaw,
  createUnzip: Unzip,
  // 同步
  deflateSync,
  deflateRawSync,
  gzipSync,
  inflateSync,
  inflateRawSync,
  gunzipSync,
  unzipSync,
  // 回调
  deflate: makeAsync(deflateSync),
  deflateRaw: makeAsync(deflateRawSync),
  gzip: makeAsync(gzipSync),
  inflate: makeAsync(inflateSync),
  inflateRaw: makeAsync(inflateRawSync),
  gunzip: makeAsync(gunzipSync),
  unzip: makeAsync(unzipSync),
  constants,
}
