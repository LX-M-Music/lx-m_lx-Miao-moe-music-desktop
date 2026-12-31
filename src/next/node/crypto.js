// LX-M Next 的 crypto 实现。
//
// 浏览器里没有 Node 的 crypto，但 WebView2 有两样够用的东西：
//   - WebCrypto（crypto.subtle / crypto.getRandomValues）：随机数
//   - crypto-js（项目已有依赖）：同步的哈希与分组密码
//
// 覆盖渲染层实际用到的能力：
//   createHash / createHmac / createCipheriv / createDecipheriv / publicEncrypt
//   randomBytes / randomInt / randomUUID / getRandomValues
//
// 注意：这些接口在 Node 里是同步的，所以哈希与加密都走 crypto-js（同步），
// 而不是 WebCrypto 的 subtle（异步）。

const CryptoJS = require('crypto-js')

const encoder = new TextEncoder()

const toBytes = (data, encoding) => {
  if (data == null) return new Uint8Array()
  if (typeof data === 'string') {
    if (encoding && encoding !== 'utf8' && encoding !== 'utf-8') {
      return new Uint8Array(Buffer.from(data, encoding))
    }
    return encoder.encode(data)
  }
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return new Uint8Array(data)
}

/** Buffer → crypto-js 的 WordArray（crypto-js 的字内字节序是大端） */
const wordArrayFromBuffer = (buffer) => {
  const bytes = toBytes(buffer)
  const words = []
  for (let index = 0; index < bytes.length; index += 4) {
    words.push(((bytes[index] << 24) | (bytes[index + 1] << 16) | (bytes[index + 2] << 8) | bytes[index + 3]) >>> 0)
  }
  return CryptoJS.lib.WordArray.create(words, bytes.length)
}

/** crypto-js 的 WordArray → Buffer */
const bufferFromWordArray = (wordArray) => {
  const { words, sigBytes } = wordArray
  const buffer = Buffer.alloc(sigBytes)
  for (let index = 0; index < sigBytes; index++) {
    buffer[index] = (words[index >>> 2] >>> (24 - (index % 4) * 8)) & 0xff
  }
  return buffer
}

// ============================== 哈希 ==============================

// crypto-js 顶层导出的是「一次性」的便捷函数（CryptoJS.MD5(data)），
// 能链式 update/digest 的类在 CryptoJS.algo 下面。
const HASHERS = {
  md5: () => CryptoJS.algo.MD5,
  sha1: () => CryptoJS.algo.SHA1,
  sha224: () => CryptoJS.algo.SHA224,
  sha256: () => CryptoJS.algo.SHA256,
  sha384: () => CryptoJS.algo.SHA384,
  sha512: () => CryptoJS.algo.SHA512,
  ripemd160: () => CryptoJS.algo.RIPEMD160,
}

const HMACS = {
  md5: () => CryptoJS.algo.HmacMD5,
  sha1: () => CryptoJS.algo.HmacSHA1,
  sha224: () => CryptoJS.algo.HmacSHA224,
  sha256: () => CryptoJS.algo.HmacSHA256,
  sha384: () => CryptoJS.algo.HmacSHA384,
  sha512: () => CryptoJS.algo.HmacSHA512,
}

/** Node 的算法名归一化：'sha256' / 'SHA-256' / 'sha-256' 都算同一个 */
const normalizeAlgorithm = (algorithm) => String(algorithm).toLowerCase().replace(/-/g, '')

const createHash = (algorithm) => {
  const name = normalizeAlgorithm(algorithm)
  const factory = HASHERS[name]
  if (!factory) throw new Error(`[LX-M Next] 不支持的哈希算法：${algorithm}`)
  const hasher = factory().create()
  return {
    update(data, encoding) {
      hasher.update(wordArrayFromBuffer(toBytes(data, encoding)))
      return this
    },
    digest(encoding) {
      const wordArray = hasher.finalize()
      if (!encoding) return bufferFromWordArray(wordArray)
      if (encoding === 'hex') return wordArray.toString(CryptoJS.enc.Hex)
      if (encoding === 'base64') return wordArray.toString(CryptoJS.enc.Base64)
      if (encoding === 'latin1' || encoding === 'binary') return wordArray.toString(CryptoJS.enc.Latin1)
      return wordArray.toString(CryptoJS.enc.Utf8)
    },
  }
}

const createHmac = (algorithm, key) => {
  const name = normalizeAlgorithm(algorithm)
  const factory = HMACS[name]
  if (!factory) throw new Error(`[LX-M Next] 不支持的 HMAC 算法：${algorithm}`)
  const hmac = factory(wordArrayFromBuffer(toBytes(key)))
  return {
    update(data, encoding) {
      hmac.update(wordArrayFromBuffer(toBytes(data, encoding)))
      return this
    },
    digest(encoding) {
      const wordArray = hmac.finalize()
      if (!encoding) return bufferFromWordArray(wordArray)
      if (encoding === 'hex') return wordArray.toString(CryptoJS.enc.Hex)
      if (encoding === 'base64') return wordArray.toString(CryptoJS.enc.Base64)
      return wordArray.toString(CryptoJS.enc.Utf8)
    },
  }
}

// ============================== 分组密码 ==============================

const CIPHER_MODES = {
  cbc: () => CryptoJS.mode.CBC,
  ecb: () => CryptoJS.mode.ECB,
  cfb: () => CryptoJS.mode.CFB,
  ofb: () => CryptoJS.mode.OFB,
  ctr: () => CryptoJS.mode.CTR,
}

/** 解析 'aes-128-cbc' 这类算法名 */
const parseAlgorithm = (algorithm) => {
  const parts = String(algorithm).toLowerCase().split('-')
  const name = parts[0]
  if (name !== 'aes') throw new Error(`[LX-M Next] 不支持的加密算法：${algorithm}`)
  const keySize = Number(parts[1])
  if (![128, 192, 256].includes(keySize)) throw new Error(`[LX-M Next] 不支持的密钥长度：${algorithm}`)
  const modeName = parts[2] || 'cbc'
  const mode = CIPHER_MODES[modeName]
  if (!mode) throw new Error(`[LX-M Next] 不支持的加密模式：${algorithm}`)
  return { name, keySize, modeName, mode }
}

/**
 * createCipheriv / createDecipheriv。
 *
 * crypto-js 的分组密码是一次性接口（没有可链式 update 的流式版本），
 * 而 Node 的用法是 `Buffer.concat([cipher.update(data), cipher.final()])`。
 * 这里先把 update 的数据攒起来，到 final() 时一次性算，结果与 Node 一致。
 */
const createCipheriv = (algorithm, key, iv) => {
  const { mode } = parseAlgorithm(algorithm)
  const chunks = []
  const keyWordArray = wordArrayFromBuffer(toBytes(key))
  const ivWordArray = iv && toBytes(iv).length ? wordArrayFromBuffer(toBytes(iv)) : undefined

  return {
    update(data, encoding) {
      chunks.push(toBytes(data, encoding))
      return Buffer.alloc(0)
    },
    final() {
      const message = wordArrayFromBuffer(concatBytes(chunks))
      const encrypted = CryptoJS.AES.encrypt(message, keyWordArray, {
        iv: ivWordArray,
        mode: mode(),
        padding: CryptoJS.pad.Pkcs7,
      })
      return bufferFromWordArray(encrypted.ciphertext)
    },
    setAutoPadding() {},
    getIV() {
      return iv
    },
  }
}

const createDecipheriv = (algorithm, key, iv) => {
  const { mode } = parseAlgorithm(algorithm)
  const chunks = []
  const keyWordArray = wordArrayFromBuffer(toBytes(key))
  const ivWordArray = iv && toBytes(iv).length ? wordArrayFromBuffer(toBytes(iv)) : undefined

  return {
    update(data, encoding) {
      chunks.push(toBytes(data, encoding))
      return Buffer.alloc(0)
    },
    final() {
      const message = wordArrayFromBuffer(concatBytes(chunks))
      // crypto-js 的解密接口要的是带 ciphertext 字段的对象
      const decrypted = CryptoJS.AES.decrypt({ ciphertext: message }, keyWordArray, {
        iv: ivWordArray,
        mode: mode(),
        padding: CryptoJS.pad.Pkcs7,
      })
      if (!decrypted) throw new Error('bad decrypt')
      return bufferFromWordArray(decrypted)
    },
    setAutoPadding() {},
    getIV() {
      return iv
    },
  }
}

/** 把多个字节块拼起来 */
const concatBytes = (chunks) => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.length
  }
  return output
}

// ============================== RSA ==============================

/** 读取一个 DER 的 TLV（标签 / 长度 / 内容区间） */
const readTlv = (buffer, offset) => {
  const tag = buffer[offset]
  let length = buffer[offset + 1]
  let cursor = offset + 2
  if (length & 0x80) {
    const count = length & 0x7f
    length = 0
    for (let index = 0; index < count; index++) {
      length = (length << 8) | buffer[cursor + index]
    }
    cursor += count
  }
  return { tag, length, contentStart: cursor, contentEnd: cursor + length }
}

const bytesToBigInt = (bytes) => {
  let value = 0n
  for (const byte of bytes) value = (value << 8n) | BigInt(byte)
  return value
}

const bigIntToBytes = (value, size) => {
  const bytes = Buffer.alloc(size)
  let rest = value
  for (let index = size - 1; index >= 0; index--) {
    bytes[index] = Number(rest & 0xffn)
    rest >>= 8n
  }
  return bytes
}

const modPow = (base, exponent, modulus) => {
  let result = 1n
  let factor = base % modulus
  let power = exponent
  while (power > 0n) {
    if (power & 1n) result = (result * factor) % modulus
    factor = (factor * factor) % modulus
    power >>= 1n
  }
  return result
}

/** 从 PEM（SPKI）里取出 RSA 公钥的模数与指数 */
const parsePublicKey = (key) => {
  const pem = typeof key === 'string' ? key : String(key)
  const base64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
  const der = Buffer.from(base64, 'base64')

  const outer = readTlv(der, 0)
  if (outer.tag !== 0x30) throw new Error('公钥格式不对：不是 SPKI')
  const algorithm = readTlv(der, outer.contentStart)
  const bitString = readTlv(der, algorithm.contentEnd)
  if (bitString.tag !== 0x03) throw new Error('公钥格式不对：缺少 BIT STRING')

  // BIT STRING 的第一个字节是「未使用的位数」，之后才是 RSAPublicKey 的 DER
  const keyDer = der.subarray(bitString.contentStart + 1)
  const sequence = readTlv(keyDer, 0)
  const modulus = readTlv(keyDer, sequence.contentStart)
  const exponent = readTlv(keyDer, modulus.contentEnd)

  // DER 的 INTEGER 会带一个前导 0x00 表示正数，去掉它才是模数本身的字节数
  let modulusBytes = keyDer.subarray(modulus.contentStart, modulus.contentEnd)
  while (modulusBytes.length > 1 && modulusBytes[0] === 0) modulusBytes = modulusBytes.subarray(1)

  return {
    n: bytesToBigInt(modulusBytes),
    e: bytesToBigInt(keyDer.subarray(exponent.contentStart, exponent.contentEnd)),
    size: modulusBytes.length,
  }
}

/**
 * publicEncrypt：只实现 RSA_NO_PADDING（渲染层的用法就是它）。
 * Node 的实现走 OpenSSL，这里用 BigInt 做模幂，效果一致。
 */
const publicEncrypt = (options, buffer) => {
  const padding = options?.padding ?? constants.RSA_PKCS1_PADDING
  if (padding !== constants.RSA_NO_PADDING) {
    throw new Error('[LX-M Next] publicEncrypt 目前只支持 RSA_NO_PADDING')
  }
  const { n, e, size } = parsePublicKey(options.key)
  const message = bytesToBigInt(toBytes(buffer))
  if (message >= n) throw new Error('data too large for modulus')
  return bigIntToBytes(modPow(message, e, n), size)
}

const privateDecrypt = () => {
  throw new Error('[LX-M Next] 渲染层不支持 privateDecrypt')
}

// ============================== 随机数 ==============================

const MAX_RANDOM_CHUNK = 65536

const randomBytes = (size) => {
  const length = Number(size)
  if (!Number.isInteger(length) || length < 0) throw new TypeError('size 必须是非负整数')
  const bytes = Buffer.alloc(length)
  for (let offset = 0; offset < length; offset += MAX_RANDOM_CHUNK) {
    const chunk = bytes.subarray(offset, Math.min(offset + MAX_RANDOM_CHUNK, length))
    globalThis.crypto.getRandomValues(chunk)
  }
  return bytes
}

const randomInt = (min, max) => {
  let low = min
  let high = max
  if (max === undefined) {
    low = 0
    high = min
  }
  if (!Number.isInteger(low) || !Number.isInteger(high) || high <= low) {
    throw new RangeError('randomInt 的参数范围不合法')
  }
  const range = high - low
  // 拒绝采样，避免取模偏置
  const limit = Math.floor(0x100000000 / range) * range
  let value
  do {
    value = globalThis.crypto.getRandomValues(new Uint32Array(1))[0]
  } while (value >= limit)
  return low + (value % range)
}

const randomUUID = () => {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  const bytes = randomBytes(16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const getRandomValues = (array) => globalThis.crypto.getRandomValues(array)

// ============================== 导出 ==============================

const constants = {
  RSA_NO_PADDING: 3,
  RSA_PKCS1_PADDING: 1,
  RSA_PKCS1_OAEP_PADDING: 4,
  RSA_PSS_PADDING: 6,
  AES_CBC: 'aes-128-cbc',
  AES_ECB: 'aes-128-ecb',
}

module.exports = {
  createHash,
  createHmac,
  createCipheriv,
  createDecipheriv,
  publicEncrypt,
  privateDecrypt,
  randomBytes,
  randomInt,
  randomUUID,
  getRandomValues,
  randomFillSync: (array) => { globalThis.crypto.getRandomValues(array); return array },
  constants,
  webcrypto: globalThis.crypto,
}
