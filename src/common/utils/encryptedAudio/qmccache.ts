/* eslint-disable */
// 来源：unlock-music（MIT，Copyright (c) 2019-2023 MengYX）
// 改写：输入输出改为 Uint8Array，不解析标签。
import { AudioMimeType, SniffAudioExt, SplitFilename } from './utils';
import { decryptQmc, HandlerMap } from './qmc';
import type { DecryptedAudio } from './types';

export function decryptQmcCache(data: Uint8Array, fileName: string): DecryptedAudio {
  const musicDecoded = new Uint8Array(data);
  for (let i = 0; i < musicDecoded.length; i++) {
    let byte = musicDecoded[i] ^ 0xf4; // xor 0xf4
    byte = ((byte & 0b0011_1111) << 2) | (byte >> 6); // rol 2
    musicDecoded[i] = byte;
  }

  const ext = SniffAudioExt(musicDecoded, '');
  const newName = SplitFilename(fileName);
  if (ext !== '' || newName.ext === 'mp3') {
    return { audio: musicDecoded, ext, mime: AudioMimeType[ext] };
  }
  if (newName.ext in HandlerMap) return decryptQmc(musicDecoded, newName.ext);
  throw new Error('不支持的QQ音乐缓存格式');
}
