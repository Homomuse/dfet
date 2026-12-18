/**
 * upload-pipeline 测试（不测真 P2P）
 * mock P2PClient（uploadChunk/completeUpload 返回固定 CID）+ 注入 mock workerManager
 * （恒等密文的 EncryptedChunk），真实 FileStream/serializeEncryptedChunk 参与：
 * 验证分块数量、序列化 round trip、chunkCIDs 顺序、COMPLETE_UPLOAD 参数、
 * 进度回调单调递增、元数据单块上传路径。
 */

import { describe, it, expect, vi } from 'vitest';
import { UploadPipeline } from '../upload-pipeline';
import { deserializeEncryptedChunk, CONSTANTS_V3 } from '@dfet/core';
import type { FileChunk, EncryptedChunk } from '@dfet/core';
import type { CompleteMetadata } from '../types';

const OWNER_TARGET = '/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWRelay/p2p-circuit/p2p/12D3KooWOwner';

function createMockP2PClient() {
  const uploadChunkCalls: Array<{
    target: string; sessionId: string; chunkIndex: number; totalChunks: number;
    data: Uint8Array; filename: string; authToken: string;
  }> = [];
  const completeUploadCalls: Array<{
    target: string; sessionId: string; totalChunks: number; chunkCIDs: string[];
    totalSize: number; authToken: string; albumData?: any;
  }> = [];

  const p2pClient = {
    ensureConnection: vi.fn(async () => true),
    reset: vi.fn(async () => {}),
    closeStream: vi.fn(async () => {}),
    uploadChunk: vi.fn(async (
      target: string, sessionId: string, chunkIndex: number, totalChunks: number,
      data: Uint8Array, filename: string, authToken: string
    ) => {
      uploadChunkCalls.push({ target, sessionId, chunkIndex, totalChunks, data, filename, authToken });
      return { status: 'OK', version: '2.1.0', headers: { 'Chunk-CID': `bafy_chunk_${chunkIndex}` }, body: {} };
    }),
    completeUpload: vi.fn(async (
      target: string, sessionId: string, totalChunks: number, chunkCIDs: string[],
      totalSize: number, authToken: string, albumData?: any
    ) => {
      completeUploadCalls.push({ target, sessionId, totalChunks, chunkCIDs, totalSize, authToken, albumData });
      return {
        status: 'OK', version: '2.1.0',
        headers: { 'Content-CID': 'bafy_content_merged', 'Content-Size': String(totalSize) },
        body: {}
      };
    })
  };

  return { p2pClient, uploadChunkCalls, completeUploadCalls };
}

/** 恒等密文的 mock 加密器（nonce 全 7，ciphertext = 原文复制） */
function createMockWorkerManager() {
  const encryptCalls: Array<{ chunkIndex: bigint; dataLength: number }> = [];
  const workerManager = {
    encryptChunk: vi.fn(async (chunk: FileChunk, _key: Uint8Array): Promise<EncryptedChunk> => {
      encryptCalls.push({ chunkIndex: chunk.chunkIndex, dataLength: chunk.data.length });
      return {
        chunkIndex: chunk.chunkIndex,
        originalOffset: chunk.originalOffset,
        nonce: new Uint8Array(CONSTANTS_V3.NONCE_SIZE).fill(7),
        ciphertext: new Uint8Array(chunk.data)
      };
    }),
    releaseEncryptedChunk: vi.fn()
  };
  return { workerManager, encryptCalls };
}

function makePipeline(mocks: ReturnType<typeof createMockP2PClient>, workerManager: any) {
  return new UploadPipeline({
    p2pClient: mocks.p2pClient as any,
    workerManager,
    getAuthToken: () => 'test-identity-jwt',
    resolveTarget: () => OWNER_TARGET
  });
}

describe('upload-pipeline', () => {
  it('encryptAndUploadPipeline：分块数量/序列化/顺序/COMPLETE_UPLOAD 参数/进度单调', async () => {
    const mocks = createMockP2PClient();
    const { workerManager, encryptCalls } = createMockWorkerManager();
    const pipeline = makePipeline(mocks, workerManager);

    // 2.5MB → STREAM_CHUNK_SIZE(1MB) → 3 块
    const size = Math.floor(CONSTANTS_V3.STREAM_CHUNK_SIZE * 2.5);
    const plain = new Uint8Array(size);
    for (let i = 0; i < size; i++) plain[i] = i % 251;
    const file = new File([plain], 'movie.bin', { type: 'application/octet-stream' });
    const dek = new Uint8Array(32).fill(3);

    const progressLog: number[] = [];
    const result = await pipeline.encryptAndUploadPipeline(
      file, dek, 'movie.bin',
      (p) => progressLog.push(p.percentage),
      { albumData: { album_id: 'alb1', encrypted_dek: 'edek', content_type: 'file' } }
    );

    // 分块数量
    expect(encryptCalls.length).toBe(3);
    expect(mocks.uploadChunkCalls.length).toBe(3);

    // 加密顺序与块内容：逐块 deserialize 验证 wire 格式与数据保真
    const chunkSize = CONSTANTS_V3.STREAM_CHUNK_SIZE;
    for (let i = 0; i < 3; i++) {
      const call = mocks.uploadChunkCalls[i];
      expect(call.chunkIndex).toBe(i);
      expect(call.totalChunks).toBe(3);
      expect(call.filename).toBe('movie.bin');
      expect(call.authToken).toBe('test-identity-jwt');
      expect(call.target).toBe(OWNER_TARGET);

      const { chunk, parsedSize } = deserializeEncryptedChunk(call.data);
      expect(parsedSize).toBe(call.data.length);
      expect(chunk.chunkIndex).toBe(BigInt(i));
      expect(chunk.originalOffset).toBe(BigInt(i * chunkSize));
      expect(Array.from(chunk.nonce)).toEqual(Array.from(new Uint8Array(CONSTANTS_V3.NONCE_SIZE).fill(7)));
      const expectedPlain = plain.slice(i * chunkSize, Math.min((i + 1) * chunkSize, size));
      expect(Array.from(chunk.ciphertext)).toEqual(Array.from(expectedPlain));
    }

    // COMPLETE_UPLOAD 参数：chunkCIDs 顺序 + totalSize 为序列化后总字节数
    expect(mocks.completeUploadCalls.length).toBe(1);
    const complete = mocks.completeUploadCalls[0];
    expect(complete.chunkCIDs).toEqual(['bafy_chunk_0', 'bafy_chunk_1', 'bafy_chunk_2']);
    expect(complete.totalChunks).toBe(3);
    const expectedTotal = mocks.uploadChunkCalls.reduce((s, c) => s + c.data.length, 0);
    expect(complete.totalSize).toBe(expectedTotal);
    expect(complete.albumData).toEqual({ album_id: 'alb1', encrypted_dek: 'edek', content_type: 'file' });
    expect(complete.sessionId).toMatch(/^pipeline_\d+_[a-z0-9]+$/);

    // 结果
    expect(result.contentCID).toBe('bafy_content_merged');
    expect(result.totalChunks).toBe(3);
    expect(result.size).toBe(expectedTotal);

    // 进度单调递增且最终 100
    expect(progressLog.length).toBeGreaterThan(0);
    for (let i = 1; i < progressLog.length; i++) {
      expect(progressLog[i]).toBeGreaterThanOrEqual(progressLog[i - 1]);
    }
    expect(progressLog[progressLog.length - 1]).toBe(100);

    // 注：管道路径的流关闭由真实 P2PClient.completeUpload 的 finally 完成（与生产一致），
    // 此 mock 不复刻该内部行为，故不在此断言 closeStream。
  });

  it('uploadMetadata：CompleteMetadata JSON → 单块 metadata.json → allMetadataCID', async () => {
    const mocks = createMockP2PClient();
    const { workerManager } = createMockWorkerManager();
    const pipeline = makePipeline(mocks, workerManager);

    const metadata: CompleteMetadata = {
      shareInfo: { shareId: 'share_1_abcd1234', shareTime: 1770000000000 },
      contentList: [
        {
          contentCID: 'bafy_c0',
          encryptedDEK: {
            nonce: new Uint8Array(24).fill(1),
            ciphertext: new Uint8Array(48).fill(2),
            hmac: new Uint8Array(32).fill(3),
            version: 3
          },
          fileInfo: { filename: 'a.jpg', size: 100, type: 'image/jpeg', width: 800, height: 600 },
          orderIndex: 0
        }
      ]
    };

    const result = await pipeline.uploadMetadata(metadata);

    // 单块上传，文件名 metadata.json
    expect(mocks.uploadChunkCalls.length).toBe(1);
    const call = mocks.uploadChunkCalls[0];
    expect(call.filename).toBe('metadata.json');
    expect(call.totalChunks).toBe(1);
    expect(call.chunkIndex).toBe(0);
    expect(call.sessionId).toMatch(/^upload_\d+_[a-z0-9]+$/);

    // 上传内容就是元数据 JSON（Uint8Array 经 JSON 序列化后 TypedArray 退化为带下标的对象，
    // 与线上行为一致——这里验证原始字节可由同一序列化规则复原）
    const sentBytes = call.data;
    const sentJson = new TextDecoder().decode(sentBytes);
    expect(sentJson).toBe(JSON.stringify(metadata));

    // COMPLETE_UPLOAD 携带 1 个 chunkCID
    expect(mocks.completeUploadCalls.length).toBe(1);
    expect(mocks.completeUploadCalls[0].chunkCIDs).toEqual(['bafy_chunk_0']);
    expect(mocks.completeUploadCalls[0].totalSize).toBe(sentBytes.length);

    expect(result.allMetadataCID).toBe('bafy_content_merged');
    expect(result.size).toBe(sentBytes.length);
  });

  it('未登录（getAuthToken 返回 null）直接报错', async () => {
    const mocks = createMockP2PClient();
    const { workerManager } = createMockWorkerManager();
    const pipeline = new UploadPipeline({
      p2pClient: mocks.p2pClient as any,
      workerManager,
      getAuthToken: () => null,
      resolveTarget: () => OWNER_TARGET
    });

    await expect(
      pipeline.uploadEncryptedContent(new Uint8Array(10), 'x.bin')
    ).rejects.toThrow('未登录');
  });

  it('未配置目标（resolveTarget 返回 null）直接报错，不走任何降级', async () => {
    const mocks = createMockP2PClient();
    const { workerManager } = createMockWorkerManager();
    const pipeline = new UploadPipeline({
      p2pClient: mocks.p2pClient as any,
      workerManager,
      getAuthToken: () => 'jwt',
      resolveTarget: () => null
    });

    // 小文件路径会先整体重试一次，最终仍抛错
    await expect(
      pipeline.uploadEncryptedContent(new Uint8Array(10), 'x.bin')
    ).rejects.toThrow('未配置传输目标');
    expect(mocks.p2pClient.uploadChunk).not.toHaveBeenCalled();
  });

  it('首块失败自愈重试一次后成功', async () => {
    const mocks = createMockP2PClient();
    // 首块第一次调用失败，其后成功
    let firstChunkAttempts = 0;
    mocks.p2pClient.uploadChunk = vi.fn(async (
      target: string, sessionId: string, chunkIndex: number, totalChunks: number,
      data: Uint8Array, filename: string, authToken: string
    ) => {
      if (chunkIndex === 0 && firstChunkAttempts++ === 0) {
        throw new Error('stream reset by remote');
      }
      mocks.uploadChunkCalls.push({ target, sessionId, chunkIndex, totalChunks, data, filename, authToken });
      return { status: 'OK', version: '2.1.0', headers: { 'Chunk-CID': `bafy_chunk_${chunkIndex}` }, body: {} };
    }) as any;

    const { workerManager } = createMockWorkerManager();
    const pipeline = makePipeline(mocks, workerManager);

    const result = await pipeline.uploadEncryptedContent(new Uint8Array(100).fill(9), 'tiny.bin');

    // 首块重试成功：reset 被调用，最终拿到 contentCID
    expect(mocks.p2pClient.reset).toHaveBeenCalledWith(OWNER_TARGET);
    expect(result.contentCID).toBe('bafy_content_merged');
    expect(mocks.uploadChunkCalls.length).toBe(1);
  });
});
