const path = require('path')
const mp3Meta = require('./mp3Meta')
const flacMeta = require('./flacMeta')
const oggMeta = require('./oggMeta')

exports.setMeta = (filePath, meta, proxy) => {
  switch (path.extname(filePath).toLowerCase()) {
    case '.mp3':
      return mp3Meta(filePath, meta, proxy)
    case '.flac':
      return flacMeta(filePath, meta, proxy)
    case '.ogg':
    case '.oga':
    case '.opus':
      return oggMeta(filePath, meta, proxy)
  }
}
