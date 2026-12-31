// Web 环境下的 net 替身。
//
// 渲染层没有 socket：请求一律走宿主桥（http/https）。
// 这里只保留一个能安全被 require 的骨架——http-proxy-agent 等库会在模块加载期
// 访问 net.Socket / net.connect，属性访问不能抛错，真正建连接时才报错。
const { EventEmitter } = require('events')

class Socket extends EventEmitter {
  constructor() {
    super()
    this.connecting = false
    this.destroyed = false
    this.remoteAddress = undefined
    this.remotePort = undefined
  }

  connect() {
    throw new Error('[LX-M Next] 渲染层不支持 net.Socket.connect')
  }

  write() {
    return true
  }

  end() {}

  destroy() {
    this.destroyed = true
  }

  setTimeout() {}

  setKeepAlive() {}

  setNoDelay() {}

  unref() {}
}

const connect = () => {
  throw new Error('[LX-M Next] 渲染层不支持 net.connect')
}

const isIP = (value) => {
  const text = String(value)
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) return 4
  return text.includes(':') ? 6 : 0
}

module.exports = {
  Socket,
  connect,
  createConnection: connect,
  createServer: () => {
    throw new Error('[LX-M Next] 渲染层不支持 net.createServer')
  },
  isIP,
  isIPv4: (value) => isIP(value) === 4,
  isIPv6: (value) => isIP(value) === 6,
  default: { Socket, connect, createConnection: connect },
}
