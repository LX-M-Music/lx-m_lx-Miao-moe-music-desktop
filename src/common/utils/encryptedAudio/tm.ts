/* eslint-disable */
// 来源：unlock-music（MIT，Copyright (c) 2019-2023 MengYX）
// 改写：输入输出改为 Uint8Array。
import { AudioMimeType } from './utils';
import type { DecryptedAudio } from './types';

const TM_HEADER = [0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70];

export function decryptTm(data: Uint8Array): DecryptedAudio {
  const audio = new Uint8Array(data);
  for (let cur = 0; cur < 8; ++cur) {
    audio[cur] = TM_HEADER[cur];
  }
  return { audio, ext: 'm4a', mime: AudioMimeType.m4a };
}
