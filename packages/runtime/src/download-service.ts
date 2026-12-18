/**
 * 分块下载服务（dFET 参考运行时版）
 *
 * 与 Homomuse Viewer 的分块下载行为对齐。
 * 行为差异（有意为之）：
 * - 纯 P2P：HTTP 降级路径（enableHTTP 分支 / axios / checkRangeSupport）不搬迁，
 *   resolveTarget() 返回 null 时直接报错，不做任何降级
 * - 构造注入 { p2pClient, resolveTarget }，替代 viewer 版的单例
 *   P2PService.getInstance() + setOwnerAddr
 * - downloadContentAsStream 内部用箭头函数替代 viewer 版的 const self = this（行为等价）
 * - 未搬迁 viewer 的 warmupDownload（任务未要求；可用 getContentInfo + downloadChunk 自实现）
 */

import type { P2PClient } from './p2p-client';
import type { DownloadProgress, ContentInfo } from './types';

/**
 * 块下载结果
 */
export interface ChunkDownloadResult {
  chunkIndex: number;
  data: Uint8Array;
  size: number;
}

/**
 * DownloadService 构造依赖
 */
export interface DownloadServiceDeps {
  /** P2P 客户端（须已完成 connect + performAuth，或由调用方保证其可用） */
  p2pClient: P2PClient;
  /** 解析下载目标（Owner 的完整 multiaddr）；返回 null 视为未配置 */
  resolveTarget: () => string | null;
}

/**
 * 流式下载服务
 * 支持大文件分块下载，避免内存溢出（纯 P2P 模式）
 */
export class DownloadService {
  private p2pClient: P2PClient;
  private resolveTarget: () => string | null;
  private readonly CHUNK_SIZE = 1024 * 1024; // 1MB块大小
  private readonly MAX_CONCURRENT_DOWNLOADS = 4; // 最大并发下载数（单流复用下实际串行）

  constructor(deps: DownloadServiceDeps) {
    this.p2pClient = deps.p2pClient;
    this.resolveTarget = deps.resolveTarget;
  }

  /**
   * 解析下载目标，未配置时直接报错（不降级）
   */
  private requireTarget(): string {
    const target = this.resolveTarget();
    if (!target) {
      throw new Error('未配置传输目标：请先通过 resolveTarget 提供 Owner 的 P2P 地址。');
    }
    return target;
  }

  /**
   * 获取文件信息（GET_INFO 包装）
   */
  async getContentInfo(contentCID: string): Promise<ContentInfo> {
    try {
      const ownerAddr = this.requireTarget();

      const info = await this.p2pClient.getInfo(ownerAddr, contentCID);

      return {
        size: info.size,
        contentType: info.contentType,
        filename: undefined
      };
    } catch (error) {
      const safeMsg = error instanceof Error ? error.message.replace(/CID/g, '内容') : String(error);
      console.error('[ERROR] 获取文件信息失败:', safeMsg);
      throw new Error(safeMsg);
    }
  }

  /**
   * 下载单个块
   */
  async downloadChunk(
    contentCID: string,
    chunkIndex: number,
    start: number,
    end: number
  ): Promise<ChunkDownloadResult> {
    try {
      const ownerAddr = this.requireTarget();

      const result = await this.p2pClient.downloadRange(
        ownerAddr,
        contentCID,
        start,
        end
      );

      return {
        chunkIndex,
        data: result.data,
        size: result.data.length
      };
    } catch (error) {
      const safeMsg = error instanceof Error ? error.message.replace(/CID/g, '内容') : String(error);
      console.error(`[ERROR] 块 ${chunkIndex} 下载失败:`, safeMsg);
      throw new Error(safeMsg);
    }
  }

  /**
   * 流式下载加密内容（分批并发 + 按序拼装 + 逐块进度）
   */
  async downloadContentStreaming(
    contentCID: string,
    onProgress?: (progress: DownloadProgress) => void
  ): Promise<Uint8Array> {

    // 1. 获取文件大小
    const fileInfo = await this.getContentInfo(contentCID);

    if (fileInfo.size === 0) {
      throw new Error('文件大小为0或无法获取文件大小');
    }

    const totalChunks = Math.ceil(fileInfo.size / this.CHUNK_SIZE);
    let downloadedBytes = 0;


    // 2. 创建结果数组
    const result = new Uint8Array(fileInfo.size);

    // 3. 分批下载块，控制并发数量
    for (let batchStart = 0; batchStart < totalChunks; batchStart += this.MAX_CONCURRENT_DOWNLOADS) {
      const batchEnd = Math.min(batchStart + this.MAX_CONCURRENT_DOWNLOADS, totalChunks);
      const batchPromises: Promise<ChunkDownloadResult>[] = [];

      // 创建当前批次的下载任务
      for (let i = batchStart; i < batchEnd; i++) {
        const start = i * this.CHUNK_SIZE;
        const end = Math.min(start + this.CHUNK_SIZE - 1, fileInfo.size - 1); // Range是包含的

        batchPromises.push(
          this.downloadChunk(contentCID, i, start, end)
        );
      }

      // 等待当前批次完成
      const batchResults = await Promise.all(batchPromises);

      // 处理批次结果
      for (const chunkResult of batchResults) {
        const start = chunkResult.chunkIndex * this.CHUNK_SIZE;
        result.set(chunkResult.data, start);
        downloadedBytes += chunkResult.size;

        // 更新进度
        onProgress?.({
          downloadedChunks: chunkResult.chunkIndex + 1,
          totalChunks,
          downloadedBytes,
          totalBytes: fileInfo.size,
          percentage: Math.floor((downloadedBytes / fileInfo.size) * 100),
          currentChunkIndex: chunkResult.chunkIndex,
          timestamp: Date.now()
        });
      }
    }


    return result;
  }

  /**
   * 流式下载并转换为 ReadableStream
   * 用于边下载边处理的场景（每块 enqueue 后回调进度）
   */
  async downloadContentAsStream(
    contentCID: string,
    onProgress?: (progress: DownloadProgress) => void
  ): Promise<ReadableStream<Uint8Array>> {
    const fileInfo = await this.getContentInfo(contentCID);
    const totalChunks = Math.ceil(fileInfo.size / this.CHUNK_SIZE);
    let currentChunk = 0;
    let downloadedBytes = 0;

    return new ReadableStream({
      start: async (controller) => {
        // 开始流式下载ReadableStream

        try {
          for (let i = 0; i < totalChunks; i++) {
            const start = i * this.CHUNK_SIZE;
            const end = Math.min(start + this.CHUNK_SIZE - 1, fileInfo.size - 1);

            const chunkResult = await this.downloadChunk(contentCID, i, start, end);

            // 将数据推送到流中
            controller.enqueue(chunkResult.data);

            downloadedBytes += chunkResult.size;
            currentChunk = i + 1;

            // 更新进度
            onProgress?.({
              downloadedChunks: currentChunk,
              totalChunks,
              downloadedBytes,
              totalBytes: fileInfo.size,
              percentage: Math.floor((downloadedBytes / fileInfo.size) * 100),
              currentChunkIndex: i,
              timestamp: Date.now()
            });
          }

          controller.close();
        } catch (error) {
          console.error('[ERROR] ReadableStream下载失败:', error);
          controller.error(error);
        }
      }
    });
  }

  /**
   * 下载完整文件的快捷方法（内部走 p2pClient.downloadFile，串行分块 + 重试）
   * onProgress 回调累计已下载字节数
   */
  async downloadFile(contentCID: string, onProgress?: (bytes: number) => void): Promise<Uint8Array> {
    const ownerAddr = this.requireTarget();
    return this.p2pClient.downloadFile(ownerAddr, contentCID, onProgress);
  }
}
