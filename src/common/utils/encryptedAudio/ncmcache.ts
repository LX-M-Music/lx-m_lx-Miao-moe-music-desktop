/* eslint-disable */
// 来源：unlock-music（MIT，Copyright (c) 2019-2023 MengYX）
// 改写：输入输出改为 Uint8Array，不解析标签。
import { AudioMimeType, SniffAudioExt } from './utils';
import type { DecryptedAudio } from './types';

export function decryptNcmCache(data: Uint8Array, rawExt: string): DecryptedAudio {
  const buffer = new Uint8Array(data);
  for (let i = 0; i < buffer.length; i++) {
    buffer[i] ^= 163;
  }
  const ext = SniffAudioExt(buffer, rawExt);
  return { audio: buffer, ext, mime: AudioMimeType[ext] };
}
