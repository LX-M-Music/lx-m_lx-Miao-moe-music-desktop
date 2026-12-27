import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getDownloadQualityOptions, getUnconfirmedQualities } from '../src/renderer/components/common/downloadQuality.js'

test('combine compact lists and indexed qualities without duplicates', () => {
  const info = { meta: {
    qualitys: [{ type: '128k' }, { type: '320k' }],
    _qualitys: { '320k': { size: '6 MB' }, flac: { size: '21 MB' }, hires: { size: '72 MB' }, wav: {} },
  } }
  const declared = ['hires', 'flac', '128k', '320k', 'atmos', 'atmos']
  const options = getDownloadQualityOptions(info, declared)
  assert.deepEqual(options.map(item => item.type), ['128k', '320k', 'flac', 'hires'])
  assert.equal(options[1].size, '6 MB')
  assert.deepEqual(getUnconfirmedQualities(declared, options), ['atmos'])
})

test('do not offer unconfirmed tiers as verified on detailed tracks', () => {
  const declared = ['128k', '320k', 'flac', 'hires', 'atmos', 'atmos_plus', 'master']
  const options = getDownloadQualityOptions({ meta: { _full: true, _qualitys: { flac: {}, '320k': {}, '128k': {} } } }, declared)
  assert.deepEqual(options.map(item => item.type), ['128k', '320k', 'flac'])
  assert.deepEqual(getUnconfirmedQualities(declared, options), ['hires', 'atmos', 'atmos_plus', 'master'])
  assert.deepEqual(getDownloadQualityOptions({}, []), [])
})
