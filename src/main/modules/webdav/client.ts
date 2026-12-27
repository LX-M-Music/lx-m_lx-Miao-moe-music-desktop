import http from 'node:http'
import https from 'node:https'
import { randomUUID } from 'node:crypto'
import { WebDAVError } from './errors'

const MAX_BYTES = 32 * 1024 * 1024
const IDLE_TIMEOUT = 30_000
const TRANSFER_LIMIT = 10 * 60_000
const retryDelay = async() => new Promise<void>(resolve => setTimeout(resolve, 1000))
const FILE_NAME = 'lx-music-sync.json'

interface Response {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

export interface RemoteFile {
  content: string | null
  etag?: string
  lastModified?: string
  unchanged?: boolean
}

export const resolveConfig = (config: LX.WebDAV.Config, fileName = FILE_NAME) => {
  let base: URL
  try {
    base = new URL(config.url.trim())
  } catch {
    throw new WebDAVError('invalid_config')
  }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || config.username.includes(':')) {
    throw new WebDAVError('invalid_config')
  }
  if (!base.pathname.endsWith('/')) base.pathname += '/'
  const parts = config.directory.trim().split('/').filter(Boolean)
  // eslint-disable-next-line no-control-regex -- Reject control characters in remote directory names.
  if (parts.some(part => part == '.' || part == '..' || /[\\\x00-\x1f]/.test(part))) throw new WebDAVError('invalid_config')
  const directories = parts.map((_, index) => new URL(parts.slice(0, index + 1).map(encodeURIComponent).join('/') + '/', base))
  const directory = directories[directories.length - 1] ?? base
  if (![FILE_NAME, 'playlists.json', 'lists.json'].includes(fileName) && !(base.protocol === 'https:' && /^lx-private-(wy|tx|kg|kw|mg|lx|musicfree)\.json$/.test(fileName))) throw new WebDAVError('invalid_config')
  return { base, directories, directory, file: new URL(fileName, directory) }
}

export const createClient = (config: LX.WebDAV.Config, fileName = FILE_NAME) => {
  const paths = resolveConfig(config, fileName)
  const authorization = `Basic ${Buffer.from(`${config.username}:${config.password}`, 'utf8').toString('base64')}`

  const request = async(method: string, url: URL, body = '', headers: Record<string, string> = {}, redirects = 0, resource = url.href === paths.file.href ? fileName : url.pathname.endsWith('/') ? 'directory' : 'probe'): Promise<Response> => {
    const length = Buffer.byteLength(body)
    if (length > MAX_BYTES) throw new WebDAVError('too_large')
    const start = Date.now()
    let size = 0
    let sent = 0
    // Diagnostics must never include server/user names, custom paths or redirect URLs.
    const failure = (code: LX.WebDAV.ErrorCode, cause?: unknown) => {
      const error = new WebDAVError(code, undefined, undefined, cause)
      error.request = `${method} ${resource} · ${Date.now() - start} ms · ${method === 'PUT' ? 'TX ' + sent + '/' + length : 'RX ' + size} B`
      return error
    }
    const response = await new Promise<Response>((resolve, reject) => {
      const transport = url.protocol == 'https:' ? https : http
      const req = transport.request(url, {
        method,
        headers: {
          Authorization: authorization,
          'Cache-Control': 'no-cache',
          'Content-Length': String(length),
          ...headers,
        },
      }, res => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > MAX_BYTES) {
            reject(failure('too_large'))
            req.destroy()
            return
          }
          chunks.push(chunk)
        })
        res.on('error', error => { reject(failure('network', error)) })
        res.on('end', () => { resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }) })
      })
      const timeout = () => {
        reject(failure('timeout'))
        req.destroy()
      }
      // Socket inactivity covers both upload and download. Bound DNS/TLS separately
      // since the socket timer alone cannot bound a pending connection.
      const connecting = setTimeout(timeout, IDLE_TIMEOUT)
      req.once('socket', socket => {
        if (!socket.connecting) clearTimeout(connecting)
        else socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => { clearTimeout(connecting) })
      })
      req.setTimeout(IDLE_TIMEOUT, timeout)
      const deadline = setTimeout(timeout, resource === fileName ? TRANSFER_LIMIT : IDLE_TIMEOUT)
      req.once('close', () => { clearTimeout(connecting); clearTimeout(deadline) })
      req.on('error', error => { reject(failure('network', error)) })
      // A single huge req.end(body) can appear idle to Node even while the peer
      // is reading. Flush bounded chunks and wait for backpressure before sending more.
      if (method !== 'PUT' || !length) req.end(body)
      else {
        const bytes = Buffer.from(body)
        const sendNext = () => {
          if (req.destroyed) return
          const chunk = bytes.subarray(sent, sent + 32 * 1024)
          req.write(chunk, error => {
            if (error) {
              reject(failure('network', error))
              req.destroy()
              return
            }
            if (req.destroyed) return
            sent += chunk.length
            if (sent === length) req.end()
            else sendNext()
          })
        }
        sendNext()
      }
    })
    if ([301, 302, 307, 308].includes(response.status)) {
      if (!response.headers.location || redirects >= 3) throw new WebDAVError('redirect')
      const target = new URL(response.headers.location, url)
      // Never send credentials to another origin or follow an HTTPS downgrade.
      if (target.origin != paths.base.origin || target.username || target.password) throw new WebDAVError('redirect')
      return request(method, target, body, headers, redirects + 1, resource)
    }
    if (response.status == 401 || response.status == 403) throw new WebDAVError('auth', undefined, response.status)
    if (response.status == 412) throw new WebDAVError('remote_changed')
    return response
  }

  const expectStatus = (response: Response, statuses: number[]) => {
    if (!statuses.includes(response.status)) throw new WebDAVError('http', undefined, response.status)
  }

  const checkDirectory = async(url: URL) => {
    const response = await request('PROPFIND', url, '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>', {
      Depth: '0',
      'Content-Type': 'application/xml; charset=utf-8',
    })
    expectStatus(response, [207])
    if (!/<(?:[\w.-]+:)?collection(?:\s[^>]*)?\s*\/?\s*>/.test(response.body)) throw new WebDAVError('invalid_config')
  }

  const ensureDirectory = async() => {
    await checkDirectory(paths.base)
    for (const directory of paths.directories) {
      const response = await request('MKCOL', directory)
      expectStatus(response, [201, 405])
      if (response.status == 405) await checkDirectory(directory)
    }
  }

  const read = async(previous?: RemoteFile, retry = true): Promise<RemoteFile> => {
    const headers: Record<string, string> = {}
    if (previous?.content != null) {
      if (previous.etag) headers['If-None-Match'] = previous.etag
      else if (previous.lastModified) headers['If-Modified-Since'] = previous.lastModified
    }
    const started = Date.now()
    let response: Response
    try {
      response = await request('GET', paths.file, '', headers)
      expectStatus(response, [200, 304, 404])
    } catch (error) {
      if (!retry || !(error instanceof WebDAVError) || Date.now() - started >= TRANSFER_LIMIT ||
          !(error.code === 'timeout' || error.code === 'network' || [408, 423, 502, 503, 504].includes(error.statusCode ?? 0))) throw error
      await retryDelay()
      return read(previous, false)
    }
    if (response.status === 304 && previous?.content != null) return { ...previous, etag: response.headers.etag ?? previous.etag, lastModified: response.headers['last-modified'] ?? previous.lastModified, unchanged: true }
    if (response.status == 404) return { content: null }
    expectStatus(response, [200])
    return { content: response.body, etag: response.headers.etag, lastModified: response.headers['last-modified'] }
  }

  return {
    identity: `${paths.file.href}\n${config.username}`,
    read,
    async write(content: string, previous: RemoteFile) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8' }
      if (previous.content == null) {
        await ensureDirectory()
        headers['If-None-Match'] = '*'
      } else if (previous.etag && !previous.etag.startsWith('W/')) headers['If-Match'] = previous.etag
      else if (previous.lastModified) headers['If-Unmodified-Since'] = previous.lastModified
      else throw new WebDAVError('missing_validator')
      let response: Response
      try {
        response = await request('PUT', paths.file, content, headers)
        if (response.status === 423) {
          await retryDelay()
          response = await request('PUT', paths.file, content, headers)
        }
        expectStatus(response, [200, 201, 204])
      } catch (error) {
        if (!(error instanceof WebDAVError) || !(error.code === 'timeout' || error.code === 'network' || [408, 502, 503, 504].includes(error.statusCode ?? 0))) throw error
        // A lost acknowledgement is ambiguous. Never replay the PUT or use a cached 304.
        const actual = await read(undefined, false).catch(() => null)
        if (actual?.content === content) return actual
        if (actual && actual.content !== previous.content) throw new WebDAVError('remote_changed')
        throw error
      }
      return { content, etag: response.headers.etag, lastModified: response.headers['last-modified'] }
    },
    async test() {
      await ensureDirectory()
      const probe = new URL(`.lx-webdav-test-${randomUUID()}.txt`, paths.directory)
      const content = randomUUID()
      let created = false
      try {
        expectStatus(await request('PUT', probe, content, { 'If-None-Match': '*', 'Content-Type': 'text/plain' }), [200, 201, 204])
        created = true
        const response = await request('GET', probe)
        expectStatus(response, [200])
        if (response.body != content) throw new WebDAVError('invalid_data')
      } finally {
        if (created) expectStatus(await request('DELETE', probe), [200, 204, 404])
      }
    },
  }
}
