import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto'

// V1 fixes all KDF parameters locally. A remote file cannot request extra memory.
const keyFor = async(password: string, salt: Buffer) => new Promise<Buffer>((resolve, reject) => {
  scrypt(password, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 * 1024 }, (error, key) => {
    if (error) reject(error)
    else resolve(key)
  })
})
const context = (subject: LX.WebDAV.PrivateSubject) => Buffer.from(`lx-m/webdav/private/v1/${subject}`)
const MAX_CONTENT = 16 * 1024 * 1024

export const sealPrivate = async(password: string, subject: LX.WebDAV.PrivateSubject, value: unknown) => {
  const plain = Buffer.from(JSON.stringify(value))
  try {
    if (plain.length > MAX_CONTENT) throw Error('size')
    const salt = randomBytes(16)
    const nonce = randomBytes(12)
    const key = await keyFor(password, salt)
    try {
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      cipher.setAAD(context(subject))
      const body = Buffer.concat([salt, nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()])
      return JSON.stringify({ version: 1, sealed: body.toString('base64') })
    } finally { key.fill(0) }
  } finally { plain.fill(0) }
}

export const openPrivate = async(password: string, subject: LX.WebDAV.PrivateSubject, content: string): Promise<unknown> => {
  const envelope = JSON.parse(content)
  if (envelope?.version !== 1 || typeof envelope.sealed !== 'string') throw Error('invalid')
  const body = Buffer.from(envelope.sealed, 'base64')
  if (body.length <= 44 || body.length > MAX_CONTENT + 44 || body.toString('base64') !== envelope.sealed) throw Error('invalid')
  const key = await keyFor(password, body.subarray(0, 16))
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, body.subarray(16, 28), { authTagLength: 16 })
    decipher.setAAD(context(subject))
    decipher.setAuthTag(body.subarray(-16))
    const plain = decipher.update(body.subarray(28, -16))
    try {
      decipher.final()
      return JSON.parse(plain.toString('utf8'))
    } finally { plain.fill(0) }
  } finally { key.fill(0) }
}
