import { decryptKgm } from './kgm'
import { decryptKwm } from './kwm'
import { decryptMg3d } from './mg3d'
import { decryptNcm } from './ncm'
import { decryptNcmCache } from './ncmcache'
import { decryptQmc, HandlerMap } from './qmc'
import { decryptQmcCache } from './qmccache'
import { decryptRaw } from './raw'
import { decryptTm } from './tm'
import { decryptXm } from './xm'
import { SplitFilename } from './utils'
import type { DecryptedAudio } from './types'

export type { DecryptedAudio }

/**
 * 加密音频的扩展名（不含点）。普通音频（mp3 / flac / m4a / ogg / wav）不在其中，
 * 它们走原来的本地音乐流程。
 *
 * 暂不支持：mflach（QQ 音乐，需要外部 WASM 包）、ofl_en（JOOX）、x2m / x3m（喜马拉雅）。
 */
const ENCRYPTED_EXTS = new Set([
  'mg3d',
  'ncm',
  'uc',
  'kwm',
  'xm',
  'tm0',
  'tm2',
  'tm3',
  'tm6',
  'cache',
  'vpr',
  'kgm',
  'kgma',
  ...Object.keys(HandlerMap),
])

export const isEncryptedAudioExt = (ext: string): boolean => ENCRYPTED_EXTS.has(ext.replace(/^\./, '').toLowerCase())

/**
 * 把加密音频整块解密成可直接播放的音频字节（非流式）。
 * @param data 文件内容
 * @param fileName 文件名，用来取扩展名；QQ 音乐缓存还会用到文件名
 */
export const decryptEncryptedAudio = (data: Uint8Array, fileName: string): DecryptedAudio => {
  const raw = SplitFilename(fileName)
  switch (raw.ext) {
    // 咪咕 WAV
    case 'mg3d': return decryptMg3d(data)
    // 网易云 MP3 / FLAC
    case 'ncm': return decryptNcm(data)
    // 网易云缓存
    case 'uc': return decryptNcmCache(data, raw.ext)
    // 酷我
    case 'kwm': return decryptKwm(data)
    // 虾米
    case 'xm': return decryptXm(data, raw.ext)
    // QQ 音乐 iOS MP3
    case 'tm0':
    case 'tm3': return decryptRaw(data, 'mp3', true)
    // QQ 音乐 iOS M4A
    case 'tm2':
    case 'tm6': return decryptTm(data)
    // QQ 音乐缓存
    case 'cache': return decryptQmcCache(data, raw.name)
    // 酷狗
    case 'vpr':
    case 'kgm':
    case 'kgma': return decryptKgm(data, raw.ext)
    default:
      // QQ 音乐 qmc0 / qmc3 / qmcflac / mflac / mgg / tkm / bkc* 等
      if (raw.ext in HandlerMap) return decryptQmc(data, raw.ext)
      throw new Error(`不支持此文件格式: ${raw.ext}`)
  }
}
