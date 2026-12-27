const fs = require('node:fs/promises')
const { randomUUID } = require('node:crypto')
const { imageSize: getImgSize } = require('image-size')
const download = require('./downloader')

// FLAC pictures and Ogg METADATA_BLOCK_PICTURE comments use the same picture data.
module.exports = async(filePath, url, proxy) => {
  const picturePath = filePath + '.' + randomUUID() + '.artwork'
  try {
    await download(url, picturePath, proxy)
    const pictureData = await fs.readFile(picturePath)
    const info = getImgSize(pictureData)
    const mime = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', tiff: 'image/tiff' }[info.type]
    if (!mime) throw Object.assign(new Error('Unsupported artwork format: ' + info.type), { code: 'ERR_ARTWORK_FORMAT' })
    return { pictureType: 3, mimeType: mime, description: '', width: info.width, height: info.height, bitsPerPixel: info.type === 'png' ? pictureData[24] * ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[pictureData[25]] || 1) : 24, colors: 0, pictureData }
  } finally {
    await fs.unlink(picturePath).catch(error => { if (error.code !== 'ENOENT') console.error(error) })
  }
}
