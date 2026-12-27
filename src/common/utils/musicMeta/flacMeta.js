const fs = require('fs')
const { randomUUID } = require('node:crypto')
const { pipeline } = require('node:stream/promises')
const getPicture = require('./vorbisPicture')
const FlacProcessor = require('./flac-metadata/index')

module.exports = async(filePath, { APIC, ...meta }, proxy) => {
  const data = { vorbis: { vendor: 'LX-M Music', comments: Object.keys(meta).map(key => key.toUpperCase() + '=' + (meta[key] || '')) } }
  if (APIC) data.picture = await getPicture(filePath, APIC, proxy)
  const tempPath = filePath + '.' + randomUUID() + '.lxmtemp'
  const processor = new FlacProcessor()
  processor.writeMeta(data)
  try {
    await pipeline(fs.createReadStream(filePath), processor, fs.createWriteStream(tempPath, { flags: 'wx' }))
    if (processor.tasks) throw Object.assign(new Error('Invalid or incomplete FLAC metadata'), { code: 'ERR_FLAC_METADATA' })
    // Replace directly on the same filesystem. Never unlink the original first.
    await fs.promises.rename(tempPath, filePath)
  } finally {
    await fs.promises.unlink(tempPath).catch(error => { if (error.code !== 'ENOENT') console.error(error) })
  }
}
