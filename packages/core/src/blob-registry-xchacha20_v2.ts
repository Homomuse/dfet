import { HomoEncErrorCode, ErrorLevel, HomoEncError, BlobURLRecord, CONSTANTS_V3 } from './types-xchacha20_v3';

/**
 * BlobURLRegistry - 管理Blob URL的生命周期和访问
 * 
 * 该类负责创建、跟踪和撤销临时Blob URL，用于在内存中处理大型文件，
 * 避免在处理过程中进行多次读写操作。
 */
export class BlobURLRegistry {
  private registry: Map<string, BlobURLRecord> = new Map();
  private cleanupInterval: number | null = null;
  private readonly maxAgeMs: number;
  
  /**
   * 创建一个新的BlobURLRegistry实例
   * @param maxAgeMs Blob URL的最大存活时间（毫秒）
   */
  constructor(maxAgeMs = CONSTANTS_V3.BLOB_URL_MAX_AGE) {
    this.maxAgeMs = maxAgeMs;
    this.startCleanupInterval();
  }
  
  /**
   * 从Blob或File创建一个新的Blob URL
   * @param blob 要创建URL的Blob或File对象
   * @param metadata 可选的与URL关联的元数据
   * @returns 创建的Blob URL
   */
  createURL(blob: Blob | File, metadata?: any): string {
    try {
      const url = URL.createObjectURL(blob);
      const record: BlobURLRecord = {
        url,
        type: blob.type || 'application/octet-stream',
        size: blob.size,
        created: new Date(),
        lastAccessed: new Date(),
        metadata
      };
      
      this.registry.set(url, record);
      return url;
    } catch (error) {
      throw new HomoEncError(
        HomoEncErrorCode.BLOB_URL_CREATION_FAILED,
        ErrorLevel.WARNING,
        'Failed to create Blob URL',
        error instanceof Error ? error : undefined
      );
    }
  }
  
  /**
   * 获取Blob URL的记录信息
   * @param url 要查询的Blob URL
   * @returns Blob URL记录
   */
  getRecord(url: string): BlobURLRecord {
    const record = this.registry.get(url);
    if (!record) {
      throw new HomoEncError(
        HomoEncErrorCode.BLOB_URL_NOT_FOUND,
        ErrorLevel.WARNING,
        `Blob URL not found in registry: ${url}`
      );
    }
    
    // 更新最后访问时间
    record.lastAccessed = new Date();
    return record;
  }
  
  /**
   * 检查URL是否在注册表中
   * @param url 要检查的URL
   * @returns 如果URL在注册表中，则为true
   */
  hasURL(url: string): boolean {
    return this.registry.has(url);
  }
  
  /**
   * 释放Blob URL并从注册表中移除
   * @param url 要释放的Blob URL
   */
  revokeURL(url: string): void {
    if (!this.registry.has(url)) {
      throw new HomoEncError(
        HomoEncErrorCode.BLOB_URL_NOT_FOUND,
        ErrorLevel.WARNING,
        `Blob URL not found in registry: ${url}`
      );
    }
    
    try {
      URL.revokeObjectURL(url);
      this.registry.delete(url);
    } catch (error) {
      throw new HomoEncError(
        HomoEncErrorCode.BLOB_URL_REVOCATION_FAILED,
        ErrorLevel.WARNING,
        `Failed to revoke Blob URL: ${url}`,
        error instanceof Error ? error : undefined
      );
    }
  }
  
  /**
   * 获取所有注册的Blob URL
   * @returns 所有Blob URL记录的数组
   */
  getAllRecords(): BlobURLRecord[] {
    return Array.from(this.registry.values());
  }
  
  /**
   * 清除所有过期的Blob URL
   * @param maxAgeMs 可选的最大存活时间（毫秒）
   * @returns 清除的URL数量
   */
  cleanExpiredURLs(maxAgeMs = this.maxAgeMs): number {
    const now = new Date();
    let count = 0;
    
    for (const [url, record] of this.registry.entries()) {
      const age = now.getTime() - record.lastAccessed.getTime();
      if (age > maxAgeMs) {
        try {
          URL.revokeObjectURL(url);
          this.registry.delete(url);
          count++;
        } catch (error) {
          console.warn('[WARN] 回收过期对象地址失败:', error);
        }
      }
    }
    
    return count;
  }
  
  /**
   * 清除所有Blob URL并停止清理间隔
   */
  dispose(): void {
    // 停止清理间隔
    if (this.cleanupInterval !== null) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
    
    // 撤销所有URL
    for (const url of this.registry.keys()) {
      try {
        URL.revokeObjectURL(url);
      } catch (error) {
        console.warn('[WARN] 销毁时回收对象地址失败:', error);
      }
    }
    
    this.registry.clear();
  }
  
  /**
   * 获取注册表统计信息
   */
  getStats(): BlobRegistryStats {
    const total = this.registry.size;
    let totalSize = 0;
    
    for (const record of this.registry.values()) {
      totalSize += record.size;
    }
    
    return {
      totalURLs: total,
      totalSizeBytes: totalSize,
      averageSizeBytes: total > 0 ? totalSize / total : 0
    };
  }
  
  /**
   * 启动自动清理过期URL的定时器
   * @private
   */
  private startCleanupInterval(): void {
    // 每分钟检查一次过期的URL
    // 支持浏览器和Node.js环境
    if (typeof window !== 'undefined') {
      this.cleanupInterval = window.setInterval(() => {
        this.cleanExpiredURLs();
      }, 60 * 1000);
    } else if (typeof setInterval === 'function') {
      // Node.js 环境
      this.cleanupInterval = setInterval(() => {
        this.cleanExpiredURLs();
      }, 60 * 1000) as unknown as number;
    } else {
      // 在测试环境中或不支持的环境中，不启动定时器
      console.warn('[WARN] 无法启动自动清理定时器，环境不支持');
    }
  }
}

/**
 * BlobURL注册表统计信息
 */
export interface BlobRegistryStats {
  totalURLs: number;          // 当前注册的URL总数
  totalSizeBytes: number;     // 所有Blob的总大小（字节）
  averageSizeBytes: number;   // 平均Blob大小（字节）
} 