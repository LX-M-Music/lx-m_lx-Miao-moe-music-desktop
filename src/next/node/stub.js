// P0 阶段的 Node 内置模块占位：属性可以取，继承 / extends 不报错，调用即抛错；P1 逐个换成真实实现。
module.exports = (name) => {
  const fail = (prop) => {
    // 用普通函数而不是箭头函数：依赖库在模块加载期就会 inherits(X, stub.Y) 或 class X extends stub.Y
    const fn = function() {
      throw new Error(`[LX-M Next] node:${name}.${prop} 尚未实现（P1）`)
    }
    fn.prototype = {}
    return fn
  }
  const proxy = new Proxy({}, {
    get(_target, prop) {
      // __esModule / default 都返回代理本身：TS 的 __importStar、__importDefault 和 webpack 的
      // 默认导入靠这两个标志决定怎么包，否则 `import * as x` 得到的命名空间只有 default，x.Y 是 undefined
      if (prop === '__esModule') return true
      if (prop === 'default') return proxy
      if (typeof prop === 'symbol') return undefined
      return fail(String(prop))
    },
  })
  return proxy
}
