// LX-M Next 的 stream 实现：直接用 readable-stream（Node 生态里流通最广的那份）。
//
// webpack 的 target 是 web，readable-stream 会被解析到它的浏览器版本
// （package.json 的 browser 字段），不依赖 fs/net。
//
// 另外补两样 Node 有、readable-stream v2 没有的东西：
//   - Symbol.asyncIterator（Node 10+ 的流异步迭代）
//   - 供 stream/promises 的 pipeline / finished 用的判断辅助

const readable = require('readable-stream')
const { EventEmitter } = require('events')

const { Readable, Writable, Duplex, Transform, PassThrough } = readable

/** 给流补上异步迭代器（readable-stream v2 没有） */
const addAsyncIterator = (Stream) => {
  if (Stream.prototype[Symbol.asyncIterator]) return Stream
  Stream.prototype[Symbol.asyncIterator] = function() {
    const stream = this
    return {
      async next() {
        if (stream.readableEnded || (stream.destroyed && stream._readableState && stream._readableState.endEmitted)) {
          return { value: undefined, done: true }
        }
        const chunk = stream.read()
        if (chunk !== null) return { value: chunk, done: false }
        return new Promise((resolve, reject) => {
          const cleanup = () => {
            stream.off('readable', onReadable)
            stream.off('end', onEnd)
            stream.off('error', onError)
          }
          const onReadable = () => {
            cleanup()
            const data = stream.read()
            if (data !== null) resolve({ value: data, done: false })
            else resolve({ value: undefined, done: true })
          }
          const onEnd = () => {
            cleanup()
            resolve({ value: undefined, done: true })
          }
          const onError = (error) => {
            cleanup()
            reject(error)
          }
          stream.on('readable', onReadable)
          stream.on('end', onEnd)
          stream.on('error', onError)
        })
      },
    }
  }
  return Stream
}

addAsyncIterator(Readable)
addAsyncIterator(Duplex)

/** 是否是可读流（有 read / pipe） */
const isReadableStream = (value) => Boolean(value) && typeof value.pipe === 'function' && typeof value.read === 'function'
/** 是否是可写流 */
const isWritableStream = (value) => Boolean(value) && typeof value.write === 'function' && typeof value.end === 'function'
/** 是否是异步可迭代对象 */
const isAsyncIterable = (value) => Boolean(value) && typeof value[Symbol.asyncIterator] === 'function'

/**
 * Node 的 stream 模块导出的是一个基类（EventEmitter 的子类），
 * 各种流挂在它上面。这里保持同样的形状，方便 `require('stream')` 的库直接用。
 */
class Stream extends EventEmitter {}

Stream.Readable = Readable
Stream.Writable = Writable
Stream.Duplex = Duplex
Stream.Transform = Transform
Stream.PassThrough = PassThrough
Stream.Stream = Stream
Stream.isReadableStream = isReadableStream
Stream.isWritableStream = isWritableStream
Stream.isAsyncIterable = isAsyncIterable

// iconv-lite 的 browser 字段把 'stream' 置空，它的流式编解码接口不会自动开启；
// needle 解码非 UTF-8 响应体时会用到，这里把我们的实现注入给它。
try {
  const iconv = require('iconv-lite')
  if (typeof iconv.enableStreamingAPI === 'function' && !iconv.supportsStreams) {
    iconv.enableStreamingAPI(Stream)
  }
} catch (error) {
  console.error('[LX-M Next] 启用 iconv-lite 流式接口失败', error)
}

module.exports = Stream
