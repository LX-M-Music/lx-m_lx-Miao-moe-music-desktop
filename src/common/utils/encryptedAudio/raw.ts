/* eslint-disable */
// 来源：unlock-music（MIT，Copyright (c) 2019-2023 MengYX）
// 改写：输入输出改为 Uint8Array，不解析标签。
import { AudioMimeType, SniffAudioExt } from './utils';
import type { DecryptedAudio } from './types';

export function decryptRaw(data: Uint8Array, rawExt: string, detect: boolean = true): DecryptedAudio {
  const ext = detect ? SniffAudioExt(data, rawExt) : rawExt;
  return { audio: data, ext, mime: AudioMimeType[ext] };
}
