import dns from 'node:dns'
import http, { type IncomingMessage } from 'node:http'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'
import { getRequestAgent } from '../../../common/utils/download/util'

const blocked = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 3],
] as const) blocked.addSubnet(address, prefix)
for (const [address, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) blocked.addSubnet(address, prefix, 'ipv6')

const QMC_UPSTREAM_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36'
const MAX_URL_LENGTH = 16 * 1024
const MAX_REDIRECTS = 5
const DEFAULT_TIMEOUT_MS = 30_000

export interface QmcProxyConfig {
  host: string
  port: number
}

export interface QmcUpstreamOptions {
  method: 'GET' | 'HEAD'
  headers?: Record<string, string>
  signal?: AbortSignal
  proxy?: QmcProxyConfig
  allowPrivateAddresses?: boolean
  timeoutMs?: number
}

const upstreamError = (code: string, message: string) => Object.assign(new Error(message), { code })

export const isPublicAddress = (address: string): boolean => {
  if (isIP(address) === 6 && !/^[23][a-f\d]{3}:/i.test(address)) return false
  return !blocked.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4')
}

export const qmcUpstreamUrl = (raw: string, allowPrivateAddresses = false): URL => {
  if (typeof raw !== 'string' || raw.length > MAX_URL_LENGTH) throw upstreamError('QMC_URL_INVALID', 'QMC 音频地址无效')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw upstreamError('QMC_URL_INVALID', 'QMC 音频地址无效')
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw upstreamError('QMC_URL_DENIED', 'QMC 仅支持不含凭据的 HTTP(S) 地址')
  if (!allowPrivateAddresses) {
    if (host === 'localhost' || host.endsWith('.localhost')) throw upstreamError('QMC_URL_DENIED', 'QMC 不能访问本机或私有网络')
    if (isIP(host) && !isPublicAddress(host)) throw upstreamError('QMC_URL_DENIED', 'QMC 不能访问本机或私有网络')
  }
  return url
}

const checkResolvedAddresses = async(host: string, allowPrivateAddresses: boolean): Promise<void> => {
  if (allowPrivateAddresses || isIP(host)) return
  let addresses: dns.LookupAddress[]
  try {
    addresses = await dns.promises.lookup(host, { all: true, verbatim: true })
  } catch {
    throw upstreamError('QMC_ADDRESS_INVALID', 'QMC 音频域名无法解析')
  }
  if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) throw upstreamError('QMC_ADDRESS_DENIED', 'QMC 不能访问本机或私有网络')
}

const createLookup = (allowPrivateAddresses: boolean) => {
  return ((hostname: string, options: any, callback: (...args: any[]) => void) => {
    dns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) {
        callback(error)
        return
      }
      if (!addresses.length || (!allowPrivateAddresses && addresses.some(item => !isPublicAddress(item.address)))) {
        callback(upstreamError('QMC_ADDRESS_DENIED', 'QMC 不能访问本机或私有网络'))
        return
      }
      if (options?.all) callback(null, addresses)
      else callback(null, addresses[0].address, addresses[0].family)
    })
  }) as any
}

const redirectStatus = new Set([301, 302, 303, 307, 308])

export const openQmcUpstream = async(raw: string, options: QmcUpstreamOptions, redirects = 0): Promise<IncomingMessage> => {
  const url = qmcUpstreamUrl(raw, options.allowPrivateAddresses)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const timeoutMs = Math.min(Math.max(Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS, 1000), 60_000)
  const proxy = options.proxy
  if (proxy && (!proxy.host || !Number.isInteger(proxy.port) || proxy.port <= 0 || proxy.port > 65535)) throw upstreamError('QMC_PROXY_INVALID', '代理配置无效')
  if (proxy) await checkResolvedAddresses(host, !!options.allowPrivateAddresses)

  const headers: Record<string, string> = {
    'User-Agent': QMC_UPSTREAM_USER_AGENT,
    Accept: '*/*',
    'Accept-Encoding': 'identity',
    ...options.headers,
  }
  const agent = proxy ? getRequestAgent(url.href, proxy) : undefined
  const lookup = proxy ? undefined : createLookup(!!options.allowPrivateAddresses)

  return await new Promise<IncomingMessage>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(headerTimer)
      if (options.signal) options.signal.removeEventListener('abort', abort)
    }
    const finish = (error: Error | null, response?: IncomingMessage) => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve(response!)
    }
    const request = (url.protocol === 'https:' ? https : http).request(url, {
      method: options.method,
      headers,
      agent: agent ?? false,
      lookup,
      signal: options.signal,
    })
    const abort = () => { request.destroy(options.signal?.reason instanceof Error ? options.signal.reason : upstreamError('ABORT_ERR', 'QMC 上游请求已取消')) }
    options.signal?.addEventListener('abort', abort, { once: true })
    const headerTimer = setTimeout(() => {
      request.destroy(upstreamError('QMC_UPSTREAM_TIMEOUT', 'QMC 上游请求超时'))
    }, timeoutMs)
    request.setTimeout(timeoutMs, () => {
      request.destroy(upstreamError('QMC_UPSTREAM_TIMEOUT', 'QMC 上游连接超时'))
    })
    request.once('error', error => { finish(error) })
    request.once('response', response => {
      clearTimeout(headerTimer)
      if (options.signal?.aborted) {
        response.destroy()
        finish(options.signal.reason instanceof Error ? options.signal.reason : upstreamError('ABORT_ERR', 'QMC 上游请求已取消'))
        return
      }
      const status = response.statusCode ?? 0
      if (redirectStatus.has(status) && response.headers.location) {
        response.destroy()
        if (redirects >= MAX_REDIRECTS) {
          finish(upstreamError('QMC_REDIRECT_LIMIT', 'QMC 音频重定向次数过多'))
          return
        }
        let next: string
        try {
          next = new URL(response.headers.location, url).href
        } catch {
          finish(upstreamError('QMC_REDIRECT_INVALID', 'QMC 音频重定向地址无效'))
          return
        }
        openQmcUpstream(next, options, redirects + 1).then(response2 => { finish(null, response2) }, error => { finish(error) })
        return
      }
      finish(null, response)
    })
    if (options.signal?.aborted) abort()
    else request.end()
  })
}
