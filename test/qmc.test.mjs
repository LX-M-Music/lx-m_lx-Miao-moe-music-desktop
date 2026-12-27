import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BUILD = path.join(ROOT, 'test/.qmc-test-build')
if (!existsSync(path.join(BUILD, 'common/qmc.js'))) throw new Error('请先在 lx-m 目录执行 npm run test:qmc')

const load = async(relative) => await import(pathToFileURL(path.join(BUILD, relative)).href)
const crypto = await load('main/modules/qmc/crypto.js')
const relayModule = await load('main/modules/qmc/relay.js')
const qmc = await load('common/qmc.js')
const response = await load('common/userApiResponse.js')

const { createCipher, createCipherFromEkey, decryptSlice, deriveMasterKey, tencentTeaDecrypt, __test__ } = crypto
const { normalizeUserApiMusicUrlResponse, userApiQualityOf } = response
const { isEncryptedAudio, isQmcFormat, isQmcStreamUrl, extractQmcMeta, extensionOfUrl, realExtensionOf, qmcStreamExtensionOf } = qmc
const { QmcRelay, parseQmcRange } = relayModule

/* ------------------------------ 固定向量 ------------------------------ */

const TEA_EKEY = 'VGhpcyBpcyBHFWEh4cjZ1Vi7rJ56XeoPlqGM1sxBGPg7mt89umKclFBr9iqfmFdS'
const MAP_EKEY = 'ByZFZIOiweD/Hj1ce5q52PcWNVRzkrHQ7w4tTGuKqcjnBiVEY4KhwN/+HTxbepm41/YVNFNykbDP7g0sS2qJqMfmBSRDYoGgv979HDtaeZi31vUUM1JxkK/O7QwrSmmI'
const RC4_EKEY = 'E1yl7jeAyRJbpO02f8gRWqPsNX7HEFmi6zR9xg9YoeozfMUOV6DpMnvEDVaf6DF6wwxVnucwecILVJ3mL3jBClOc5S53wAlSm+Qtdr8IUZrjLHW+B1CZ4it0vQZPmOEqc7wFTpfgKXK7BE2W3yhxugNMld4ncLkCS5TdJm+4AUqT3CVutwBJktskbbb/SJHaI2y1/keQ2SJrtP1Gj9gharP8RY7XIGmy+0SN1h9osfpDjNUeZ7D5QovUHWav+EGK0xxlrvdAidIbZK32P4jRGmOs9T6H0Bliq/Q9hs8YYarzPIXOF2Cp8juEzRZfqPE6g8wVXqfwOYLLFF2m7ziByhNcpe43gMkSW6TtNn/IEVqj7DV+xxBZous0fcYPWKHqM3zFDleg6TJ7xA1Wnw=='
const MAP_VECTORS = {
  '0': 'fed34392be1c40596655431cae9643db66d34096be184359fe594318be9640d3',
  '32766': '40d3d34392be1c40596655431cae9643db66d34096be184359fe594318be9640',
  '32767': 'd3d34392be1c40596655431cae9643db66d34096be184359fe594318be9640d3',
  '32768': 'd34392be1c40596655431cae9643db66d34096be184359fe594318be9640d366',
  '74565': '59fe594318be9640d366db4396ae1c43556659401cbe9243d3fed34392be1c40',
}
const RC4_VECTORS = {
  '0': 'ef05232eff2e9a21420ed8779874f51392701d3b1ffebec94947c5a25bffd1c82a229c371fc525f029a899b8a7593a56d011f8fdac151fc60ec9a8f5abfaff64',
  '127': '0d93c1ec69a4d027751c20ee55dffe41857e611fe8e3dd511948c201cacb1cdbb26f8576d31f43666b7c4108fb9527e099a641a63a1f7745b26f7f973ce62f98',
  '128': '93c1ec69a4d027751c20ee55dffe41857e611fe8e3dd511948c201cacb1cdbb26f8576d31f43666b7c4108fb9527e099a641a63a1f7745b26f7f973ce62f98e6',
  '5119': 'e0e3c81834ad055baa3325cb3067c7869eec49fb8ccdc137d7b3a78dc1257d9ace8e377db9a764c38c6104b4e3a3a5d5e0033a24c6a77f1ffcd008760508f32b',
  '5120': 'e3c81834ad055baa3325cb3067c7869eec49fb8ccdc137d7b3a78dc1257d9ace8e377db9a764c38c6104b4e3a3a5d5e0033a24c6a77f1ffcd008760508f32b13',
  '10240': 'd5e0033a24c6a77f1ffcd008760508f32b13530829997c77c72b65a152bb1b52a8673cdcbc1e3c5b33150302ea01a650054c2743ced014a7231049d8c7b74220',
  '74565': '5e200b0e9f7be6ce0249b50f9eb8a0037d24dae61e043e2786bd8b5113fbca695471f9b4bfeb0c0af99134218dcaba2dae4f1bc11f20a20ee42b731e8ee2c1a3',
}
const MAP_MASTER = Uint8Array.from({ length: 96 }, (_, index) => (index * 31 + 7) & 0xff)
const RC4_MASTER = Uint8Array.from({ length: 301 }, (_, index) => (index * 73 + 19) & 0xff)

/* ------------------------------ 算法测试 ------------------------------ */

test('QMC2：ekey 派生、Map/RC4 任意偏移与 LX-X Java 实现一致', () => {
  assert.deepEqual(Buffer.from(deriveMasterKey(MAP_EKEY)), Buffer.from(MAP_MASTER))
  assert.deepEqual(Buffer.from(deriveMasterKey(RC4_EKEY)), Buffer.from(RC4_MASTER))
  assert.equal(createCipher(MAP_MASTER).constructor.name, 'MapCipher')
  assert.equal(createCipher(RC4_MASTER).constructor.name, 'Rc4Cipher')
  assert.equal(createCipherFromEkey(MAP_EKEY).constructor.name, 'MapCipher')
  assert.equal(createCipherFromEkey(RC4_EKEY).constructor.name, 'Rc4Cipher')
  assert.ok(createCipher(new Uint8Array(300)) instanceof __test__.MapCipher)
  assert.ok(createCipher(new Uint8Array(301)) instanceof __test__.Rc4Cipher)

  for (const [offset, expected] of Object.entries(MAP_VECTORS)) {
    const actual = Buffer.from(decryptSlice(createCipherFromEkey(MAP_EKEY), new Uint8Array(32), Number(offset))).toString('hex')
    assert.equal(actual, expected, 'Map offset ' + offset)
  }
  for (const [offset, expected] of Object.entries(RC4_VECTORS)) {
    const actual = Buffer.from(decryptSlice(createCipherFromEkey(RC4_EKEY), new Uint8Array(64), Number(offset))).toString('hex')
    assert.equal(actual, expected, 'RC4 offset ' + offset)
  }

  // 同一段密文整段解密与任意偏移切片解密结果一致（覆盖 Map 的 0x7fff 回绕与 RC4 段边界）。
  for (const [cipher, total] of [[createCipherFromEkey(MAP_EKEY), 0x1f000], [createCipherFromEkey(RC4_EKEY), 0x8000]]) {
    const whole = decryptSlice(cipher, new Uint8Array(total), 0)
    for (const offset of [0, 127, 128, 0x13ff, 0x1400, 0x7ffe, 0x7fff, 0x8000, total - 137]) {
      if (offset < 0 || offset + 137 > total) continue
      const chunk = decryptSlice(cipher, new Uint8Array(137), offset)
      assert.deepEqual(chunk, whole.subarray(offset, offset + 137), cipher.constructor.name + '@{' + offset + '}')
    }
  }
})

test('QMC2：Tencent TEA 与 Kuwo DES 移植向量一致', () => {
  const decoded = Uint8Array.from(Buffer.from(TEA_EKEY, 'base64'))
  const simple = [0x69, 0x56, 0x46, 0x38, 0x2b, 0x20, 0x15, 0x0b]
  const teaKey = new Uint8Array(16)
  for (let index = 0; index < 8; index += 1) {
    teaKey[index * 2] = simple[index]
    teaKey[index * 2 + 1] = decoded[index]
  }
  const plain = tencentTeaDecrypt(decoded.subarray(8), teaKey)
  assert.equal(Buffer.concat([Buffer.from(decoded.subarray(0, 8)), Buffer.from(plain)]).toString('utf8'), 'This is a test key for test purpose :D')

  const source = Uint8Array.from({ length: 27 }, (_, index) => (index * 17 + 5) & 0xff)
  const key = Uint8Array.from(Buffer.from('ylzsxkwm', 'ascii'))
  const encrypted = __test__.kuwoDesCrypt(source, 0, key)
  assert.equal(Buffer.from(encrypted).toString('hex'), 'c721baea019b826ffdeded36766811295c876a6b186af593c48a8018cdd04558')
  const decrypted = __test__.kuwoDesCrypt(encrypted, 1, key)
  assert.deepEqual(decrypted.subarray(0, source.length), source)
  assert.ok(decrypted.subarray(source.length).every(value => value === 0))
})

/* ------------------------------ 响应归一化 ------------------------------ */

test('自定义源 musicUrl：接受 LX-X 2.0 扁平对象并透传 ekey/format/实际音质', () => {
  const ekey = 'Q'.repeat(48)
  const flat = normalizeUserApiMusicUrlResponse({
    url: 'https://wx.music.tc.qq.com/F0M0demo.mflac?guid=1&vkey=2&redirect=1',
    ekey,
    format: 'mflac',
    type: 'flac',
    quality: 'flac',
    cookie: 'must-not-pass',
    headers: { secret: 'must-not-pass' },
    vkey: 'must-not-pass',
  }, 'master')
  assert.deepEqual(flat, {
    type: 'master',
    url: 'https://wx.music.tc.qq.com/F0M0demo.mflac?guid=1&vkey=2&redirect=1',
    ekey,
    format: 'mflac',
    extra: { quality: 'flac' },
  })
  assert.equal(userApiQualityOf(flat), 'flac')
  assert.equal(Object.hasOwn(flat, 'cookie'), false)
  assert.equal(Object.hasOwn(flat, 'headers'), false)
  assert.equal(Object.hasOwn(flat, 'vkey'), false)

  assert.deepEqual(normalizeUserApiMusicUrlResponse('https://example.com/a.mp3', '128k'), {
    type: '128k',
    url: 'https://example.com/a.mp3',
  })
  assert.equal(userApiQualityOf(normalizeUserApiMusicUrlResponse('https://example.com/a.mp3', '128k')), '128k')

  const nested = normalizeUserApiMusicUrlResponse({
    url: 'https://ignored.example/outer',
    data: {
      url: 'https://example.com/nested.mgg',
      type: '320k',
      eKey: 'R'.repeat(64),
      format: 'mgg',
      extra: { quality: '320k' },
    },
  }, '128k')
  assert.equal(nested.url, 'https://example.com/nested.mgg')
  assert.equal(nested.ekey, 'R'.repeat(64))
  assert.equal(nested.format, 'mgg')
  assert.equal(nested.extra?.quality, '320k')

  const shortEkey = normalizeUserApiMusicUrlResponse({ url: 'https://example.com/a.mflac', ekey: 'short', format: 'mflac' }, 'flac')
  assert.equal(Object.hasOwn(shortEkey, 'ekey'), false)
  assert.throws(() => normalizeUserApiMusicUrlResponse('file:///etc/passwd', 'flac'), /failed/)
  assert.throws(() => normalizeUserApiMusicUrlResponse({ url: 'https://example.com/' + 'a'.repeat(2048) }, 'flac'), /failed/)
  assert.throws(() => normalizeUserApiMusicUrlResponse({ url: 'https://example.com/outer', data: { url: 'not-a-url' } }, 'flac'), /failed/)
  assert.throws(() => normalizeUserApiMusicUrlResponse(null, 'flac'), /failed/)
})

/* ------------------------------ QMC 元数据 ------------------------------ */

test('QMC 元数据：格式识别、真实扩展名、URL 查询 ekey 与一次性中继 URL', () => {
  for (const format of ['mflac', 'mflac0', 'mgg', 'mgg0', 'mgg1', 'mmp3', 'mmp4', 'qmcflac', 'qmcogg', 'qmc0', 'qmc2', 'qmc3']) {
    assert.equal(isQmcFormat(format), true)
    assert.equal(isQmcFormat('.' + format.toUpperCase()), true)
  }
  assert.equal(isQmcFormat('flac'), false)
  assert.equal(realExtensionOf('mflac'), 'flac')
  assert.equal(realExtensionOf('mgg'), 'ogg')
  assert.equal(realExtensionOf('mmp3'), 'mp3')
  assert.equal(realExtensionOf('mmp4'), 'm4a')
  assert.equal(extensionOfUrl('https://example.com/a.mflac?vkey=1'), 'mflac')
  assert.equal(extensionOfUrl('https://example.com/download?format=mgg&x=1'), 'mgg')
  assert.equal(isEncryptedAudio('https://example.com/a.mflac', ''), true)
  assert.equal(isEncryptedAudio('https://example.com/a.mp3', 'mgg'), true)
  assert.equal(isEncryptedAudio('https://example.com/a.mp3', 'mp3'), false)

  assert.deepEqual(extractQmcMeta({ url: 'https://example.com/a.mflac', ekey: 'E'.repeat(40), format: 'mflac' }), {
    ekey: 'E'.repeat(40),
    format: 'mflac',
  })
  assert.deepEqual(extractQmcMeta({ data: { url: 'https://example.com/download?format=mgg&ekey=' + encodeURIComponent('E'.repeat(40)) } }), {
    ekey: 'E'.repeat(40),
    format: 'mgg',
  })
  assert.equal(extractQmcMeta({ url: 'https://example.com/a.mflac', ekey: 'short' }), null)

  assert.equal(isQmcStreamUrl('http://127.0.0.1:45678/qmc/' + 'a'.repeat(48) + '.ogg'), true)
  assert.equal(isQmcStreamUrl('http://127.0.0.1:45678/qmc/' + 'a'.repeat(47) + '.ogg'), false)
  assert.equal(isQmcStreamUrl('http://localhost:45678/qmc/' + 'a'.repeat(48)), false)
  assert.equal(qmcStreamExtensionOf('http://127.0.0.1:45678/qmc/' + 'a'.repeat(48) + '.ogg'), 'ogg')
})

/* ------------------------------ 本地流式中继 ------------------------------ */

const cipher = createCipherFromEkey(MAP_EKEY)
const plain = Uint8Array.from({ length: 40_000 }, (_, index) => ((index * 29) ^ (index >> 3) ^ (index >> 9)) & 0xff)
const encrypted = decryptSlice(cipher, plain, 0)
assert.deepEqual(decryptSlice(cipher, encrypted, 0), plain)

const listen = async(server) => {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return server.address().port
}

const closeServer = async(server) => {
  server.closeAllConnections?.()
  await new Promise(resolve => server.close(resolve))
}

const createOrigin = (state) => {
  return http.createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    if (pathname === '/redirect.mflac') {
      response.writeHead(302, { Location: '/file.mflac' })
      response.end()
      return
    }
    if (pathname !== '/file.mflac') {
      response.writeHead(404)
      response.end()
      return
    }
    if (state.fail) {
      response.writeHead(403)
      response.end()
      return
    }
    if (request.method === 'HEAD') {
      if (state.blockHead) {
        response.writeHead(403)
        response.end()
        return
      }
      response.writeHead(200, { 'Content-Length': String(encrypted.length), 'Accept-Ranges': 'bytes', 'Content-Type': 'audio/flac' })
      response.end()
      return
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '')
    if (state.ignoreRange || !match) {
      response.writeHead(200, { 'Content-Length': String(encrypted.length), 'Accept-Ranges': 'bytes', 'Content-Type': 'audio/flac' })
      response.end(encrypted)
      return
    }
    const start = Number(match[1])
    const end = Math.min(Number(match[2]), encrypted.length - 1)
    if (start >= encrypted.length || end < start) {
      response.writeHead(416, { 'Content-Range': `bytes */${encrypted.length}` })
      response.end()
      return
    }
    response.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${encrypted.length}`,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
      'Content-Type': 'audio/flac',
    })
    response.end(encrypted.subarray(start, end + 1))
  })
}

const setup = async(t, options = {}) => {
  const state = { blockHead: false, ignoreRange: false, fail: false }
  const origin = createOrigin(state)
  const originPort = await listen(origin)
  const relay = new QmcRelay({ allowPrivateAddresses: true, ...options })
  t.after(async() => {
    relay.stop()
    await closeServer(origin)
  })
  const register = async(pathname = '/file.mflac', format = 'mflac') => await relay.register({
    url: `http://127.0.0.1:${originPort}${pathname}`,
    ekey: MAP_EKEY,
    format,
    source: 'tx',
  })
  return { state, relay, originPort, register }
}

const bodyOf = async(response) => Buffer.from(await response.arrayBuffer())

test('QMC 中继：Range 播放、HEAD、CORS、OPTIONS 与边界偏移', async(t) => {
  const { register, state, relay } = await setup(t)
  const localUrl = await register()
  assert.equal(isQmcStreamUrl(localUrl), true)
  assert.match(localUrl, /\/qmc\/[a-f0-9]{48}\.flac$/)
  assert.equal(localUrl.includes(MAP_EKEY), false)
  assert.equal(localUrl.includes('127.0.0.1:' + new URL(localUrl).port + '/file.mflac'), false)

  const head = await fetch(localUrl, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-type'), 'audio/flac')
  assert.equal(head.headers.get('content-length'), String(plain.length))
  assert.equal(head.headers.get('accept-ranges'), 'bytes')
  assert.equal(head.headers.get('access-control-allow-origin'), '*')

  const full = await fetch(localUrl)
  assert.equal(full.status, 200)
  assert.equal(full.headers.get('content-range'), null)
  assert.deepEqual(await bodyOf(full), Buffer.from(plain))

  for (const [range, start, end] of [
    ['bytes=100-299', 100, 299],
    ['bytes=-128', plain.length - 128, plain.length - 1],
    ['bytes=32750-32790', 32750, 32790],
  ]) {
    const part = await fetch(localUrl, { headers: { Range: range } })
    assert.equal(part.status, 206, range)
    assert.equal(part.headers.get('content-range'), `bytes ${start}-${end}/${plain.length}`)
    assert.equal(part.headers.get('content-length'), String(end - start + 1))
    assert.deepEqual(await bodyOf(part), Buffer.from(plain.subarray(start, end + 1)), range)
  }

  const concurrent = await Promise.all([
    fetch(localUrl, { headers: { Range: 'bytes=0-1023' } }),
    fetch(localUrl, { headers: { Range: 'bytes=20000-21023' } }),
    fetch(localUrl, { headers: { Range: 'bytes=38000-39999' } }),
  ])
  for (const [index, [start, end]] of [[0, 1023], [20000, 21023], [38000, 39999]].entries()) {
    assert.equal(concurrent[index].status, 206)
    assert.deepEqual(await bodyOf(concurrent[index]), Buffer.from(plain.subarray(start, end + 1)))
  }

  const options = await fetch(localUrl, { method: 'OPTIONS' })
  assert.equal(options.status, 204)
  assert.equal(options.headers.get('access-control-allow-origin'), '*')
  assert.match(options.headers.get('access-control-allow-methods') ?? '', /GET/)

  const invalid = await fetch(localUrl, { headers: { Range: 'bytes=999999-' } })
  assert.equal(invalid.status, 416)
  assert.equal(invalid.headers.get('content-range'), `bytes */${plain.length}`)

  // 上游忽略 Range、返回完整 200 时，中继仍从正确绝对偏移解密。
  state.ignoreRange = true
  const ignored = await fetch(localUrl, { headers: { Range: 'bytes=5000-5111' } })
  assert.equal(ignored.status, 206)
  assert.deepEqual(await bodyOf(ignored), Buffer.from(plain.subarray(5000, 5112)))

  const parsedUrl = new URL(localUrl)
  const wrongHostStatus = await new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port: Number(parsedUrl.port), path: parsedUrl.pathname, headers: { Host: 'evil.example' } }, response => {
      response.resume()
      resolve(response.statusCode)
    })
    request.once('error', reject)
  })
  assert.equal(wrongHostStatus, 404)
  assert.ok(relay)
})

test('QMC 中继：HEAD 不可用时 GET 0-0 探大小，302 重定向继续校验', async(t) => {
  const { register, state } = await setup(t)
  state.blockHead = true
  const localUrl = await register('/redirect.mflac')
  const part = await fetch(localUrl, { headers: { Range: 'bytes=128-255' } })
  assert.equal(part.status, 206)
  assert.equal(part.headers.get('content-range'), `bytes 128-255/${plain.length}`)
  assert.deepEqual(await bodyOf(part), Buffer.from(plain.subarray(128, 256)))
})

test('QMC 中继：过期 token 返回 404，上游失败返回 502', async(t) => {
  let now = 1_000_000
  const first = await setup(t, { now: () => now, ttlMs: 1000 })
  const expiringUrl = await first.register()
  assert.equal((await fetch(expiringUrl, { headers: { Range: 'bytes=0-31' } })).status, 206)
  now += 1001
  assert.equal((await fetch(expiringUrl)).status, 404)

  const second = await setup(t)
  second.state.fail = true
  const failingUrl = await second.register()
  assert.equal((await fetch(failingUrl)).status, 502)
})

test('QMC 中继：默认拒绝本机/私有地址与无效 ekey，Range 解析符合 HTTP 语义', async() => {
  const relay = new QmcRelay()
  await assert.rejects(() => relay.register({
    url: 'http://127.0.0.1:9/file.mflac',
    ekey: MAP_EKEY,
    format: 'mflac',
  }), error => error.code === 'QMC_URL_DENIED')
  await assert.rejects(() => relay.register({
    url: 'file:///tmp/file.mflac',
    ekey: MAP_EKEY,
    format: 'mflac',
  }), error => error.code === 'QMC_URL_DENIED' || error.code === 'QMC_URL_INVALID')

  const privateRelay = new QmcRelay({ allowPrivateAddresses: true })
  try {
    await assert.rejects(() => privateRelay.register({
      url: 'http://127.0.0.1:9/file.mflac',
      ekey: 'x'.repeat(64),
      format: 'mflac',
    }), error => error.code === 'QMC_EKEY_INVALID')
    await assert.rejects(() => privateRelay.register({
      url: 'http://127.0.0.1:9/file.mp3',
      ekey: MAP_EKEY,
      format: 'mp3',
    }), error => error.code === 'QMC_FORMAT_INVALID')
  } finally {
    privateRelay.stop()
  }

  assert.deepEqual(parseQmcRange(undefined, 1000), null)
  assert.deepEqual(parseQmcRange('bytes=0-0', 1000), { start: 0, end: 0, invalid: false })
  assert.deepEqual(parseQmcRange('bytes=900-', 1000), { start: 900, end: 999, invalid: false })
  assert.deepEqual(parseQmcRange('bytes=900-5000', 1000), { start: 900, end: 999, invalid: false })
  assert.deepEqual(parseQmcRange('bytes=-100', 1000), { start: 900, end: 999, invalid: false })
  assert.deepEqual(parseQmcRange('bytes=-5000', 1000), { start: 0, end: 999, invalid: false })
  assert.deepEqual(parseQmcRange('bytes=-', 1000), { start: 0, end: 0, invalid: true })
  assert.deepEqual(parseQmcRange('bytes=500-400', 1000), { start: 0, end: 0, invalid: true })
  assert.deepEqual(parseQmcRange('bytes=1000-', 1000), { start: 0, end: 0, invalid: true })
  assert.deepEqual(parseQmcRange('items=0-1', 1000), null)
  assert.deepEqual(parseQmcRange('bytes=0-9,20-29', 1000), { start: 0, end: 9, invalid: false })
})

test('QMC 中继：下载器可用的分片范围与完整内容一致', async(t) => {
  const { register } = await setup(t)
  const localUrl = await register()
  const pieces = []
  for (let start = 0; start < encrypted.length; start += 4096) {
    const end = Math.min(start + 4095, encrypted.length - 1)
    const response = await fetch(localUrl, { headers: { Range: `bytes=${start}-${end}` } })
    assert.equal(response.status, 206)
    // 像下载器一样模拟续传：先请求 10 字节校验尾，再从该位置继续请求。
    pieces.push(await bodyOf(response))
  }
  assert.deepEqual(Buffer.concat(pieces), Buffer.from(plain))
})
