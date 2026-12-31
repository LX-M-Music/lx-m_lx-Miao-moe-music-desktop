// LX-M Next 的 stream/promises 实现：finished / pipeline。
//
// Node 的 pipeline 支持「流」「异步可迭代对象」「返回异步可迭代对象的函数」三种阶段，
// 渲染层用到的形式是：
//   pipeline(可读流, Transform, 可写流)
//   pipeline(可读流, source => 异步生成器, 可写流)
// 这里按同样的语义实现：阶段之间用异步迭代器串起来，最后一段写进可写流。

const { isReadableStream, isWritableStream, isAsyncIterable } = require('../stream')

/** 流 → 异步迭代器（readable-stream v2 的流没有 Symbol.asyncIterator） */
const streamIterator = (stream) => ({
  [Symbol.asyncIterator]() {
    return {
      async next() {
        if (stream.readableEnded) return { value: undefined, done: true }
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
  },
})

/** 统一成异步迭代器 */
const toIterator = (source) => {
  if (isAsyncIterable(source)) return source
  if (isReadableStream(source)) return streamIterator(source)
  throw new TypeError('[LX-M Next] pipeline 的阶段既不是流也不是异步可迭代对象')
}

/** 把源灌进目标流，返回目标结束时的 Promise */
const pipeIntoStream = (source, destination) => {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error)
    destination.once('error', onError)
    destination.once('finish', () => {
      destination.off('error', onError)
      resolve()
    })
    source.once('error', onError)
    source.pipe(destination)
  })
}

const pipelineAsync = async(...stages) => {
  if (stages.length < 2) throw new TypeError('[LX-M Next] pipeline 至少要两个阶段')

  const destination = stages[stages.length - 1]
  let source = stages[0]

  // 中间阶段
  for (let index = 1; index < stages.length - 1; index++) {
    const stage = stages[index]
    if (typeof stage === 'function') {
      // Node 支持「返回异步可迭代对象的函数」，函数拿到上游的异步迭代器
      source = await stage(toIterator(source))
    } else if (isReadableStream(stage)) {
      await pipeIntoStream(source, stage)
      source = stage
    } else {
      source = stage
    }
  }

  if (!isWritableStream(destination)) {
    // 最后一段不是可写流：只能把数据消费掉
    for await (const chunk of toIterator(source)) void chunk
    return
  }

  const iterator = toIterator(source)
  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error)
    destination.once('error', onError)
    destination.once('finish', () => {
      destination.off('error', onError)
      resolve()
    })
    destination.once('close', () => {
      destination.off('error', onError)
      resolve()
    })

    ;(async() => {
      try {
        for await (const chunk of iterator) {
          if (!destination.write(chunk)) {
            await new Promise((resolveDrain) => destination.once('drain', resolveDrain))
          }
        }
        destination.end()
      } catch (error) {
        if (typeof destination.destroy === 'function') destination.destroy(error)
        reject(error)
      }
    })()
  })
}

/**
 * pipeline 的 Promise 版
 * @param {...any} stages 流 / 异步生成器 / 函数，最后一个必须是可写流
 */
const pipeline = async(...args) => {
  const callback = typeof args[args.length - 1] === 'function' ? args.pop() : null
  try {
    await pipelineAsync(...args)
    if (callback) callback(null)
  } catch (error) {
    if (callback) callback(error)
    else throw error
  }
}

/**
 * finished：流结束后 resolve，出错 reject。
 * @param {any} stream 流
 * @param {object} [options] {error: false} 时忽略错误
 */
const finished = (stream, options = {}) => new Promise((resolve, reject) => {
  let settled = false
  const cleanup = () => {
    stream.off('error', onError)
    stream.off('end', onEnd)
    stream.off('finish', onFinish)
    stream.off('close', onClose)
  }
  const done = (error) => {
    if (settled) return
    settled = true
    cleanup()
    if (error) {
      if (options.error === false) resolve()
      else reject(error)
    } else {
      resolve()
    }
  }
  const onError = (error) => done(error)
  const onEnd = () => {
    if (stream.writable === false) done()
  }
  const onFinish = () => {
    if (stream.readable === false) done()
  }
  const onClose = () => done()

  stream.on('error', onError)
  stream.on('end', onEnd)
  stream.on('finish', onFinish)
  stream.on('close', onClose)

  if (stream.readableEnded || stream.writableFinished) {
    setTimeout(() => done(), 0)
  }
})

module.exports = { pipeline, finished }
