// Web 环境下的 tls 替身。
//
// 与 net 一样：模块加载期不能抛错，真正握手时才报错。
// 渲染层的 HTTPS 由宿主桥的 ureq（native-tls / schannel）完成。
const net = require('./net')

class TLSSocket extends net.Socket {
  constructor() {
    super()
    this.encrypted = true
    this.alpnProtocol = undefined
    this.servername = undefined
  }

  connect() {
    throw new Error('[LX-M Next] 渲染层不支持 tls.connect')
  }
}

const connect = () => {
  throw new Error('[LX-M Next] 渲染层不支持 tls.connect')
}

module.exports = {
  TLSSocket,
  connect,
  createSecureContext: () => ({}),
  createServer: () => {
    throw new Error('[LX-M Next] 渲染层不支持 tls.createServer')
  },
  getCipherInfo: () => ({}),
  rootCertificates: [],
  default: { TLSSocket, connect },
}
