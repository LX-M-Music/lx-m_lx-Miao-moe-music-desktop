// LX-M Next 的 dns 实现：解析交给宿主桥（Rust 用系统解析器）。
//
// 渲染层用 dns.lookup 拿域名对应的 IP（音乐接口有「换 IP 避开污染」的需求），
// 浏览器的 DNS 不可见，所以走壳。

const bridge = require('./internal/bridge')

/** Node 的 family 取值：0 = 不限，4 = IPv4，6 = IPv6 */
const familyOf = (options) => {
  const family = options?.family
  if (family === 4 || family === 'IPv4') return 4
  if (family === 6 || family === 'IPv6') return 6
  return 0
}

const lookup = (hostname, options, callback) => {
  if (typeof options === 'function') {
    callback = options
    options = undefined
  }
  bridge.callDns({ hostname, family: familyOf(options) }).then((result) => {
    if (options?.all) {
      callback(null, result)
      return
    }
    const first = result[0]
    if (!first) {
      callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }))
      return
    }
    callback(null, first.address, first.family)
  }).catch((error) => {
    callback(Object.assign(error, { code: error.code || 'ENOTFOUND' }))
  })
}

const lookupPromise = async(hostname, options) => {
  const result = await bridge.callDns({ hostname, family: familyOf(options) })
  if (options?.all) return result
  return result[0]
}

module.exports = {
  lookup,
  promises: { lookup: lookupPromise },
  resolve: (hostname, callback) => {
    lookupPromise(hostname, { all: true }).then((list) => {
      callback(null, list.map((item) => item.address))
    }).catch((error) => callback(error))
  },
  resolve4: (hostname, callback) => {
    lookupPromise(hostname, { all: true, family: 4 }).then((list) => {
      callback(null, list.map((item) => item.address))
    }).catch((error) => callback(error))
  },
  resolve6: (hostname, callback) => {
    lookupPromise(hostname, { all: true, family: 6 }).then((list) => {
      callback(null, list.map((item) => item.address))
    }).catch((error) => callback(error))
  },
}
