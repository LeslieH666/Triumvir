import { expect, it } from 'vitest';
import { assertBitmap, imageBytes } from './image-bytes';
import { assertEmbeddedBitmapSizes } from './image-svg';

const png = (width: number, height: number): Buffer => {
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+c4xkAAAAASUVORK5CYII=', 'base64');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};

const jpeg = (width: number, height: number): Buffer => {
  const bytes = Buffer.from('ffd8ffe00004c0c0ffc00008080001000101', 'hex');
  bytes.writeUInt16BE(height, 13);
  bytes.writeUInt16BE(width, 15);
  return bytes;
};

function webp(width: number, height: number): Buffer {
  const bytes = Buffer.from('5249464612000000574542505650384c050000002f0000000000', 'hex');
  bytes.writeUInt32LE((width - 1) | ((height - 1) << 14), 21);
  return bytes;
}

function gif(width: number, height: number): Buffer {
  const bytes = Buffer.from('474946383961010001000000003b', 'hex');
  bytes.writeUInt16LE(width, 6);
  bytes.writeUInt16LE(height, 8);
  return bytes;
}

function bmp(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(54);
  bytes.write('BM');
  bytes.writeUInt32LE(40, 14);
  bytes.writeInt32LE(width, 18);
  bytes.writeInt32LE(height, 22);
  return bytes;
}

function avif(width: number, height: number): Buffer {
  function box(type: string, payload: Buffer): Buffer {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(payload.length + 8);
    header.write(type, 4);
    return Buffer.concat([header, payload]);
  }
  const dimensions = Buffer.alloc(12);
  dimensions.writeUInt32BE(width, 4);
  dimensions.writeUInt32BE(height, 8);
  return Buffer.concat([
    box('ftyp', Buffer.from('avif\0\0\0\0')),
    box('meta', Buffer.concat([Buffer.alloc(4), box('iprp', box('ipco', box('ispe', dimensions)))])),
  ]);
}

it.each([
  ['image/png', png], ['image/jpeg', jpeg], ['image/webp', webp],
  ['image/gif', gif], ['image/bmp', bmp], ['image/avif', avif],
] as const)('检查 %s 文件头像素数并拒绝小文件伪报的超大图', (mime, fixture) => {
  expect(() => assertBitmap(fixture(1024, 768), mime)).not.toThrow();
  expect(() => assertBitmap(fixture(8192, 8192), mime)).toThrow(/图片尺寸超过限制/);
  expect(() => assertBitmap(fixture(100, 100).subarray(0, 8), mime)).toThrow(/无法识别图片格式/);
});

it('拒绝超过单边限制的 PNG，以及 SVG 中内嵌的超大位图', () => {
  expect(() => imageBytes(png(16385, 1))).toThrow(/图片尺寸超过限制/);
  const url = `data&#58;image/png;base64,${png(16385, 1).toString('base64')}`;
  expect(() => assertEmbeddedBitmapSizes(`<svg xmlns="http://www.w3.org/2000/svg"><image href="${url}"/></svg>`))
    .toThrow(/图片尺寸超过限制/);
});
