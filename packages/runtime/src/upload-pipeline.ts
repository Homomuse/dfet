/**
 * 上传管道（dFET 参考运行时版）
 *
 * 合并自 sharer 的三个上传服务（纯 P2P 模式）：
 * - services/PipelineUploadService.ts：管道式加密上传（边加密边上传）
 * - services/StreamingUploadService.ts：分块流式上传（仅 P2P 路径）
 * - services/StorageService.ts 的上传侧：元数据单块上传
 *
 * 行为差异（有意为之）：
 * - 构造注入 { p2pClient, workerManager | workerScriptPath, bufferPool?, getAuthToken, resolveTarget }，
 *   不读取 window.HOMOMUSE_P2P_TARGET / HOMOMUSE_P2P_OWNER_NICKNAME，不 import ProxyService
 * - HomomuseServiceV3 的 (x as any).workerManager / serializeEncryptedChunk 黑魔法替换为
 *   直接使用 @dfet/core 导出（WorkerManager / serializeEncryptedChunk）
 * - HTTP 降级死代码不搬迁（原 completeUploadInternal/uploadChunkInternal 的"网络降级已禁用"
 * 分支、axios 实例、cancelUpload/getUploadStatus 等 HTTP 端点调用全部移除）；
 *   P2P 不可用时直接报错
 * - 保留：6 并发管道结构（P2P 单流锁天然串行化）、首块失败自愈重试一次、
 *   小文件（<=5 块）整体重试一次、5MB 流式块大小、sessionId 生成形态
 */

import { CONSTANTS_V3, FileStream, BufferPool, WorkerManager, serializeEncryptedChunk } from '@dfet/core';
import type { FileChunk, EncryptedChunk } from '@dfet/core';
import { P2PClient } from './p2p-client';
import type { CompleteMetadata, MetadataUploadResult } from './types';

// ======================== 进度与结果类型 ========================

/**
 * 管道式上传进度
 */
export interface PipelineUploadProgress {
  processedBytes: number;
  totalBytes: number;
  percentage: number;
  encryptedChunks: number;
  uploadedChunks: number;
  totalChunks: number;
  timestamp: number;
}

/**
 * 管道式上传结果
 */
export interface PipelineUploadResult {
  contentCID: string;
  url: string;
  size: number;
  totalChunks: number;
  duration?: number;  // 视频时长（秒）
  width?: number;     // 视频宽度
  height?: number;    // 视频高度
  mimeType?: string;  // RFC 6381 格式的 MIME 类型
  rotation?: number;  // 视频旋转角度（0, 90, 180, 270）
}

/**
 * 管道式上传选项
 */
export interface PipelineUploadOptions {
  maxConcurrent?: number;
  albumData?: { album_id: string; encrypted_dek: string; content_type: string };
}

/**
 * 分块流式上传进度
 */
export interface StreamUploadProgress {
  uploadedChunks: number;
  totalChunks: number;
  uploadedBytes: number;
  totalBytes: number;
  percentage: number;
  currentChunkIndex: number;
}

/**
 * 分块流式上传结果
 */
export interface StreamUploadResult {
  contentCID: string;
  url: string;
  size: number;
  sessionId: string;
  chunksCount: number;
}

// ======================== 依赖注入接口 ========================

/**
 * 块加密器接口（WorkerManager 的最小可用面；测试可注入 mock）
 */
export interface ChunkEncryptor {
  encryptChunk(chunk: FileChunk, key: Uint8Array): Promise<EncryptedChunk>;
  releaseEncryptedChunk?(chunk: EncryptedChunk): void;
}

/**
 * UploadPipeline 构造依赖
 */
export interface UploadPipelineDeps {
  /** P2P 客户端（负责与 Owner 的块传输协议） */
  p2pClient: P2PClient;
  /** 块加密器（通常为 dfet-core 的 WorkerManager 实例）；不传时按 workerScriptPath 惰性创建 */
  workerManager?: ChunkEncryptor;
  /** Worker 脚本路径（仅在未传 workerManager 时生效），默认 '/worker.js' */
  workerScriptPath?: string;
  /** Worker 池大小（仅在未传 workerManager 时生效），默认 dfet-core 的 WORKER_POOL_SIZE */
  workerPoolSize?: number;
  /** 缓冲池（不传则内部创建默认实例） */
  bufferPool?: BufferPool;
  /** 获取当前身份令牌（Identity JWT）；返回 null 视为未登录 */
  getAuthToken: () => string | null;
  /** 解析上传目标（Owner 的完整 multiaddr，含 /p2p-circuit 前缀路径）；返回 null 视为未配置 */
  resolveTarget: () => string | null;
}

interface ChunkUploadRequest {
  chunkIndex: number;
  totalChunks: number;
  chunkData: Uint8Array;
  sessionId: string;
  filename: string;
  chunkSize: number;
}

interface ChunkUploadResponse {
  chunkIndex: number;
  chunkCID: string;
  sessionId: string;
  chunkSize: number;
}

/**
 * 上传管道
 * 一个连贯的上传模块：分块加密 → 序列化 → P2P 块传输 → 完成合并 → 元数据上传
 */
export class UploadPipeline {
  private p2pClient: P2PClient;
  private workerManager: ChunkEncryptor | null;
  private workerScriptPath: string;
  private workerPoolSize?: number;
  private bufferPool: BufferPool;
  private getAuthToken: () => string | null;
  private resolveTarget: () => string | null;

  private readonly CHUNK_SIZE = 5 * 1024 * 1024; // 5MB块大小（流式上传）
  private readonly MAX_CONCURRENT_UPLOADS = 1;   // 串行上传以支持流复用
  private readonly MAX_CONCURRENT_CHUNKS = 6;    // 管道最大并发块数

  constructor(deps: UploadPipelineDeps) {
    this.p2pClient = deps.p2pClient;
    this.workerManager = deps.workerManager || null;
    this.workerScriptPath = deps.workerScriptPath || '/worker.js';
    this.workerPoolSize = deps.workerPoolSize;
    this.bufferPool = deps.bufferPool || new BufferPool(CONSTANTS_V3.DEFAULT_POOL_SIZE);
    this.getAuthToken = deps.getAuthToken;
    this.resolveTarget = deps.resolveTarget;
  }

  /**
   * 惰性创建并初始化 WorkerManager（仅在未注入 workerManager 时）
   */
  private async ensureWorkerManager(): Promise<ChunkEncryptor> {
    if (!this.workerManager) {
      const wm = new WorkerManager(this.workerScriptPath);
      if (this.workerPoolSize !== undefined) {
        await wm.initialize(this.workerPoolSize);
      } else {
        await wm.initialize();
      }
      this.workerManager = wm;
    }
    return this.workerManager;
  }

  /**
   * 生成上传会话ID
   */
  private generateSessionId(prefix: 'upload' | 'pipeline'): string {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
  }

  /**
   * 确保 P2P 连接和鉴权目标就绪
   * 通过注入的 resolveTarget 获取 Owner 地址，并真正初始化/校验 P2PClient、
   * 在需要时 ping Owner 预热连接。连接失败则重置后重试一次。
   */
  private async ensureP2PConnection(): Promise<string> {
    const p2pTarget = this.resolveTarget();
    if (!p2pTarget) {
      throw new Error('未配置传输目标：请先通过 resolveTarget 提供 Owner 的 P2P 地址。');
    }

    // 从完整目标地址中拆出 Relay 地址（/p2p-circuit 之前的部分）
    const parts = p2pTarget.split('/p2p-circuit');
    const relayAddr = parts.length > 1 ? parts[0] : '';
    if (!relayAddr) {
      throw new Error('Hoho 找不到去 Momo 的路，请刷新后再试。');
    }

    // 移动网络/首次加载时 ICE 协商可能不稳定，连接失败则重置后重试一次
    const maxAttempts = 2;
    let connected = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        connected = await this.p2pClient.ensureConnection(relayAddr, p2pTarget);
      } catch (err) {
        console.warn(`[WARN] ensureP2PConnection 第 ${attempt}/${maxAttempts} 次异常:`, err);
      }
      if (connected) break;
      if (attempt < maxAttempts) {
        await this.p2pClient.reset(p2pTarget);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    if (!connected) {
      throw new Error('Hoho 没能联系上 Momo，请检查网络或刷新后重试。');
    }

    return p2pTarget;
  }

  // ======================== 流式上传（已加密字节） ========================

  /**
   * 流式上传加密内容（公共入口）
   * 小文件（<=5 块）失败时会自动重置连接并重试一次。
   */
  async uploadEncryptedContent(
    encryptedData: Uint8Array,
    filename: string,
    onProgress?: (progress: StreamUploadProgress) => void,
    albumData?: { album_id: string; encrypted_dek: string; content_type: string }
  ): Promise<StreamUploadResult> {
    const totalChunks = Math.ceil(encryptedData.length / this.CHUNK_SIZE);
    try {
      return await this.uploadEncryptedContentInternal(encryptedData, filename, onProgress, albumData);
    } catch (error) {
      // 图片/元数据等小文件：整体重试一次，解决首次上传时 P2P 通道未完全就绪的问题
      if (totalChunks <= 5) {
        console.warn('[WARN] 小文件上传失败，尝试重置 P2P 连接后重试一次:', error);
        const p2pTarget = this.resolveTarget();
        if (p2pTarget) {
          await this.p2pClient.reset(p2pTarget);
          await new Promise((resolve) => setTimeout(resolve, 800));
        }
        return await this.uploadEncryptedContentInternal(encryptedData, filename, onProgress, albumData);
      }
      throw error;
    }
  }

  /**
   * 流式上传加密内容（单次尝试）
   */
  private async uploadEncryptedContentInternal(
    encryptedData: Uint8Array,
    filename: string,
    onProgress?: (progress: StreamUploadProgress) => void,
    albumData?: { album_id: string; encrypted_dek: string; content_type: string }
  ): Promise<StreamUploadResult> {

    const authToken = this.getAuthToken();
    if (!authToken) throw new Error('未登录');

    try {
      // 确保连接
      const p2pTarget = await this.ensureP2PConnection();

      const sessionId = this.generateSessionId('upload');
      const totalChunks = Math.ceil(encryptedData.length / this.CHUNK_SIZE);
      const chunkCIDs: string[] = new Array(totalChunks);
      let uploadedBytes = 0;

      // 分批处理上传，控制并发数量
      for (let batchStart = 0; batchStart < totalChunks; batchStart += this.MAX_CONCURRENT_UPLOADS) {
        const batchEnd = Math.min(batchStart + this.MAX_CONCURRENT_UPLOADS, totalChunks);
        const batchPromises: Promise<ChunkUploadResponse>[] = [];

        // 创建当前批次的上传任务
        for (let i = batchStart; i < batchEnd; i++) {
          const start = i * this.CHUNK_SIZE;
          const end = Math.min(start + this.CHUNK_SIZE, encryptedData.length);
          const chunkData = encryptedData.slice(start, end);

          batchPromises.push(
            this.uploadChunkInternal(p2pTarget, {
              chunkIndex: i,
              totalChunks,
              chunkData,
              sessionId,
              filename,
              chunkSize: chunkData.length
            }, authToken)
          );
        }

        // 等待当前批次完成
        const batchResults = await Promise.all(batchPromises);

        // 处理批次结果
        for (const result of batchResults) {
          chunkCIDs[result.chunkIndex] = result.chunkCID;
          uploadedBytes += result.chunkSize;

          // 更新进度
          onProgress?.({
            uploadedChunks: result.chunkIndex + 1,
            totalChunks,
            uploadedBytes,
            totalBytes: encryptedData.length,
            percentage: Math.floor((uploadedBytes / encryptedData.length) * 100),
            currentChunkIndex: result.chunkIndex
          });
        }

        if (totalChunks > 1) {
        }
      }

      // 验证所有块都已上传
      for (let i = 0; i < totalChunks; i++) {
        if (!chunkCIDs[i]) {
          throw new Error(`块 ${i} 上传失败，缺少CID`);
        }
      }

      // 完成上传，合并所有块
      const result = await this.completeUploadInternal(p2pTarget, {
        sessionId,
        chunkCIDs,
        totalSize: encryptedData.length,
        totalChunks,
        filename,
        albumData
      }, authToken);

      return result;
    } finally {
      // 确保 P2P 流被关闭，释放资源
      await this.p2pClient.closeStream();
    }
  }

  /**
   * 上传单个块（纯 P2P）
   * 对首块增加一次自愈重试：失败后重置连接并重新建立通道。
   */
  private async uploadChunkInternal(
    p2pTarget: string,
    request: ChunkUploadRequest,
    authToken: string,
    retried = false
  ): Promise<ChunkUploadResponse> {
    try {
      const response = await this.p2pClient.uploadChunk(
        p2pTarget,
        request.sessionId,
        request.chunkIndex,
        request.totalChunks,
        request.chunkData,
        request.filename,
        authToken
      );

      if (response.status === 'OK') {
        return {
          chunkIndex: request.chunkIndex,
          chunkCID: response.headers['Chunk-CID'],
          sessionId: request.sessionId,
          chunkSize: request.chunkSize
        };
      }
      throw new Error(`P2P 块上传返回异常状态: ${response.status}`);
    } catch (e) {
      console.warn(`[WARN] 第 ${request.chunkIndex} 块传输上传失败:`, e);

      // 首块失败时尝试重置连接并重试一次（解决首次上传时 ICE 协商/流坏状态问题）
      if (!retried && request.chunkIndex === 0) {
        try {
          await this.p2pClient.reset(p2pTarget);
          const relayAddr = p2pTarget.split('/p2p-circuit')[0] || '';
          if (relayAddr) {
            await this.p2pClient.ensureConnection(relayAddr, p2pTarget);
            return this.uploadChunkInternal(p2pTarget, request, authToken, true);
          }
        } catch (retryError) {
          console.error('[ERROR] 重试首块时仍然失败:', retryError);
        }
      }
    }

    // 纯 P2P 模式：无 HTTP 降级，直接报错
    throw new Error(`P2P 块上传失败（第 ${request.chunkIndex} 块），请检查网络后重试`);
  }

  /**
   * 完成上传，合并所有块（纯 P2P）
   */
  private async completeUploadInternal(
    p2pTarget: string,
    request: {
      sessionId: string;
      chunkCIDs: string[];
      totalSize: number;
      totalChunks: number;
      filename: string;
      albumData?: { album_id: string; encrypted_dek: string; content_type: string };
    },
    authToken: string
  ): Promise<StreamUploadResult> {
    try {
      const response = await this.p2pClient.completeUpload(
        p2pTarget,
        request.sessionId,
        request.totalChunks,
        request.chunkCIDs,
        request.totalSize,
        authToken,
        request.albumData
      );

      if (response.status === 'OK') {
        return {
          contentCID: response.headers['Content-CID'],
          url: '', // P2P 不直接返回 URL
          size: parseInt(response.headers['Content-Size']),
          sessionId: request.sessionId,
          chunksCount: request.totalChunks
        };
      }
      throw new Error(`P2P 完成上传返回异常状态: ${response.status}`);
    } catch (e) {
      console.warn(`[WARN] P2P 完成上传失败:`, e);
      // 纯 P2P 模式：无 HTTP 降级，直接报错
      throw new Error('P2P 完成上传失败，请检查网络后重试');
    }
  }

  // ======================== 管道式加密上传 ========================

  /**
   * 管道式加密上传（边加密边上传）
   * FileStream 分块 → WorkerManager.encryptChunk → serializeEncryptedChunk
   * → P2P UPLOAD_CHUNK → COMPLETE_UPLOAD → { contentCID }
   *
   * @param file 要上传的文件
   * @param dek 数据加密密钥
   * @param filename 文件名
   * @param onProgress 进度回调
   * @param options 配置选项
   * @returns 上传结果
   */
  async encryptAndUploadPipeline(
    file: File,
    dek: Uint8Array,
    filename: string,
    onProgress?: (progress: PipelineUploadProgress) => void,
    options?: PipelineUploadOptions
  ): Promise<PipelineUploadResult> {
    const maxConcurrent = options?.maxConcurrent || this.MAX_CONCURRENT_CHUNKS;


    const authToken = this.getAuthToken();
    if (!authToken) throw new Error('未登录');

    // 1. 确保 P2P 连接与加密器就绪
    const p2pTarget = await this.ensureP2PConnection();
    const workerManager = await this.ensureWorkerManager();

    // 2. 计算总块数
    const totalChunks = Math.ceil(file.size / CONSTANTS_V3.STREAM_CHUNK_SIZE);
    const sessionId = this.generateSessionId('pipeline');

    // 3. 创建文件流
    const fileStream = new FileStream(file, CONSTANTS_V3.STREAM_CHUNK_SIZE, this.bufferPool);

    // 4. 管道处理状态
    let processedBytes = 0;
    let encryptedChunks = 0;
    let uploadedChunks = 0;
    let chunkIndex = 0;
    let totalUploadedSize = 0;
    const chunkCIDs: string[] = new Array(totalChunks);

    // 5. 并发控制
    const activePromises: Promise<void>[] = [];

    // 6. 逐块处理
    while (fileStream.hasMoreData()) {
      const chunk = await fileStream.readNextChunk();
      if (!chunk) break;

      const currentChunkIndex = chunkIndex++;
      const originalChunkSize = chunk.data.length;

      // 7. 创建管道处理Promise
      const pipelinePromise = this.processChunkPipeline(
        p2pTarget,
        workerManager,
        chunk,
        fileStream,
        dek,
        currentChunkIndex,
        totalChunks,
        sessionId,
        filename,
        originalChunkSize,
        authToken,
        () => {
          // 加密完成回调
          encryptedChunks++;
          processedBytes += originalChunkSize;

          this.updateProgress(onProgress, {
            processedBytes,
            totalBytes: file.size,
            percentage: Math.round((processedBytes / file.size) * 100),
            encryptedChunks,
            uploadedChunks,
            totalChunks,
            timestamp: Date.now()
          });
        },
        (chunkCID: string, chunkSize: number) => {
          // 上传完成回调
          uploadedChunks++;
          chunkCIDs[currentChunkIndex] = chunkCID;
          totalUploadedSize += chunkSize;

          this.updateProgress(onProgress, {
            processedBytes,
            totalBytes: file.size,
            percentage: Math.round((processedBytes / file.size) * 100),
            encryptedChunks,
            uploadedChunks,
            totalChunks,
            timestamp: Date.now()
          });
        }
      );

      activePromises.push(pipelinePromise);

      // 8. 控制并发数量
      if (activePromises.length >= maxConcurrent) {
        // 等待一些完成
        await Promise.race(activePromises);
        // 移除已完成的Promise
        for (let i = activePromises.length - 1; i >= 0; i--) {
          if (await this.isPromiseResolved(activePromises[i])) {
            activePromises.splice(i, 1);
          }
        }
      }
    }

    // 9. 等待所有块处理完成
    await Promise.all(activePromises);

    // 10. 完成上传会话
    const result = await this.completeUploadInternal(p2pTarget, {
      sessionId,
      filename,
      chunkCIDs,
      totalSize: totalUploadedSize,
      totalChunks,
      albumData: options?.albumData
    }, authToken);


    return {
      ...result,
      totalChunks
    };
  }

  /**
   * 处理单个块的管道流程
   */
  private async processChunkPipeline(
    p2pTarget: string,
    workerManager: ChunkEncryptor,
    chunk: FileChunk,
    fileStream: FileStream,
    dek: Uint8Array,
    chunkIndex: number,
    totalChunks: number,
    sessionId: string,
    filename: string,
    originalChunkSize: number,
    authToken: string,
    onEncrypted: () => void,
    onUploaded: (chunkCID: string, chunkSize: number) => void
  ): Promise<void> {
    try {
      // 1. 加密块
      const encryptedChunk = await workerManager.encryptChunk(chunk, dek);

      // 2. 序列化（dfet-core 公开静态方法，wire 编解码入口）
      const serializedChunk = serializeEncryptedChunk(encryptedChunk);

      // 3. 通知加密完成
      onEncrypted();

      // 4. 立即上传（不存储在内存中）
      const uploadResult = await this.uploadChunkInternal(p2pTarget, {
        chunkIndex,
        totalChunks,
        chunkData: serializedChunk,
        sessionId,
        filename,
        chunkSize: serializedChunk.length
      }, authToken);

      // 5. 通知上传完成
      onUploaded(uploadResult.chunkCID, serializedChunk.length);

      // 6. 释放加密块资源（如加密器支持）
      workerManager.releaseEncryptedChunk?.(encryptedChunk);

      // 7. 释放原始 chunk 的缓冲区回 BufferPool
      fileStream.releaseChunk(chunk);

    } catch (error) {
      console.error(`[ERROR] 块 ${chunkIndex} 管道处理失败:`, error);
      throw error;
    }
  }

  // ======================== 流式加密上传（remux 产出消费） ========================

  /**
   * 流式加密上传（3.2b 格式适配配套）
   *
   * 消费格式适配产出的 ReadableStream（remux 后的 fMP4 流），不组装完整 File：
   * 读流 → 按 STREAM_CHUNK_SIZE 凑块（尾部按实际大小）→ WorkerManager.encryptChunk
   * → 序列化 → P2P UPLOAD_CHUNK → COMPLETE_UPLOAD。
   *
   * 与旧 EnhancedPipelineUploadService.encryptAndUploadStream 行为一致：
   * - 6 并发加密（P2P 单流串行上传由 withStreamLock 保证帧序）
   * - 进度：processedBytes 按已读字节累计，percentage 以 estimatedTotalChunks 估算
   *
   * @param stream 输入流（remux 产出或 file.stream()）
   * @param dek 数据加密密钥
   * @param filename 文件名
   * @param estimatedTotalChunks 估算总块数（进度分母）
   * @param onProgress 进度回调
   * @param maxConcurrent 最大并发加密数（默认 6）
   */
  async encryptAndUploadStream(
    stream: ReadableStream<Uint8Array>,
    dek: Uint8Array,
    filename: string,
    estimatedTotalChunks: number,
    onProgress?: (progress: PipelineUploadProgress) => void,
    maxConcurrent = 6
  ): Promise<PipelineUploadResult> {
    const authToken = this.getAuthToken();
    if (!authToken) throw new Error('未登录');

    // 1. 确保 P2P 连接与加密器就绪
    const p2pTarget = await this.ensureP2PConnection();
    const workerManager = await this.ensureWorkerManager();

    const sessionId = this.generateSessionId('pipeline');
    const chunkCIDs: string[] = [];
    let pending = new Uint8Array(0);
    let totalReadBytes = 0;
    let totalUploadedSize = 0;
    let chunkIndex = 0;
    let streamDone = false;

    const reader = stream.getReader();
    const activeUploads = new Set<Promise<void>>();

    const updateProgress = () => {
      const uploadedCount = chunkCIDs.filter(Boolean).length;
      const totalBytes = Math.max(totalReadBytes, estimatedTotalChunks * CONSTANTS_V3.STREAM_CHUNK_SIZE);
      const percentage = totalBytes > 0 ? Math.round((totalReadBytes / totalBytes) * 100) : 0;

      onProgress?.({
        processedBytes: totalReadBytes,
        totalBytes,
        percentage,
        encryptedChunks: chunkIndex,
        uploadedChunks: uploadedCount,
        totalChunks: estimatedTotalChunks,
        timestamp: Date.now()
      });
    };

    try {
      while (true) {
        // 从 stream 补充数据到 pending buffer
        while (pending.length < CONSTANTS_V3.STREAM_CHUNK_SIZE && !streamDone) {
          const { done, value } = await reader.read();
          if (done) {
            streamDone = true;
            break;
          }
          totalReadBytes += value.length;

          const combined = new Uint8Array(pending.length + value.length);
          combined.set(pending);
          combined.set(value, pending.length);
          pending = combined;
        }

        // 切出一个 chunk 或最后剩余
        if (streamDone && pending.length === 0) {
          break;
        }

        const isLastChunk = streamDone && pending.length <= CONSTANTS_V3.STREAM_CHUNK_SIZE;
        let chunkData: Uint8Array;

        if (pending.length > CONSTANTS_V3.STREAM_CHUNK_SIZE) {
          chunkData = pending.slice(0, CONSTANTS_V3.STREAM_CHUNK_SIZE);
          pending = pending.slice(CONSTANTS_V3.STREAM_CHUNK_SIZE);
        } else {
          chunkData = pending;
          pending = new Uint8Array(0);
        }

        // 构造 FileChunk
        const currentChunkIndex = chunkIndex++;
        const chunk: FileChunk = {
          chunkIndex: BigInt(currentChunkIndex),
          originalOffset: BigInt(currentChunkIndex * CONSTANTS_V3.STREAM_CHUNK_SIZE),
          data: chunkData,
          isLastChunk
        };

        // 启动加密上传任务
        const uploadPromise = (async () => {
          try {
            const encryptedChunk = await workerManager.encryptChunk(chunk, dek);
            const serializedChunk = serializeEncryptedChunk(encryptedChunk);

            const uploadResult = await this.uploadChunkInternal(p2pTarget, {
              chunkIndex: currentChunkIndex,
              totalChunks: estimatedTotalChunks,
              chunkData: serializedChunk,
              sessionId,
              filename,
              chunkSize: serializedChunk.length
            }, authToken);

            chunkCIDs[currentChunkIndex] = uploadResult.chunkCID;
            totalUploadedSize += serializedChunk.length;

            workerManager.releaseEncryptedChunk?.(encryptedChunk);
            updateProgress();
          } catch (error) {
            console.error(`[ERROR] 块 ${currentChunkIndex} 流式加密上传失败:`, error);
            throw error;
          }
        })();

        uploadPromise.finally(() => activeUploads.delete(uploadPromise));
        activeUploads.add(uploadPromise);

        // 控制并发数
        if (activeUploads.size >= maxConcurrent) {
          await Promise.race(activeUploads);
        }
      }
    } finally {
      reader.releaseLock();
    }

    // 等待所有上传任务完成
    await Promise.all(activeUploads);

    const totalChunks = chunkIndex;
    const result = await this.completeUploadInternal(p2pTarget, {
      sessionId,
      filename,
      chunkCIDs,
      totalSize: totalUploadedSize,
      totalChunks
    }, authToken);

    return {
      ...result,
      totalChunks
    };
  }

  // ======================== 元数据上传 ========================

  /**
   * 上传元数据（单块 "metadata.json" 流式上传）
   * @returns allMetadataCID
   */
  async uploadMetadata(
    metadata: CompleteMetadata,
    albumData?: { album_id: string; encrypted_dek: string; content_type: string }
  ): Promise<MetadataUploadResult> {
    // 将元数据 JSON 序列化为 Uint8Array
    const metadataJson = JSON.stringify(metadata);
    const metadataBytes = new TextEncoder().encode(metadataJson);

    // 复用流式上传，作为单块上传（totalChunks=1）
    const result = await this.uploadEncryptedContent(
      metadataBytes,
      'metadata.json',
      undefined,
      albumData
    );

    return {
      allMetadataCID: result.contentCID,
      url: result.url,
      size: result.size
    };
  }

  // ======================== 内部工具 ========================

  /**
   * 更新进度
   */
  private updateProgress(
    onProgress: ((progress: PipelineUploadProgress) => void) | undefined,
    progress: PipelineUploadProgress
  ): void {
    if (onProgress) {
      onProgress(progress);
    }
  }

  /**
   * 检查Promise是否已解决
   */
  private async isPromiseResolved(promise: Promise<void>): Promise<boolean> {
    try {
      await Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 0))
      ]);
      return true;
    } catch {
      return false;
    }
  }
}
