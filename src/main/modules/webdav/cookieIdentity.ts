import { createHash, publicEncrypt, constants } from 'node:crypto'
import { request } from '@common/utils/request'
import { eapi } from '@common/wyEapi'
import { parseQQWebCookie } from '@common/qqWebCookie'
import { parseCookieFields, readKugouCredential, type CookiePlatform, type CookieProof } from '@common/webdavCookie'
import { verifyQQWebIdentity } from '../qqAccount/protocol'

const md5 = (s: string) => createHash('md5').update(s).digest('hex')
const unknown: CookieProof = { status: 'unknown' }
const invalid: CookieProof = { status: 'invalid' }
const id = (raw: unknown) => typeof raw === 'string' ? raw : Number.isSafeInteger(raw) ? String(raw) : ''
const commonOptions = { timeout: 15000, maxRedirect: 0, retryNum: 0 } as const

const checkWy = async(cookie: string): Promise<CookieProof> => {
  const fields = parseCookieFields(cookie)
  const token = fields.get('MUSIC_U')
  if (!token) return invalid
  const header = {
    os: 'pc', appver: '3.1.17.204416', MUSIC_U: token,
    __csrf: fields.get('__csrf') ?? '', requestId: String(Date.now()),
  }
  // Reuse desktop playlist transport; this direct request carries no other account cookies.
  const response = await request<any>('https://interfacepc.music.163.com/eapi/nuser/account/get', {
    ...commonOptions, method: 'POST',
    headers: {
      Referer: 'https://music.163.com/', Origin: 'https://music.163.com',
      Cookie: Object.entries(header).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; '),
    },
    form: eapi('/api/nuser/account/get', { header, e_r: false }),
  })
  const { statusCode } = response
  if (statusCode === 401 || statusCode === 403) return invalid
  const body = typeof response.body === 'string' ? JSON.parse(response.body) : response.body
  if (body?.code === 301 || body?.code === 200 && body?.account === null) return invalid
  const accountId = id(body?.account?.id)
  if (statusCode !== 200 || body?.code !== 200 || !accountId || !/^\d+$/.test(accountId)) return unknown
  return { status: 'valid', identity: { accountId } }
}

// Same public key and request contract as LXX's isolated KG profile validator.
const kgProfileKey = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDIAG7QOELSYoIJvTFJhMpe1s/gbjDJX51HBNnEl5HXqTW6lQ7LC8jr9fWZTwusknp+sVGzwd40MwP6U5yDE27M/X1+UR4tvOGOqp94TJtQ1EPnWGWXngpeIW5GxoQGao1rmYWAu6oi1z9XkChrsUdC6DJE5E221wf/4WLFxwAtRQIDAQAB
-----END PUBLIC KEY-----`
const checkKg = async(cookie: string): Promise<CookieProof> => {
  const kg = readKugouCredential(cookie)
  if (!kg) return invalid
  const clienttime = Date.now()
  const data = Buffer.from(JSON.stringify({ clienttime, token: kg.token }))
  if (data.length > 128 || !Number.isSafeInteger(Number(kg.userid))) return unknown
  const padded = Buffer.alloc(128)
  data.copy(padded)
  const p = publicEncrypt({ key: kgProfileKey, padding: constants.RSA_NO_PADDING }, padded).toString('hex').toUpperCase()
  const mid = kg.mid === '-' ? md5(kg.userid) : kg.mid
  const { body, statusCode } = await request<any>('https://relation.user.kugou.com/v1/get_my_userinfo', {
    ...commonOptions, method: 'POST',
    headers: { Cookie: `userid=${kg.userid}; token=${kg.token}; mid=${mid}` },
    json: {
      p, appid: '1005', mid, clientver: '20489', source: 0, clienttime, uuid: '-', userid: Number(kg.userid),
      key: md5(`1005OIlwieks28dk2k092lksi2UIkp20489${clienttime}`),
    },
  })
  if (statusCode === 401 || statusCode === 403) return invalid
  const profiles = [body?.data, body?.data?.userInfo, body?.data?.userinfo, body?.data?.user_info, body?.data?.profile, body?.data?.base_info]
  const accountId = profiles.map(profile => id(profile?.userid ?? profile?.userId ?? profile?.user_id ?? profile?.KugooID ?? profile?.kugouid ?? profile?.id)).find(Boolean)
  if (statusCode !== 200 || body?.status !== 1 || body?.error_code !== 0 || !accountId) return unknown
  return accountId === kg.userid ? { status: 'valid', identity: { accountId } } : invalid
}
export const verifyCookieIdentity = async(platform: CookiePlatform, cookie: string): Promise<CookieProof> => {
  try {
    if (platform === 'wy') return await checkWy(cookie)
    if (platform === 'kg') return await checkKg(cookie)
    const result = await verifyQQWebIdentity(cookie, true)
    const account = parseQQWebCookie(cookie)
    return result === 'valid' ? { status: 'valid', identity: { accountId: account.accountId, accountKind: account.platform } } :
      result === 'invalid' || result === 'mismatch' ? invalid : unknown
  } catch { return unknown }
}
