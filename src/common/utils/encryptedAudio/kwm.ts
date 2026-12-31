/* eslint-disable */
// 来源：unlock-music（MIT，Copyright (c) 2019-2023 MengYX）
// 改写：输入输出改为 Uint8Array，不解析标签。
import { AudioMimeType, BytesHasPrefix, SniffAudioExt } from './utils';
import { decryptRaw } from './raw';
import type { DecryptedAudio } from './types';

//prettier-ignore
const MagicHeader = [
    0x79, 0x65, 0x65, 0x6C, 0x69, 0x6F, 0x6E, 0x2D,
    0x6B, 0x75, 0x77, 0x6F, 0x2D, 0x74, 0x6D, 0x65,
];
const MagicHeader2 = [
    0x79, 0x65, 0x65, 0x6C, 0x69, 0x6F, 0x6E, 0x2D,
    0x6B, 0x75, 0x77, 0x6F, 0x00, 0x00, 0x00, 0x00,
];
const PreDefinedKey = 'MoOtOiTvINGwd2E6n0E1i7L5t2IoOoNk';

export function decryptKwm(data: Uint8Array): DecryptedAudio {
  const oriData = new Uint8Array(data);
  if (!BytesHasPrefix(oriData, MagicHeader) && !BytesHasPrefix(oriData, MagicHeader2)) {
    if (SniffAudioExt(oriData) === 'aac') return decryptRaw(oriData, 'aac', false);
    throw Error('not a valid kwm file');
  }

  const fileKey = oriData.slice(0x18, 0x20);
  const mask = createMaskFromKey(fileKey);
  const audioData = oriData.slice(0x400);
  for (let cur = 0; cur < audioData.length; ++cur) audioData[cur] ^= mask[cur % 0x20];

  const ext = SniffAudioExt(audioData);
  return { audio: audioData, ext, mime: AudioMimeType[ext] };
}

function createMaskFromKey(keyBytes: Uint8Array): Uint8Array {
  const keyView = new DataView(keyBytes.buffer);
  const keyStr = keyView.getBigUint64(0, true).toString();
  const keyStrTrim = trimKey(keyStr);
  const key = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    key[i] = PreDefinedKey.charCodeAt(i) ^ keyStrTrim.charCodeAt(i);
  }
  return key;
}

function trimKey(keyRaw: string): string {
  const lenRaw = keyRaw.length;
  let out = keyRaw;
  if (lenRaw > 32) {
    out = keyRaw.slice(0, 32);
  } else if (lenRaw < 32) {
    out = keyRaw.padEnd(32, keyRaw);
  }
  return out;
}
