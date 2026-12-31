// Web 环境下的 util 替身：只实现渲染层依赖里在模块加载期就会用到的几个函数。
module.exports = {
  promisify: (fn) => (...args) => new Promise((resolve, reject) => {
    fn(...args, (error, value) => {
      if (error) reject(error)
      else resolve(value)
    })
  }),
  callbackify: (fn) => (...args) => {
    const callback = args.pop()
    fn(...args).then((value) => { callback(null, value) }, callback)
  },
  inherits: (ctor, superCtor) => {
    Object.setPrototypeOf(ctor.prototype, superCtor.prototype)
    Object.setPrototypeOf(ctor, superCtor)
  },
  inspect: (value) => {
    try {
      return typeof value === 'string' ? value : JSON.stringify(value)
    } catch {
      return String(value)
    }
  },
  format: (...args) => args.map(String).join(' '),
  isArray: Array.isArray,
  deprecate: (fn) => fn,
  debuglog: () => () => {},
  types: {
    isDate: (value) => value instanceof Date,
    isRegExp: (value) => value instanceof RegExp,
    isNativeError: (value) => value instanceof Error,
  },
  constants: {},
  _extend: Object.assign,
}
