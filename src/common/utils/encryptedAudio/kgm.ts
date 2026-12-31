/* eslint-disable */
// 来源：unlock-music（MIT，Copyright (c) 2019-2023 MengYX）与 @jixun/kugou-crypto（MIT，Copyright (c) 2022 Jixun Wu）
// 改写：输入输出改为 Uint8Array；把 kugou-crypto 的按字节解密辅助函数内联进来，不解析标签。
import { table1, table2, tableV2, vprKey } from './kgm_tables';
import { AudioMimeType, BytesHasPrefix, SniffAudioExt } from './utils';
import type { DecryptedAudio } from './types';

//prettier-ignore
const VprHeader = [
  0x05, 0x28, 0xBC, 0x96, 0xE9, 0xE4, 0x5A, 0x43,
  0x91, 0xAA, 0xBD, 0xD0, 0x7A, 0xF5, 0x36, 0x31
]
//prettier-ignore
const KgmHeader = [
  0x7C, 0xD5, 0x32, 0xEB, 0x86, 0x02, 0x7F, 0x4B,
  0xA8, 0xAF, 0xA6, 0x8E, 0x0F, 0xFF, 0x99, 0x14
]

const TABLE_SIZE = 16 * 17;

function getMaskByteAtOffset(offset: number) {
  let value = 0;
  while (offset >= 0x11) {
    value ^= table1[offset % TABLE_SIZE];
    offset >>>= 4;
    value ^= table2[offset % TABLE_SIZE];
    offset >>>= 4;
  }
  return value;
}

function getMaskByteAtOffsetV2(offset: number) {
  return tableV2[offset % TABLE_SIZE] ^ getMaskByteAtOffset(offset >>> 4);
}

function xorLowerHalfByte(x: number) {
  return x ^ ((x & 0x0f) << 4);
}

function decryptKgmByteAtOffsetV2(encryptedByte: number, fileKey: number[], offset: number) {
  return xorLowerHalfByte(getMaskByteAtOffsetV2(offset) ^ encryptedByte ^ fileKey[offset % 17]);
}

function decryptVprByteAtOffset(encryptedByte: number, fileKey: number[], offset: number) {
  return decryptKgmByteAtOffsetV2(encryptedByte, fileKey, offset) ^ vprKey[offset % 17];
}

export function decryptKgm(data: Uint8Array, rawExt: string): DecryptedAudio {
  if (rawExt === 'vpr') {
    if (!BytesHasPrefix(data, VprHeader)) throw Error('Not a valid vpr file!');
  } else {
    if (!BytesHasPrefix(data, KgmHeader)) throw Error('Not a valid kgm(a) file!');
  }

  const musicDecoded = new Uint8Array(data);
  const bHeaderLen = new DataView(musicDecoded.slice(0x10, 0x14).buffer);
  const headerLen = bHeaderLen.getUint32(0, true);

  const key1 = Array.from(musicDecoded.slice(0x1c, 0x2c));
  key1.push(0);

  const audio = musicDecoded.slice(headerLen);
  const decryptByte = rawExt === 'vpr' ? decryptVprByteAtOffset : decryptKgmByteAtOffsetV2;
  for (let i = 0; i < audio.length; i++) {
    audio[i] = decryptByte(audio[i], key1, i);
  }

  const ext = SniffAudioExt(audio);
  return { audio, ext, mime: AudioMimeType[ext] };
}
