import { createCipheriv, createHash } from 'node:crypto'

// NetEase PC account and playlist requests use the same EAPI envelope.
export const eapi = (url: string, object: unknown) => {
  const text = typeof object === 'object' ? JSON.stringify(object) : String(object)
  const digest = createHash('md5').update(`nobody${url}use${text}md5forencrypt`).digest('hex')
  const data = `${url}-36cd479b6b5-${text}-36cd479b6b5-${digest}`
  const cipher = createCipheriv('aes-128-ecb', Buffer.from('e82ckenh8dichen8'), '')
  return { params: Buffer.concat([cipher.update(Buffer.from(data)), cipher.final()]).toString('hex').toUpperCase() }
}
