import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import type { Protocol } from 'electron';
import type { DesignStore } from './store';

export const VIDEO_SCHEME = 'design-video';

export function videoByteRange(value: string | null, size: number): { start: number; end: number } | undefined {
  if (!value) return { start: 0, end: size - 1 };
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!parts || (!parts[1] && !parts[2])) return;
  const start = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]));
  const end = parts[1] && parts[2] ? Math.min(size - 1, Number(parts[2])) : size - 1;
  if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end) return { start, end };
}

export function registerVideoProtocol(protocol: Protocol, store: DesignStore): void {
  protocol.handle(VIDEO_SCHEME, async (request) => {
    const url = new URL(request.url);
    const match = /^\/([0-9a-f-]{36})\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (url.host !== 'asset' || !match || url.search) return new Response(null, { status: 404 });
    const headers = new Headers({
      'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range', 'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length',
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
    const file = await store.videoFile(match[1], match[2]).catch(() => null);
    if (!file) return new Response(null, { status: 404 });
    const rangeHeader = request.headers.get('Range');
    const range = videoByteRange(rangeHeader, file.size);
    if (!range) {
      headers.set('Content-Range', `bytes */${file.size}`);
      return new Response(null, { status: 416, headers });
    }
    headers.set('Content-Type', file.mime);
    headers.set('Accept-Ranges', 'bytes');
    headers.set('Content-Length', String(range.end - range.start + 1));
    if (rangeHeader) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${file.size}`);
    const body = request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(file.path, range));
    return new Response(body as ReadableStream<Uint8Array> | null, { headers, status: rangeHeader ? 206 : 200 });
  });
}
