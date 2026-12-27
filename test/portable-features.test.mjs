import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activeApi, activeIds, selectedApi } from '../src/common/sourceRoutes.ts'
import { playlistCards } from '../src/renderer/utils/musicSdk/mg/playlistCards.js'
import { playlistDescription } from '../src/renderer/utils/playlistDescription.ts'
import { openPrivate, sealPrivate } from '../src/main/modules/webdav/privateEnvelope.ts'

test('independent source selection, legacy inheritance and account priority', () => {
  const settings = { 'common.apiSource': 'user_api_default', 'common.apiSource.tx': 'user_api_extra', 'common.apiSource.kg': 'temp' }
  assert.deepEqual(activeIds(settings), ['user_api_default', 'user_api_extra'])
  assert.equal(activeApi(settings, 'wy'), 'user_api_default')
  assert.equal(activeApi(settings, 'kg'), 'temp')
  settings['common.accountFirst.tx'] = true
  assert.equal(activeApi(settings, 'tx'), 'temp')
  assert.equal(selectedApi(settings, 'tx'), 'user_api_extra')
  assert.deepEqual(activeIds(settings), ['user_api_default'])
  settings['common.accountFirst.tx'] = false
  assert.equal(activeApi(settings, 'tx'), 'user_api_extra')
  assert.equal(activeApi(settings, 'unknown'), 'temp')
})

test('render breaks but never interpret arbitrary markup', () => {
  for (const br of ['<br>', '<BR />', '&lt;br/&gt;', '&amp;lt;br&amp;gt;', '&#60;br&#62;', '\\n', '\r\n']) {
    assert.equal(playlistDescription(`A${br}B`), 'A\nB')
  }
  assert.equal(playlistDescription('A&amp;B'), 'A&amp;B')
})

test('only real, unique playlist IDs survive nested discovery cards', () => {
  const valid = { resType: 2021, resId: 123, txt: '歌单' }
  const banners = ['匠心企划', '编辑推荐', '歌单百宝箱'].map(txt => ({ txt, logEvent: { resourceId: 456 } }))
  const cards = playlistCards([...banners, { contents: [valid, valid, { ...valid, resType: 9 }, { ...valid, resId: '0' }] }])
  assert.deepEqual(cards.map(card => card.id), ['123'])
})

test('private WebDAV envelopes are randomized and bound to one category', async() => {
  const secret = 'only a test passphrase'
  const data = 'not-a-real-credential'
  const sealed = await sealPrivate(secret, 'wy', data)
  assert(!sealed.includes(data))
  assert.notEqual(await sealPrivate(secret, 'wy', data), sealed)
  assert.equal(await openPrivate(secret, 'wy', sealed), data)
  await assert.rejects(openPrivate(secret, 'lx', sealed))
  await assert.rejects(openPrivate('incorrect passphrase', 'wy', sealed))
})
