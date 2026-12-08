import { DesignFailure } from './errors';

export const MAX_VIDEO_BYTES = 128 * 1024 * 1024;
export type VideoBytes = { bytes: Buffer; mime: 'video/mp4' | 'video/webm'; extension: 'mp4' | 'webm' };

export function videoBytes(bytes: Buffer): VideoBytes {
  if (bytes.length >= 16 && bytes.length <= MAX_VIDEO_BYTES) {
    if (bytes.toString('ascii', 4, 8) === 'ftyp') return { bytes, mime: 'video/mp4', extension: 'mp4' };
    if (bytes.readUInt32BE(0) === 0x1a45dfa3) return { bytes, mime: 'video/webm', extension: 'webm' };
  }
  throw new DesignFailure('INVALID_ASSET', '无法识别视频格式，或文件超过 128 MB 上限');
}
