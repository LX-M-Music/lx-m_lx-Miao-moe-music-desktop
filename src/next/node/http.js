// LX-M Next 的 http / https 实现：请求由宿主桥（Rust）代发。
//
// 为什么不让渲染层直接 fetch：
//   - 第三方音乐接口大多没有 CORS 头，浏览器直接 fetch 会被拦；
//   - 代理设置、连接超时、重定向策略都在壳那边统一处理；
//   - 渲染层拿到的仍然是 Node 风格的 ClientRequest / IncomingMessage，
//     needle、musicSdk、下载器这些现成代码不用改。
//
// 与 Node 的差异：
//   - 没有真正的 socket，'socket' 事件给的是一个占位对象；
//   - 不支持 upgrade / 隧道 / 自定义 TLS 选项。

const { EventEmitter } = require('events')
const { Readable } = require('./stream')
const bridge = require('./internal/bridge')

const encoder = new TextEncoder()

const toBytes = (data, encoding) => {
  if (data == null) return new Uint8Array()
  if (typeof data === 'string') return encoder.encode(data)
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return new Uint8Array(data)
}

/** 归一化请求参数：支持 URL、字符串、以及 Node 的 options 对象 */
const normalizeOptions = (input, extra, protocol) => {
  let options = input
  let url

  if (input instanceof URL) {
    url = new URL(input.href)
    options = extra && typeof extra === 'object' ? extra : {}
  } else if (typeof input === 'string') {
    url = new URL(input)
    options = extra && typeof extra === 'object' ? extra : {}
  } else {
    options = input || {}
    const host = options.hostname || options.host || '127.0.0.1'
    const port = options.port ? `:${options.port}` : ''
    const path = options.path || '/'
    url = new URL(`${protocol}//${host}${port}${path.startsWith('/') ? path : `/${path}`}`)
  }

  if (options.protocol) url.protocol = options.protocol
  if (options.hostname && typeof input !== 'object') url.hostname = options.hostname
  if (options.path && typeof input === 'object' && !(input instanceof URL)) {
    url.pathname = options.path.split('?')[0]
    const query = options.path.indexOf('?')
    if (query >= 0) url.search = options.path.slice(query)
  }

  return {
    url,
    method: String(options.method || 'GET').toUpperCase(),
    headers: options.headers || {},
    agent: options.agent,
    signal: options.signal,
    timeout: options.timeout,
    proxy: options.proxy,
  }
}

/** 从 agent 里取代理地址（http-proxy-agent 会把 URL 放在 agent.proxy 上） */
const proxyOf = (options) => {
  if (options.proxy) {
    return typeof options.proxy === 'string' ? options.proxy : String(options.proxy)
  }
  const agent = options.agent
  if (!agent) return undefined
  const proxy = agent.proxy
  if (!proxy) return undefined
  if (typeof proxy === 'string') return proxy
  if (typeof proxy.href === 'string') return proxy.href
  return undefined
}

/** 把 Web ReadableStream 包装成 Node 风格的 Readable */
const createBodyStream = (webStream) => {
  const reader = webStream.getReader()
  return new Readable({
    read() {
      reader.read().then(({ done, value }) => {
        if (done) this.push(null)
        else this.push(Buffer.from(value))
      }).catch((error) => {
        this.destroy(error)
      })
    },
    destroy(error, callback) {
      reader.cancel().catch(() => {})
      callback(error)
    },
  })
}

class ClientRequest extends EventEmitter {
  constructor(options) {
    super()
    this._options = options
    this._headers = {}
    this._chunks = []
    this._ended = false
    this._destroyed = false
    this._sent = false
    this._abortController = null
    this.response = null
    this.socket = null
    this.aborted = false
    this.timeout = 0
    this.setTimeout(options.timeout ?? 0)
  }

  get destroyed() {
    return this._destroyed
  }

  setHeader(name, value) {
    this._headers[String(name).toLowerCase()] = value
    return this
  }

  getHeader(name) {
    return this._headers[String(name).toLowerCase()]
  }

  getHeaders() {
    return { ...this._headers }
  }

  hasHeader(name) {
    return String(name).toLowerCase() in this._headers
  }

  removeHeader(name) {
    delete this._headers[String(name).toLowerCase()]
  }

  setTimeout(ms) {
    this.timeout = ms || 0
    return this
  }

  write(chunk, encoding) {
    if (this._destroyed) throw new Error('ERR_STREAM_DESTROYED: write after end')
    this._chunks.push(toBytes(chunk, encoding))
    return true
  }

  end(chunk, encoding) {
    if (chunk != null) this.write(chunk, encoding)
    this._ended = true
    this._send()
  }

  abort() {
    if (this._destroyed) return
    this.aborted = true
    this.emit('abort')
    this._fail(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
  }

  destroy(error) {
    this._fail(error || null)
  }

  _fail(error) {
    if (this._destroyed) return
    this._destroyed = true
    try {
      if (this._abortController) this._abortController.abort()
    } catch {
      // 忽略取消失败
    }
    if (error) this.emit('error', error)
    this.emit('close')
  }

  async _send() {
    if (this._sent || this._destroyed) return
    this._sent = true

    const options = this._options
    const headers = {}
    for (const [name, value] of Object.entries({ ...options.headers, ...this._headers })) {
      if (value == null) continue
      headers[String(name).toLowerCase()] = String(value)
    }

    let body = null
    if (this._chunks.length) {
      const total = this._chunks.reduce((sum, chunk) => sum + chunk.length, 0)
      body = new Uint8Array(total)
      let offset = 0
      for (const chunk of this._chunks) {
        body.set(chunk, offset)
        offset += chunk.length
      }
    }

    // needle 等库会等 'socket' 事件再开始计时
    const socket = { connecting: false, once() { return this }, on() { return this } }
    this.socket = socket
    this.emit('socket', socket)

    const controller = new AbortController()
    this._abortController = controller
    const onAbort = () => this.abort()
    options.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const { meta, response } = await bridge.callHttp({
        url: options.url.href,
        method: options.method,
        headers: Object.entries(headers),
        proxy: proxyOf(options),
        hasBody: Boolean(body),
      }, body)

      if (this._destroyed) {
        try { await response.body?.cancel() } catch { /* 忽略 */ }
        return
      }

      const responseHeaders = {}
      const rawHeaders = []
      for (const [name, value] of meta.headers || []) {
        if (name in responseHeaders) {
          responseHeaders[name] = `${responseHeaders[name]}, ${value}`
        } else {
          responseHeaders[name] = value
        }
        rawHeaders.push(name, value)
      }

      const bodyStream = response.body ? createBodyStream(response.body) : new Readable({ read() { this.push(null) } })
      bodyStream.statusCode = meta.status
      bodyStream.statusMessage = meta.statusText
      bodyStream.headers = responseHeaders
      bodyStream.rawHeaders = rawHeaders
      bodyStream.httpVersion = '1.1'
      bodyStream.complete = false
      bodyStream.on('end', () => { bodyStream.complete = true })

      this.response = bodyStream
      this.emit('response', bodyStream)
    } catch (error) {
      if (this._destroyed) return
      this._fail(error)
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
    }
  }
}

/** 最小 Agent：渲染层只用它带代理信息，真正发包在壳那边 */
class Agent {
  constructor(options = {}) {
    this.options = options
    this.proxy = options.proxy ? new URL(options.proxy) : undefined
    this.maxSockets = options.maxSockets ?? Infinity
    this.keepAlive = Boolean(options.keepAlive)
    this.destroyed = false
  }

  destroy() {
    this.destroyed = true
  }
}

const request = (input, options, callback) => {
  if (typeof options === 'function') {
    callback = options
    options = undefined
  }
  const normalized = normalizeOptions(input, options, 'http:')
  const clientRequest = new ClientRequest(normalized)
  if (callback) clientRequest.once('response', callback)
  return clientRequest
}

const get = (input, options, callback) => {
  const clientRequest = request(input, options, callback)
  clientRequest.end()
  return clientRequest
}

module.exports = {
  request,
  get,
  ClientRequest,
  Agent,
  globalAgent: new Agent(),
  STATUS_CODES: {},
  METHODS: ['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS', 'PATCH'],
  createServer: () => {
    throw new Error('[LX-M Next] http.createServer 在渲染层不可用')
  },
}
