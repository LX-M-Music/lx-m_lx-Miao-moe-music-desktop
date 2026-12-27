const fs = require('node:fs')
const { randomUUID } = require('node:crypto')
const { pipeline } = require('node:stream/promises')
const Picture = require('./flac-metadata/lib/MetaDataBlockPicture')
const getPicture = require('./vorbisPicture')

const MAX_COMMENT = 32 * 1024 * 1024
const invalid = () => { throw Object.assign(new Error('Invalid or unsupported Ogg stream'), { code: 'ERR_OGG_METADATA' }) }

// Ogg uses the non-reflected CRC-32 polynomial with an initial value of zero.
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let crc = i << 24
  for (let j = 0; j < 8; j++) crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0)
  return crc
})
const checksum = page => {
  page.writeUInt32LE(0, 22)
  let crc = 0
  for (let i = 0; i < page.length; i++) crc = (crc << 8) ^ crcTable[(crc >>> 24) ^ page[i]]
  return crc >>> 0
}
const number = value => {
  const out = Buffer.alloc(4)
  out.writeUInt32LE(value)
  return out
}

const replaceComments = (packet, signature, fields) => {
  if (packet.toString('latin1', 0, signature.length) !== signature) invalid()
  let offset = signature.length
  const readNumber = () => {
    if (offset + 4 > packet.length) invalid()
    offset += 4
    return packet.readUInt32LE(offset - 4)
  }
  const readField = () => {
    const size = readNumber()
    const start = offset
    offset += size
    if (offset > packet.length) invalid()
    return packet.subarray(start, offset)
  }
  readField() // Retain the original codec signature and vendor string.
  const prefix = packet.subarray(0, offset)
  const count = readNumber()
  if (count > 65536) invalid()
  const comments = []
  for (let i = 0; i < count; i++) {
    const entry = readField()
    const eq = entry.indexOf(61)
    if (eq < 0 || !fields.has(entry.toString('latin1', 0, eq).toUpperCase())) comments.push(entry)
  }
  for (const [key, value] of fields) comments.push(Buffer.from(`${key}=${value}`))
  // The Vorbis framing bit is required; Opus may carry an opaque binary suffix.
  if (signature !== 'OpusTags' && !(packet[offset] & 1)) invalid()
  const output = Buffer.concat([prefix, number(comments.length), ...comments.flatMap(entry => [number(entry.length), entry]), packet.subarray(offset)])
  if (output.length > MAX_COMMENT) invalid()
  return output
}

async function * pages(source) {
  let pending = Buffer.alloc(0)
  for await (const chunk of source) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
    while (pending.length >= 27) {
      if (pending.toString('latin1', 0, 5) !== 'OggS\0') invalid()
      const start = 27 + pending[26]
      if (pending.length < start) break
      const laces = pending.subarray(27, start)
      const end = start + laces.reduce((total, size) => total + size, 0)
      if (pending.length < end) break
      const page = pending.subarray(0, end)
      const crc = page.readUInt32LE(22)
      if (checksum(page) !== crc) invalid()
      page.writeUInt32LE(crc, 22)
      yield { page, laces, body: page.subarray(start) }
      pending = pending.subarray(end)
    }
  }
  if (pending.length) invalid()
}

// A 255-byte segment never ends a packet, even at the end of a page. An
// exact multiple of 255 therefore requires a terminating zero-length segment.
function * commentPages(template, packet) {
  for (let pos = 0; pos <= packet.length; pos += 255 * 255) {
    const remaining = packet.length - pos
    const full = remaining >= 255 * 255
    const laces = Buffer.alloc(Math.min(255, Math.floor(remaining / 255) + 1), 255)
    if (!full) laces[laces.length - 1] = remaining % 255
    const page = Buffer.concat([template.subarray(0, 27), laces, packet.subarray(pos, pos + 255 * 255)])
    page[5] = pos ? 1 : 0
    page.fill(full ? 255 : 0, 6, 14)
    page[26] = laces.length
    yield page
  }
}

async function * rewrite(source, fields) {
  let serial, signature, inputSeq, outputSeq
  let continued = false; let ended = false; let tagged = false
  let size = 0
  const fragments = []
  const emit = page => {
    page.writeUInt32LE(outputSeq++ >>> 0, 18)
    page.writeUInt32LE(checksum(page), 22)
    return page
  }
  for await (const { page, laces, body } of pages(source)) {
    if (ended || !laces.length || Boolean(page[5] & 1) !== continued) invalid()
    continued = laces[laces.length - 1] === 255
    ended = Boolean(page[5] & 4)
    if (!signature) {
      if (page[5] !== 2 || continued || laces.findIndex(length => length < 255) !== laces.length - 1) invalid()
      if (body.toString('latin1', 0, 8) === 'OpusHead') signature = 'OpusTags'
      else if (body.toString('latin1', 0, 7) === '\x01vorbis') signature = '\x03vorbis'
      else invalid()
      serial = page.readUInt32LE(14)
      inputSeq = outputSeq = page.readUInt32LE(18) + 1
      yield page
      continue
    }
    // Reject multiplexed/chained files instead of renumbering unrelated streams.
    if ((page[5] & 2) || page.readUInt32LE(14) !== serial || page.readUInt32LE(18) !== (inputSeq++ >>> 0)) invalid()
    if (tagged) {
      if (outputSeq === page.readUInt32LE(18)) {
        outputSeq++
        yield page
      } else yield emit(page)
      continue
    }
    if (ended) invalid()
    const last = laces.findIndex(length => length < 255)
    const bytes = last === -1 ? body.length : last * 255 + laces[last]
    size += bytes
    if (size > MAX_COMMENT) invalid()
    fragments.push(body.subarray(0, bytes))
    if (last === -1) continue
    const packet = replaceComments(Buffer.concat(fragments), signature, fields)
    fragments.length = 0
    for (const part of commentPages(page, packet)) yield emit(part)
    tagged = true
    // Vorbis often packs the setup header into the last comment page. Keep
    // those segments and their original granule position, not just the audio.
    const tail = laces.subarray(last + 1)
    if (tail.length) {
      const extra = Buffer.concat([page.subarray(0, 27), tail, body.subarray(bytes)])
      extra[5] = 0
      extra[26] = tail.length
      if (tail.every(length => length === 255)) extra.fill(255, 6, 14)
      yield emit(extra)
    }
  }
  if (!tagged || !ended || continued) invalid()
}

module.exports = async(filePath, { APIC, title, artist, album, lyrics }, proxy) => {
  const fields = new Map()
  for (const [key, value] of Object.entries({ title, artist, album, lyrics })) {
    if (value) fields.set(key.toUpperCase(), value)
  }
  if (APIC) {
    const pic = await getPicture(filePath, APIC, proxy)
    const block = Picture.create(false, pic.pictureType, pic.mimeType, pic.description, pic.width, pic.height, pic.bitsPerPixel, pic.colors, pic.pictureData)
    fields.set('METADATA_BLOCK_PICTURE', block.publish().toString('base64', 4))
  }
  if (!fields.size) return
  const tempPath = filePath + '.' + randomUUID() + '.lxmtemp'
  try {
    await pipeline(fs.createReadStream(filePath), source => rewrite(source, fields), fs.createWriteStream(tempPath, { flags: 'wx' }))
    await fs.promises.rename(tempPath, filePath)
  } finally {
    await fs.promises.unlink(tempPath).catch(error => { if (error.code !== 'ENOENT') console.error(error) })
  }
}
