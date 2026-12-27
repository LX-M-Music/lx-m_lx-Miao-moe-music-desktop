import { randomBytes } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import {
  extensionOfUrl,
  isEncryptedAudio,
  isQmcFormat,
  realExtensionOf,
  trimQmcFormat,
  type QmcStreamInput,
} from '../../../common/qmc'
import { createCipherFromEkey, type QmcStreamCipher } from './crypto'
import { openQmcUpstream, qmcUpstreamUrl, type QmcProxyConfig } from './network'

const MAX_EKEY_LENGTH = 48 * 1024
const MAX_TRACKS = 256
const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000
const TOKEN_PATTERN = /^[a-f0-9]{48}$/
const STREAM_PATH_PATTERN = /^\/qmc\/([a-f0-9]{48})(?:\.[a-z0-9]{2,5})?$/
const RANGE_PATTERN = /^([\d]*)-([\d]*)$/

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, If-Range, Cache-Control, Pragma',
  'Access-Control-Expose-Headers': 'Content-Type, Content-Length, Content-Range, Accept-Ranges',
  'Access-Control-Allow-Private-Network': 'true',
  'Access-Control-Max-Age': '600',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'Cache-Control': 'no-store',
}

export interface QmcRelayOptions {
  allowPrivateAddresses?: boolean
  getProxy?: () => QmcProxyConfig | undefined
  now?: () => number
  ttlMs?: number
}

interface QmcTrack {
  token: string
  url: string
  format: string
  realExtension: string
  contentType: string
  source?: string
  cipher: QmcStreamCipher
  expiresAt: number
  size: number
  sizeTask: Promise<number> | null
}

export interface ParsedQmcRange {
  start: number
  end: number
  invalid: boolean
}

const relayError = (code: string, message: string) => Object.assign(new Error(message), { code })

export const qmcContentTypeOf = (extension: string): string => {
  switch (trimQmcFormat(extension)) {
    case 'mp3':
      return 'audio/mpeg'
    case 'ogg':
    case 'opus':
      return 'audio/ogg'
    case 'mp4':
    case 'm4a':
      return 'audio/mp4'
    case 'wav':
      return 'audio/wav'
    case 'aac':
      return 'audio/aac'
    case 'flac':
    default:
      return 'audio/flac'
  }
}

export const parseQmcRange = (header: string | undefined, total: number): ParsedQmcRange | null => {
  if (header == null) return null
  const value = header.trim()
  if (!value.startsWith('bytes=')) return null
  let spec = value.substring('bytes='.length).trim()
  const comma = spec.indexOf(',')
  if (comma >= 0) spec = spec.substring(0, comma)
  const match = RANGE_PATTERN.exec(spec)
  if (!match) return { start: 0, end: 0, invalid: true }
  const [, startText, endText] = match
  try {
    if (!startText) {
      if (!endText) return { start: 0, end: 0, invalid: true }
      const suffix = Number(endText)
      if (!Number.isSafeInteger(suffix) || suffix <= 0) return { start: 0, end: 0, invalid: true }
      return { start: Math.max(0, total - suffix), end: total - 1, invalid: false }
    }
    const start = Number(startText)
    if (!Number.isSafeInteger(start) || start < 0 || start >= total) return { start: 0, end: 0, invalid: true }
    const end = endText ? Number(endText) : total - 1
    if (!Number.isSafeInteger(end) || end < start) return { start: 0, end: 0, invalid: true }
    return { start, end: Math.min(end, total - 1), invalid: false }
  } catch {
    return { start: 0, end: 0, invalid: true }
  }
}

const contentRangeStart = (header: string | undefined): number => {
  if (!header) return -1
  const match = /^bytes\s+(\d+)-(\d+)\/\d+$/i.exec(header.trim())
  if (!match) return -1
  const start = Number(match[1])
  return Number.isSafeInteger(start) && start >= 0 ? start : -1
}

const totalFromResponse = (response: IncomingMessage): number => {
  const range = response.headers['content-range']
  if (typeof range === 'string') {
    const match = /\/\s*(\d+)\s*$/.exec(range)
    if (match) {
      const total = Number(match[1])
      if (Number.isSafeInteger(total) && total > 0) return total
    }
  }
  if (response.statusCode !== 200) return 0
  const length = response.headers['content-length']
  if (typeof length !== 'string' || !/^\d+$/.test(length)) return 0
  const total = Number(length)
  return Number.isSafeInteger(total) && total > 0 ? total : 0
}

const waitForDrain = async(response: ServerResponse, signal: AbortSignal): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted || response.destroyed) {
      reject(signal.reason instanceof Error ? signal.reason : relayError('ABORT_ERR', 'QMC 响应已关闭'))
      return
    }
    const cleanup = () => {
      response.off('drain', onDrain)
      response.off('close', onClose)
      response.off('error', onClose)
      signal.removeEventListener('abort', onAbort)
    }
    const onDrain = () => { cleanup(); resolve() }
    const onClose = () => { cleanup(); reject(relayError('QMC_RESPONSE_CLOSED', 'QMC 响应已关闭')) }
    const onAbort = () => { cleanup(); reject(signal.reason instanceof Error ? signal.reason : relayError('ABORT_ERR', 'QMC 响应已取消')) }
    response.once('drain', onDrain)
    response.once('close', onClose)
    response.once('error', onClose)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 本进程内的 QMC2 本地流式中继。它只监听 IPv4 回环地址；上游地址与 ekey
 * 保存在主进程内，渲染进程只拿到一次性的随机 token URL。
 */
export class QmcRelay {
  private readonly tracks = new Map<string, QmcTrack>()
  private readonly options: QmcRelayOptions
  private server?: http.Server
  private starting?: Promise<number>
  private port = 0

  constructor(options: QmcRelayOptions = {}) {
    this.options = options
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private prune(): void {
    const now = this.now()
    for (const [token, track] of this.tracks) {
      if (track.expiresAt <= now) this.tracks.delete(token)
    }
    while (this.tracks.size >= MAX_TRACKS) {
      const oldest = this.tracks.keys().next().value
      if (oldest == null) break
      this.tracks.delete(oldest)
    }
  }

  async start(): Promise<number> {
    if (this.server) return this.port
    this.starting ??= new Promise<number>((resolve, reject) => {
      const server = http.createServer((request, response) => {
        response.on('error', () => {})
        void this.handleRequest(request, response).catch(error => {
          console.warn('[QMC] relay request failed:', (error as { code?: string })?.code ?? 'UNKNOWN')
          if (!response.headersSent) this.sendError(response, 502, 'QMC relay failed')
          else response.destroy()
        })
      })
      server.once('error', error => {
        if (!this.server) {
          this.starting = undefined
          reject(error)
        } else {
          console.warn('[QMC] relay server error:', (error as { code?: string })?.code ?? 'UNKNOWN')
        }
      })
      server.listen(0, '127.0.0.1', () => {
        this.server = server
        this.port = (server.address() as { port: number }).port
        server.unref()
        resolve(this.port)
      })
    })
    return await this.starting
  }

  stop(): void {
    const server = this.server
    this.server = undefined
    this.starting = undefined
    this.port = 0
    this.tracks.clear()
    if (server) {
      server.close()
      ;(server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.()
    }
  }

  async register(input: QmcStreamInput): Promise<string> {
    if (!input || typeof input !== 'object') throw relayError('QMC_INPUT_INVALID', 'QMC 流参数无效')
    const allowPrivate = !!this.options.allowPrivateAddresses
    const url = qmcUpstreamUrl(input.url, allowPrivate)
    if (typeof input.ekey !== 'string' || input.ekey.length < 32 || input.ekey.length > MAX_EKEY_LENGTH) throw relayError('QMC_EKEY_INVALID', 'QMC ekey 无效')
    const declaredFormat = trimQmcFormat(input.format)
    const urlFormat = extensionOfUrl(url.href)
    const format = isQmcFormat(declaredFormat) ? declaredFormat : urlFormat
    if (!isQmcFormat(format) || !isEncryptedAudio(url.href, format)) throw relayError('QMC_FORMAT_INVALID', 'QMC 加密格式无效')

    let cipher: QmcStreamCipher
    try {
      cipher = createCipherFromEkey(input.ekey)
    } catch (error) {
      throw relayError('QMC_EKEY_INVALID', (error as Error).message || 'QMC ekey 无效')
    }
    const realExtension = realExtensionOf(format) || 'flac'
    const port = await this.start()
    this.prune()
    const token = randomBytes(24).toString('hex')
    const source = typeof input.source === 'string' && input.source.length <= 32 ? input.source : undefined
    this.tracks.set(token, {
      token,
      url: url.href,
      format,
      realExtension,
      contentType: qmcContentTypeOf(realExtension),
      source,
      cipher,
      expiresAt: this.now() + (this.options.ttlMs ?? DEFAULT_TTL_MS),
      size: 0,
      sizeTask: null,
    })
    return `http://127.0.0.1:${port}/qmc/${token}.${realExtension}`
  }

  private currentProxy(): QmcProxyConfig | undefined {
    try {
      return this.options.getProxy?.()
    } catch {
      return undefined
    }
  }

  private upstreamHeaders(track: QmcTrack): Record<string, string> {
    const headers: Record<string, string> = {}
    if (track.source === 'tx') headers.Referer = 'https://y.qq.com/'
    else if (track.source === 'kw') headers.Referer = 'https://www.kuwo.cn/'
    return headers
  }

  private async probeSize(track: QmcTrack): Promise<number> {
    const allowPrivate = !!this.options.allowPrivateAddresses
    const probe = async(method: 'HEAD' | 'GET'): Promise<number> => {
      const response = await openQmcUpstream(track.url, {
        method,
        headers: {
          ...this.upstreamHeaders(track),
          ...(method === 'GET' ? { Range: 'bytes=0-0' } : {}),
        },
        proxy: this.currentProxy(),
        allowPrivateAddresses: allowPrivate,
        timeoutMs: 15_000,
      })
      try {
        const status = response.statusCode ?? 0
        if (status !== 200 && status !== 206) return 0
        return totalFromResponse(response)
      } finally {
        response.destroy()
      }
    }
    let total = 0
    try {
      total = await probe('HEAD')
    } catch {}
    if (!total) {
      try {
        total = await probe('GET')
      } catch {}
    }
    if (!total) throw relayError('QMC_SIZE_UNAVAILABLE', '无法获取 QMC 音频大小')
    return total
  }

  private async trackSize(track: QmcTrack): Promise<number> {
    if (track.size > 0) return track.size
    if (!track.sizeTask) {
      track.sizeTask = this.probeSize(track).then(size => {
        track.size = size
        return size
      }).catch(error => {
        track.sizeTask = null
        throw error
      })
    }
    return await track.sizeTask
  }

  private sendError(response: ServerResponse, status: number, message: string, extraHeaders: Record<string, string> = {}): void {
    if (response.destroyed || response.writableEnded) return
    const body = Buffer.from(message, 'utf8')
    response.writeHead(status, {
      ...CORS_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': String(body.length),
      ...extraHeaders,
    })
    response.end(body)
  }

  private sendEmpty(response: ServerResponse, status: number, extraHeaders: Record<string, string> = {}): void {
    if (response.destroyed || response.writableEnded) return
    response.writeHead(status, {
      ...CORS_HEADERS,
      'Content-Length': '0',
      ...extraHeaders,
    })
    response.end()
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.port || request.headers.host !== `127.0.0.1:${this.port}`) {
      this.sendEmpty(response, 404)
      return
    }
    const method = (request.method ?? '').toUpperCase()
    if (method === 'OPTIONS') {
      this.sendEmpty(response, 204)
      return
    }
    if (method !== 'GET' && method !== 'HEAD') {
      this.sendEmpty(response, 405, { Allow: 'GET, HEAD, OPTIONS' })
      return
    }

    let pathname: string
    try {
      pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    } catch {
      this.sendError(response, 400, 'Bad Request')
      return
    }
    const match = STREAM_PATH_PATTERN.exec(pathname)
    if (!match || !TOKEN_PATTERN.test(match[1])) {
      this.sendEmpty(response, 404)
      return
    }
    const token = match[1]
    const track = this.tracks.get(token)
    if (!track || track.expiresAt <= this.now()) {
      if (track) this.tracks.delete(token)
      this.sendEmpty(response, 404)
      return
    }

    let total: number
    try {
      total = await this.trackSize(track)
    } catch {
      this.sendError(response, 502, 'Cannot determine origin size')
      return
    }
    if (response.destroyed) return

    if (method === 'HEAD') {
      response.writeHead(200, {
        ...CORS_HEADERS,
        'Content-Type': track.contentType,
        'Content-Length': String(total),
        'Accept-Ranges': 'bytes',
      })
      response.end()
      return
    }

    const range = parseQmcRange(Array.isArray(request.headers.range) ? request.headers.range[0] : request.headers.range, total)
    if (range?.invalid) {
      this.sendEmpty(response, 416, { 'Content-Range': `bytes */${total}`, 'Accept-Ranges': 'bytes' })
      return
    }
    const start = range?.start ?? 0
    const end = range?.end ?? total - 1
    const length = end - start + 1
    response.writeHead(range ? 206 : 200, {
      ...CORS_HEADERS,
      'Content-Type': track.contentType,
      'Content-Length': String(length),
      'Accept-Ranges': 'bytes',
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${total}` } : {}),
    })
    if (length <= 0) {
      response.end()
      return
    }
    await this.streamBody(track, start, end, response)
  }

  private async streamBody(track: QmcTrack, start: number, end: number, response: ServerResponse): Promise<void> {
    const controller = new AbortController()
    const onClose = () => {
      if (!response.writableEnded) controller.abort(relayError('QMC_RESPONSE_CLOSED', 'QMC 响应已关闭'))
    }
    response.once('close', onClose)
    try {
      const upstream = await openQmcUpstream(track.url, {
        method: 'GET',
        headers: {
          ...this.upstreamHeaders(track),
          Range: `bytes=${start}-${end}`,
        },
        signal: controller.signal,
        proxy: this.currentProxy(),
        allowPrivateAddresses: !!this.options.allowPrivateAddresses,
        timeoutMs: 30_000,
      })
      try {
        const status = upstream.statusCode ?? 0
        if (status !== 200 && status !== 206) throw relayError('QMC_ORIGIN_HTTP', `QMC origin HTTP ${status}`)
        const encoding = upstream.headers['content-encoding']
        if (encoding && encoding !== 'identity') throw relayError('QMC_ORIGIN_ENCODING', 'QMC origin returned encoded body')

        let upstreamStart = 0
        if (status === 206) {
          const parsed = contentRangeStart(Array.isArray(upstream.headers['content-range']) ? upstream.headers['content-range'][0] : upstream.headers['content-range'])
          upstreamStart = parsed >= 0 ? parsed : start
        }
        if (upstreamStart > start) throw relayError('QMC_ORIGIN_RANGE', 'QMC origin started after requested offset')
        let skip = start - upstreamStart
        let remaining = end - start + 1
        let position = start
        for await (const raw of upstream) {
          if (controller.signal.aborted) throw controller.signal.reason
          let chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
          if (skip > 0) {
            if (chunk.length <= skip) {
              skip -= chunk.length
              continue
            }
            chunk = chunk.subarray(skip)
            skip = 0
          }
          if (remaining <= 0) break
          const take = Math.min(chunk.length, remaining)
          const output = Buffer.from(chunk.subarray(0, take))
          track.cipher.decrypt(output, 0, take, position)
          position += take
          remaining -= take
          if (!response.write(output)) await waitForDrain(response, controller.signal)
        }
        if (remaining !== 0) throw relayError('QMC_ORIGIN_TRUNCATED', 'QMC origin stream ended early')
        if (!response.writableEnded) response.end()
      } finally {
        upstream.destroy()
      }
    } catch (error) {
      if (!response.writableEnded && !response.destroyed) {
        if (!response.headersSent) this.sendError(response, 502, 'QMC stream failed')
        else response.destroy()
      }
      if ((error as { code?: string })?.code === 'QMC_ORIGIN_TRUNCATED' || (error as { code?: string })?.code === 'QMC_ORIGIN_HTTP') {
        console.warn('[QMC] stream ended:', (error as { code?: string }).code)
      }
    } finally {
      response.off('close', onClose)
      if (!controller.signal.aborted) controller.abort()
    }
  }
}
