import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { encodeFrame, FrameDecoder, MAX_RPC_FRAME_BYTES, RpcChannel, RpcError } from '../../host/rpc';

describe('JSON-RPC 2.0 长度前缀分帧（contract-w3 #3）', () => {
  it('正确编解码单帧、中文 UTF-8 与大负载', () => {
    const msg = { jsonrpc: '2.0' as const, id: 1, method: 'hello', params: { note: '中文测试🚀', payload: 'x'.repeat(20_000) } };
    const frame = encodeFrame(msg);
    const bodyLen = frame.readUInt32BE(0);
    expect(bodyLen).toBe(frame.length - 4);

    const dec = new FrameDecoder();
    expect(dec.push(frame)).toEqual([msg]);
    expect(dec.bufferedBytes).toBe(0);
  });

  it('正确处理逐字节拆分（半包）与多帧合并（粘包）', () => {
    const m1 = { jsonrpc: '2.0' as const, id: 1, method: 'health' };
    const m2 = { jsonrpc: '2.0' as const, method: 'agent.event', params: { runKey: 'r1', seq: 1, event: { kind: 'text', text: '你好' } } };
    const m3 = { jsonrpc: '2.0' as const, id: 1, result: { ok: true } };

    // 粘包：一次收到 3 帧
    const combined = Buffer.concat([encodeFrame(m1), encodeFrame(m2), encodeFrame(m3)]);
    const decBulk = new FrameDecoder();
    expect(decBulk.push(combined)).toEqual([m1, m2, m3]);

    // 半包：逐字节投喂
    const decByte = new FrameDecoder();
    const out: unknown[] = [];
    for (let i = 0; i < combined.length; i++) {
      out.push(...decByte.push(combined.subarray(i, i + 1)));
    }
    expect(out).toEqual([m1, m2, m3]);
    expect(decByte.bufferedBytes).toBe(0);
  });

  it('拒绝非法帧长（0 或超上限）与畸形 JSON', () => {
    const zeroHeader = Buffer.alloc(4);
    zeroHeader.writeUInt32BE(0, 0);
    expect(() => new FrameDecoder().push(zeroHeader)).toThrow(/非法 RPC 帧长度/);

    const hugeHeader = Buffer.alloc(4);
    hugeHeader.writeUInt32BE(MAX_RPC_FRAME_BYTES + 1, 0);
    expect(() => new FrameDecoder().push(hugeHeader)).toThrow(/非法 RPC 帧长度/);

    const badBody = Buffer.from('{not-json', 'utf8');
    const badHeader = Buffer.alloc(4);
    badHeader.writeUInt32BE(badBody.length, 0);
    expect(() => new FrameDecoder().push(Buffer.concat([badHeader, badBody]))).toThrow(/JSON 解析失败/);
  });

  it('RpcChannel 支持双向请求（含 perm.ask）、通知推送与断线清理', async () => {
    const c2s = new PassThrough();
    const s2c = new PassThrough();
    const client = new RpcChannel(s2c, c2s);
    const server = new RpcChannel(c2s, s2c);

    server.onRequest<{ x: number }, { y: number }>('double', ({ x }) => ({ y: x * 2 }));
    server.onRequest('fail', () => {
      throw new RpcError(-32001, '业务失败');
    });

    client.onRequest<{ tool: string }, { allow: boolean }>('perm.ask', ({ tool }) => ({
      allow: tool === 'Bash',
    }));

    const events: unknown[] = [];
    client.onNotification('agent.event', (p) => events.push(p));

    // client -> server
    expect(await client.request('double', { x: 21 })).toEqual({ y: 42 });
    await expect(client.request('fail')).rejects.toThrow('业务失败');

    // server -> client (perm.ask)
    expect(await server.request('perm.ask', { tool: 'Bash' })).toEqual({ allow: true });
    expect(await server.request('perm.ask', { tool: 'Write' })).toEqual({ allow: false });

    // notification
    server.notify('agent.event', { seq: 1, text: 'hi' });
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual([{ seq: 1, text: 'hi' }]);

    // 断线时挂起的请求立即 reject
    server.onRequest('hang', () => new Promise(() => {}));
    const hanging = client.request('hang', {}, 30_000);
    server.close();
    c2s.end();
    s2c.end();
    await expect(hanging).rejects.toThrow(/关闭/);
  });
});
