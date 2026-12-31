import { encodePath } from '@common/utils/common'
import { decryptEncryptedAudio, isEncryptedAudioExt } from '@common/utils/encryptedAudio'
import { BoundedMap } from '@common/utils/boundedMap'
import { extname, getFileStats, readFile } from '@common/utils/nodejs'

/**
 * 本地文件相关的平台差异。
 *
 * - Electron 构建（本文件）：直接用 file:// 链接，音乐标签用 music-metadata 读文件；
 * - LX-M Next（Tauri）构建：换成同一个目录下的 `src/next/localFile.ts`，
 *   由壳的本地文件服务提供可播地址、由 Rust 侧读标签。
 *
 * 两边导出的接口保持一致，构建时通过 webpack alias 切换（见 build-config/next/webpack.next.js）。
 */

export interface LocalMediaInfo {
  title?: string
  artist?: string
  album?: string
  year?: number
  /** 时长（秒） */
  duration?: number
  /** 封面：data URL */
  picture?: string
  ext?: string
  size?: number
}

/** 本地文件的可播地址 */
export const getPlayableFileUrl = async(path: string): Promise<string> => encodePath(path)

/** 读取并整块解密加密音频（非流式） */
export const readEncryptedAudio = async(path: string) => {
  const data = await readFile(path)
  return decryptEncryptedAudio(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), path)
}

const metadataCache = new BoundedMap<string, { promise: Promise<LX.MusicMetadataModule.IAudioMetadata | null>, bytes: number }>(16, 32 * 1024 * 1024, entry => entry.bytes)
export const clearLocalMetadataCache = () => { metadataCache.clear() }
export const getLocalMetadataCacheSize = () => [...metadataCache.values()].reduce((size, entry) => size + entry.bytes, 0)

export const getFileMetadata = async(path: string) => {
  const stats = await getFileStats(path)
  if (!stats?.isFile()) return null
  const key = JSON.stringify([path, stats.size, stats.mtimeMs, stats.ctimeMs])
  const cached = metadataCache.get(key)
  if (cached) return cached.promise
  const parse = isEncryptedAudioExt(extname(path))
    // 加密音频：整块解密后从内存解析标签
    ? readEncryptedAudio(path).then(async(decrypted) => {
      const { parseBuffer } = await import('music-metadata')
      return parseBuffer(decrypted.audio, decrypted.mime)
    })
    : import('music-metadata').then(async({ parseFile }) => parseFile(path))
  const info = {
    bytes: 0,
    promise: parse.then(metadata => {
      info.bytes = 65536 + (metadata.common.picture ?? []).reduce((size, picture) => size + (picture.data?.byteLength ?? 0), 0)
      metadataCache.prune()
      return metadata
    }).catch(err => {
      if (metadataCache.get(key) === info) metadataCache.delete(key)
      console.log(err)
      return null
    }),
  }
  metadataCache.set(key, info)
  return info.promise
}

/** 读取本地音频的标签；读不到返回 null */
export const readLocalMediaInfo = async(path: string): Promise<LocalMediaInfo | null> => {
  const metadata = await getFileMetadata(path)
  if (!metadata) return null
  const picture = metadata.common.picture?.[0]
  return {
    title: metadata.common.title ?? undefined,
    artist: (metadata.common.artist ?? metadata.common.artists?.join('、')) ?? undefined,
    album: metadata.common.album ?? undefined,
    year: metadata.common.year ?? undefined,
    duration: metadata.format.duration ?? undefined,
    picture: picture
      ? `data:${picture.format};base64,${Buffer.from(picture.data).toString('base64')}`
      : undefined,
    // music-metadata 的 IFormat 里没有扩展名和文件大小，这里从路径和文件信息取
    ext: extname(path).replace(/^\./, '') || undefined,
    size: (await getFileStats(path))?.size,
  }
}
