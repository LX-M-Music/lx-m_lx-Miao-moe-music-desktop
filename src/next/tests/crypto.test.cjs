// LX-M Next 的 crypto 替身与 Node 原生实现的对照测试。
// 用法：node src/next/tests/crypto.test.cjs
const nodeCrypto = require('crypto')
const my = require('../node/crypto.js')

let failed = 0
const check = (name, a, b) => {
  const ok = a === b
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `\n  mine: ${a}\n  node: ${b}`}`)
}

// 哈希
for (const [algo, nodeAlgo] of [['md5', 'md5'], ['sha1', 'sha1'], ['sha256', 'sha256']]) {
  const data = 'hello lx-m next 洛雪音乐'
  check(`hash ${algo}`, my.createHash(algo).update(data).digest('hex'), nodeCrypto.createHash(nodeAlgo).update(data).digest('hex'))
  check(`hash ${algo} base64`, my.createHash(algo).update(data).digest('base64'), nodeCrypto.createHash(nodeAlgo).update(data).digest('base64'))
}

// AES-128-ECB（空 IV）
{
  const key = Buffer.from('0CoJUm6Qyw8W8jud')
  const iv = Buffer.alloc(0)
  const data = Buffer.from('AES-ECB payload 中文')
  const mine = my.createCipheriv('aes-128-ecb', key, iv)
  const out = Buffer.concat([mine.update(data), mine.final()])
  const ref = nodeCrypto.createCipheriv('aes-128-ecb', key, iv)
  check('aes-128-ecb', out.toString('hex'), Buffer.concat([ref.update(data), ref.final()]).toString('hex'))

  const dec = my.createDecipheriv('aes-128-ecb', key, iv)
  const back = Buffer.concat([dec.update(out), dec.final()])
  check('aes-128-ecb 回解', back.toString('utf8'), data.toString('utf8'))
}

// AES-128-CBC
{
  const key = Buffer.from('0123456789abcdef')
  const iv = Buffer.from('0102030405060708')
  const data = Buffer.from('AES-CBC payload')
  const mine = my.createCipheriv('aes-128-cbc', key, iv)
  const out = Buffer.concat([mine.update(data), mine.final()])
  const ref = nodeCrypto.createCipheriv('aes-128-cbc', key, iv)
  check('aes-128-cbc', out.toString('hex'), Buffer.concat([ref.update(data), ref.final()]).toString('hex'))
}

// 网易云 RSA（RSA_NO_PADDING）
{
  const publicKey = '-----BEGIN PUBLIC KEY-----\nMIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDgtQn2JZ34ZC28NWYpAUd98iZ37BUrX/aKzmFbt7clFSs6sXqHauqKWqdtLkF2KexO40H1YTX8z2lSgBBOAxLsvaklV8k4cBFK9snQXE9/DDaFt6Rr7iVZMldczhC0JNgTz+SHXT6CBHuX3e9SdB1Ua44oncaTWz7OBGLbCiK45wIDAQAB\n-----END PUBLIC KEY-----'
  const secret = Buffer.from('0123456789abcdef')
  const buf = Buffer.concat([Buffer.alloc(128 - secret.length), secret])
  const mine = my.publicEncrypt({ key: publicKey, padding: my.constants.RSA_NO_PADDING }, buf)
  const ref = nodeCrypto.publicEncrypt({ key: publicKey, padding: nodeCrypto.constants.RSA_NO_PADDING }, buf)
  check('rsa no padding', mine.toString('hex'), ref.toString('hex'))
}

// 随机数
{
  const bytes = my.randomBytes(16)
  check('randomBytes 长度', bytes.length, 16)
  check('randomBytes 类型', Buffer.isBuffer(bytes), true)
  const v = my.randomInt(100000)
  check('randomInt 范围', v >= 0 && v < 100000, true)
  check('randomUUID 格式', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(my.randomUUID()), true)
}

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
