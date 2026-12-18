import { HomoEncError, HomoEncErrorCode, ErrorLevel, HomoEncFileHeader, EncryptionProgress, MemoryStats, CONSTANTS_V3 } from './types-xchacha20_v3';
import { HomoEncCore } from './core-xchacha20_v3';
import { HomoEncDEK } from './dek-xchacha20_v2';
import { HomoEncHeader } from './header-xchacha20_v3';
import { HomoEncFile } from './file-xchacha20_v3';
import { WorkerManager } from './worker-manager-xchacha20_v3';
import { BufferPool } from './buffer-pool-xchacha20_v2';
import { BlobURLRegistry } from './blob-registry-xchacha20_v2';
import { HmacStreamService } from './hmac-stream-service-xchacha20_v3';

/**
 * HomoEnc加密服务V3 - 整合加密组件V3版本，提供便捷的加密解密API
 */
export class HomoEncServiceV3 {
  private static instance: HomoEncServiceV3 | null = null;

  private core: HomoEncCore;
  private dek: HomoEncDEK | null = null; // Initialize later
  private header: HomoEncHeader | null = null; // Initialize later
  private file: HomoEncFile | null = null; // Initialize later
  private workerManager: WorkerManager | null = null; // Initialize later
  private bufferPool: BufferPool;
  private blobRegistry: BlobURLRegistry;
  private hmacStreamService: HmacStreamService | null = null; // Initialize later
  private isInitialized: boolean = false;

  private constructor() {
    // Only initialize components that don't depend on async Sodium
    this.bufferPool = new BufferPool(CONSTANTS_V3.DEFAULT_POOL_SIZE);
    this.blobRegistry = new BlobURLRegistry();
    // Core is created here, but Sodium is not loaded yet.
    this.core = new HomoEncCore(this.bufferPool);
    // WorkerManager can also be created here if its constructor doesn't need sodium
    // Let's assume WorkerManager needs the blobURL immediately, create registry earlier if possible.
  }

  /**
   * 获取单例实例
   */
  public static getInstance(): HomoEncServiceV3 {
    if (!HomoEncServiceV3.instance) {
      HomoEncServiceV3.instance = new HomoEncServiceV3();
    }
    return HomoEncServiceV3.instance;
  }

  /**
   * 初始化加密服务
   */
  public async initialize(): Promise<void> {
    if (this.isInitialized) {
      return;
    }


    try {
      // 1. Initialize Core (loads Sodium)
      await this.core.initialize();
      const sodiumInstance = this.core.getSodiumInstance();
      
      // === DEBUGGING STEP ===
      if (sodiumInstance) {
      } else {
      }
      // === END DEBUGGING STEP ===

      // 2. Initialize WorkerManager
      // Worker 脚本路径：绝对路径 '/worker.js'（与生产 sharer/viewer 一致——
      // nginx 从站点根提供该文件；D 版旧默认 './public/worker.js' 是相对路径，
      // 在 /viewer/s/ 等多级路径下会解析错误导致 Worker 池初始化失败）
      const workerPath = '/worker.js';

      // Create and initialize WorkerManager
      this.workerManager = new WorkerManager(workerPath); 
      await this.workerManager.initialize(CONSTANTS_V3.WORKER_POOL_SIZE);
      // REMOVED console.warn about commenting out

      // 3. Initialize other services that depend on Core/Sodium
      this.dek = new HomoEncDEK(this.core); 
      this.header = new HomoEncHeader(this.core); 
      this.hmacStreamService = new HmacStreamService(sodiumInstance); 

      // 4. Initialize File service (depends on all others)
      if (!this.workerManager) { // Add a check just in case
          throw new Error("WorkerManager failed to initialize before HomoEncFile creation.");
      }
      this.file = new HomoEncFile(
          this.core, 
          this.dek, 
          this.header, 
          this.bufferPool, 
          this.workerManager, // Pass the initialized manager
          this.blobRegistry, 
          this.hmacStreamService
      );

      this.isInitialized = true;

    } catch (error) {
      console.error('[ERROR] 加密服务初始化失败:', error);
      this.isInitialized = false; 
      if (error instanceof Error) {
         throw new HomoEncError( HomoEncErrorCode.SERVICE_NOT_INITIALIZED, ErrorLevel.CRITICAL, "Service initialization failed: " + error.message, error );
      } else {
         throw new HomoEncError( HomoEncErrorCode.SERVICE_NOT_INITIALIZED, ErrorLevel.CRITICAL, "Service initialization failed with unknown error." );
      }
    }
  }

  /**
   * 加密文件
   * @param file 要加密的文件
   * @param homoKey HomoKey密钥
   * @param onProgress 进度回调
   * @returns 加密后的文件数据
   */
  public async encryptFile(
    file: File,
    homoKey: string,
    onProgress?: (progress: EncryptionProgress) => void
  ): Promise<void> {
    if (!this.isInitialized || !this.file) {
      throw new HomoEncError(HomoEncErrorCode.SERVICE_NOT_INITIALIZED, ErrorLevel.CRITICAL, 'Service not initialized. Call initialize() first.');
    }
    try {
      await this.file.encryptFile(file, homoKey, onProgress);
    } catch (error) {
      throw error; // Rethrow the error caught in HomoEncFile or rewrap if needed
    }
  }

  /**
   * 解密文件
   * @param encryptedFile 加密后的文件
   * @param homoKey HomoKey密钥
   * @param onProgress 进度回调
   * @returns 解密后的文件数据
   */
  public async decryptFile(
    encryptedFile: File,
    homoKey: string,
    onProgress?: (progress: EncryptionProgress) => void
  ): Promise<void> {
    if (!this.isInitialized || !this.file) {
      throw new HomoEncError(HomoEncErrorCode.SERVICE_NOT_INITIALIZED, ErrorLevel.CRITICAL, 'Service not initialized. Call initialize() first.');
    }
    try {
      await this.file.decryptFile(encryptedFile, homoKey, onProgress);
    } catch (error) {
      throw error;
    }
  }

  /**
   * 获取内存统计信息
   * @returns 内存统计信息
   */
  public async getMemoryStats(): Promise<MemoryStats> {
    if (!this.isInitialized || !this.core) { // Check core as it provides stats via pool
      // Return default or throw error if called before init
      console.warn('[WARN] 服务未初始化，无法获取内存统计');
      return { heapUsed: 0, heapTotal: CONSTANTS_V3.DEFAULT_POOL_SIZE, isExceeded: false }; 
    }
    return this.core.getMemoryStats();
  }

  /**
   * 清理资源
   */
  public dispose(): void {
    if (!this.isInitialized) return; // Nothing to dispose if not initialized
    
    if (this.workerManager) {
      this.workerManager.terminate();
    }
    if (this.blobRegistry) {
      this.blobRegistry.dispose();
    }
    // Clear references
    this.core = null as any; // Allow GC
    this.dek = null;
    this.header = null;
    this.file = null;
    this.workerManager = null;
    this.hmacStreamService = null;
    this.bufferPool = null as any;
    this.blobRegistry = null as any;
    HomoEncServiceV3.instance = null; // Clear singleton instance
    this.isInitialized = false;
  }
} 