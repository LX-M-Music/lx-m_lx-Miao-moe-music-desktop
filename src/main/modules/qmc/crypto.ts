/**
 * QMC2 流式解密实现。
 *
 * 对照 LX-X 26.11.28 的原生实现移植：
 *   android/app/src/main/java/com/lxwalnut/music/mobile/qmc/QmcCrypto.java
 *   android/app/src/main/java/com/lxwalnut/music/mobile/qmc/TencentTea.java
 *   android/app/src/main/java/com/lxwalnut/music/mobile/qmc/KuwoDes.java
 *
 * 解密器只依赖绝对偏移，不要求在本地完整下载密文，因此可随 HTTP Range
 * 请求按任意偏移流式解密。
 */

const EKEY_V2_PREFIX = Buffer.from('QQMusic EncV2,Key:', 'ascii')
const EKEY_V2_PREFIX_B64 = 'UVFNdXNpcyBFbmNWMixLZXk6'
const EKEY_V2_KEY1 = Uint8Array.from([
  0x33, 0x38, 0x36, 0x5a, 0x4a, 0x59, 0x21, 0x40,
  0x23, 0x2a, 0x24, 0x25, 0x5e, 0x26, 0x29, 0x28,
])
const EKEY_V2_KEY2 = Uint8Array.from([
  0x2a, 0x2a, 0x23, 0x21, 0x28, 0x23, 0x24, 0x25,
  0x26, 0x5e, 0x61, 0x31, 0x63, 0x5a, 0x2c, 0x54,
])

const ascii = (text: string) => Uint8Array.from(Buffer.from(text, 'ascii'))
const KUWO_DES_KEY = ascii('ylzsxkwm')
const KUWO_RAW_KEY_LENGTHS = [704, 364]
const MAX_MASTER_KEY_LENGTH = 4096
const MAP_KEY_LIMIT = 300

export interface QmcStreamCipher {
  decrypt: (data: Uint8Array, offset: number, length: number, absoluteOffset: number) => void
}

const startsWith = (data: Uint8Array, prefix: Uint8Array): boolean => {
  if (data.length < prefix.length) return false
  for (let index = 0; index < prefix.length; index += 1) {
    if (data[index] !== prefix[index]) return false
  }
  return true
}

const base64Decode = (text: string): Uint8Array | null => {
  const clean = text.trim().replace(/[\r\n\t ]/g, '')
  if (!clean) return null
  const end = clean.indexOf('=')
  const body = end >= 0 ? clean.substring(0, end) : clean
  if (!body || !/^[A-Za-z0-9+/]+$/.test(body)) return null
  const decoded = Buffer.from(body, 'base64')
  return decoded.length ? new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.length) : null
}

/* ------------------------------ TencentTea ------------------------------ */

const DELTA = 0x9e3779b9
const ROUNDS = 16
const SALT_LEN = 2
const ZERO_LEN = 7

const readIntBE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) | 0

const writeIntBE = (bytes: Uint8Array, offset: number, value: number): void => {
  bytes[offset] = (value >>> 24) & 0xff
  bytes[offset + 1] = (value >>> 16) & 0xff
  bytes[offset + 2] = (value >>> 8) & 0xff
  bytes[offset + 3] = value & 0xff
}

const decryptTeaBlock = (dst: Uint8Array, dstOffset: number, src: Uint8Array, srcOffset: number, key: Uint8Array): void => {
  let v0 = readIntBE(src, srcOffset)
  let v1 = readIntBE(src, srcOffset + 4)
  const k0 = readIntBE(key, 0)
  const k1 = readIntBE(key, 4)
  const k2 = readIntBE(key, 8)
  const k3 = readIntBE(key, 12)
  let sum = Math.imul(DELTA, ROUNDS)
  for (let round = 0; round < ROUNDS; round += 1) {
    v1 = (v1 - ((((v0 << 4) + k2) ^ (v0 + sum) ^ ((v0 >>> 5) + k3)) | 0)) | 0
    v0 = (v0 - ((((v1 << 4) + k0) ^ (v1 + sum) ^ ((v1 >>> 5) + k1)) | 0)) | 0
    sum = (sum - DELTA) | 0
  }
  writeIntBE(dst, dstOffset, v0)
  writeIntBE(dst, dstOffset + 4, v1)
}

export const tencentTeaDecrypt = (input: Uint8Array, key: Uint8Array): Uint8Array => {
  if (key.length !== 16) throw new Error('TEA 密钥长度必须为 16')
  if (input.length % 8 !== 0) throw new Error('TEA 密文长度不是 8 的倍数')
  if (input.length < 16) throw new Error('TEA 密文过短')

  const dest = new Uint8Array(8)
  decryptTeaBlock(dest, 0, input, 0, key)
  const padLength = dest[0] & 0x07
  const outLength = input.length - 1 - padLength - SALT_LEN - ZERO_LEN
  if (outLength < 0) throw new Error('TEA 解密长度异常')

  const output = new Uint8Array(outLength)
  let previousIv = new Uint8Array(8)
  let currentIv = input.slice(0, 8)
  let inPosition = 8
  let destIndex = 1 + padLength

  const cryptBlock = (): void => {
    previousIv = currentIv
    currentIv = input.slice(inPosition, inPosition + 8)
    for (let index = 0; index < 8; index += 1) dest[index] ^= input[inPosition + index]
    decryptTeaBlock(dest, 0, dest, 0, key)
    inPosition += 8
    destIndex = 0
  }

  for (let index = 1; index <= SALT_LEN;) {
    if (destIndex < 8) {
      destIndex += 1
      index += 1
    } else {
      cryptBlock()
    }
  }

  let outPosition = 0
  while (outPosition < outLength) {
    if (destIndex < 8) {
      output[outPosition] = dest[destIndex] ^ previousIv[destIndex]
      destIndex += 1
      outPosition += 1
    } else {
      cryptBlock()
    }
  }

  for (let index = 1; index <= ZERO_LEN; index += 1) {
    if (destIndex >= 8) break
    if (dest[destIndex] !== previousIv[destIndex]) throw new Error('TEA 尾部校验失败')
    destIndex += 1
  }
  return output
}

/* ------------------------------ ekey 派生 ------------------------------ */

const makeSimpleKey = (salt: number, length: number): Uint8Array => {
  const key = new Uint8Array(length)
  for (let index = 0; index < length; index += 1) {
    key[index] = Math.trunc(Math.abs(Math.tan(salt + index * 0.1)) * 100.0) & 0xff
  }
  return key
}

const deriveQqMasterKeyFromDecoded = (decoded: Uint8Array | null): Uint8Array | null => {
  if (!decoded || decoded.length < 16) return null
  try {
    const simpleKey = makeSimpleKey(106, 8)
    const teaKey = new Uint8Array(16)
    for (let index = 0; index < 8; index += 1) {
      teaKey[index * 2] = simpleKey[index]
      teaKey[index * 2 + 1] = decoded[index]
    }
    const plain = tencentTeaDecrypt(decoded.subarray(8), teaKey)
    const master = new Uint8Array(8 + plain.length)
    master.set(decoded.subarray(0, 8), 0)
    master.set(plain, 8)
    return master
  } catch {
    return null
  }
}

const decryptV2AndV1 = (payload: Uint8Array): Uint8Array | null => {
  try {
    const first = tencentTeaDecrypt(payload, EKEY_V2_KEY1)
    const second = tencentTeaDecrypt(first, EKEY_V2_KEY2)
    let end = 0
    while (end < second.length && second[end] !== 0) end += 1
    if (end === 0) return null
    const trimmed = second.slice(0, end)
    const decoded = base64Decode(Buffer.from(trimmed).toString('ascii'))
    return deriveQqMasterKeyFromDecoded(decoded ?? trimmed)
  } catch {
    return null
  }
}

const deriveQqMasterKey = (ekey: string): Uint8Array | null => {
  if (ekey.startsWith(EKEY_V2_PREFIX_B64)) {
    const payload = base64Decode(ekey.substring(EKEY_V2_PREFIX_B64.length))
    if (payload) {
      const master = decryptV2AndV1(payload)
      if (master) return master
    }
  }
  const decoded = base64Decode(ekey)
  if (!decoded) return null
  if (startsWith(decoded, EKEY_V2_PREFIX)) {
    const master = decryptV2AndV1(decoded.subarray(EKEY_V2_PREFIX.length))
    if (master) return master
  }
  return deriveQqMasterKeyFromDecoded(decoded)
}

const isPlausibleMasterKey = (key: Uint8Array | null): key is Uint8Array =>
  key != null && key.length >= 64 && key.length <= MAX_MASTER_KEY_LENGTH

/* ------------------------------ KuwoDes ------------------------------ */

const KUWO_E = [
  31, 0, 1, 2, 3, 4, -1, -1, 3, 4, 5, 6, 7, 8, -1, -1,
  7, 8, 9, 10, 11, 12, -1, -1, 11, 12, 13, 14, 15, 16, -1, -1,
  15, 16, 17, 18, 19, 20, -1, -1, 19, 20, 21, 22, 23, 24, -1, -1,
  23, 24, 25, 26, 27, 28, -1, -1, 27, 28, 29, 30, 31, 30, -1, -1,
]
const KUWO_IP = [
  57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3,
  61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
  56, 48, 40, 32, 24, 16, 8, 0, 58, 50, 42, 34, 26, 18, 10, 2,
  60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6,
]
const KUWO_IP1 = [
  39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30,
  37, 5, 45, 13, 53, 21, 61, 29, 36, 4, 44, 12, 52, 20, 60, 28,
  35, 3, 43, 11, 51, 19, 59, 27, 34, 2, 42, 10, 50, 18, 58, 26,
  33, 1, 41, 9, 49, 17, 57, 25, 32, 0, 40, 8, 48, 16, 56, 24,
]
const KUWO_LS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1]
const KUWO_LS_MASK = [0n, 0x100001n, 0x300003n]
const KUWO_P = [
  15, 6, 19, 20, 28, 11, 27, 16, 0, 14, 22, 25, 4, 17, 30, 9,
  1, 7, 23, 13, 31, 26, 2, 8, 18, 12, 29, 5, 21, 10, 3, 24,
]
const KUWO_PC1 = [
  56, 48, 40, 32, 24, 16, 8, 0, 57, 49, 41, 33, 25, 17, 9, 1,
  58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 62, 54, 46, 38,
  30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 60, 52, 44, 36,
  28, 20, 12, 4, 27, 19, 11, 3,
]
const KUWO_PC2 = [
  13, 16, 10, 23, 0, 4, -1, -1, 2, 27, 14, 5, 20, 9, -1, -1,
  22, 18, 11, 3, 25, 7, -1, -1, 15, 6, 26, 19, 12, 1, -1, -1,
  40, 51, 30, 36, 46, 54, -1, -1, 29, 39, 50, 44, 32, 47, -1, -1,
  43, 48, 38, 55, 33, 52, -1, -1, 45, 41, 49, 35, 28, 31, -1, -1,
]
const KUWO_NS_BOX = [
  [14, 4, 3, 15, 2, 13, 5, 3, 13, 14, 6, 9, 11, 2, 0, 5, 4, 1, 10, 12, 15, 6, 9, 10, 1, 8, 12, 7, 8, 11, 7, 0, 0, 15, 10, 5, 14, 4, 9, 10, 7, 8, 12, 3, 13, 1, 3, 6, 15, 12, 6, 11, 2, 9, 5, 0, 4, 2, 11, 14, 1, 7, 8, 13],
  [15, 0, 9, 5, 6, 10, 12, 9, 8, 7, 2, 12, 3, 13, 5, 2, 1, 14, 7, 8, 11, 4, 0, 3, 14, 11, 13, 6, 4, 1, 10, 15, 3, 13, 12, 11, 15, 3, 6, 0, 4, 10, 1, 7, 8, 4, 11, 14, 13, 8, 0, 6, 2, 15, 9, 5, 7, 1, 10, 12, 14, 2, 5, 9],
  [10, 13, 1, 11, 6, 8, 11, 5, 9, 4, 12, 2, 15, 3, 2, 14, 0, 6, 13, 1, 3, 15, 4, 10, 14, 9, 7, 12, 5, 0, 8, 7, 13, 1, 2, 4, 3, 6, 12, 11, 0, 13, 5, 14, 6, 8, 15, 2, 7, 10, 8, 15, 4, 9, 11, 5, 9, 0, 14, 3, 10, 7, 1, 12],
  [7, 10, 1, 15, 0, 12, 11, 5, 14, 9, 8, 3, 9, 7, 4, 8, 13, 6, 2, 1, 6, 11, 12, 2, 3, 0, 5, 14, 10, 13, 15, 4, 13, 3, 4, 9, 6, 10, 1, 12, 11, 0, 2, 5, 0, 13, 14, 2, 8, 15, 7, 4, 15, 1, 10, 7, 5, 6, 12, 11, 3, 8, 9, 14],
  [2, 4, 8, 15, 7, 10, 13, 6, 4, 1, 3, 12, 11, 7, 14, 0, 12, 2, 5, 9, 10, 13, 0, 3, 1, 11, 15, 5, 6, 8, 9, 14, 14, 11, 5, 6, 4, 1, 3, 10, 2, 12, 15, 0, 13, 2, 8, 5, 11, 8, 0, 15, 7, 14, 9, 4, 12, 7, 10, 9, 1, 13, 6, 3],
  [12, 9, 0, 7, 9, 2, 14, 1, 10, 15, 3, 4, 6, 12, 5, 11, 1, 14, 13, 0, 2, 8, 7, 13, 15, 5, 4, 10, 8, 3, 11, 6, 10, 4, 6, 11, 7, 9, 0, 6, 4, 2, 13, 1, 9, 15, 3, 8, 15, 3, 1, 14, 12, 5, 11, 0, 2, 12, 14, 7, 5, 10, 8, 13],
  [4, 1, 3, 10, 15, 12, 5, 0, 2, 11, 9, 6, 8, 7, 6, 9, 11, 4, 12, 15, 0, 3, 10, 5, 14, 13, 7, 8, 13, 14, 1, 2, 13, 6, 14, 9, 4, 1, 2, 14, 11, 13, 5, 0, 1, 10, 8, 3, 0, 11, 3, 5, 9, 4, 15, 2, 7, 8, 12, 15, 10, 7, 6, 12],
  [13, 7, 10, 0, 6, 9, 5, 15, 8, 4, 3, 10, 11, 14, 12, 5, 2, 11, 9, 6, 15, 12, 0, 3, 4, 1, 14, 13, 1, 2, 7, 8, 1, 2, 12, 15, 10, 4, 0, 3, 13, 14, 6, 9, 7, 8, 9, 6, 15, 1, 5, 12, 3, 10, 14, 5, 8, 7, 11, 0, 4, 13, 2, 11],
]

const bitTransform = (arr: number[], n: number, value: bigint): bigint => {
  value = BigInt.asUintN(64, value)
  let transformed = 0n
  for (let index = 0; index < n; index += 1) {
    const bitIndex = arr[index]
    if (bitIndex >= 0 && ((value >> BigInt(bitIndex)) & 1n) !== 0n) transformed |= 1n << BigInt(index)
  }
  return transformed
}

const kuwoDes64 = (roundKeys: bigint[], value: bigint): bigint => {
  const output = bitTransform(KUWO_IP, 64, value)
  const source: [bigint, bigint] = [output & 0xffffffffn, (output >> 32n) & 0xffffffffn]
  const partial: number[] = new Array(8).fill(0)
  for (const roundKey of roundKeys) {
    let right = bitTransform(KUWO_E, 64, source[1]) ^ roundKey
    for (let index = 0; index < 8; index += 1) {
      partial[index] = Number((right >> BigInt(index * 8)) & 0xffn)
    }
    let sOut = 0n
    for (let box = 7; box >= 0; box -= 1) {
      sOut = (sOut << 4n) | BigInt(KUWO_NS_BOX[box][partial[box]])
    }
    right = bitTransform(KUWO_P, 32, sOut)
    const left = source[0]
    source[0] = source[1]
    source[1] = left ^ right
  }
  const merged = ((source[0] << 32n) & 0xffffffff00000000n) | (source[1] & 0xffffffffn)
  return bitTransform(KUWO_IP1, 64, merged)
}

const kuwoSubKeys = (value: bigint, mode: number): bigint[] => {
  const schedule: bigint[] = new Array(16)
  let transformed = bitTransform(KUWO_PC1, 56, value)
  for (let index = 0; index < 16; index += 1) {
    const shift = KUWO_LS[index]
    const mask = KUWO_LS_MASK[shift]
    transformed = ((transformed & mask) << BigInt(28 - shift)) | ((transformed & ~mask) >> BigInt(shift))
    schedule[index] = bitTransform(KUWO_PC2, 64, transformed)
  }
  if (mode === 1) schedule.reverse()
  return schedule
}

const kuwoDesCrypt = (message: Uint8Array, mode: number, key: Uint8Array): Uint8Array => {
  let input: Uint8Array
  if (mode === 0) {
    const padding = (8 - message.length % 8) % 8
    input = new Uint8Array(message.length + padding)
    input.set(message, 0)
  } else {
    if (message.length % 8 !== 0) throw new Error('DES 输入长度不是 8 的倍数')
    input = message
  }

  let keyBlock = 0n
  for (let index = 0; index < key.length; index += 1) {
    keyBlock |= BigInt(key[index] & 0xff) << BigInt(index * 8)
  }
  const schedule = kuwoSubKeys(keyBlock, mode)
  const result = new Uint8Array(input.length)
  for (let offset = 0; offset < input.length; offset += 8) {
    let block = 0n
    for (let index = 0; index < 8; index += 1) {
      block |= BigInt(input[offset + index] & 0xff) << BigInt(index * 8)
    }
    const encrypted = kuwoDes64(schedule, block)
    for (let index = 0; index < 8; index += 1) {
      result[offset + index] = Number((encrypted >> BigInt(index * 8)) & 0xffn)
    }
  }
  return result
}

const tryDeriveKuwoMasterKey = (decodedEkey: Uint8Array): Uint8Array | null => {
  try {
    const plain = kuwoDesCrypt(decodedEkey, 1, KUWO_DES_KEY)
    let end = plain.length
    while (end > 0 && plain[end - 1] === 0) end -= 1
    if (end === 0) return null
    for (const length of KUWO_RAW_KEY_LENGTHS) {
      if (end < length) continue
      const tail = plain.slice(end - length, end)
      const raw = base64Decode(Buffer.from(tail).toString('ascii'))
      if (!raw || raw.length < 16) continue
      const master = deriveQqMasterKeyFromDecoded(raw)
      if (isPlausibleMasterKey(master)) return master
    }
  } catch {
    // KuWo 格式仅作为 QQ ekey 之外的兼容分支。
  }
  return null
}

export const deriveMasterKey = (rawEkey: string): Uint8Array => {
  if (rawEkey == null) throw new Error('ekey 为空')
  let ekey = String(rawEkey).trim()
  if (ekey.includes(' ')) ekey = ekey.replace(/ /g, '+')
  if (!ekey) throw new Error('ekey 为空')

  if (ekey.startsWith(EKEY_V2_PREFIX_B64)) {
    const master = deriveQqMasterKey(ekey)
    if (master) return master
  }
  if (ekey.startsWith('QQMusic EncV2,Key:')) {
    const payload = base64Decode(ekey.substring('QQMusic EncV2,Key:'.length))
    const master = payload ? decryptV2AndV1(payload) : null
    if (master) return master
  }

  const decoded = base64Decode(ekey)
  if (decoded && decoded.length >= 16 && decoded.length % 8 === 0) {
    const master = tryDeriveKuwoMasterKey(decoded)
    if (isPlausibleMasterKey(master)) return master
  }

  const master = deriveQqMasterKey(ekey)
  if (isPlausibleMasterKey(master)) return master
  if (decoded && decoded.length >= 64) return decoded
  throw new Error('无法解析 ekey')
}

/* ------------------------------ MapCipher ------------------------------ */

const V1_KEY_SIZE = 128
const V1_OFFSET_BOUNDARY = 0x7fff

const compressKey = (longKey: Uint8Array): Uint8Array => {
  const n = longKey.length
  const result = new Uint8Array(V1_KEY_SIZE)
  for (let index = 0; index < V1_KEY_SIZE; index += 1) {
    const sourceIndex = (index * index + 71214) % n
    const value = longKey[sourceIndex] & 0xff
    const shift = (sourceIndex + 4) % 8
    result[index] = ((value << shift) | (value >> shift)) & 0xff
  }
  return result
}

export class MapCipher implements QmcStreamCipher {
  private readonly key: Uint8Array

  constructor(masterKey: Uint8Array) {
    this.key = compressKey(masterKey)
  }

  decrypt(data: Uint8Array, start: number, length: number, absoluteOffset: number): void {
    let consumed = 0
    let position = absoluteOffset
    while (consumed < length) {
      let take: number
      let phase: number
      if (position <= V1_OFFSET_BOUNDARY) {
        take = Math.min(0x8000 - position, length - consumed)
        phase = position % V1_KEY_SIZE
      } else {
        const remainder = position % V1_OFFSET_BOUNDARY
        take = Math.min(V1_OFFSET_BOUNDARY - remainder, length - consumed)
        phase = remainder % V1_KEY_SIZE
      }
      for (let index = 0; index < take; index += 1) {
        data[start + consumed + index] ^= this.key[(phase + index) % V1_KEY_SIZE]
      }
      consumed += take
      position += take
    }
  }
}

/* ------------------------------ Rc4Cipher ------------------------------ */

const FIRST_SEGMENT_SIZE = 0x80
const OTHER_SEGMENT_SIZE = 0x1400
const STREAM_CACHE_SIZE = OTHER_SEGMENT_SIZE + 512

const calcHash = (key: Uint8Array): number => {
  let hash = 1
  for (let index = 0; index < key.length; index += 1) {
    const value = key[index] & 0xff
    if (value === 0) continue
    const next = Math.imul(hash, value) >>> 0
    if (next === 0 || next <= hash) break
    hash = next
  }
  return hash
}

export class Rc4Cipher implements QmcStreamCipher {
  private readonly key: Uint8Array
  private readonly n: number
  private readonly hash: number
  private readonly keyStream: Uint8Array

  constructor(masterKey: Uint8Array) {
    this.key = masterKey
    this.n = masterKey.length
    this.hash = calcHash(masterKey)
    this.keyStream = this.generateKeyStream(masterKey)
  }

  private generateKeyStream(key: Uint8Array): Uint8Array {
    const size = key.length
    const state = new Array<number>(size)
    for (let index = 0; index < size; index += 1) state[index] = index & 0xff
    let j = 0
    for (let index = 0; index < size; index += 1) {
      j = (j + state[index] + (key[index] & 0xff)) % size
      const temporary = state[index]
      state[index] = state[j]
      state[j] = temporary
    }
    let si = 0
    let sj = 0
    const output = new Uint8Array(STREAM_CACHE_SIZE)
    for (let index = 0; index < STREAM_CACHE_SIZE; index += 1) {
      si = (si + 1) % size
      sj = (sj + state[si]) % size
      const temporary = state[si]
      state[si] = state[sj]
      state[sj] = temporary
      output[index] = state[(state[si] + state[sj]) % size]
    }
    return output
  }

  private segmentKey(id: number, seed: number): number {
    if (seed === 0) return 0
    return Math.trunc((this.hash / ((id + 1) * seed)) * 100.0)
  }

  private processFirstSegment(buffer: Uint8Array, start: number, length: number, offset: number): void {
    for (let index = 0; index < length; index += 1) {
      const position = offset + index
      const seed = this.key[position % this.n] & 0xff
      const keyIndex = this.segmentKey(position, seed) % this.n
      buffer[start + index] ^= this.key[keyIndex]
    }
  }

  private processOtherSegment(buffer: Uint8Array, start: number, length: number, offset: number): void {
    const segmentId = Math.floor(offset / OTHER_SEGMENT_SIZE)
    const blockOffset = offset % OTHER_SEGMENT_SIZE
    const seed = this.key[segmentId % this.n] & 0xff
    const skip = this.segmentKey(segmentId, seed) & 0x1ff
    const base = skip + blockOffset
    for (let index = 0; index < length; index += 1) buffer[start + index] ^= this.keyStream[base + index]
  }

  decrypt(data: Uint8Array, base: number, length: number, absoluteOffset: number): void {
    let start = base
    let position = absoluteOffset
    const end = base + length

    if (position < FIRST_SEGMENT_SIZE) {
      const take = Math.min(FIRST_SEGMENT_SIZE - position, end - start)
      this.processFirstSegment(data, start, take, position)
      start += take
      position += take
    }
    if (position % OTHER_SEGMENT_SIZE !== 0) {
      const take = Math.min(OTHER_SEGMENT_SIZE - (position % OTHER_SEGMENT_SIZE), end - start)
      this.processOtherSegment(data, start, take, position)
      start += take
      position += take
    }
    while (start < end) {
      const take = Math.min(OTHER_SEGMENT_SIZE, end - start)
      this.processOtherSegment(data, start, take, position)
      start += take
      position += take
    }
  }
}

export const createCipher = (masterKey: Uint8Array): QmcStreamCipher => {
  if (!masterKey || masterKey.length === 0) throw new Error('密钥为空')
  return masterKey.length <= MAP_KEY_LIMIT ? new MapCipher(masterKey) : new Rc4Cipher(masterKey)
}

export const createCipherFromEkey = (ekey: string): QmcStreamCipher => {
  const masterKey = deriveMasterKey(ekey)
  if (masterKey.length === 0) throw new Error('ekey 解析后密钥为空')
  if (masterKey.length > MAX_MASTER_KEY_LENGTH) throw new Error(`不支持的密钥长度: ${masterKey.length}`)
  return createCipher(masterKey)
}

export const decryptSlice = (cipher: QmcStreamCipher, encrypted: Uint8Array, absoluteOffset = 0): Uint8Array => {
  const data = Uint8Array.from(encrypted)
  cipher.decrypt(data, 0, data.length, absoluteOffset)
  return data
}

export const __test__ = {
  MapCipher,
  Rc4Cipher,
  compressKey,
  calcHash,
  kuwoDesCrypt,
  tryDeriveKuwoMasterKey,
}
