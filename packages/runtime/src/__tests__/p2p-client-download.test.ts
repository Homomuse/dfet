/**
 * p2p-client 下载侧测试（不测真 P2P）
 * mock 协议层（buildRequest/parseResponse）+ 注入假 node/stream（绕过 init/dial），
 * 验证 performAuth / getBlock / getInfo / downloadRange / downloadFile / verifyCreator
 * 的请求帧格式（operation、version、headers、body 形状）、响应解析、
 * 凭据缓存与断流自动重 AUTH、错误关流语义。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../protocol-message', () => ({
  buildRequest: vi.fn(async () => {}),
  parseResponse: vi.fn(async () => ({ status: 'OK', version: '2.1.0', headers: {}, body: {} })),
  parseRequest: vi.fn(),
  buildResponse: vi.fn(),
  concat: vi.fn()
}));

// 同 pool 测试：单测注入假 node、从不真建连，mock 掉 webrtc 传输工厂，
// 避免 import 链 dlopen node-datachannel 原生二进制（会被跨平台打包覆写）。
vi.mock('@libp2p/webrtc', () => ({ webRTC: vi.fn(() => ({})) }));

import { P2PClient, PROTOCOL } from '../p2p-client';
import { buildRequest, parseResponse } from '../protocol-message';

const OWNER = '/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWRelay/p2p-circuit/p2p/12D3KooWOwner';

const buildRequestMock = buildRequest as unknown as ReturnType<typeof vi.fn>;
const parseResponseMock = parseResponse as unknown as ReturnType<typeof vi.fn>;

function okResponse(headers: Record<string, string> = {}, body: any = {}) {
  return { status: 'OK', version: '2.1.0', headers, body };
}

/** 构造注入了假 node/stream 的客户端（已建立到 OWNER 的流，绕过 init/dial） */
function makeClient() {
  const client = new P2PClient();
  const fakeStream = { close: vi.fn(async () => {}) };
  const fakeNode = {
    dialProtocol: vi.fn(async (_ma: any, protocol: string, _opts: any) => {
      expect(protocol).toBe(PROTOCOL);
      // 每次 dial 返回独立流：下载流池的并发性正是建立在"多条真实流"之上，
      // 共享同一假流会让 __lastReq 互相覆盖（mock 按流挂请求）
      return { close: vi.fn(async () => {}) };
    }),
    services: { ping: { ping: vi.fn(async () => 5) } },
    getConnections: vi.fn(() => []),
    hangUp: vi.fn(async () => {}),
    addEventListener: vi.fn()
  };
  (client as any).node = fakeNode;
  (client as any).stream = fakeStream;
  (client as any).streamOwner = OWNER;
  return { client, fakeStream, fakeNode };
}

/** 取 buildRequest 第 n 次调用的请求对象 */
function requestAt(n: number) {
  return buildRequestMock.mock.calls[n][1];
}

beforeEach(() => {
  vi.clearAllMocks();
  parseResponseMock.mockImplementation(async () => okResponse());
});

describe('p2p-client 下载操作帧构造', () => {
  it('getBlock：GET_BLOCK 帧（body.cid），返回原始字节', async () => {
    const { client, fakeStream } = makeClient();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    parseResponseMock.mockImplementation(async () => okResponse({}, bytes));

    const result = await client.getBlock(OWNER, 'bafy_block_1');

    expect(buildRequestMock).toHaveBeenCalledTimes(1);
    expect(buildRequestMock.mock.calls[0][0]).toBe(fakeStream);
    expect(requestAt(0)).toEqual({
      operation: 'GET_BLOCK',
      version: '2.1.0',
      headers: {},
      body: { cid: 'bafy_block_1' }
    });
    expect(result).toBe(bytes);
  });

  it('getInfo：GET_INFO 帧（Content-CID 头），解析 File-Size/Content-Type/Accept-Ranges', async () => {
    const { client } = makeClient();
    parseResponseMock.mockImplementation(async () =>
      okResponse({ 'File-Size': '1234', 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' })
    );

    const info = await client.getInfo(OWNER, 'bafy_content_1');

    expect(requestAt(0)).toEqual({
      operation: 'GET_INFO',
      version: '2.1.0',
      headers: { 'Content-CID': 'bafy_content_1' },
      body: {}
    });
    expect(info).toEqual({ size: 1234, contentType: 'video/mp4', acceptRanges: 'bytes' });
  });

  it('downloadRange：DOWNLOAD_RANGE 帧（闭区间字符串头），解析 data/contentLength/contentRange', async () => {
    const { client } = makeClient();
    const data = new Uint8Array(100).fill(7);
    parseResponseMock.mockImplementation(async () =>
      okResponse({ 'Content-Length': '100', 'Content-Range': 'bytes 0-99/1000' }, data)
    );

    const result = await client.downloadRange(OWNER, 'bafy_content_1', 0, 99);

    expect(requestAt(0)).toEqual({
      operation: 'DOWNLOAD_RANGE',
      version: '2.1.0',
      headers: { 'Content-CID': 'bafy_content_1', 'Range-Start': '0', 'Range-End': '99' },
      body: {}
    });
    expect(result.data).toBe(data);
    expect(result.contentLength).toBe(100);
    expect(result.contentRange).toBe('bytes 0-99/1000');
  });

  it('verifyCreator：VERIFY_CREATOR 帧（body shareToken/userId），返回 body；失败吞掉返回 isCreator:false 并关流', async () => {
    const { client } = makeClient();
    parseResponseMock.mockImplementation(async () =>
      okResponse({}, { isCreator: true, metadata: { nickname: 'kaiser' } })
    );

    const result = await client.verifyCreator(OWNER, 'share_tok', 'user_1');
    expect(requestAt(0)).toEqual({
      operation: 'VERIFY_CREATOR',
      version: '2.1.0',
      headers: {},
      body: { shareToken: 'share_tok', userId: 'user_1' }
    });
    expect(result).toEqual({ isCreator: true, metadata: { nickname: 'kaiser' } });

    // 失败路径：抛错被吞，返回 { isCreator: false }，流被关闭
    buildRequestMock.mockRejectedValueOnce(new Error('stream reset'));
    const failed = await client.verifyCreator(OWNER, 'share_tok', 'user_1');
    expect(failed).toEqual({ isCreator: false });
    expect((client as any).stream).toBeNull();
  });

  it('getBlock 非 OK 响应：抛 Error-Message 并关流', async () => {
    const { client } = makeClient();
    parseResponseMock.mockImplementation(async () => ({
      status: 'ERROR', version: '2.1.0', headers: { 'Error-Message': 'block not found' }, body: {}
    }));

    await expect(client.getBlock(OWNER, 'bafy_x')).rejects.toThrow('block not found');
    expect((client as any).stream).toBeNull();
    expect((client as any).streamOwner).toBeNull();
  });
});

describe('performAuth 与凭据缓存', () => {
  it('显式握手：复用已建流发送 AUTH 帧（body token/target_cid），缓存凭据', async () => {
    const { client, fakeStream, fakeNode } = makeClient();

    const ok = await client.performAuth(OWNER, 'view-jwt', 'bafy_target');

    // (a)-lite：返回 AuthResult；mock 响应体无 allowDownload 字段 → undefined
    expect(ok).toEqual({ allowDownload: undefined });
    expect(fakeNode.dialProtocol).not.toHaveBeenCalled(); // 复用已建流，不重拨
    expect(buildRequestMock).toHaveBeenCalledTimes(1);
    expect(buildRequestMock.mock.calls[0][0]).toBe(fakeStream);
    expect(requestAt(0)).toEqual({
      operation: 'AUTH',
      version: '2.1.0',
      headers: {},
      body: { token: 'view-jwt', target_cid: 'bafy_target' }
    });
    expect((client as any).lastAuthToken).toBe('view-jwt');
    expect((client as any).lastTargetCid).toBe('bafy_target');
  });

  it('无流时先 dialProtocol 再 AUTH；AUTH 失败抛错并关流', async () => {
    const { client, fakeNode } = makeClient();
    (client as any).stream = null;
    (client as any).streamOwner = null;

    // 成功路径：建流 + AUTH
    const ok = await client.performAuth(OWNER, 'view-jwt');
    expect(ok).toEqual({ allowDownload: undefined });
    expect(fakeNode.dialProtocol).toHaveBeenCalledTimes(1);
    expect(requestAt(0).body).toEqual({ token: 'view-jwt', target_cid: undefined });

    // 失败路径：AUTH 响应非 OK → 'Auth failed: ...'，关流
    parseResponseMock.mockImplementation(async () => ({
      status: 'ERROR', version: '2.1.0', headers: { 'Error-Message': 'token expired' }, body: {}
    }));
    await expect(client.performAuth(OWNER, 'bad-jwt')).rejects.toThrow('Auth failed: token expired');
    expect((client as any).stream).toBeNull();
  });

  it('(a)-lite：AUTH 响应体 allowDownload 字段透传（新 Owner 当前权限）', async () => {
    const { client } = makeClient();
    parseResponseMock.mockImplementation(async () => ({
      status: 'OK', version: '2.1.0', headers: {}, body: { status: 'authorized', allowDownload: false }
    }));
    const res = await client.performAuth(OWNER, 'view-jwt');
    expect(res).toEqual({ allowDownload: false });
  });

  it('断流重建后 ensureStream 用缓存凭据自动重 AUTH（先 AUTH 帧后 GET_BLOCK 帧）', async () => {
    const { client, fakeNode } = makeClient();

    // 1) 显式握手建立凭据缓存
    await client.performAuth(OWNER, 'view-jwt', 'bafy_target');
    expect(buildRequestMock).toHaveBeenCalledTimes(1);

    // 2) 模拟断流
    await client.closeStream();
    expect((client as any).stream).toBeNull();

    // 3) 下载操作触发重建：dial 新流 → 自动 AUTH（缓存凭据）→ GET_BLOCK
    const bytes = new Uint8Array([9, 9]);
    parseResponseMock.mockImplementation(async () => okResponse({}, bytes));
    const result = await client.getBlock(OWNER, 'bafy_block_9');

    expect(fakeNode.dialProtocol).toHaveBeenCalledTimes(1);
    expect(buildRequestMock).toHaveBeenCalledTimes(3); // 初次 AUTH + 自动重 AUTH + GET_BLOCK
    expect(requestAt(1)).toEqual({
      operation: 'AUTH',
      version: '2.1.0',
      headers: {},
      body: { token: 'view-jwt', target_cid: 'bafy_target' }
    });
    expect(requestAt(2).operation).toBe('GET_BLOCK');
    expect(result).toBe(bytes);
  });

  it('从未握手过的下载操作：新流不重 AUTH，直接发业务帧', async () => {
    const { client, fakeNode } = makeClient();
    (client as any).stream = null;
    (client as any).streamOwner = null;

    parseResponseMock.mockImplementation(async () => okResponse({}, new Uint8Array([1])));
    await client.getBlock(OWNER, 'bafy_block_1');

    expect(fakeNode.dialProtocol).toHaveBeenCalledTimes(1);
    expect(buildRequestMock).toHaveBeenCalledTimes(1);
    expect(requestAt(0).operation).toBe('GET_BLOCK'); // 无缓存凭据 → 无 AUTH 帧
  });
});

describe('downloadFile（分块下载 + 重试 + 按序拼装）', () => {
  const CHUNK = 1024 * 1024;

  /** downloadFile 现经下载流池：池取流要求已缓存 AUTH 凭据（等价 viewer 流程先 performAuth） */
  function makeAuthedClient() {
    const m = makeClient();
    (m.client as any).lastAuthToken = 'view_auth_token_1';
    return m;
  }

  function setupProtocolMock(size: number, plain: Uint8Array, failOnceAtStart?: number) {
    const rangeAttempts: Record<number, number> = {};
    // 并发安全：请求挂在各自 stream 上（downloadFile 现经流池并发，全局 lastReq 会互相踩）
    buildRequestMock.mockImplementation(async (stream: any, req: any) => { stream.__lastReq = req; });
    parseResponseMock.mockImplementation(async (stream: any) => {
      const lastReq = stream.__lastReq;
      if (lastReq?.operation === 'GET_INFO') {
        return okResponse({ 'File-Size': String(size), 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes' });
      }
      if (lastReq?.operation === 'DOWNLOAD_RANGE') {
        const s = Number(lastReq.headers['Range-Start']);
        const e = Number(lastReq.headers['Range-End']);
        rangeAttempts[s] = (rangeAttempts[s] || 0) + 1;
        if (failOnceAtStart === s && rangeAttempts[s] === 1) {
          return { status: 'ERROR', version: '2.1.0', headers: { 'Error-Message': 'boom' }, body: {} };
        }
        const data = plain.slice(s, e + 1);
        return okResponse({ 'Content-Length': String(data.length), 'Content-Range': `bytes ${s}-${e}/${size}` }, data);
      }
      return okResponse();
    });
    return { rangeAttempts };
  }

  it('2.5MB 默认 1MB 分块：3 帧范围请求、进度累计字节、拼装保真', async () => {
    const { client } = makeAuthedClient();
    const size = Math.floor(CHUNK * 2.5);
    const plain = new Uint8Array(size);
    for (let i = 0; i < size; i++) plain[i] = i % 251;
    setupProtocolMock(size, plain);

    const progress: number[] = [];
    const result = await client.downloadFile(OWNER, 'bafy_file', (b) => progress.push(b));

    // GET_INFO ×1 + DOWNLOAD_RANGE ×3
    const ops = buildRequestMock.mock.calls.map((c) => c[1]);
    expect(ops.filter((r) => r.operation === 'GET_INFO').length).toBe(1);
    const ranges = ops.filter((r) => r.operation === 'DOWNLOAD_RANGE').map((r) => r.headers);
    expect(ranges).toEqual([
      { 'Content-CID': 'bafy_file', 'Range-Start': '0', 'Range-End': String(CHUNK - 1) },
      { 'Content-CID': 'bafy_file', 'Range-Start': String(CHUNK), 'Range-End': String(2 * CHUNK - 1) },
      { 'Content-CID': 'bafy_file', 'Range-Start': String(2 * CHUNK), 'Range-End': String(size - 1) }
    ]);

    // 进度（并发完成顺序不保证）：3 个完成事件、终值=总大小、无超总量
    expect(progress.length).toBe(3);
    expect(progress[progress.length - 1]).toBe(size);
    expect(Math.max(...progress)).toBe(size);

    // 按序拼装保真
    expect(result.length).toBe(size);
    expect(Array.from(result)).toEqual(Array.from(plain));
  });

  it('单块失败重试一次后成功，结果仍保真', async () => {
    const { client } = makeAuthedClient();
    const size = Math.floor(CHUNK * 1.5);
    const plain = new Uint8Array(size);
    for (let i = 0; i < size; i++) plain[i] = (i * 7) % 253;
    const { rangeAttempts } = setupProtocolMock(size, plain, CHUNK); // 第 2 块（start=1MB）首次失败

    const result = await client.downloadFile(OWNER, 'bafy_file');

    expect(rangeAttempts[CHUNK]).toBe(2); // 失败 1 次 + 重试 1 次
    expect(Array.from(result)).toEqual(Array.from(plain));
  }, 20000);
});
