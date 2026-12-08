import { DesignFailure } from './errors';

export const MAX_ASSET_BYTES = 20 * 1024 * 1024;
const MAX_SIDE = 16_384;
const MAX_PIXELS = 32 * 1024 * 1024;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const rasterTypes = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' } as const;

export interface RasterImage {
  bytes: Buffer;
  mime: keyof typeof rasterTypes;
  extension: typeof rasterTypes[keyof typeof rasterTypes];
}

function invalidImage(): never {
  throw new DesignFailure('INVALID_ASSET', '无法识别图片格式，或图片超过 20 MB', true);
}

function checkSize(width: number, height: number): void {
  if (width < 1 || height < 1) invalidImage();
  if (width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) {
    throw new DesignFailure('INVALID_ASSET', '图片尺寸超过限制（单边 16384 像素，总计 32 Mi 像素）', true);
  }
}

function checkPng(bytes: Buffer): void {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(pngSignature) ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') invalidImage();
  checkSize(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
}

function checkJpeg(bytes: Buffer): void {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) invalidImage();
  // 在第一个扫描段之前寻找 SOF。APP/EXIF 段按其长度跳过，避免将缩略图误作主图。
  let offset = 2;
  while (offset < bytes.length && bytes[offset++] === 0xff) {
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0x01) continue;
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 8) break;
      checkSize(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3));
      return;
    }
    offset += length;
  }
  invalidImage();
}

function webpChunks(bytes: Buffer, start: number, end: number, frame = false): boolean {
  let hasPixels = false;
  for (let offset = start; offset + 8 <= end;) {
    const type = bytes.toString('ascii', offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const data = offset + 8;
    if (data + length + (length % 2) > end) invalidImage();
    if (type === 'VP8X' && length >= 10 && !frame) {
      checkSize(1 + bytes.readUIntLE(data + 4, 3), 1 + bytes.readUIntLE(data + 7, 3));
    } else if (type === 'VP8 ' && length >= 10 && bytes.readUIntBE(data + 3, 3) === 0x9d012a) {
      checkSize(bytes.readUInt16LE(data + 6) & 0x3fff, bytes.readUInt16LE(data + 8) & 0x3fff);
      hasPixels = true;
    } else if (type === 'VP8L' && length >= 5 && bytes[data] === 0x2f) {
      const packed = bytes.readUInt32LE(data + 1);
      checkSize(1 + (packed & 0x3fff), 1 + ((packed >>> 14) & 0x3fff));
      hasPixels = true;
    } else if (type === 'ANMF' && length >= 16 && !frame) {
      const width = 1 + bytes.readUIntLE(data + 6, 3);
      const height = 1 + bytes.readUIntLE(data + 9, 3);
      checkSize(width + 2 * bytes.readUIntLE(data, 3), height + 2 * bytes.readUIntLE(data + 3, 3));
      if (!webpChunks(bytes, data + 16, data + length, true)) invalidImage();
      hasPixels = true;
    }
    offset = data + length + (length % 2);
  }
  return hasPixels;
}

function checkWebp(bytes: Buffer): void {
  if (bytes.length < 20 || bytes.toString('ascii', 0, 4) !== 'RIFF' ||
      bytes.toString('ascii', 8, 12) !== 'WEBP' ||
      bytes.readUInt32LE(4) + 8 > bytes.length || !webpChunks(bytes, 12, bytes.readUInt32LE(4) + 8)) invalidImage();
}

function checkGif(bytes: Buffer): void {
  if (bytes.length < 13 || !['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) invalidImage();
  checkSize(bytes.readUInt16LE(6), bytes.readUInt16LE(8));
  const colorTable = (flags: number): number => flags & 0x80 ? 3 * (2 << (flags & 7)) : 0;
  let offset = 13 + colorTable(bytes[10]);
  while (offset < bytes.length) {
    const tag = bytes[offset++];
    if (tag === 0x3b) return;
    if (tag === 0x2c && offset + 9 < bytes.length) {
      const width = bytes.readUInt16LE(offset + 4);
      const height = bytes.readUInt16LE(offset + 6);
      checkSize(width, height);
      checkSize(width + bytes.readUInt16LE(offset), height + bytes.readUInt16LE(offset + 2));
      offset += 10 + colorTable(bytes[offset + 8]); // 描述符、色表及 LZW 最小代码大小
    } else if (tag === 0x21 && offset < bytes.length) {
      offset++; // 扩展标签
    } else {
      break;
    }
    while (offset < bytes.length) {
      const length = bytes[offset++];
      if (!length) break;
      offset += length;
    }
  }
  invalidImage();
}

function checkBmp(bytes: Buffer): void {
  if (bytes.length < 26 || bytes.toString('ascii', 0, 2) !== 'BM') invalidImage();
  const dibSize = bytes.readUInt32LE(14);
  if (dibSize === 12) checkSize(bytes.readUInt16LE(18), bytes.readUInt16LE(20));
  else if (dibSize >= 40 && dibSize <= bytes.length - 14) checkSize(bytes.readInt32LE(18), Math.abs(bytes.readInt32LE(22)));
  else invalidImage();
}

function avifBoxes(bytes: Buffer, start: number, end: number, containers: readonly string[]): boolean {
  // ISO-BMFF 长度为 0 时延伸到父容器末尾。64 位长度必须仍位于缓冲区内。
  let found = false;
  for (let offset = start; offset + 8 <= end;) {
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    let length = bytes.readUInt32BE(offset);
    let header = 8;
    if (length === 1 && offset + 16 <= end) {
      length = Number(bytes.readBigUInt64BE(offset + 8));
      header = 16;
    } else if (length === 0) {
      length = end - offset;
    }
    if (length < header || offset + length > end) invalidImage();
    const data = offset + header;
    if (type === 'ispe' && containers.length === 0 && length >= header + 12) {
      checkSize(bytes.readUInt32BE(data + 4), bytes.readUInt32BE(data + 8));
      found = true;
    } else if (type === 'av01' && containers.length === 0 && length >= header + 78) {
      checkSize(bytes.readUInt16BE(data + 24), bytes.readUInt16BE(data + 26));
      found = true;
    } else if (type === containers[0]) {
      const prefix = type === 'meta' ? 4 : type === 'stsd' ? 8 : 0;
      found = avifBoxes(bytes, data + prefix, offset + length, containers.slice(1)) || found;
    }
    offset += length;
  }
  return found;
}

function checkAvif(bytes: Buffer): void {
  if (bytes.length < 16 || bytes.toString('ascii', 4, 8) !== 'ftyp') invalidImage();
  const ftypEnd = bytes.readUInt32BE(0);
  if (ftypEnd < 16 || ftypEnd > bytes.length) invalidImage();
  let isAvif = false;
  for (let offset = 8; offset + 4 <= ftypEnd; offset += 4) {
    if (offset === 12) continue; // minor_version
    if (['avif', 'avis'].includes(bytes.toString('ascii', offset, offset + 4))) isAvif = true;
  }
  if (!isAvif) invalidImage();
  const item = avifBoxes(bytes, 0, bytes.length, ['meta', 'iprp', 'ipco']);
  const track = avifBoxes(bytes, 0, bytes.length, ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd']);
  if (!item && !track) invalidImage();
}

const bitmapChecks: Readonly<Record<string, (bytes: Buffer) => void>> = {
  'image/png': checkPng, 'image/jpeg': checkJpeg, 'image/webp': checkWebp,
  'image/gif': checkGif, 'image/bmp': checkBmp, 'image/avif': checkAvif,
};

export function assertBitmapDimensions(bytes: Buffer, mime: string): void {
  if (!Object.hasOwn(bitmapChecks, mime)) invalidImage();
  bitmapChecks[mime](bytes);
}

export function assertBitmap(bytes: Buffer, mime: string): void {
  if (bytes.length > MAX_ASSET_BYTES) invalidImage();
  assertBitmapDimensions(bytes, mime);
}

export function imageBytes(bytes: Buffer): RasterImage {
  let mime: RasterImage['mime'];
  if (bytes.subarray(0, 8).equals(pngSignature)) mime = 'image/png';
  else if (bytes[0] === 0xff && bytes[1] === 0xd8) mime = 'image/jpeg';
  else if (bytes.toString('ascii', 0, 4) === 'RIFF') mime = 'image/webp';
  else return invalidImage();
  assertBitmap(bytes, mime);
  return { bytes, mime, extension: rasterTypes[mime] };
}

export function imageDataUrl(image: RasterImage): string {
  return `data:${image.mime};base64,${image.bytes.toString('base64')}`;
}
