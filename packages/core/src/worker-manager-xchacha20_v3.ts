import { 
  HomoEncError, 
  HomoEncErrorCode, 
  ErrorLevel,
  WorkerMessageType,
  WorkerMessage,
  FileChunk,
  EncryptedChunk,
  CONSTANTS_V3
} from './types-xchacha20_v3';
import { fetchVerifiedAsset } from './asset-integrity.js';

export const WORKER_ASSET = Object.freeze({
  url: '/worker.js',
  sha256: 'be85672919aec351d057fc9f0238d38fef936087de3482f6ebd38eaa037d182f'
});

/**
 * WorkerManager类 - 管理加密/解密工作线程池
 * 负责创建、分配和回收工作线程，以及处理工作线程的消息
 */
export class WorkerManager {
  private workers: Worker[] = [];
  private availableWorkers: Worker[] = [];
  private pendingTasks: Map<Worker, { resolve: Function, reject: Function }> = new Map();
  private workerScript: string;
  private workerObjectUrl: string | null = null;
  private isInitialized: boolean = false;

  /**
   * 创建WorkerManager实例
   * @param workerScript Worker脚本的路径 (e.g., '/worker.js')
   */
  constructor(workerScript: string) {
    if (!workerScript || typeof workerScript !== 'string') {
        throw new Error("WorkerManager requires a valid worker script path string.");
    }
    this.workerScript = workerScript;
  }

  /**
   * 初始化Worker池
   * @param count Worker数量，默认为CONSTANTS_V3.WORKER_POOL_SIZE
   */
  public async initialize(count: number = CONSTANTS_V3.WORKER_POOL_SIZE): Promise<void> {
    if (this.isInitialized) {
      return;
    }
    try {
      if (!this.workerObjectUrl) {
        const asset = await fetchVerifiedAsset({
          url: this.workerScript,
          expectedSha256: WORKER_ASSET.sha256
        });
        this.workerObjectUrl = URL.createObjectURL(new Blob([asset.bytes], { type: 'application/javascript' }));
      }
      const workerPromises = [];
      for (let i = 0; i < count; i++) {
          workerPromises.push(new Promise<Worker>((resolve, reject) => {
              try {
                  const worker = new Worker(this.workerObjectUrl!, { type: 'classic' });
                  
                  // Setup temporary handlers to catch early errors or confirm initialization
                  let initTimeout = setTimeout(() => {
                      console.error(`[ERROR] Worker ${i+1} initialization timeout.`);
                      worker.terminate(); // Terminate unresponsive worker
                      reject(new Error(`Worker ${i+1} initialization timeout`));
                  }, 5000); // 5 second timeout

                  const earlyErrorHandler = (error: ErrorEvent) => {
                      clearTimeout(initTimeout);
                      console.error(`[ERROR] Worker ${i+1} early error:`, error);
                      worker.removeEventListener('error', earlyErrorHandler);
                      worker.removeEventListener('message', earlyMessageHandler); // Remove message handler too
                      reject(error);
                  };
                  const earlyMessageHandler = (event: MessageEvent) => {
                       // We could wait for a specific 'INITIALIZE' message from the worker
                       // For now, just receiving any message means it likely loaded and started
                       if (event.data && event.data.type === WorkerMessageType.INITIALIZE) {
                           clearTimeout(initTimeout);
                           worker.removeEventListener('error', earlyErrorHandler);
                           worker.removeEventListener('message', earlyMessageHandler); 
                           // Now setup permanent handlers
                           this.setupWorkerEventHandlers(worker); 
                           this.workers.push(worker);
                           this.availableWorkers.push(worker);
                           resolve(worker);
                       } else if (event.data && event.data.type === WorkerMessageType.ERROR) {
                           // Worker reported an initialization error
                           clearTimeout(initTimeout);
                           console.error(`[ERROR] Worker ${i+1} reported initialization error:`, event.data.error);
                            worker.removeEventListener('error', earlyErrorHandler);
                           worker.removeEventListener('message', earlyMessageHandler); 
                           worker.terminate();
                           reject(new Error(event.data.error || `Worker ${i+1} initialization failed`));
                       } else {
                           // Ignore other early messages? Or treat as success?
                           console.warn(`[WARN] Worker ${i+1} sent unexpected early message:`, event.data);
                       }
                  };
                  
                  worker.addEventListener('error', earlyErrorHandler);
                  worker.addEventListener('message', earlyMessageHandler); 
                  
              } catch(workerCreationError) {
                  console.error(`[ERROR] Failed to create worker ${i+1}:`, workerCreationError);
                  reject(workerCreationError);
              }
          }));
      }
      // Wait for all workers to be created and possibly initialized
      await Promise.all(workerPromises);
      this.isInitialized = true;
    } catch (error) {
      // Cleanup any partially created workers if initialization fails
      this.terminate(); 
      throw new HomoEncError(
        HomoEncErrorCode.WORKER_INITIALIZATION_FAILED,
        ErrorLevel.CRITICAL,
        '初始化Worker池失败',
        error instanceof Error ? error : undefined
      );
    }
  }

  /**
   * 设置Worker的事件处理器 (Permanent handlers after initialization)
   * @param worker Worker实例
   */
  private setupWorkerEventHandlers(worker: Worker): void {
    worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
      const message = event.data;
      const pendingTask = this.pendingTasks.get(worker);

      if (!pendingTask) {
        console.warn('[WARN] Received message from worker with no pending task:', worker, message);
        return;
      }

      const { resolve, reject } = pendingTask;

      if (message.type === WorkerMessageType.ERROR) {
        console.error('[ERROR] Worker reported error:', message.error);
        reject(new HomoEncError(
          HomoEncErrorCode.WORKER_TASK_FAILED, // More specific error code
          ErrorLevel.CRITICAL,
          message.error || '工作线程执行失败'
        ));
      } else if (message.type === WorkerMessageType.COMPLETE) {
        resolve(message.data);
      } else if (message.type === WorkerMessageType.INITIALIZE) {
        // Should have been handled by early handler, ignore here
      } else {
         console.warn('[WARN] Received unknown message type from worker:', message.type);
         // Decide how to handle unknown messages, maybe reject?
         reject(new Error(`Unknown message type from worker: ${message.type}`));
      }

      // Task complete, release worker
      this.pendingTasks.delete(worker);
      this.availableWorkers.push(worker);
    };

    worker.onerror = (error) => {
      console.error('[ERROR] Permanent Worker error handler caught:', error);
      const pendingTask = this.pendingTasks.get(worker);
      if (pendingTask) {
        pendingTask.reject(new HomoEncError(
          HomoEncErrorCode.WORKER_COMMUNICATION_ERROR,
          ErrorLevel.CRITICAL,
          '工作线程发生错误',
          error instanceof Error ? error : new Error(String(error))
        ));
        this.pendingTasks.delete(worker);
      }

      // 移除错误的Worker并尝试创建新的Worker来替换
      this.removeWorker(worker);
      try {
          const newWorker = new Worker(this.workerObjectUrl!, { type: 'classic' });
          // Setup only permanent handlers for replacement worker
          this.setupWorkerEventHandlers(newWorker);
          this.workers.push(newWorker);
          this.availableWorkers.push(newWorker); // Add replacement to available pool
      } catch (creationError) {
          console.error('[ERROR] Failed to create replacement worker:', creationError);
          // If replacement fails, the pool size decreases.
      }
    };
  }

  /**
   * 从Worker池中移除Worker
   * @param worker 要移除的Worker
   */
  private removeWorker(worker: Worker): void {
    const index = this.workers.indexOf(worker);
    if (index !== -1) {
      this.workers.splice(index, 1);
    }

    const availableIndex = this.availableWorkers.indexOf(worker);
    if (availableIndex !== -1) {
      this.availableWorkers.splice(availableIndex, 1);
    }

    worker.terminate();
  }

  /**
   * 获取一个可用的Worker
   * @returns Promise<Worker>
   */
  private async getAvailableWorker(): Promise<Worker> {
    if (!this.isInitialized) {
      await this.initialize();
    }

    if (this.availableWorkers.length > 0) {
      return this.availableWorkers.pop()!;
    }

    // 如果没有可用的Worker，等待直到有Worker可用
    return new Promise<Worker>((resolve) => {
      const checkInterval = setInterval(() => {
        if (this.availableWorkers.length > 0) {
          clearInterval(checkInterval);
          resolve(this.availableWorkers.pop()!);
        }
      }, 10);
    });
  }

  /**
   * 加密数据块
   * @param chunk 要加密的数据块
   * @param key 加密密钥
   * @returns Promise<EncryptedChunk>
   */
  public async encryptChunk(chunk: FileChunk, key: Uint8Array): Promise<EncryptedChunk> {
    try {
      // 安全原则：日志只记录结构性字段（chunkIndex、长度等），永不记录密钥或数据内容

      const worker = await this.getAvailableWorker();

      // 创建随机nonce
      const nonce = this.generateNonce();

      return new Promise<EncryptedChunk>((resolve, reject) => {
        this.pendingTasks.set(worker, { 
          resolve: (result: { chunkIndex: number | bigint; ciphertext: ArrayBuffer; nonce: ArrayBuffer }) => {
            
            // 检查结果是否有效
            if (!result.ciphertext || result.ciphertext.byteLength === 0) {
              reject(new Error('Worker返回的密文无效'));
              return;
            }
            
            // 转换Worker返回的数据格式为EncryptedChunk
            // 构造完整的EncryptedChunk对象，添加所需的originalOffset字段
            // 并确保chunkIndex是bigint类型
            const encryptedChunk: EncryptedChunk = {
              chunkIndex: typeof result.chunkIndex === 'bigint' 
                ? result.chunkIndex 
                : BigInt(result.chunkIndex),
              originalOffset: chunk.originalOffset, // 使用原始块的originalOffset
              nonce: new Uint8Array(result.nonce), // 确保是Uint8Array类型
              ciphertext: new Uint8Array(result.ciphertext) // 确保是Uint8Array类型
            };
            
            
            resolve(encryptedChunk);
          }, 
          reject: (error: Error | string) => {
            reject(error);
          } 
        });
        
        // 创建数据的深拷贝，避免转移所有权后的问题
        // 由于我们需要保留原始数据，所以这里不使用transfer list
        const dataClone = chunk.data.slice(0).buffer;
        const keyClone = new Uint8Array(key.length);
        keyClone.set(key);
        const nonceClone = new Uint8Array(nonce.length);
        nonceClone.set(nonce);
        
        
        const message: WorkerMessage = {
          type: WorkerMessageType.ENCRYPT_CHUNK,
          data: {
            data: dataClone,                   // 使用克隆的数据
            key: keyClone.buffer,              // 使用克隆的密钥
            nonce: nonceClone.buffer,          // 使用克隆的nonce
            chunkIndex: chunk.chunkIndex
          }
        };
        
        // 不使用transfer list，保留我们的数据
        worker.postMessage(message);
      });
    } catch (error) {
      throw error;
    }
  }

  /**
   * 生成随机nonce
   * @returns 随机nonce
   */
  private generateNonce(): Uint8Array {
    // Use crypto.getRandomValues for secure nonce generation
    const nonce = new Uint8Array(CONSTANTS_V3.NONCE_SIZE); // Use V3 constant
    window.crypto.getRandomValues(nonce);
    return nonce;
  }

  /**
   * 解密数据块
   * @param chunk 要解密的数据块
   * @param key 解密密钥
   * @returns Promise<FileChunk>
   */
  public async decryptChunk(chunk: EncryptedChunk, key: Uint8Array): Promise<FileChunk> {
    try {
      // 安全原则：日志只记录结构性字段（chunkIndex、长度等），永不记录密钥或数据内容

      const worker = await this.getAvailableWorker();

      return new Promise<FileChunk>((resolve, reject) => {
        this.pendingTasks.set(worker, { 
          resolve: (result: { chunkIndex: number | bigint; data: ArrayBuffer }) => {
            
            // 检查结果是否有效
            if (!result.data || result.data.byteLength === 0) {
              reject(new Error('Worker返回的解密数据无效'));
              return;
            }
            
            // 转换Worker返回的数据为FileChunk格式
            const data = new Uint8Array(result.data);

            const fileChunk: FileChunk = {
              chunkIndex: typeof result.chunkIndex === 'bigint' 
                ? result.chunkIndex 
                : BigInt(result.chunkIndex),
              originalOffset: chunk.originalOffset, // 使用加密块的originalOffset
              data: data
            };
            
            
            resolve(fileChunk);
          },
          reject: (error: Error | string) => {
            reject(error);
          } 
        });
        
        // 创建数据的深拷贝，避免转移所有权
        // 使用slice(0)克隆Uint8Array，然后获取其buffer
        const ciphertextClone = chunk.ciphertext.slice(0).buffer;
        const keyClone = new Uint8Array(key.length);
        keyClone.set(key);
        const nonceClone = chunk.nonce.slice(0).buffer;
        
        
        const message: WorkerMessage = {
          type: WorkerMessageType.DECRYPT_CHUNK,
          data: {
            ciphertext: ciphertextClone,
            key: keyClone.buffer,
            nonce: nonceClone,
            chunkIndex: chunk.chunkIndex
          }
        };
        
        // 不使用transfer list，保留数据
        worker.postMessage(message);
      });
    } catch (error) {
      throw error;
    }
  }

  /**
   * 计算HMAC
   * @param data 要计算HMAC的数据
   * @param key HMAC密钥
   * @returns Promise<Uint8Array>
   */
  public async calculateHMAC(data: Uint8Array, key: Uint8Array): Promise<Uint8Array> {
    const worker = await this.getAvailableWorker();
    
    return new Promise<Uint8Array>((resolve, reject) => {
      this.pendingTasks.set(worker, { resolve, reject });
      
      const message: WorkerMessage = {
        type: WorkerMessageType.CALCULATE_HMAC,
        data: {
          data: data.buffer,
          key: key.buffer
        }
      };
      
      worker.postMessage(message, [
        data.buffer,
        key.buffer
      ]);
    });
  }

  /**
   * 重置内部状态但保持Worker池
   */
  public resetState(): void {
    // 清理所有待处理的任务
    this.pendingTasks.clear();
    
    // 重置可用Worker列表
    this.availableWorkers = [...this.workers];
    
  }

  /**
   * 终止所有Worker
   */
  public terminate(): void {
    for (const worker of this.workers) {
      worker.terminate();
    }
    
    this.workers = [];
    this.availableWorkers = [];
    this.pendingTasks.clear();
    if (this.workerObjectUrl) {
      URL.revokeObjectURL(this.workerObjectUrl);
      this.workerObjectUrl = null;
    }
    this.isInitialized = false;
  }
} 