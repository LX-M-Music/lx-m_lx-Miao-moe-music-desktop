export interface DecryptedAudio {
  /** 解密后的音频字节，原样输出，不改写标签 */
  audio: Uint8Array
  /** 音频容器扩展名（不含点）：mp3 / flac / ogg / m4a / wav … */
  ext: string
  mime: string
  /** 加密容器自带的元数据（目前只有 NCM） */
  meta?: {
    title?: string
    artist?: string
    album?: string
  }
}
