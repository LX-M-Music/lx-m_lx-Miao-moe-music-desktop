const { test } = require('node:test')
const assert = require('node:assert/strict')
const load = require('./helpers/load-typescript.cjs')
const { createDAV } = require('./helpers/webdav-fixture.cjs')

const qq = (key, id = 7, extra = '') => `uin=${id}; qqmusic_key=${key}; psrf_qqopenid=open; psrf_qqaccess_token=grant; psrf_qqrefresh_token=refresh${extra}`
const wy = key => 'MUSIC_U=' + key
const kg = (key, id = 7) => `userid=${id}; token=${key}; mid=dev`
const valid = (accountId, accountKind) => ({ status: 'valid', identity: { accountId: String(accountId), ...(accountKind ? { accountKind } : {}) } })
const protocol = load()('src/common/webdavCookie.ts')
const envelope = (cookies, loggedOut = {}, extra = {}) => JSON.stringify({ version: '3', lastModified: 1, data: { cookies, loggedOut, ...extra } })
const parse = text => JSON.parse(text).data

const fixture = async(t, credentials = {}, verify) => {
  const dav = await createDAV()
  t.after(() => dav.close())
  const file = '/dav/LX_Music/cookies.json'
  const desktop = '/dav/lx-music/lxm_cookies.json'
  dav.directories.add('/dav/LX_Music/')
  dav.directories.add('/dav/lx-music/')
  let saved = {}
  const writes = []
  const proofs = []
  const versions = { tx:0, wy:0, kg:0 }
  const previous = global.lx
  const setting = {
    'cookie.tx': '', 'cookie.wy': '', 'cookie.kg': '', 'cookie.kw':'private-desktop',
    'sync.webdav.enable':true, 'sync.webdav.autoSync':true, 'sync.webdav.cookies':true,
    'sync.webdav.cookiesWithMobile':true, 'sync.webdav.url':dav.config.url,
    'sync.webdav.username':dav.config.username, 'sync.webdav.password':dav.config.password,
    'sync.webdav.directory':dav.config.directory, 'sync.webdav.playlistsDirectory':'LX_Music',
    ...credentials,
  }
  const app = {
    cookieCredential:p=>({ version:versions[p], cookie:setting['cookie.'+p], pending:false }),
    update_config:async(changes, canApply, rotate)=>{
      if (canApply && !canApply(setting)) return false
      for (const [key,value] of Object.entries(changes)) {
        if (rotate || !canApply) versions[key.slice(7)]++
        setting[key] = value
      }
      writes.push(changes)
      return true
    },
    qq_cookie_committed:()=>{},
  }
  global.lx={ appSetting:setting, event_app:app }
  t.after(()=>{global.lx=previous})
  const loader=load({
    '@main/utils/store': { default: () => ({get:key=>structuredClone(saved[key]), update:async fn=>{saved=structuredClone(fn(structuredClone(saved)))}}), __esModule:true },
    '@common/constants': { LIST_IDS:{}, QUALITYS:[] },
    '@common/defaultSetting': { default:{}, __esModule:true },
    './cookieIdentity': { verifyCookieIdentity:async(p, cookie)=>{
      proofs.push([p,cookie])
      if (verify) return verify(p,cookie)
      if (cookie.includes('expired')) return {status:'invalid'}
      if (cookie.includes('network')) return {status:'unknown'}
      if (p==='tx') return valid(cookie.match(/uin=(\d+)/)[1], 'qq')
      if (p==='kg') return valid(protocol.readKugouCredential(cookie).userid)
      return valid(cookie.includes('another-account') ? '8' : '7')
    }},
  })
  const api=loader('src/main/modules/webdav/mobileCookies.ts')
  const {createClient}=loader('src/main/modules/webdav/client.ts')
  const {hash}=loader('src/main/modules/webdav/data.ts')
  const client=createClient({...dav.config,directory:'LX_Music'}, 'cookies.json')
  const target=hash(client.identity)
  return { ...api, dav, file, desktop, setting, target, client, writes, proofs,
    record:()=>structuredClone(saved), version:p=>versions[p], move:(p,cookie)=>{versions[p]++;setting['cookie.'+p]=cookie},
    seed:(cookies,logout,extra)=>dav.files.set(file,envelope(cookies,logout,extra)),
    sync:(extra={})=>api.syncCookieFile({client,target,mode:'sync',isCurrent:()=>true,...extra}),
  }
}

test('desktop KG nested credentials are losslessly portable to LXX flat credentials', () => {
  const raw = 'KuGoo=KugooID=7&t=token-1&a_id=1010; kg_mid=dev; extra=unrelated'
  const result = protocol.projectCookie('kg', raw)
  assert.equal(result.kind,'cookie')
  assert.match(result.cookie,/KuGoo=KugooID=7&t=token-1/)
  assert.match(result.cookie,/userid=7; token=token-1/)
  assert.match(result.cookie,/extra=unrelated/)
  assert.equal(protocol.readKugouCredential(kg('flat')).token,'flat')
  assert.equal(protocol.projectCookie('kg', raw+'; userid=8').kind,'invalid')
  assert.equal(protocol.projectCookie('kg', raw+'; token=someone-else').kind,'invalid')
  assert.equal(protocol.projectCookie('tx','uin=7; qqmusic_key=key; refresh_key=phone').kind,'native')
})

test('one conditional upload preserves unrelated mobile and desktop-only fields; identical next round is zero PUT and zero validation', async t=>{
  const f=await fixture(t,{'cookie.tx':qq('new'),'cookie.wy':wy('new'),'cookie.kg':kg('new')})
  f.seed({'common.xiaomi_cookie':'untouched','common.wy_serpapi_key':'untouched2','cookie.kw':'remote-private'}, {other:{accountId:'9'}}, {extra:'keep'})
  const a=await f.sync()
  assert.equal(a.uploaded,true)
  const cloud=parse(f.dav.files.get(f.file))
  assert.equal(cloud.cookies['common.tx_cookie'],qq('new'))
  assert.equal(cloud.cookies['common.tx_cookie_source'],'web')
  assert.equal(cloud.cookies['common.wy_cookie'],wy('new'))
  assert.equal(cloud.cookies['common.kg_cookie'],kg('new'))
  assert.equal(cloud.cookies['common.xiaomi_cookie'],'untouched')
  assert.equal(cloud.cookies['cookie.kw'],'remote-private')
  assert.equal(cloud.loggedOut.other.accountId,'9')
  assert.equal(cloud.extra,'keep')
  assert.equal(f.proofs.length,3)
  const puts=f.dav.requests.filter(r=>r.method==='PUT').length
  await f.sync()
  assert.equal(f.proofs.length,3)
  assert.equal(f.dav.requests.filter(r=>r.method==='PUT').length,puts)
  assert.equal(f.setting['cookie.kw'],'private-desktop')
  assert(!JSON.stringify(f.record()).includes(qq('new')))
})

test('different accounts cause only a platform conflict, same-account cloud fallback and later one-sided change', async t=>{
  const f=await fixture(t,{'cookie.tx':qq('local'),'cookie.wy':wy('local')})
  f.seed({'common.tx_cookie':qq('remote',8),'common.tx_cookie_source':'web','common.wy_cookie':wy('remote'),'common.kg_cookie':kg('remote')})
  const a=await f.sync()
  assert.equal(a.downloaded,true)
  assert.equal(f.setting['cookie.wy'],wy('remote'))
  assert.equal(f.setting['cookie.kg'],kg('remote'))
  assert.equal(f.setting['cookie.tx'],qq('local'))
  assert.equal(a.conflicts.length,1)
  assert.equal(a.conflicts[0].platform,'tx')
  assert(!JSON.stringify(a.conflicts).includes('qqmusic_key='))
  f.move('wy',wy('newer'))
  const b=await f.sync()
  assert.equal(b.uploaded,true)
  assert.equal(parse(f.dav.files.get(f.file)).cookies['common.wy_cookie'],wy('newer'))
  const c=await f.sync({mode:'resolve',choices:{tx:'remote'},expected:a.conflicts})
  assert.equal(c.downloaded,true)
  assert.equal(f.setting['cookie.tx'],qq('remote',8))
  assert.equal(f.getCookieConflicts(f.target).length,0)
})

test('changed conflict choice cannot write stale local or cloud credential', async t=>{
  const f=await fixture(t,{'cookie.tx':qq('local')})
  f.seed({'common.tx_cookie':qq('remote',8),'common.tx_cookie_source':'web'})
  const a=await f.sync()
  f.seed({'common.tx_cookie':qq('different',9),'common.tx_cookie_source':'web'})
  const b=await f.sync({mode:'resolve',choices:{tx:'local'},expected:a.conflicts})
  assert.equal(b.failed,true)
  assert.equal(b.error,'remote_changed')
  assert.equal(f.setting['cookie.tx'],qq('local'))
  assert.equal(parse(f.dav.files.get(f.file)).cookies['common.tx_cookie'],qq('different',9))
  assert.equal(f.dav.requests.filter(r=>r.method==='PUT').length,0)
})

test('explicit logout is propagated once and receiving same-account logout does not revive old login', async t=>{
  const f=await fixture(t,{'cookie.tx':qq('old'),'cookie.wy':wy('old')})
  f.seed({'common.tx_cookie':qq('old'),'common.tx_cookie_source':'web','common.wy_cookie':wy('old')})
  await f.sync()
  await f.clearWebDAVCookie('tx')
  assert.equal(f.setting['cookie.tx'],'')
  await f.sync()
  let cloud=parse(f.dav.files.get(f.file))
  assert.deepEqual(cloud.loggedOut.tx,{accountId:'7',accountKind:'qq'})
  assert.equal(cloud.cookies['common.tx_cookie'],undefined)
  const writes=f.dav.requests.filter(r=>r.method==='PUT').length
  await f.sync()
  assert.equal(f.dav.requests.filter(r=>r.method==='PUT').length,writes)
  f.seed(cloud.cookies,{...cloud.loggedOut,wy:{accountId:'7'}})
  const b=await f.sync()
  assert.equal(f.setting['cookie.wy'],'')
  assert.equal(b.downloaded,true)
  assert.equal(f.dav.requests.filter(r=>r.method==='PUT').length,writes)
})

test('QQ observed predecessor renewal writes one scoped file, preserves intervening other platform on 412', async t=>{
  const f=await fixture(t,{'cookie.tx':qq('old'),'cookie.wy':wy('old')})
  f.seed({'common.tx_cookie':qq('old'),'common.tx_cookie_source':'web','common.wy_cookie':wy('old')})
  const context=await f.syncConfiguredCookies('tx',()=>true)
  assert.equal(context.conflict,false)
  assert.equal(f.dav.requests.filter(r=>r.method==='GET').length,1)
  await f.noteQQRenewal(context,qq('old'),qq('renewed'),{accountId:'7',accountKind:'qq'})
  f.setting['cookie.tx']=qq('renewed')
  const latest=parse(f.dav.files.get(f.file))
  f.seed({...latest.cookies,'common.wy_cookie':wy('other-device')})
  const result=await f.publishQQRenewal(context,qq('old'),qq('renewed'),{accountId:'7',accountKind:'qq'})
  assert.equal(result.uploaded,true)
  assert.equal(parse(f.dav.files.get(f.file)).cookies['common.tx_cookie'],qq('renewed'))
  assert.equal(parse(f.dav.files.get(f.file)).cookies['common.wy_cookie'],wy('other-device'))
  assert.equal(f.dav.requests.filter(r=>r.method==='GET').length,2)
  assert.equal(f.dav.requests.filter(r=>r.method==='PUT').length,2)
  assert.equal(f.proofs.length,0)
})

test('missing cloud after successful round and offline read do not overwrite local or report empty success', async t=>{
  const f=await fixture(t,{'cookie.tx':qq('old')})
  f.seed({'common.tx_cookie':qq('old'),'common.tx_cookie_source':'web'})
  await f.sync()
  f.dav.files.delete(f.file)
  await assert.rejects(f.sync(),error=>error.code==='missing_remote')
  assert.equal(f.setting['cookie.tx'],qq('old'))
  assert.equal(f.dav.requests.filter(r=>r.method==='PUT').length,0)
})

test('shared and independent cookie targets never share filenames or baselines', async t=>{
  const f=await fixture(t,{'cookie.tx':qq('old')})
  f.seed({'common.tx_cookie':qq('old'),'common.tx_cookie_source':'web'})
  await f.sync()
  f.setting['sync.webdav.cookiesWithMobile']=false
  const a=await f.syncConfiguredCookies('tx',()=>true)
  assert.notEqual(a.target,f.target)
  assert(f.dav.requests.some(r=>r.path===f.desktop))
  assert.equal(f.dav.files.has(f.desktop),false) // preflight does not upload the old key
  assert.equal(f.dav.files.has(f.file),true)
})

test('overlapping normal sync and QQ preflight reuse one GET and defer old QQ upload', async t=>{
  const f=await fixture(t,{'cookie.tx':qq('old'),'cookie.wy':wy('old')})
  f.seed({'common.tx_cookie':qq('old'),'common.tx_cookie_source':'web','common.wy_cookie':wy('old')})
  await f.sync()
  f.move('tx',qq('local-first'))
  f.move('wy',wy('local-first'))
  let begin, release
  const entered=new Promise(r=>{begin=r})
  const waiting=new Promise(r=>{release=r})
  const start=f.dav.requests.length
  f.dav.control.beforeRequest=async request=>{
    if (request.method==='GET') { begin(); await waiting }
  }
  const normal=f.sync()
  await entered
  const preflight=f.syncConfiguredCookies('tx',()=>true)
  release()
  const [a,context]=await Promise.all([normal,preflight])
  assert.equal(a.uploaded,true)
  assert.equal(context.deferredUpload,true)
  assert.equal(f.dav.requests.slice(start).filter(r=>r.method==='GET').length,1)
  const data=parse(f.dav.files.get(f.file))
  assert.equal(data.cookies['common.tx_cookie'],qq('old'))
  assert.equal(data.cookies['common.wy_cookie'],wy('local-first'))
  context.finish()
})

test('overlapping ordinary round waits for preflight GET and reuses its read without sending stale QQ', async t=>{
  const f=await fixture(t,{'cookie.tx':qq('old'),'cookie.wy':wy('old')})
  f.seed({'common.tx_cookie':qq('old'),'common.tx_cookie_source':'web','common.wy_cookie':wy('old')})
  await f.sync()
  f.move('tx',qq('local-first'))
  f.move('wy',wy('local-first'))
  let begin,release
  const entered=new Promise(r=>{begin=r})
  const waiting=new Promise(r=>{release=r})
  f.dav.control.beforeRequest=async request=>{if(request.method==='GET'){begin();await waiting}}
  const start=f.dav.requests.length
  const preflight=f.syncConfiguredCookies('tx',()=>true)
  await entered
  const ordinary=f.sync()
  release()
  const [context,result]=await Promise.all([preflight,ordinary])
  assert.equal(result.uploaded,true)
  assert.equal(f.dav.requests.slice(start).filter(r=>r.method==='GET').length,1)
  assert.equal(parse(f.dav.files.get(f.file)).cookies['common.tx_cookie'],qq('old'))
  assert.equal(parse(f.dav.files.get(f.file)).cookies['common.wy_cookie'],wy('local-first'))
  context.finish()
})

test('QQ preflight adopted newer verified key before due check, with no duplicate verification or renewal', async()=>{
  const {createQQAccountCoordinator}=load()('src/main/modules/qqAccount/coordinator.ts')
  const now=1760000000000
  const previous=qq('old',7,'; psrf_musickey_createtime=' + (now/1000-72*3600))
  const newer=qq('new',7,'; psrf_musickey_createtime=' + now/1000 + '; keyExpiresIn=259200')
  let credential={version:1,cookie:previous,pending:false}
  let renews=0, verifies=0, preflights=0
  const service=createQQAccountCoordinator({
    read:()=>credential, verify:async()=>{verifies++;return 'valid'},
    renew:async()=>{renews++;return 'declined'},
    prepareRenewal:async()=>{preflights++;credential={...credential,cookie:newer};return {conflict:false,proof:valid(7,'qq'),publish:async()=>{}}},
    persist:async()=>false, notify:()=>{},log:()=>{},now:()=>now,
  })
  await service.check('startup')
  assert.equal(preflights,1)
  assert.equal(renews,0)
  assert.equal(verifies,0)
  assert.equal(credential.cookie,newer)
  assert.equal(service.getSnapshot().state,'valid')
})

test('after QQ conflict selection resumes due check, validated renewal records before saving and publishes after saving', async()=>{
  const {createQQAccountCoordinator}=load()('src/main/modules/qqAccount/coordinator.ts')
  const now=1760000000000
  const expired=qq('stale',7,'; psrf_musickey_createtime=' + (now/1000-72*3600))
  let credential={version:1,cookie:expired,pending:false}
  let blocked=true
  const order=[]
  const service=createQQAccountCoordinator({
    read:()=>credential, verify:async()=>{throw Error('unexpected old-profile request')},
    verifyProof:async()=>{order.push('verify-result');return {result:'valid',accountId:'7'}},
    prepareRenewal:async()=>{order.push('preflight');return {conflict:blocked,proof:valid(7,'qq'),
      beforePersist:async()=>{order.push('record-intent'); assert.equal(credential.cookie,expired)},
      publish:async()=>{order.push('publish');assert.equal(credential.cookie,qq('new'))}}},
    renew:async()=>{order.push('renew');return {cookie:qq('new')}},
    persist:async(_,cookie)=>{order.push('persist');credential={...credential,cookie};return true},
    notify:()=>{},log:()=>{},now:()=>now,
  })
  await service.check('startup')
  assert.deepEqual(order,['preflight'])
  blocked=false
  await service.check('cookie',undefined,expired)
  assert.deepEqual(order,['preflight','preflight','renew','verify-result','record-intent','persist','publish'])
})

test('isolated NetEase validator accepts EAPI raw JSON form response, rejects expired login and untrusted identity',async()=>{
  let body='{"code":200,"account":{"id":7}}'
  const seen=[]
  const validator=load({
    '@common/utils/request':{request:async(url,options)=>{seen.push({url,options});return {statusCode:200,body}}},
    '../qqAccount/protocol':{verifyQQWebIdentity:async()=> 'unknown'},
  })('src/main/modules/webdav/cookieIdentity.ts')
  assert.deepEqual(await validator.verifyCookieIdentity('wy',wy('fixture')),valid(7))
  assert.equal(seen[0].url,'https://interfacepc.music.163.com/eapi/nuser/account/get')
  assert.equal(seen[0].options.maxRedirect,0)
  assert.match(seen[0].options.headers.Cookie,/MUSIC_U=fixture/)
  body='{"code":301}'
  assert.equal((await validator.verifyCookieIdentity('wy',wy('fixture'))).status,'invalid')
  body='{"code":200,"account":{}}'
  assert.equal((await validator.verifyCookieIdentity('wy',wy('fixture'))).status,'unknown')
})

test('equal new account must not inherit old verified identity; explicit logout marks the actual new account', async t=>{
  const f=await fixture(t,{'cookie.tx':qq('old',7)})
  f.seed({'common.tx_cookie':qq('old',7),'common.tx_cookie_source':'web'})
  // Establish a positively verified pair via differing, same-account credentials.
  f.seed({'common.tx_cookie':qq('old-verified',7),'common.tx_cookie_source':'web'})
  await f.sync()
  assert.equal(f.setting['cookie.tx'],qq('old-verified',7))
  assert.equal(f.record().cookieTargets[f.target].platforms.tx.identity.accountId,'7')
  f.move('tx',qq('new-account',8))
  f.seed({'common.tx_cookie':qq('new-account',8),'common.tx_cookie_source':'web'})
  const before=f.proofs.length
  await f.sync()
  assert.equal(f.proofs.length,before,'equal Cookie should not cause validation')
  assert.equal(f.record().cookieTargets[f.target].platforms.tx.identity,undefined)
  await f.clearWebDAVCookie('tx')
  assert.equal(f.proofs.length,before+1,'explicit logout verifies account when previous proof is for another Cookie')
  await f.sync()
  const remote=parse(f.dav.files.get(f.file))
  assert.deepEqual(remote.loggedOut.tx,{accountId:'8',accountKind:'qq'})
  assert.equal(remote.cookies['common.tx_cookie'],undefined)
})

test('downloading a valid old account over a new invalid account advances QQ generation', async t=>{
  const f=await fixture(t,{'cookie.tx':qq('old',7)})
  f.seed({'common.tx_cookie':qq('old-verified',7),'common.tx_cookie_source':'web'})
  await f.sync()
  assert.equal(f.record().cookieTargets[f.target].platforms.tx.identity.accountId,'7')
  f.move('tx',qq('expired-new-account',8))
  const before=f.version('tx')
  const outcome=await f.sync()
  assert.equal(outcome.downloaded,true)
  assert.equal(f.setting['cookie.tx'],qq('old-verified',7))
  assert.equal(f.version('tx'),before+1,'unverified new B cannot borrow verified old A identity to preserve generation')
})

test('known expired credentials, native login and converged equal values clear obsolete conflicts without overwriting', async t=>{
  const f=await fixture(t,{'cookie.tx':qq('local',7)})
  f.seed({'common.tx_cookie':qq('remote',8),'common.tx_cookie_source':'web'})
  assert.equal((await f.sync()).conflicts.length,1)
  f.move('tx',qq('expired-local',7))
  f.seed({'common.tx_cookie':qq('expired-remote',8),'common.tx_cookie_source':'web'})
  assert.equal((await f.sync()).conflicts.length,0)
  assert.equal(f.getCookieConflicts(f.target).length,0)
  f.move('tx',qq('local',7))
  f.seed({'common.tx_cookie':qq('remote',8),'common.tx_cookie_source':'web'})
  assert.equal((await f.sync()).conflicts.length,1)
  f.move('tx','uin=7; qqmusic_key=phone; refresh_key=native')
  assert.equal((await f.sync()).conflicts.length,0)
  assert.equal(f.getCookieConflicts(f.target).length,0)
  f.move('tx',qq('local',7))
  assert.equal((await f.sync()).conflicts.length,1)
  f.seed({'common.tx_cookie':qq('local',7),'common.tx_cookie_source':'web'})
  assert.equal((await f.sync({mode:'inspect'})).conflicts.length,0)
  assert.equal(f.getCookieConflicts(f.target).length,0)
  assert.equal(f.dav.requests.filter(r=>r.method==='PUT').length,0)
})

test('network validation failure during conflict resolution retains current credentials and old conflict', async t=>{
  let offline=false
  const f=await fixture(t,{'cookie.tx':qq('local',7)},async(_,cookie)=>{
    if (offline && cookie.includes('qqmusic_key=local')) return {status:'unknown'}
    return valid(cookie.match(/uin=(\d+)/)[1],'qq')
  })
  f.seed({'common.tx_cookie':qq('remote',8),'common.tx_cookie_source':'web'})
  const first=await f.sync()
  assert.equal(first.conflicts.length,1)
  offline=true
  const next=await f.sync({mode:'resolve',choices:{tx:'remote'},expected:first.conflicts})
  assert.equal(next.failed,true)
  assert.equal(next.conflicts.length,1)
  assert.equal(f.setting['cookie.tx'],qq('local',7))
  assert.equal(f.getCookieConflicts(f.target).length,1)
  assert.equal(f.dav.requests.filter(r=>r.method==='PUT').length,0)
})

test('normal sync joining a failing QQ preflight shares its one bounded transport retry', async t=>{
  const f=await fixture(t,{'cookie.tx':qq('old')})
  let begin,release
  const entered=new Promise(r=>{begin=r})
  const waiting=new Promise(r=>{release=r})
  f.dav.control.beforeRequest=async(req,res)=>{
    if(req.method==='GET') {begin();await waiting;res.writeHead(503).end();return true}
  }
  const preflight=f.syncConfiguredCookies('tx',()=>true)
  await entered
  const normal=f.sync()
  release()
  const [context,result]=await Promise.all([preflight,normal])
  assert.equal(result.failed,true)
  assert.equal(result.error,'http')
  assert.equal(f.dav.requests.filter(r=>r.method==='GET').length,2)
  context.finish()
  // A later user operation tries again normally.
  f.dav.control.beforeRequest=null
  f.seed({'common.tx_cookie':qq('old'),'common.tx_cookie_source':'web'})
  assert.equal((await f.sync()).failed,false)
  assert.equal(f.dav.requests.filter(r=>r.method==='GET').length,3)
})

test('manual upload never downloads remote logout; manual download never uploads local logout; normal sync still applies them', async t => {
  const f = await fixture(t, {'cookie.wy':wy('local'), 'cookie.kg':kg('local')})
  f.seed({'common.kg_cookie':kg('cloud')}, {wy:{accountId:'7'}})
  const upload = await f.sync({mode:'upload'})
  assert.deepEqual(upload.skipped,['wy'])
  assert.equal(upload.downloaded,false)
  assert.equal(upload.uploaded,true)
  assert.equal(f.setting['cookie.wy'],wy('local'))
  assert.deepEqual(parse(f.dav.files.get(f.file)).loggedOut.wy,{accountId:'7'})
  await f.clearWebDAVCookie('kg')
  const before = f.dav.requests.filter(r=>r.method==='PUT').length
  const download = await f.sync({mode:'download'})
  assert.deepEqual(download.skipped,['kg'])
  assert.equal(download.uploaded,false)
  assert.equal(download.downloaded,true)
  assert.equal(f.setting['cookie.wy'],'')
  assert.equal(f.setting['cookie.kg'],'')
  assert.equal(f.dav.requests.filter(r=>r.method==='PUT').length,before)
  assert.equal(parse(f.dav.files.get(f.file)).cookies['common.kg_cookie'],kg('local'))
  const sync = await f.sync()
  assert.equal(sync.uploaded,true)
  assert.deepEqual(parse(f.dav.files.get(f.file)).loggedOut.kg,{accountId:'7'})
})

test('offline logout without verified identity can be kept locally without writing or repeating the same conflict', async t => {
  let offline=true
  const f=await fixture(t,{'cookie.wy':wy('local')},async()=>offline ? {status:'unknown'} : valid(7))
  f.seed({'common.wy_cookie':wy('cloud')})
  await f.clearWebDAVCookie('wy')
  assert.equal(f.setting['cookie.wy'],'')
  assert.equal(f.record().cookieTargets[f.target].platforms.wy.intent.identity,undefined)
  offline=false
  const result=await f.sync()
  assert.equal(result.conflicts.length,1)
  assert.equal(result.conflicts[0].localMissing,false)
  assert.equal(result.conflicts[0].remoteMissing,false)
  const resolved=await f.sync({mode:'resolve',choices:{wy:'local'},expected:result.conflicts})
  assert.equal(resolved.failed,false)
  assert.equal(resolved.uploaded,false)
  assert.equal(resolved.downloaded,false)
  assert.equal(f.getCookieConflicts(f.target).length,0)
  assert.equal(f.setting['cookie.wy'],'')
  assert.equal(parse(f.dav.files.get(f.file)).cookies['common.wy_cookie'],wy('cloud'))
  const record=f.record()
  assert.equal(record.cookieTargets[f.target].platforms.wy.intent.kind,'logout')
  assert.equal((await f.sync()).conflicts.length,0)
  assert.deepEqual(f.record(),record)
  assert.equal(f.dav.requests.filter(r=>r.method==='PUT').length,0)
  f.seed({'common.wy_cookie':wy('cloud-new')})
  assert.equal((await f.sync()).conflicts.length,1,'a changed cloud credential must be offered again')
})

test('manual download does not accidentally publish a pending QQ renewal', async t => {
  const f=await fixture(t,{'cookie.tx':qq('old')})
  f.seed({'common.tx_cookie':qq('old'),'common.tx_cookie_source':'web'})
  const context=await f.syncConfiguredCookies('tx',()=>true)
  await f.noteQQRenewal(context,qq('old'),qq('new'),{accountId:'7',accountKind:'qq'})
  f.setting['cookie.tx']=qq('new')
  context.finish()
  const result=await f.sync({mode:'download'})
  assert.equal(result.uploaded,false)
  assert.equal(result.downloaded,false)
  assert.deepEqual(result.skipped,['tx'])
  assert.equal(f.setting['cookie.tx'],qq('new'))
  assert.equal(parse(f.dav.files.get(f.file)).cookies['common.tx_cookie'],qq('old'))
  assert.equal(f.dav.requests.filter(r=>r.method==='PUT').length,0)
})

test('renewal publication never downloads a concurrent newer same-account cloud credential', async t => {
  const f=await fixture(t,{'cookie.tx':qq('old')})
  f.seed({'common.tx_cookie':qq('old'),'common.tx_cookie_source':'web'})
  const context=await f.syncConfiguredCookies('tx',()=>true)
  const renewed=qq('new',7,'; psrf_musickey_expiresAt=2000000000')
  const cloudNewer=qq('cloud-newer',7,'; psrf_musickey_expiresAt=2100000000')
  const proof={accountId:'7',accountKind:'qq'}
  await f.noteQQRenewal(context,qq('old'),renewed,proof)
  f.setting['cookie.tx']=renewed
  f.seed({'common.tx_cookie':cloudNewer,'common.tx_cookie_source':'web'})
  const result=await f.publishQQRenewal(context,qq('old'),renewed,proof)
  assert.equal(result.uploaded,false)
  assert.equal(result.downloaded,false)
  assert.equal(f.setting['cookie.tx'],renewed)
  assert.equal(parse(f.dav.files.get(f.file)).cookies['common.tx_cookie'],cloudNewer)
  assert.equal((await f.sync()).downloaded,true)
  assert.equal(f.setting['cookie.tx'],cloudNewer)
})

test('manual download cannot overwrite a local QQ renewal when the earlier preflight GET failed', async t => {
  const f=await fixture(t,{'cookie.tx':qq('old')})
  f.seed({'common.tx_cookie':qq('old'),'common.tx_cookie_source':'web'})
  f.dav.control.beforeRequest=async(req,res)=>{
    if(req.method==='GET') {res.writeHead(503).end();return true}
  }
  const context=await f.syncConfiguredCookies('tx',()=>true)
  assert.equal(context.observedRemote,undefined)
  assert.equal(f.dav.requests.filter(r=>r.method==='GET').length,2)
  await f.noteQQRenewal(context,qq('old'),qq('new'),{accountId:'7',accountKind:'qq'})
  f.setting['cookie.tx']=qq('new')
  context.finish()
  f.dav.control.beforeRequest=null
  const result=await f.sync({mode:'download'})
  assert.equal(result.uploaded,false)
  assert.equal(result.downloaded,false)
  assert.deepEqual(result.skipped,['tx'])
  assert.equal(f.setting['cookie.tx'],qq('new'))
  assert.equal(parse(f.dav.files.get(f.file)).cookies['common.tx_cookie'],qq('old'))
  assert.equal(f.dav.requests.filter(r=>r.method==='PUT').length,0)
  assert.equal(f.proofs.length,2,'both credentials are verified after an unobserved preflight')
  const ordinary=await f.sync()
  assert.equal(ordinary.uploaded,true)
  assert.equal(parse(f.dav.files.get(f.file)).cookies['common.tx_cookie'],qq('new'))
})
