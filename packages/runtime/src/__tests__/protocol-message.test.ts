/**
 * protocol-message 帧 round trip 测试
 *
 * 使用 @libp2p/utils 的 streamPair 构造真实互联的流对。两个时序要点：
 * 1. v7 的 byteStream 基于事件、不回放：解析端必须先于任何字节到达前挂接，
 *    因此每个用例都先启动 parse（返回 Promise）再 build；
 * 2. 生产网络中每次 write 以独立帧到达（readLine 依赖此时序），而 streamPair
 *    会把同一微任务链里的多次 write 合并投递——写入侧套一个 pacing 包装，
 *    让每行以独立消息、间隔数毫秒到达，模拟真实网络分帧。
 */

import { describe, it, expect } from 'vitest';
import { streamPair } from '@libp2p/utils';
import { fromString } from 'uint8arrays';
import { buildRequest, parseRequest, buildResponse, parseResponse } from '../protocol-message';

/**
 * 步调写入器：满足 byteStream 的 isValid 检查（addEventListener/removeEventListener/send/push/log），
 * 每次 send 返回 false 迫使 byteStream 等待 'drain'，队列按 delayMs 逐条转发到真实流。
 */
function pacingWriter(real: any, delayMs = 2) {
  const queue: any[] = [];
  const listeners: Record<string, Array<(...args: any[]) => void>> = {};
  let draining = false;

  const emit = (type: string) => {
    (listeners[type] || []).forEach((fn) => fn({ type }));
  };

  const drainLoop = async () => {
    draining = true;
    while (queue.length > 0) {
      const data = queue.shift();
      real.send(data);
      await new Promise((r) => setTimeout(r, delayMs));
    }
    draining = false;
    emit('drain');
  };

  return {
    log: Object.assign((..._args: any[]) => {}, { error: (..._args: any[]) => {}, trace: (..._args: any[]) => {} }),
    push: () => {},
    addEventListener: (type: string, fn: any) => {
      (listeners[type] ||= []).push(fn);
    },
    removeEventListener: (type: string, fn: any) => {
      listeners[type] = (listeners[type] || []).filter((f) => f !== fn);
    },
    send: (data: any) => {
      queue.push(data?.subarray ? data.subarray() : data);
      if (!draining) void drainLoop();
      return false; // byteStream.write 将等待 'drain'
    }
  } as any;
}

describe('protocol-message', () => {
  it('buildRequest → parseRequest round trip（JSON body）', async () => {
    const [a, b] = await streamPair();

    // 先挂解析（同步完成 byteStream 监听挂接），再写帧
    const parsedPromise = parseRequest(b);

    const body = { token: 'jwt-token-abc', target_cid: 'bafy123' };
    await buildRequest(pacingWriter(a), {
      operation: 'AUTH',
      version: '2.1.0',
      headers: { 'X-Custom': 'yes' },
      body
    });

    const parsed = await parsedPromise;
    expect(parsed.operation).toBe('AUTH');
    expect(parsed.version).toBe('2.1.0');
    expect(parsed.headers['X-Custom']).toBe('yes');
    // buildRequest 自动补 Content-Length
    expect(parsed.headers['Content-Length']).toBe(String(fromString(JSON.stringify(body)).length));
    expect(parsed.body).toEqual(body);

    a.close();
    b.close();
  });

  it('buildRequest → parseRequest round trip（Chunk-Size 二进制 body）', async () => {
    const [a, b] = await streamPair();

    const parsedPromise = parseRequest(b);

    // 二进制数据：含 \n 与 0 字节，验证按长度读取而非按行
    const data = new Uint8Array(1024);
    for (let i = 0; i < data.length; i++) data[i] = i % 256;

    await buildRequest(pacingWriter(a), {
      operation: 'UPLOAD_CHUNK',
      version: '2.1.0',
      headers: {
        'Session-ID': 'upload_1_abc',
        'Chunk-Index': '0',
        'Total-Chunks': '3',
        'Filename': 'bin.dat',
        'Chunk-Size': String(data.length)
      },
      body: data
    });

    const parsed = await parsedPromise;
    expect(parsed.operation).toBe('UPLOAD_CHUNK');
    expect(parsed.headers['Chunk-Size']).toBe('1024');
    expect(parsed.headers['Session-ID']).toBe('upload_1_abc');
    expect(parsed.body).toBeInstanceOf(Uint8Array);
    expect(parsed.body.length).toBe(1024);
    expect(Array.from(parsed.body)).toEqual(Array.from(data));

    a.close();
    b.close();
  });

  it('buildResponse → parseResponse round trip（JSON body）', async () => {
    const [a, b] = await streamPair();

    const parsedPromise = parseResponse(b);

    await buildResponse(pacingWriter(a), {
      status: 'OK',
      version: '2.1.0',
      headers: { 'Chunk-CID': 'bafy_chunk_0' },
      body: { received: true }
    });

    const parsed = await parsedPromise;
    expect(parsed.status).toBe('OK');
    expect(parsed.version).toBe('2.1.0');
    expect(parsed.headers['Chunk-CID']).toBe('bafy_chunk_0');
    expect(parsed.body).toEqual({ received: true });

    a.close();
    b.close();
  });

  it('parseResponse 对 ERROR 状态抛出带 Error-Code 的异常', async () => {
    const [a, b] = await streamPair();

    const parsedPromise = parseResponse(b);
    const assertion = expect(parsedPromise).rejects.toThrow('[AUTH_FAILED] token expired');

    await buildResponse(pacingWriter(a), {
      status: 'ERROR',
      version: '2.1.0',
      headers: { 'Error-Code': 'AUTH_FAILED', 'Error-Message': 'token expired' },
      body: { detail: 'x' }
    });

    await assertion;

    a.close();
    b.close();
  });

  it('请求行非法时 parseRequest 抛错', async () => {
    const [a, b] = await streamPair();

    const parsedPromise = parseRequest(b);
    const assertion = expect(parsedPromise).rejects.toThrow('Invalid request');

    // 手写一帧非法请求（请求行不含 REQUEST 前缀）
    const { byteStream } = await import('@libp2p/utils');
    const bs = byteStream(pacingWriter(a));
    await bs.write(fromString('GARBAGE something\n\n'));

    await assertion;

    a.close();
    b.close();
  });

  // 回归（2026-08-10 帧合并丢字节 bug）：单帧的多段 write 合并投递时，
  // 精确读取必须按 Content-Length 完整还原 body，不得因无参 read() 吞掉缓冲而挂起/截断。
  it('回归：单帧多段写（合并投递）完整解析 JSON body', async () => {
    const [a, b] = await streamPair();

    const parsedPromise = parseRequest(b);

    // 不经 pacingWriter：请求行/头/空行/body 连续多次 write，被 byteStream 合并投递
    const { byteStream } = await import('@libp2p/utils');
    const bs = byteStream(pacingWriter(a, 0));
    const body = fromString(JSON.stringify({ token: 'jwt-abc', target_cid: 'bafy123' }));
    await bs.write(fromString('REQUEST AUTH 2.1.0\n'));
    await bs.write(fromString(`Content-Length: ${body.length}\n`));
    await bs.write(fromString('\n'));
    await bs.write(body);

    const parsed = await parsedPromise;
    expect(parsed.operation).toBe('AUTH');
    expect(parsed.body).toEqual({ token: 'jwt-abc', target_cid: 'bafy123' });

    a.close();
    b.close();
  });
});
