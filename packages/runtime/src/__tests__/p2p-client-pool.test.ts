/**
 * p2p-client 下载流池测试（不测真 P2P）
 * 验证 downloadRanges / downloadFile 的池化行为：
 *  - 块级并发分布到多条独立流（每流独立 AUTH，绝不共享流并发写）
 *  - 保序返回（乱序完成也按 range 下标归位）
 *  - 单块失败重试 + 槽位死亡重建
 *  - 未缓存 AUTH 凭据时给出明确报错
 * mock 方式与 p2p-client-download.test.ts 同族（mock 协议层 + 注入假 node）。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../protocol-message', () => ({
  buildRequest: vi.fn(async () => {}),
  parseResponse: vi.fn(async () => ({ status: 'OK', version: '2.1.0', headers: {}, body: {} })),
  parseRequest: vi.fn(),
  buildResponse: vi.fn(),
  concat: vi.fn()
}));

// @libp2p/webrtc 的 Node 入口 import 即 dlopen node-datachannel 原生二进制，
// 单测注入假 node、从不真建连——mock 掉该传输工厂，避免单测依赖本机原生模块
// （其会被并发进行的跨平台打包覆写成其他平台产物）。
vi.mock('@libp2p/webrtc', () => ({ webRTC: vi.fn(() => ({})) }));

import { P2PClient, PROTOCOL } from '../p2p-client';
import { buildRequest, parseResponse } from '../protocol-message';

const OWNER = '/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWRelay/p2p-circuit/p2p/12D3KooWOwner';

const buildRequestMock = buildRequest as unknown as ReturnType<typeof vi.fn>;
const parseResponseMock = parseResponse as unknown as ReturnType<typeof vi.fn>;

/** body 编码 start 偏移（4 字节大端），供保序断言 */
function bodyOfStart(start: number) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, start);
  return b;
}

/** 并发安全：请求挂在各自 stream 上（parseResponse 以 stream 取回），不读全局 lastRequest */
function bindReqToStream() {
  buildRequestMock.mockImplementation(async (stream: any, req: any) => {
    stream.__lastReq = req;
  });
}
function reqOf(stream: any) {
  return stream?.__lastReq;
}

/** 注入假 node（每次 dial 返回新流，可追踪每流收到的请求） */
function makeClient() {
  const client = new P2PClient();
  const streams: Array<{ name: string; close: () => Promise<void>; requests: any[] }> = [];
  const fakeNode = {
    dialProtocol: vi.fn(async (_ma: any, protocol: string, _opts: any) => {
      expect(protocol).toBe(PROTOCOL);
      const s = { name: `stream-${streams.length}`, close: vi.fn(async () => {}), requests: [] as any[] };
      streams.push(s);
      return s;
    }),
    services: { ping: { ping: vi.fn(async () => 5) } },
    getConnections: vi.fn(() => []),
    hangUp: vi.fn(async () => {}),
    addEventListener: vi.fn()
  };
  (client as any).node = fakeNode;
  (client as any).lastAuthToken = 'view_auth_token_1';
  return { client, fakeNode, streams };
}

/** 按 stream 上的请求给出确定响应：GET_INFO 报 File-Size；DOWNLOAD_RANGE 回显 start 偏移 body */
function routeByRequest(fileSize: number) {
  bindReqToStream();
  parseResponseMock.mockImplementation(async (stream: any) => {
    const req = reqOf(stream);
    if (req.operation === 'GET_INFO') {
      return { status: 'OK', version: '2.1.0', headers: { 'File-Size': String(fileSize), 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes' }, body: {} };
    }
    if (req.operation === 'DOWNLOAD_RANGE') {
      const start = parseInt(req.headers['Range-Start'], 10);
      return { status: 'OK', version: '2.1.0', headers: { 'Content-Length': '4', 'Content-Range': `bytes ${start}-/-` }, body: bodyOfStart(start) };
    }
    return { status: 'OK', version: '2.1.0', headers: {}, body: {} };
  });
}

/** 记录每个假流收到的请求（供帧完整性断言） */
function trackRequestsPerStream(streams: Array<{ requests: any[] }>) {
  buildRequestMock.mockImplementation(async (stream: any, req: any) => {
    stream.__lastReq = req;
    const s = streams.find(x => x === stream);
    if (s) s.requests.push(req);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  parseResponseMock.mockImplementation(async () => ({ status: 'OK', version: '2.1.0', headers: {}, body: {} }));
  bindReqToStream();
});

describe('下载流池 downloadRanges', () => {
  it('块并发分布到多条流且每流独立 AUTH；保序返回（响应乱序）', async () => {
    const { client, streams } = makeClient();
    trackRequestsPerStream(streams);
    // 制造乱序完成：start 越大的块延迟越久；按流取回各自请求（并发安全）
    parseResponseMock.mockImplementation(async (stream: any) => {
      const req = reqOf(stream);
      if (req.operation === 'DOWNLOAD_RANGE') {
        const start = parseInt(req.headers['Range-Start'], 10);
        await new Promise(r => setTimeout(r, (4 - start / 100) * 15));
        return { status: 'OK', version: '2.1.0', headers: {}, body: bodyOfStart(start) };
      }
      return { status: 'OK', version: '2.1.0', headers: {}, body: {} };
    });

    const ranges = [0, 100, 200, 300].map(s => ({ start: s, end: s + 99 }));
    const results = await client.downloadRanges(OWNER, 'cid_x', ranges);

    // 保序：结果按下标归位
    expect(results.map(r => new DataView(r.buffer).getUint32(0))).toEqual([0, 100, 200, 300]);
    // ≥2 条流被使用（并发真实分布）
    const activeStreams = streams.filter(s => s.requests.some(r => r.operation === 'DOWNLOAD_RANGE'));
    expect(activeStreams.length).toBeGreaterThanOrEqual(2);
    // 帧完整性：每条流先 AUTH 再业务请求，且同流上请求串行（这里每条流至多 1 个 range）
    for (const s of activeStreams) {
      expect(s.requests[0].operation).toBe('AUTH');
      expect(s.requests.filter((r: any) => r.operation === 'DOWNLOAD_RANGE').length).toBe(1);
    }
  });

  it('流数超过池大小时同流复用（轮询）：6 块 / 池 4 → 每流 ≤2 块', async () => {
    const { client, streams } = makeClient();
    routeByRequest(600);
    trackRequestsPerStream(streams);

    const ranges = [0, 100, 200, 300, 400, 500].map(s => ({ start: s, end: s + 99 }));
    await client.downloadRanges(OWNER, 'cid_x', ranges);

    const activeStreams = streams.filter(s => s.requests.some(r => r.operation === 'DOWNLOAD_RANGE'));
    const counts = activeStreams.map(s => s.requests.filter((r: any) => r.operation === 'DOWNLOAD_RANGE').length);
    expect(Math.max(...counts)).toBeLessThanOrEqual(2);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(6);
  });

  it('单块失败重试：槽位死亡后重建新流，最终成功', async () => {
    const { client, streams } = makeClient();
    trackRequestsPerStream(streams);
    let failOnce = true;
    parseResponseMock.mockImplementation(async (stream: any) => {
      const req = reqOf(stream);
      if (req.operation === 'DOWNLOAD_RANGE' && failOnce) {
        failOnce = false;
        throw new Error('simulated stream reset');
      }
      if (req.operation === 'GET_INFO') {
        return { status: 'OK', version: '2.1.0', headers: { 'File-Size': '200' }, body: {} };
      }
      if (req.operation === 'DOWNLOAD_RANGE') {
        const start = parseInt(req.headers['Range-Start'], 10);
        return { status: 'OK', version: '2.1.0', headers: {}, body: bodyOfStart(start) };
      }
      return { status: 'OK', version: '2.1.0', headers: {}, body: {} };
    });

    const results = await client.downloadRanges(OWNER, 'cid_x', [{ start: 0, end: 199 }]);
    expect(new DataView(results[0].buffer).getUint32(0)).toBe(0);
    // 重建产生第二条流（第一条已死）
    expect(streams.length).toBe(2);
  });

  it('重试耗尽仍失败 → 整体抛错（4 次尝试，退避 1s/2s/4s）', async () => {
    const { client } = makeClient();
    bindReqToStream();
    parseResponseMock.mockImplementation(async (stream: any) => {
      const req = reqOf(stream);
      if (req.operation === 'DOWNLOAD_RANGE') throw new Error('permanent failure');
      return { status: 'OK', version: '2.1.0', headers: {}, body: {} };
    });

    await expect(client.downloadRanges(OWNER, 'cid_x', [{ start: 0, end: 99 }]))
      .rejects.toThrow('permanent failure');
  });

  it('未缓存 AUTH 凭据 → 明确报错（不静默 dial）', async () => {
    const { client } = makeClient();
    (client as any).lastAuthToken = null;
    await expect(client.downloadRanges(OWNER, 'cid_x', [{ start: 0, end: 99 }]))
      .rejects.toThrow(/AUTH/);
  });

  it('onProgress 累计已完成字节', async () => {
    const { client } = makeClient();
    routeByRequest(400);
    const progress: number[] = [];
    await client.downloadRanges(OWNER, 'cid_x', [0, 100, 200, 300].map(s => ({ start: s, end: s + 99 })), b => progress.push(b));
    expect(progress[progress.length - 1]).toBe(16);
  });
});

describe('downloadFile 走流池', () => {
  it('分块并发下载并按序拼装（2.5 块 → 3 块归位）', async () => {
    const { client } = makeClient();
    routeByRequest(2500);
    // 显式 chunkSize=1024：让三块的起始偏移成为 0/1024/2048，便于按序断言
    const data = await client.downloadFile(OWNER, 'cid_big', undefined, 1024);
    expect(data.length).toBe(2500);
    // mock 每块只回 4 字节（回显 start），拼装是连续拼接：前 12 字节 = 三块回显按序相连
    expect(Array.from(data.slice(0, 12))).toEqual([
      ...bodyOfStart(0), ...bodyOfStart(1024), ...bodyOfStart(2048)
    ]);
  });
});
