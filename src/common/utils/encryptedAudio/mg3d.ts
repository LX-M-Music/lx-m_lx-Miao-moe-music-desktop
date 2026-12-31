/* eslint-disable */
// 来源：unlock-music（MIT，Copyright (c) 2019-2023 MengYX）
// 改写：输入输出改为 Uint8Array；试密钥时用头部的副本，避免多个候选密钥叠加修改同一份头部。
import { AudioMimeType } from './utils';
import type { DecryptedAudio } from './types';

const segmentSize = 0x20;

function isPrintableAsciiChar(ch: number) {
    return ch >= 0x20 && ch <= 0x7E;
}

function isUpperHexChar(ch: number) {
    return (ch >= 0x30 && ch <= 0x39) || (ch >= 0x41 && ch <= 0x46);
}

function decryptSegment(data: Uint8Array, key: Uint8Array) {
    for (let i = 0; i < data.byteLength; i++) {
      data[i] -= key[i % segmentSize];
    }
    return data;
}

export function decryptMg3d(data: Uint8Array): DecryptedAudio {
  const buf = new Uint8Array(data);

  // 咪咕编码的 WAV 文件有很多“空洞”内容，尝试密钥。
  const header = buf.slice(0, 0x100);
  const bytesRIFF = Buffer.from('RIFF', 'ascii');
  const bytesWaveFormat = Buffer.from('WAVEfmt ', 'ascii');
  const possibleKeys: string[] = [];

  for (let i = segmentSize; i < segmentSize * 20; i += segmentSize) {
      const possibleKey = buf.slice(i, i + segmentSize);
      if (!possibleKey.every(isUpperHexChar)) continue;

      const tempHeader = Buffer.from(decryptSegment(header.slice(), possibleKey));
      if (tempHeader.slice(0, 4).compare(bytesRIFF)) continue;
      if (tempHeader.slice(8, 16).compare(bytesWaveFormat)) continue;

      // fmt chunk 大小可以是 16 / 18 / 40。
      const fmtChunkSize = tempHeader.readUInt32LE(0x10);
      if (![16, 18, 40].includes(fmtChunkSize)) continue;

      // 下一个 chunk
      const firstDataChunkOffset = 0x14 + fmtChunkSize;
      const chunkName = tempHeader.slice(firstDataChunkOffset, firstDataChunkOffset + 4);
      if (!chunkName.every(isPrintableAsciiChar)) continue;

      const secondDataChunkOffset = firstDataChunkOffset + 8 + tempHeader.readUInt32LE(firstDataChunkOffset + 4);
      if (secondDataChunkOffset <= header.byteLength) {
          const secondChunkName = tempHeader.slice(secondDataChunkOffset, secondDataChunkOffset + 4);
          if (!secondChunkName.every(isPrintableAsciiChar)) continue;
      }

      possibleKeys.push(Buffer.from(possibleKey).toString('ascii'));
  }

  if (possibleKeys.length <= 0) {
    throw new Error(`ERROR: no suitable key discovered`);
  }

  decryptSegment(buf, Buffer.from(possibleKeys[0], 'ascii'));
  return { audio: buf, ext: 'wav', mime: AudioMimeType.wav };
}
