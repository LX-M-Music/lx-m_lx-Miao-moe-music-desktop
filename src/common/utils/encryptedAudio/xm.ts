/* eslint-disable */
// 来源：unlock-music（MIT，Copyright (c) 2019-2023 MengYX）
// 改写：输入输出改为 Uint8Array，不解析标签。
import { AudioMimeType, BytesHasPrefix } from './utils';
import { decryptRaw } from './raw';
import type { DecryptedAudio } from './types';

const MagicHeader = [0x69, 0x66, 0x6d, 0x74];
const MagicHeader2 = [0xfe, 0xfe, 0xfe, 0xfe];
const FileTypeMap: { [key: string]: string } = {
  ' WAV': '.wav',
  FLAC: '.flac',
  ' MP3': '.mp3',
  ' A4M': '.m4a',
};

export function decryptXm(data: Uint8Array, rawExt: string): DecryptedAudio {
  const oriData = new Uint8Array(data);
  if (!BytesHasPrefix(oriData, MagicHeader) || !BytesHasPrefix(oriData.slice(8, 12), MagicHeader2)) {
    if (rawExt === 'xm') {
      throw Error('此xm文件已损坏');
    } else {
      return decryptRaw(oriData, rawExt, true);
    }
  }

  const typeText = new TextDecoder().decode(oriData.slice(4, 8));
  if (!Object.prototype.hasOwnProperty.call(FileTypeMap, typeText)) {
    throw Error('未知的.xm文件类型');
  }

  const key = oriData[0xf];
  const dataOffset = oriData[0xc] | (oriData[0xd] << 8) | (oriData[0xe] << 16);
  const audioData = oriData.slice(0x10);
  for (let cur = dataOffset; cur < audioData.length; ++cur) audioData[cur] = (audioData[cur] - key) ^ 0xff;

  // 上游的类型表带点号，这里去掉
  const ext = FileTypeMap[typeText].slice(1);
  return { audio: audioData, ext, mime: AudioMimeType[ext] };
}
