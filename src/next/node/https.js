// LX-M Next 的 https 实现：与 http 同一套逻辑，协议固定为 https。
const http = require('./http')

const normalize = (input, extra) => {
  if (input instanceof URL) {
    const url = new URL(input.href)
    url.protocol = 'https:'
    return { input: url, extra }
  }
  if (typeof input === 'string') {
    const url = new URL(input)
    url.protocol = 'https:'
    return { input: url, extra }
  }
  const options = { ...(input || {}) }
  if (!options.protocol) options.protocol = 'https:'
  return { input: options, extra }
}

const request = (input, options, callback) => {
  if (typeof options === 'function') {
    callback = options
    options = undefined
  }
  const { input: normalizedInput, extra } = normalize(input, options)
  return http.request(normalizedInput, extra, callback)
}

const get = (input, options, callback) => {
  const clientRequest = request(input, options, callback)
  clientRequest.end()
  return clientRequest
}

module.exports = {
  request,
  get,
  ClientRequest: http.ClientRequest,
  Agent: http.Agent,
  globalAgent: new http.Agent(),
  STATUS_CODES: http.STATUS_CODES,
  METHODS: http.METHODS,
  createServer: http.createServer,
}
