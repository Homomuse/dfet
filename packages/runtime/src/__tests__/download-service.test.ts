/**
 * download-service 测试（不测真 P2P）
 * mock p2pClient（getInfo/downloadRange 返回固定字节切片），验证：
 * 分块计算（1MB 块 + 尾块）、进度字段与单调性、总字节按序拼装正确、
 * ReadableStream 形态输出、resolveTarget 为 null 时报错不降级。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DownloadService } from '../download-service';
import type { DownloadProgress } from '../types';

const OWNER = '/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWRelay/p2p-circuit/p2p/12D3KooWOwner';
const CHUNK = 1024 * 1024;

function makePlain(size: number) {
  const plain = new Uint8Array(size);
  for (let i = 0; i < size; i++) plain[i] = i % 251;
  return plain;
}

function createMockP2PClient(plain: Uint8Array) {
  const downloadRangeCalls: Array<{ addr: string; cid: string; start: number; end: number }> = [];
  const p2pClient = {
    getInfo: vi.fn(async (_addr: string, _cid: string) => ({
      size: plain.length,
      contentType: 'video/mp4',
      acceptRanges: 'bytes'
    })),
    downloadRange: vi.fn(async (addr: string, cid: string, start: number, end: number) => {
      downloadRangeCalls.push({ addr, cid, start, end });
      const data = plain.slice(start, end + 1);
      return { data, contentLength: data.length, contentRange: `bytes ${start}-${end}/${plain.length}` };
    }),
    downloadFile: vi.fn(async (addr: string, cid: string, onProgress?: (bytes: number) => void) => {
      onProgress?.(plain.length);
      return plain;
    })
  };
  return { p2pClient, downloadRangeCalls };
}

function makeService(p2pClient: any, target: string | null = OWNER) {
  return new DownloadService({
    p2pClient,
    resolveTarget: () => target
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('DownloadService.downloadContentStreaming', () => {
  it('2.5MB → 3 块：分块计算/范围请求/按序拼装/进度字段与单调性', async () => {
    const size = Math.floor(CHUNK * 2.5);
    const plain = makePlain(size);
    const { p2pClient, downloadRangeCalls } = createMockP2PClient(plain);
    const service = makeService(p2pClient);

    const progressLog: DownloadProgress[] = [];
    const result = await service.downloadContentStreaming('bafy_content', (p) => progressLog.push(p));

    // 分块计算：1MB × 2 + 0.5MB 尾块，闭区间
    expect(downloadRangeCalls.length).toBe(3);
    expect(downloadRangeCalls.map((c) => [c.start, c.end])).toEqual([
      [0, CHUNK - 1],
      [CHUNK, 2 * CHUNK - 1],
      [2 * CHUNK, size - 1]
    ]);
    // 目标地址来自 resolveTarget
    for (const call of downloadRangeCalls) {
      expect(call.addr).toBe(OWNER);
      expect(call.cid).toBe('bafy_content');
    }

    // 总字节按序拼装正确
    expect(result.length).toBe(size);
    expect(Array.from(result)).toEqual(Array.from(plain));

    // 进度：字段齐全 + 单调 + 收尾 100%
    expect(progressLog.length).toBe(3);
    for (let i = 0; i < progressLog.length; i++) {
      const p = progressLog[i];
      expect(p.totalChunks).toBe(3);
      expect(p.totalBytes).toBe(size);
      expect(p.downloadedChunks).toBe(i + 1);
      expect(p.currentChunkIndex).toBe(i);
      expect(typeof p.timestamp).toBe('number');
      if (i > 0) {
        expect(p.downloadedBytes).toBeGreaterThan(progressLog[i - 1].downloadedBytes);
        expect(p.percentage).toBeGreaterThanOrEqual(progressLog[i - 1].percentage);
      }
    }
    expect(progressLog[2].downloadedBytes).toBe(size);
    expect(progressLog[2].percentage).toBe(100);
  });

  it('文件大小为 0 时直接报错', async () => {
    const { p2pClient } = createMockP2PClient(new Uint8Array(0));
    const service = makeService(p2pClient);

    await expect(service.downloadContentStreaming('bafy_empty')).rejects.toThrow('文件大小为0');
  });
});

describe('DownloadService.downloadContentAsStream', () => {
  it('ReadableStream 逐块 enqueue，消费后拼接保真，进度单调', async () => {
    const size = Math.floor(CHUNK * 1.5);
    const plain = makePlain(size);
    const { p2pClient, downloadRangeCalls } = createMockP2PClient(plain);
    const service = makeService(p2pClient);

    const progressLog: DownloadProgress[] = [];
    const stream = await service.downloadContentAsStream('bafy_content', (p) => progressLog.push(p));

    const reader = stream.getReader();
    const received: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received.push(value);
    }

    // 每块 enqueue 一次
    expect(received.length).toBe(2);
    expect(downloadRangeCalls.length).toBe(2);

    // 拼接保真
    const total = new Uint8Array(size);
    let offset = 0;
    for (const chunk of received) { total.set(chunk, offset); offset += chunk.length; }
    expect(Array.from(total)).toEqual(Array.from(plain));

    // 进度：逐块递增，最终 100%
    expect(progressLog.length).toBe(2);
    expect(progressLog[0].downloadedChunks).toBe(1);
    expect(progressLog[1].downloadedChunks).toBe(2);
    expect(progressLog[1].percentage).toBe(100);
    expect(progressLog[1].downloadedBytes).toBe(size);
  });
});

describe('DownloadService.getContentInfo / downloadFile', () => {
  it('getContentInfo：GET_INFO 包装（size/contentType）', async () => {
    const plain = makePlain(1234);
    const { p2pClient } = createMockP2PClient(plain);
    const service = makeService(p2pClient);

    const info = await service.getContentInfo('bafy_content');

    expect(p2pClient.getInfo).toHaveBeenCalledWith(OWNER, 'bafy_content');
    expect(info).toEqual({ size: 1234, contentType: 'video/mp4', filename: undefined });
  });

  it('downloadFile 快捷方法：委托 p2pClient.downloadFile 并透传进度', async () => {
    const plain = makePlain(100);
    const { p2pClient } = createMockP2PClient(plain);
    const service = makeService(p2pClient);

    const progress: number[] = [];
    const result = await service.downloadFile('bafy_content', (b) => progress.push(b));

    expect(p2pClient.downloadFile).toHaveBeenCalledWith(OWNER, 'bafy_content', expect.any(Function));
    expect(progress).toEqual([100]);
    expect(result).toBe(plain);
  });
});

describe('DownloadService 纯 P2P：resolveTarget 为 null', () => {
  it('downloadContentStreaming / getContentInfo / downloadFile 全部直接报错，不降级、不发任何 P2P 请求', async () => {
    const plain = makePlain(100);
    const { p2pClient } = createMockP2PClient(plain);
    const service = makeService(p2pClient, null);

    await expect(service.downloadContentStreaming('bafy_x')).rejects.toThrow('未配置传输目标');
    await expect(service.getContentInfo('bafy_x')).rejects.toThrow('未配置传输目标');
    await expect(service.downloadFile('bafy_x')).rejects.toThrow('未配置传输目标');

    expect(p2pClient.getInfo).not.toHaveBeenCalled();
    expect(p2pClient.downloadRange).not.toHaveBeenCalled();
    expect(p2pClient.downloadFile).not.toHaveBeenCalled();
  });
});
