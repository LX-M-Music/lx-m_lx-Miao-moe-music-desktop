import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getDownloadQualityOptions, getUnconfirmedQualities } from '../src/renderer/components/common/downloadQuality.js'

test('declared source tiers are all offered and metadata only fills sizes', () => {
  const info = {
    meta: {
      qualitys: [{ type: '128k' }, { type: '320k' }],
      _qualitys: { '320k': { size: '6 MB' }, flac: { size: '21 MB' }, hires: { size: '72 MB' }, wav: {} },
    },
  }
  const declared = ['hires', 'flac', '128k', '320k', 'atmos', 'atmos']
  const options = getDownloadQualityOptions(info, declared)
  assert.deepEqual(options.map(item => item.type), ['128k', '320k', 'flac', 'hires', 'atmos'])
  assert.deepEqual(options.map(item => item.size), [null, '6 MB', '21 MB', '72 MB', null])
  assert.deepEqual(getUnconfirmedQualities(declared, options), [])
})

test('declared tiers stay selectable even when detailed metadata only has low tiers', () => {
  const declared = ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master']
  const options = getDownloadQualityOptions({ meta: { _full: true, _qualitys: { flac: {}, '320k': {}, '128k': {} } } }, declared)
  assert.deepEqual(options.map(item => item.type), ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master'])
  assert.deepEqual(getUnconfirmedQualities(declared, options), [])
  assert.deepEqual(getDownloadQualityOptions({}, []), [])
  assert.deepEqual(getDownloadQualityOptions({}, undefined), [])
})

test('metadata tiers that the source did not declare are not offered', () => {
  const info = {
    meta: {
      qualitys: [{ type: '128k', size: '3 MB' }, { type: '320k', size: '9 MB' }, { type: 'flac', size: '25 MB' }],
      _qualitys: { '128k': { size: '3 MB' }, '320k': { size: '9 MB' }, flac: { size: '25 MB' } },
    },
  }
  const options = getDownloadQualityOptions(info, ['128k', 'flac', 'not-a-quality'])
  assert.deepEqual(options.map(item => item.type), ['128k', 'flac'])
  assert.deepEqual(options.map(item => item.size), ['3 MB', '25 MB'])
})

test('empty source declaration falls back to song metadata tiers instead of blank dialog', () => {
  assert.deepEqual(getDownloadQualityOptions({}, []), [])
  assert.deepEqual(getDownloadQualityOptions({ meta: { _qualitys: { flac: { size: '1 MB' } } } }, []).map(q => q.type), ['flac'])
  assert.deepEqual(getUnconfirmedQualities([], []), [])
})
