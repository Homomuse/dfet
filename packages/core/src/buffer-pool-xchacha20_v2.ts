import { HomoEncErrorCode, ErrorLevel, HomoEncError, BufferPoolStats, CONSTANTS_V3 } from './types-xchacha20_v3';

/**
 * BufferPool 类 - 管理内存缓冲区池，提供高效的内存分配和回收
 */
export class BufferPool {
  private pools: Map<number, Uint8Array[]> = new Map();
  private allocated: Map<Uint8Array, number> = new Map();
  private maxPoolSize: number;
  private totalAllocated: number = 0;
  private readonly maxBufferSize: number = CONSTANTS_V3.MAX_BUFFER_SIZE;

  /**
   * 创建一个新的缓冲区池
   * @param maxPoolSize 缓冲区池的最大大小（以字节为单位）
   */
  constructor(maxPoolSize: number = CONSTANTS_V3.DEFAULT_POOL_SIZE) {
    this.maxPoolSize = maxPoolSize;
  }

  /**
   * 从池中获取指定大小的缓冲区
   * @param size 请求的缓冲区大小（以字节为单位）
   * @returns Uint8Array 分配的缓冲区
   */
  acquire(size: number): Uint8Array {
    if (size <= 0) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_BUFFER_SIZE,
        ErrorLevel.WARNING,
        `Invalid buffer size requested: ${size}`
      );
    }

    if (size > this.maxBufferSize) {
      throw new HomoEncError(
        HomoEncErrorCode.BUFFER_SIZE_EXCEEDED,
        ErrorLevel.WARNING,
        `Requested buffer size ${size} exceeds maximum allowed size ${this.maxBufferSize}`
      );
    }

    // 检查是否有现有的缓冲区可以重用
    const pool = this.pools.get(size);
    if (pool && pool.length > 0) {
      const buffer = pool.pop()!;
      this.allocated.set(buffer, size);
      return buffer;
    }

    // 创建新的缓冲区
    if (this.totalAllocated + size > this.maxPoolSize) {
      throw new HomoEncError(
        HomoEncErrorCode.BUFFER_POOL_EXHAUSTED,
        ErrorLevel.WARNING,
        `Buffer pool exhausted. Current: ${this.totalAllocated}, Requested: ${size}, Max: ${this.maxPoolSize}`
      );
    }

    const newBuffer = new Uint8Array(size);
    this.allocated.set(newBuffer, size);
    this.totalAllocated += size;
    return newBuffer;
  }

  /**
   * 将缓冲区返回到池中
   * @param buffer 要释放的缓冲区
   */
  release(buffer: Uint8Array): void {
    const size = this.allocated.get(buffer);
    if (!size) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_BUFFER_RELEASE,
        ErrorLevel.WARNING,
        'Attempted to release a buffer not allocated from this pool'
      );
    }

    // 安全清零缓冲区内容
    this.secureZero(buffer);

    // 将缓冲区加入池中
    if (!this.pools.has(size)) {
      this.pools.set(size, []);
    }
    this.pools.get(size)!.push(buffer);
    this.allocated.delete(buffer);
  }

  /**
   * 获取当前池的状态信息
   */
  getStats(): BufferPoolStats {
    return {
      totalAllocated: this.totalAllocated,
      maxPoolSize: this.maxPoolSize,
      activeBuffers: this.allocated.size,
      availableBuffers: Array.from(this.pools.values()).reduce((sum, buffers) => sum + buffers.length, 0),
      usagePercentage: (this.totalAllocated / this.maxPoolSize) * 100
    };
  }

  /**
   * 调整池的最大大小
   * @param newSize 新的最大池大小（以字节为单位）
   */
  resize(newSize: number): void {
    if (newSize < this.totalAllocated) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_BUFFER_POOL_SIZE,
        ErrorLevel.WARNING,
        `Cannot resize pool to ${newSize} bytes, currently allocated: ${this.totalAllocated} bytes`
      );
    }
    this.maxPoolSize = newSize;
  }

  /**
   * 清空缓冲区池，释放所有未使用的缓冲区
   */
  clear(): void {
    // 只清除未使用的缓冲区
    let freedBytes = 0;
    for (const [size, buffers] of this.pools.entries()) {
      freedBytes += size * buffers.length;
      buffers.length = 0;
    }
    this.totalAllocated -= freedBytes;
  }

  /**
   * 安全清零缓冲区内容
   * @param buffer 要清零的缓冲区
   */
  private secureZero(buffer: Uint8Array): void {
    // 随机覆盖后再清零
    try {
      // 浏览器环境
      if (typeof window !== 'undefined' && window.crypto) {
        window.crypto.getRandomValues(buffer);
      } 
      // Node环境
      else if (typeof require !== 'undefined') {
        const nodeCrypto = require('crypto');
        if (nodeCrypto.randomFillSync) {
          nodeCrypto.randomFillSync(buffer);
        }
      }
    } catch (e) {
      // 回退方案：使用普通随机数
      for (let i = 0; i < buffer.length; i++) {
        buffer[i] = Math.floor(Math.random() * 256);
      }
    }
    
    // 清零
    buffer.fill(0);
  }
} 
