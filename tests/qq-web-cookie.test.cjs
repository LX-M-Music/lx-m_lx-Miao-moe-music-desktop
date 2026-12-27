const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { EventEmitter } = require('node:events')
const { test } = require('node:test')
const loader = require('./helpers/load-typescript.cjs')
const { parseQQWebCookie, normalizeQQWebCookie } = loader()('src/common/qqWebCookie.ts')
const { createQQAccountCoordinator } = loader()('src/main/modules/qqAccount/coordinator.ts')

const now = 1760000000000
const fake = {
  a: 'qqmusic_uin=90071992547409931234; qqmusic_key=sentinel_key; psrf_qqopenid=sentinel_open; psrf_qqaccess_token=sentinel_access; psrf_qqrefresh_token=sentinel_refresh; extra=left=right&x=y',
  b: 'uin=8; qm_keyst=sentinel_account_b',
  wx: 'uin=7; wxuin=18446744073709551615; qqmusic_key=W_X_sentinel_key; psrf_qqopenid=old; psrf_qqaccess_token=old; psrf_qqrefresh_token=old',
}
const next = fake.a.replace('sentinel_key', 'new_key')
const timeCookie = (offset = 0) => fake.a + '; psrf_musickey_createtime=' + (now + offset) / 1000
const deferred = () => {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}
const tick = async() => new Promise(resolve => setImmediate(resolve))

test('compatible cookie parsing keeps long IDs, aliases, original field names and opaque values', () => {
  const parsed = parseQQWebCookie('Cookie: ' + fake.a + '; qqmusic_key=opaque==&more=1; qqmusic_key= ; psrf_access_token_expiresAt=10')
  assert.equal(parsed.accountId, '90071992547409931234')
  assert.equal(parsed.key, 'opaque==&more=1')
  assert.equal(parsed.get('extra'), 'left=right&x=y')
  assert.equal(parsed.get('PSRF_access_token_expiresat'), '10')
  assert.equal(parsed.canRenew, true)
  assert.equal(parseQQWebCookie('uin=o000007; qm_keyst=sentinel').accountId, '7')
  assert.equal(parseQQWebCookie('uin=8; qm_keyst=false').complete, false)
  assert.equal(normalizeQQWebCookie('Cookie: uin=8; qm_keyst=unused; qm_keyst=valid=='), 'uin=8; qm_keyst=valid==')
  assert.equal(parseQQWebCookie(fake.wx).accountId, '18446744073709551615')
  assert.equal(parseQQWebCookie(fake.wx).platform, 'wechat')
  assert.equal(parseQQWebCookie(fake.wx).canRenew, false)
})

test('web capture excludes unrelated QQ root cookies and keeps music-scoped refresh fields', () => {
  const { getRelevantCookies, COOKIE_LOGIN_DEFINITIONS } = loader()('src/common/cookieLogin.ts')
  const items = [
    { name: 'qqmusic_key', value: 'music', domain: '.y.qq.com' },
    { name: 'qqmusic_key', value: 'root', domain: '.qq.com' },
    { name: 'skey', value: 'sentinel_sso', domain: '.qq.com' },
    { name: 'psrf_qqrefresh_token', value: 'refresh', domain: 'u.y.qq.com' },
    { name: 'uin', value: 'unrelated', domain: 'weibo.qq.com' },
  ]
  assert.deepEqual(getRelevantCookies(items, COOKIE_LOGIN_DEFINITIONS.tx).map(x => x.value), ['root', 'music', 'refresh'])
})

function fixture({ cookie = fake.a, verify = async() => 'valid', renew = async() => ({ cookie: next }) } = {}) {
  let current = { version: 0, cookie, pending: false }
  let time = now
  const writes = []
  const logs = []
  const seen = []
  let renewCount = 0
  const service = createQQAccountCoordinator({
    read: () => current,
    verify,
    renew: async value => { renewCount++; return renew(value) },
    persist: async(expected, updated) => {
      if (current.version !== expected.version || current.cookie !== expected.cookie) return false
      writes.push(updated)
      current = { ...current, cookie: updated }
      return true
    },
    notify: state => seen.push(state),
    log: entry => logs.push(entry),
    now: () => time,
  })
  return {
    ...service, writes, logs, seen,
    move: cookie => { current = { cookie, version: current.version + 1, pending: false } },
    advance: ms => { time += ms },
    renewCount: () => renewCount,
    currentCookie: () => current.cookie,
  }
}

test('startup establishes desktop login, but periodic pre-window checks do not query QQ', async() => {
  const calls = []
  const f = fixture({
    cookie: timeCookie(),
    verify: async cookie => { calls.push(cookie === next ? 'verify-new' : 'verify-old'); return 'valid' },
    renew: async() => { calls.push('renew'); return { cookie: next } },
  })
  await f.check('startup')
  f.advance(48 * 3600_000 - 1)
  await f.check('foreground')
  await f.check('timer')
  assert.equal(f.getSnapshot().state, 'valid')
  assert.deepEqual(calls, ['verify-old'])
  f.advance(1)
  const a = f.check('timer')
  const b = f.check('auth')
  assert.equal(a, b)
  await Promise.all([a, b])
  assert.deepEqual(calls, ['verify-old', 'renew', 'verify-new'])
  assert.equal(f.currentCookie(), next)
  assert.equal(f.writes.length, 1)
  assert.equal(f.getSnapshot().state, 'valid')
  assert(!/sentinel|new_key/.test(JSON.stringify(f.logs)))
})

test('a transient startup verification failure retries before the renewal window', async() => {
  for (const cookie of [timeCookie(), fake.wx]) {
    let checks = 0
    const f = fixture({ cookie, verify: async() => ++checks === 1 ? 'unknown' : 'valid' })
    await f.check('startup')
    assert.equal(f.getSnapshot().state, 'unverified')
    f.advance(30 * 60_000 - 1)
    await f.check('foreground')
    assert.equal(checks, 1)
    f.advance(1)
    await f.check('timer')
    assert.equal(checks, 2)
    assert.equal(f.renewCount(), 0)
    assert.equal(f.getSnapshot().state, 'valid')
  }
})

test('72h key renews 24h before the deadline; OAuth access expiry is unrelated', async() => {
  const expiry = (now + 72 * 3600_000) / 1000
  for (const metadata of ['; psrf_musickey_expiresAt=' + expiry, '; key_expires_in=259200']) {
    const f = fixture({ cookie: timeCookie() + metadata + '; psrf_access_token_expiresAt=1' })
    f.advance(48 * 3600_000 - 1)
    await f.check('timer')
    assert.equal(f.renewCount(), 0)
    f.advance(1)
    await f.check('startup')
    assert.equal(f.renewCount(), 1)
  }
})

test('a successful reply with the same known expiry retries after the normal backoff', async() => {
  const before = timeCookie() + '; psrf_musickey_expiresAt=' + (now + 72 * 3600_000) / 1000
  for (const after of [before, before.replace('sentinel_access', 'new_access')]) {
    const f = fixture({ cookie: before, renew: async() => ({ cookie: after }) })
    f.advance(48 * 3600_000)
    await f.check('timer')
    assert.equal(f.renewCount(), 1)
    assert.equal(f.currentCookie(), after)
    assert.equal(f.getSnapshot().state, 'valid')
    f.advance(30 * 60_000 - 1)
    await f.check('foreground')
    assert.equal(f.renewCount(), 1)
    f.advance(1)
    await f.check('timer')
    assert.equal(f.renewCount(), 2)
  }
})

test('a validated rotated key without timestamps waits 48 hours before renewing again', async() => {
  const f = fixture({ cookie: timeCookie() })
  f.advance(48 * 3600_000)
  assert.equal(await f.check('timer'), true)
  assert.equal(f.currentCookie(), next)
  f.advance(48 * 3600_000 - 1)
  await f.check('timer')
  await f.check('foreground')
  assert.equal(f.renewCount(), 1)
  f.advance(1)
  await f.check('timer')
  assert.equal(f.renewCount(), 2)
})

test('a short music-key lifetime retains a small lead rather than renewing immediately', async() => {
  const f = fixture({ cookie: timeCookie() + '; keyExpiresIn=7200' })
  f.advance(5760_000 - 1)
  await f.check('timer')
  assert.equal(f.renewCount(), 0)
  f.advance(1)
  await f.check('timer')
  assert.equal(f.renewCount(), 1)
})

test('due renewal checks the old key only after a definite business failure', async() => {
  for (const [result, oldProfile, final] of [
    ['declined', 'valid', 'valid'],
    ['declined', 'invalid', 'expired'],
    ['declined', 'unknown', 'unverified'],
    ['unknown', 'invalid', 'unverified'],
    ['mismatch', 'valid', 'unverified'],
  ]) {
    const calls = []
    const before = timeCookie(-50 * 3600_000)
    const f = fixture({
      cookie: before,
      verify: async cookie => { assert.equal(cookie, before); calls.push('verify-old'); return oldProfile },
      renew: async() => { calls.push('renew'); return result },
    })
    await f.check('startup')
    assert.deepEqual(calls, result === 'declined' ? ['renew', 'verify-old'] : ['renew'])
    assert.equal(f.currentCookie(), before)
    assert.equal(f.getSnapshot().state, final)
  }
})

test('transport failure preserves existing credential, avoids false expired state, respects 30 min backoff', async() => {
  const f = fixture({ verify: async() => 'invalid', renew: async() => { throw new Error('sentinel_transport_secret') } })
  await f.check('startup')
  assert.equal(f.getSnapshot().state, 'unverified')
  assert.equal(f.currentCookie(), fake.a)
  await f.check('auth')
  assert.equal(f.renewCount(), 1)
  f.advance(30 * 60_000)
  await f.check('foreground')
  assert.equal(f.renewCount(), 2)
  assert(!/sentinel/.test(JSON.stringify(f.logs)))
})

test('expired is reported only on identity rejection with no renewal or a conclusive renewal rejection', async() => {
  const f = fixture({ verify: async() => 'invalid', renew: async() => 'declined' })
  await f.check('startup')
  assert.equal(f.getSnapshot().state, 'expired')
  const wx = fixture({ cookie: fake.wx, verify: async() => 'invalid' })
  await wx.check('startup')
  assert.equal(wx.renewCount(), 0)
  assert.equal(wx.getSnapshot().state, 'expired')
})

for (const destinations of [[fake.b], [fake.b, fake.a], ['']]) {
  for (const last of [{ cookie: next }, 'declined']) {
    test('old async result cannot change new session ' + destinations.map(x => x === fake.a ? 'A' : x ? 'B' : 'logout').join(' → ') + ' (' + (typeof last === 'string' ? 'failure' : 'success') + ')', async() => {
      const pending = deferred()
      const f = fixture({ renew: async() => pending.promise })
      const old = f.check('startup')
      await tick()
      destinations.forEach(f.move)
      const state = f.getSnapshot()
      pending.resolve(last)
      assert.equal(await old, false)
      assert.equal(f.writes.length, 0)
      assert.equal(f.getSnapshot(), state)
    })
  }
}

test('refresh protocol does not round musicid, preserves opaque fields and discards inherited expiry on rotation', async() => {
  const requests = []
  let answer = { statusCode: 200, body: { code: 0, req_0: { code: 0, data: { musickey: 'sample=1&2', musickeyCreateTime: now / 1000, keyExpiresIn: 100 } } } }
  const protocolLogs = []
  const { renewQQWebCookie, verifyQQWebIdentity } = loader({
    '@common/utils': { log: { info: (...entry) => protocolLogs.push(entry) } },
    '@common/utils/request': { request: async(url, options) => {
      requests.push({ url, options })
      return { ...answer, raw: Buffer.from(answer.raw ?? JSON.stringify(answer.body)) }
    } },
  })('src/main/modules/qqAccount/protocol.ts')
  const input = timeCookie(-1000) + '; key_expires_in=1; psrf_access_token_expiresAt=17'
  const { cookie } = await renewQQWebCookie(input)
  const request = requests[0]
  assert.equal(request.url, 'https://u.y.qq.com/cgi-bin/musicu.fcg')
  assert.equal(request.options.maxRedirect, 0)
  assert.equal(request.options.retryNum, 0)
  assert.match(request.options.text, /"musicid":90071992547409931234,/)
  assert.equal(JSON.parse(request.options.text).req_0.param.str_musicid, '90071992547409931234')
  const parsed = parseQQWebCookie(cookie)
  assert.equal(parsed.key, 'sample=1&2')
  assert.equal(parsed.get('qm_keyst'), 'sample=1&2')
  assert.equal(parsed.get('extra'), 'left=right&x=y')
  assert.equal(parsed.get('psrf_qqrefresh_token'), 'sentinel_refresh')
  assert.equal(parsed.get('key_expires_in'), '')
  assert.equal(parsed.get('psrf_musickey_expiresAt'), String(now / 1000 + 100))
  answer = { statusCode: 200, body: { code: 0, req_0: { code: 0, data: { musickey: 'third' } } } }
  const { cookie: rotated } = await renewQQWebCookie(cookie)
  assert.equal(parseQQWebCookie(rotated).get('psrf_musickey_expiresAt'), '')
  answer = { statusCode: 200, body: { code: 0, req_0: { code: 0, data: { info: { uin: '90071992547409931234', nick: 'Fake user' } } } } }
  assert.equal(await verifyQQWebIdentity(cookie), 'valid')
  answer = { statusCode: 200, raw: String.raw`{"code":0,"req_0":{"code":0,"data":{"info":{"uin":18446744073709551615,"nick":"Fresh \"fake\" user"}}}}` }
  assert.equal(await verifyQQWebIdentity(fake.wx), 'valid')
  answer = { statusCode: 200, body: { code: 0, req_0: { code: 0, data: { info: { uin: '7', nick: 'Fake user' } } } } }
  assert.equal(await verifyQQWebIdentity(cookie), 'mismatch')
  answer = { statusCode: 200, body: { code: 0, req_0: { code: 1000 } } }
  assert.equal(await verifyQQWebIdentity(cookie), 'invalid')
  answer = { statusCode: 200, body: { code: 0, req_0: { code: 0 } } }
  assert.equal(await renewQQWebCookie(cookie), 'unknown')
  assert(!/sentinel|Fake user/.test(JSON.stringify(protocolLogs)))
})

test('read-only retry runs once after successful renewal; an unknown result never replays', async() => {
  const dig = s => createHash('sha256').update(s).digest('hex')
  let cookie = fake.a
  let response = 'valid'
  const current = () => ({ version: 1, state: 'valid', cookieTag: dig(cookie), pending: false })
  const { withQQReadOnlyRetry, QQAuthenticationError } = loader({
    './ipc': {
      getQQLoginContext: async() => current(),
      reportQQAuthFailure: async() => {
        cookie = next
        return { ...current(), state: response }
      },
    },
    './cookieManager': { getCookie: () => cookie },
  })('src/renderer/utils/qqAccount.ts')
  let tries = 0
  const read = async value => {
    tries++
    if (value === fake.a) throw new QQAuthenticationError()
    return value
  }
  assert.equal(await withQQReadOnlyRetry(fake.a, read), next)
  assert.equal(tries, 2)
  cookie = fake.a
  response = 'unverified'
  await assert.rejects(() => withQQReadOnlyRetry(fake.a, read), QQAuthenticationError)
  assert.equal(tries, 3)
})

test('a pending or replaced QQ session cannot send a stale read', async() => {
  const dig = s => createHash('sha256').update(s).digest('hex')
  const start = { version: 1, pending: true, cookieTag: dig(fake.a) }
  const { withQQReadOnlyRetry } = loader({
    './ipc': { getQQLoginContext: async() => start },
    './cookieManager': { getCookie: () => fake.b },
  })('src/renderer/utils/qqAccount.ts')
  const read = async() => { assert.fail('stale cookie was dispatched') }
  await assert.rejects(withQQReadOnlyRetry(fake.a, read), /登录信息已改变/)
  start.pending = false
  start.cookieTag = dig(fake.b)
  await assert.rejects(withQQReadOnlyRetry(fake.a, read), /登录信息已改变/)
})

test('settings guard rejects A → B → A before either queued mutation commits', async() => {
  let current = { 'cookie.tx': fake.a }
  let jobs = []
  const { Event } = loader({
    events: { EventEmitter },
    '@common/utils': { log: { error() {} } },
    '@main/utils': {
      updateSetting: async(setting, _init, guard) => new Promise(resolve => jobs.push(() => {
        const applied = !guard || guard(current)
        const before = current
        if (applied) current = { ...current, ...setting }
        const keys = current['cookie.tx'] === before['cookie.tx'] ? [] : ['cookie.tx']
        resolve({ setting: current, updatedSettingKeys: keys, updatedSetting: keys.length ? setting : {}, applied })
      })),
    },
  })('src/main/event/AppEvent.ts')
  const original = global.lx
  global.lx = { appSetting: current }
  try {
    const app = new Event()
    const a = app.qqCredential()
    const renewing = app.update_config({ 'cookie.tx': next }, snapshot => snapshot['cookie.tx'] === a.cookie && app.qqCredential().version === a.version)
    const user1 = app.update_config({ 'cookie.tx': fake.b })
    const user2 = app.update_config({ 'cookie.tx': fake.a })
    assert.equal(app.qqCredential().pending, true)
    jobs.forEach(commit => commit())
    const [accepted] = await Promise.all([renewing, user1, user2])
    assert.equal(accepted, false)
    assert.equal(app.qqCredential().version, a.version + 2)
    assert.equal(app.qqCredential().pending, false)
    assert.equal(app.qqCredential().cookie, fake.a)
  } finally { global.lx = original }
})

test('web credential source and CGI type are distinct from the legacy login_type', () => {
  const qq = parseQQWebCookie(fake.a + '; login_type=1; tmeLoginType=2')
  const withoutExplicit = parseQQWebCookie(fake.a + '; login_type=1')
  const wx = parseQQWebCookie(fake.wx + '; login_type=2; tmeLoginType=1')
  const native = parseQQWebCookie(fake.b + '; refresh_key=fake; login_type=1')
  assert.deepEqual([qq.platform, qq.loginSource, qq.tmeLoginType, qq.canRenew], ['qq', 'web', 2, true])
  assert.deepEqual([withoutExplicit.platform, withoutExplicit.loginSource, withoutExplicit.tmeLoginType], ['qq', 'web', 2])
  assert.deepEqual([wx.platform, wx.loginSource, wx.tmeLoginType, wx.canRenew], ['wechat', 'web', 1, false])
  assert.deepEqual([native.platform, native.loginSource, native.tmeLoginType, native.canRenew], ['qq', 'native', undefined, false])
  assert.equal(parseQQWebCookie(fake.a + '; tmeLoginType=1').identityUncertain, true)
  assert.equal(parseQQWebCookie(fake.a + '; uin=o7').identityUncertain, true)
  assert.equal(parseQQWebCookie(fake.a + '; uin=o0090071992547409931234').identityUncertain, false)
  assert.equal(parseQQWebCookie(fake.a + '; uin=o7').canRenew, false)
})

test('QQ profile can confirm matching account ID without a nickname and respects outer auth codes', async() => {
  let body = { code: 0, req_0: { code: 0, data: { info: { str_musicid: '90071992547409931234' } } } }
  let calls = 0
  const { verifyQQWebIdentity, renewQQWebCookie } = loader({
    '@common/utils': { log: { info() {} } },
    '@common/utils/request': { request: async() => {
      calls++
      return { statusCode: 200, raw: Buffer.from(JSON.stringify(body)) }
    } },
  })('src/main/modules/qqAccount/protocol.ts')
  assert.equal(await verifyQQWebIdentity(fake.a), 'valid')
  body = { code: 1000 }
  assert.equal(await verifyQQWebIdentity(fake.a), 'invalid')
  assert.equal(await renewQQWebCookie(fake.a), 'declined')
  const ambiguous = fake.a + '; uin=7'
  assert.equal(await verifyQQWebIdentity(ambiguous), 'unknown')
  assert.equal(await renewQQWebCookie(ambiguous), 'declined')
  assert.equal(calls, 3)
})

test('renewal accepts any explicit nonzero business code as a failure, without broadening profile invalidation', async() => {
  let statusCode = 200
  let body
  const { verifyQQWebIdentity, renewQQWebCookie } = loader({
    '@common/utils': { log: { info() {} } },
    '@common/utils/request': { request: async() => ({ statusCode, raw: Buffer.from(JSON.stringify(body)) }) },
  })('src/main/modules/qqAccount/protocol.ts')
  for (const response of [{ code: 24 }, { code: 0, req_0: { code: 2001 } }]) {
    body = response
    assert.equal(await renewQQWebCookie(fake.a), 'declined')
    assert.equal(await verifyQQWebIdentity(fake.a), 'unknown')
  }
  for (const response of [{}, { code: 0 }, { code: 0, req_0: { code: 0 } }]) {
    body = response
    assert.equal(await renewQQWebCookie(fake.a), 'unknown')
  }
  statusCode = 500
  body = { code: 24 }
  assert.equal(await renewQQWebCookie(fake.a), 'unknown')
})

test('an unverified renewal candidate is not persisted or announced as valid', async() => {
  const before = timeCookie(-50 * 3600_000)
  const f = fixture({ cookie: before, verify: async value => value === before ? 'invalid' : 'unknown' })
  assert.equal(await f.check('startup'), false)
  assert.equal(f.writes.length, 0)
  assert.equal(f.currentCookie(), before)
  assert.notEqual(f.getSnapshot().state, 'valid')
})

test('nonrenewable credentials skip quiet checks but still verify on startup, cookie changes and auth failures', async() => {
  const checks = []
  const f = fixture({ cookie: fake.b, verify: async cookie => { checks.push(cookie); return 'valid' } })
  await f.check('startup')
  f.advance(72 * 3600_000)
  await f.check('timer')
  await f.check('foreground')
  assert.deepEqual(checks, [fake.b])
  f.move(fake.wx)
  await f.check('cookie')
  await f.check('auth')
  assert.deepEqual(checks, [fake.b, fake.wx, fake.wx])
  assert.equal(f.renewCount(), 0)
  assert.equal(f.getSnapshot().state, 'valid')
})

test('a successful renewal reply cannot dispatch a second read after leave and return to the same account', async() => {
  const dig = s => createHash('sha256').update(s).digest('hex')
  let cookie = fake.a
  let version = 1
  const current = () => ({ version, state: 'valid', cookieTag: dig(cookie), pending: false })
  const { withQQReadOnlyRetry, QQAuthenticationError } = loader({
    './ipc': {
      getQQLoginContext: async() => current(),
      reportQQAuthFailure: async() => {
        cookie = next
        const accepted = current()
        version += 2
        return accepted
      },
    },
    './cookieManager': { getCookie: () => cookie },
  })('src/renderer/utils/qqAccount.ts')
  let calls = 0
  await assert.rejects(withQQReadOnlyRetry(fake.a, async() => { calls++; throw new QQAuthenticationError() }), /登录信息已改变/)
  assert.equal(calls, 1)
})

test('a transient profile failure rechecks the rotated QQ key rather than renewing an invalidated old key', async() => {
  const before = timeCookie(-50 * 3600_000)
  let oldRevoked = false
  let candidateChecks = 0
  const f = fixture({
    cookie: before,
    renew: async cookie => {
      assert.equal(cookie, before)
      assert.equal(oldRevoked, false)
      oldRevoked = true
      return { cookie: next }
    },
    verify: async cookie => {
      if (cookie === next) return ++candidateChecks <= 2 ? 'unknown' : 'valid'
      return oldRevoked ? 'invalid' : 'valid'
    },
  })
  await f.check('startup')
  assert.equal(f.getSnapshot().state, 'unverified')
  assert.equal(f.currentCookie(), before)
  f.advance(30 * 60_000)
  await f.check('timer')
  assert.equal(f.renewCount(), 1)
  assert.equal(candidateChecks, 2)
  assert.equal(f.currentCookie(), before)
  assert.equal(f.getSnapshot().state, 'unverified')
  f.advance(30 * 60_000)
  await f.check('timer')
  assert.equal(f.renewCount(), 1)
  assert.equal(candidateChecks, 3)
  assert.equal(f.currentCookie(), next)
  assert.equal(f.getSnapshot().state, 'valid')
})

test('a provisional QQ candidate is discarded after changing accounts and returning to the original cookie', async() => {
  const before = timeCookie(-50 * 3600_000)
  let candidateChecks = 0
  let renewed = false
  const f = fixture({
    cookie: before,
    renew: async() => {
      if (renewed) return 'declined'
      renewed = true
      return { cookie: next }
    },
    verify: async cookie => {
      if (cookie === next) { candidateChecks++; return 'unknown' }
      return renewed ? 'invalid' : 'valid'
    },
  })
  await f.check('startup')
  f.move(fake.b)
  f.move(before)
  f.advance(30 * 60_000)
  await f.check('timer')
  assert.equal(candidateChecks, 1)
  assert.equal(f.writes.length, 0)
  assert.equal(f.currentCookie(), before)
})

test('QQ reads reuse the first account snapshot but still check each later page and the result', async() => {
  const cookieTag = createHash('sha256').update(fake.a).digest('hex')
  let version = 1
  const calls = []
  const { withQQReadOnlyRetry } = loader({
    './ipc': {
      getQQLoginContext: async() => {
        calls.push('context')
        return { version, cookieTag, pending: false }
      },
    },
    './cookieManager': { getCookie: () => fake.a },
  })('src/renderer/utils/qqAccount.ts')
  assert.equal(await withQQReadOnlyRetry(fake.a, async(_cookie, beforeSend) => {
    calls.push('first page')
    await beforeSend()
    calls.push('next page')
    return 2
  }), 2)
  assert.deepEqual(calls, ['context', 'first page', 'context', 'next page', 'context'])

  await assert.rejects(withQQReadOnlyRetry(fake.a, async(_cookie, beforeSend) => {
    version++
    await beforeSend()
    assert.fail('stale next page was sent')
  }), /登录信息已改变/)

  await assert.rejects(withQQReadOnlyRetry(fake.a, async() => {
    version++
    return 'old results'
  }), /登录信息已改变/)
})
