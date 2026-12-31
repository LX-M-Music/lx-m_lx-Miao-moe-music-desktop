// LX-M Next 的 Node 能力桥客户端。
//
// 渲染层跑在 WebView2 里（页面来源 tauri://），浏览器没有 Node 的 fs/http/dns，
// 直接 fetch 第三方接口还会被 CORS 拦。壳（Rust）在 127.0.0.1 上起一个带令牌的
// HTTP 服务，由这里代跑：
//
//   POST /t/<token>/http  流式 HTTP(S) 代理（请求体 = 4 字节大端长度 + JSON 元信息 + 原始字节）
//   POST /t/<token>/fs    文件系统操作（请求体 = JSON 元信息，响应体 = 原始字节）
//   POST /t/<token>/dns   DNS 解析
//   POST /t/<token>/sys   系统信息
//   GET  /t/<token>/file  文件区间流（createReadStream 用）
//
// 元信息（状态码、响应头、错误码）走响应头 `x-lx-meta`：base64(JSON)，
// 因为 HTTP 头只能放 latin-1，中文/二进制放不进头。

const config = (globalThis.__LX_NEXT__ && globalThis.__LX_NEXT__.bridge) || null

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** 桥未就绪时抛出的错误（页面还没注入配置，或壳没起桥） */
const notReady = () => new Error('[LX-M Next] 宿主桥未就绪：window.__LX_NEXT__.bridge 缺失')

const bridgeUrl = (route) => {
  if (!config || !config.baseUrl || !config.token) throw notReady()
  return `${config.baseUrl}/t/${config.token}/${route}`
}

const bytesToBase64 = (bytes) => {
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk))
  }
  return btoa(binary)
}

const base64ToBytes = (text) => {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}

const encodeMeta = (meta) => {
  const json = encoder.encode(JSON.stringify(meta))
  const output = new Uint8Array(4 + json.length)
  new DataView(output.buffer).setUint32(0, json.length, false)
  output.set(json, 4)
  return output
}

const decodeMeta = (header) => {
  if (!header) return null
  try {
    return JSON.parse(decoder.decode(base64ToBytes(header)))
  } catch {
    return null
  }
}

/** 把桥返回的错误还原成 Node 风格（带 code）的 Error */
const toNodeError = (payload, fallbackMessage) => {
  const info = payload && payload.error ? payload.error : null
  const error = new Error((info && info.message) || fallbackMessage || '[LX-M Next] 宿主桥调用失败')
  if (info && info.code) error.code = info.code
  error.bridge = true
  return error
}

/**
 * 调用桥的 fs 通道。
 * @param {object} meta 操作与参数
 * @returns {Promise<{value: any, data: Uint8Array}>} value 是元信息里的返回值，data 是响应体原始字节
 */
const callFs = async(meta) => {
  const response = await fetch(bridgeUrl('fs'), {
    method: 'POST',
    // text/plain 是 CORS 简单类型，不会触发预检
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify(meta),
  })
  const payload = decodeMeta(response.headers.get('x-lx-meta'))
  if (!payload) throw toNodeError(null, '[LX-M Next] 宿主桥响应缺少 x-lx-meta')
  if (payload.ok === false) throw toNodeError(payload)
  const data = response.body ? new Uint8Array(await response.arrayBuffer()) : new Uint8Array()
  return { value: payload.value, data }
}

/**
 * 调用桥的 http 通道：流式代理。
 * @param {object} meta {url, method, headers, proxy}
 * @param {Uint8Array} [body] 请求体
 * @returns {Promise<{meta: object, response: Response}>} response 是原始 fetch 响应（可流式读）
 */
const callHttp = async(meta, body) => {
  const metaBytes = encodeMeta(meta)
  const payload = new Uint8Array(metaBytes.length + (body ? body.length : 0))
  payload.set(metaBytes, 0)
  if (body && body.length) payload.set(body, metaBytes.length)

  const response = await fetch(bridgeUrl('http'), { method: 'POST', body: payload })
  const payloadMeta = decodeMeta(response.headers.get('x-lx-meta'))
  if (!payloadMeta) throw toNodeError(null, '[LX-M Next] 宿主桥响应缺少 x-lx-meta')
  if (payloadMeta.error) throw toNodeError(payloadMeta)
  return { meta: payloadMeta, response }
}

/** 调用桥的 dns 通道 */
const callDns = async(meta) => {
  const response = await fetch(bridgeUrl('dns'), {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify(meta),
  })
  const payload = await response.json()
  if (payload.ok === false) throw toNodeError(payload)
  return payload.result
}

/** 调用桥的 sys 通道 */
const callSys = async() => {
  const response = await fetch(bridgeUrl('sys'), { method: 'POST', body: '{}' })
  const payload = await response.json()
  if (payload.ok === false) throw toNodeError(payload)
  return payload.result
}

/** 文件区间流：createReadStream 用 */
const fileUrl = (path, start, end) => {
  const query = new URLSearchParams({ path })
  if (start != null) query.set('start', String(start))
  if (end != null) query.set('end', String(end))
  return `${bridgeUrl('file')}?${query.toString()}`
}

module.exports = {
  callFs,
  callHttp,
  callDns,
  callSys,
  fileUrl,
  bytesToBase64,
  base64ToBytes,
  encodeMeta,
  decodeMeta,
  toNodeError,
  get config() { return config },
}
