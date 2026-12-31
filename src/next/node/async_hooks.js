// Web 环境下的 async_hooks 替身。浏览器没有异步上下文跟踪，这里提供不抛错的最小实现：
// createHook 返回空钩子，executionAsyncResource 返回一个共享对象（同步作用域内可读写）。
// 请求取消信号跨 await 的传播会失效，P1 重写请求层时一并处理。
const sharedResource = {}

const createHook = () => ({
  enable() { return this },
  disable() { return this },
})

const executionAsyncResource = () => sharedResource

class AsyncResource {
  constructor(type) {
    this.type = type
  }

  runInAsyncScope(fn, thisArg, ...args) {
    return fn.apply(thisArg, args)
  }

  bind(fn, thisArg) {
    return fn.bind(thisArg)
  }

  emitDestroy() {}

  asyncId() { return 0 }

  triggerAsyncId() { return 0 }

  static bind(fn, _type, thisArg) {
    return fn.bind(thisArg)
  }
}

class AsyncLocalStorage {
  run(_store, fn, ...args) {
    return fn(...args)
  }

  exit(fn, ...args) {
    return fn(...args)
  }

  getStore() { return undefined }

  enterWith() {}

  disable() {}
}

module.exports = { createHook, executionAsyncResource, AsyncResource, AsyncLocalStorage }
