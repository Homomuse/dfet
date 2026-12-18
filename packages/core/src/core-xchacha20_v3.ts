// import * as _sodium from 'libsodium-wrappers-sumo';
import { 
  HomoEncError, 
  HomoEncErrorCode, 
  ErrorLevel, 
  EncryptedChunk,
  HomoEncFileHeader,
  ByteOrder,
  CONSTANTS,
  EncryptedDEK,
  FileChunk,
  MemoryStats,
  CONSTANTS_V3
} from './types-xchacha20_v3';
import { BufferPool } from './buffer-pool-xchacha20_v2';
import { loadLibsodium } from './libsodium-loader.js';

// 定义类型，解决类型错误
type SodiumType = any; // 使用any类型暂时绕过类型检查

export class HomoEncCore {
  private sodium: SodiumType;
  private isInitialized: boolean = false;
  private bufferPool: BufferPool;

  constructor(bufferPool?: BufferPool) {
    this.sodium = null;
    this.bufferPool = bufferPool || new BufferPool(CONSTANTS_V3.DEFAULT_POOL_SIZE);
  }

  /**
   * 获取内部使用的BufferPool实例
   */
  public getBufferPool(): BufferPool {
    return this.bufferPool;
  }

  /**
   * 替换当前的BufferPool
   * @param newPool 新的BufferPool实例
   */
  public setBufferPool(newPool: BufferPool): void {
    this.bufferPool = newPool;
  }

  // 初始化sodium (确保可重复调用)
  public async initialize(): Promise<void> {
    if (this.isInitialized) { // 如果已初始化，直接返回
        return;
    }
    // 使用loader获取已初始化的sodium实例
    this.sodium = await loadLibsodium();
    this.isInitialized = true;
  }

  /**
   * 获取已初始化的 Sodium 实例。
   * 必须在调用 initialize() 并成功完成后调用此方法。
   * @returns {SodiumType} 已初始化的 Sodium 实例。
   * @throws {HomoEncError} 如果服务尚未初始化。
   */
  public getSodiumInstance(): SodiumType {
      if (!this.isInitialized || !this.sodium) {
          throw new HomoEncError(
              HomoEncErrorCode.SERVICE_NOT_INITIALIZED,
              ErrorLevel.CRITICAL,
              "HomoEncCore has not been initialized or sodium instance is missing."
          );
      }
      return this.sodium;
  }

  // 生成随机字节
  public async generateRandomBytes(length: number): Promise<Uint8Array> {
    await this.initialize();
    
    // 从池中获取缓冲区
    const buffer = this.bufferPool.acquire(length);
    
    try {
      // 优先使用Web Crypto API（如果可用）
      if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
        crypto.getRandomValues(buffer);
      } else {
        // 回退到libsodium实现
        const randomBytes = (this.sodium as any).randombytes_buf(length);
        buffer.set(randomBytes);
        this.secureZero(randomBytes);
      }
      return buffer;
    } catch (error) {
      // 出错时释放缓冲区
      this.bufferPool.release(buffer);
      throw new HomoEncError(
        HomoEncErrorCode.OPERATION_FAILED,
        ErrorLevel.CRITICAL,
        '随机字节生成失败',
        error instanceof Error ? error : undefined
      );
    }
  }

  // 从输入数据派生固定长度密钥
  public async deriveKey(input: Uint8Array, length: number): Promise<Uint8Array> {
    await this.initialize();
    
    // 从池中获取输出缓冲区
    const output = this.bufferPool.acquire(length);
    
    try {
      // 确保输入是有效的Uint8Array
      if (!(input instanceof Uint8Array)) {
        throw new Error('输入必须是Uint8Array类型');
      }
      
      // 适配0.7.11版本API
      const derived = this.sodium.crypto_generichash(length, input, undefined);
      output.set(derived);
      
      // 安全清零libsodium返回的缓冲区
      this.secureZero(derived);
      
      return output;
    } catch (error) {
      // 如果派生失败，释放缓冲区
      this.bufferPool.release(output);
      throw new HomoEncError(
        HomoEncErrorCode.OPERATION_FAILED,
        ErrorLevel.CRITICAL,
        '密钥派生失败',
        error instanceof Error ? error : undefined
      );
    }
  }

  // 加密数据
  public async encrypt(data: Uint8Array, key: Uint8Array, nonce: Uint8Array): Promise<Uint8Array> {
    try {
      await this.initialize();
      
      this.validateData(data);
      this.validateDEK(key);
      this.validateNonce(nonce);

      // 为加密结果预分配缓冲区 (原始数据长度 + 16字节Poly1305标签)
      const outputLength = data.length + CONSTANTS.TAG_SIZE;
      const output = this.bufferPool.acquire(outputLength);

      // 适配0.7.11版本API
      const encrypted = this.sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
        data,
        null,  // 无附加数据
        null,  // 无秘密nonce
        nonce,
        key
      );

      // 复制加密数据到预分配的缓冲区
      output.set(encrypted);
      
      // 安全清零libsodium返回的缓冲区
      this.secureZero(encrypted);

      return output;
    } catch (error) {
      throw new HomoEncError(
        HomoEncErrorCode.OPERATION_FAILED,
        ErrorLevel.CRITICAL,
        '加密操作失败',
        error instanceof Error ? error : undefined
      );
    }
  }

  // 解密数据
  public async decrypt(encryptedData: Uint8Array, key: Uint8Array, nonce: Uint8Array): Promise<Uint8Array> {
    try {
      await this.initialize();
      
      this.validateEncryptedData(encryptedData);
      this.validateDEK(key);
      this.validateNonce(nonce);

      // 为解密结果预分配缓冲区 (加密数据长度 - 16字节Poly1305标签)
      const outputLength = encryptedData.length - CONSTANTS.TAG_SIZE;
      const output = this.bufferPool.acquire(outputLength);

      // 适配0.7.11版本API
      const decrypted = this.sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
        null,  // 无秘密nonce
        encryptedData,
        null,  // 无附加数据
        nonce,
        key
      );

      // 复制解密数据到预分配的缓冲区
      output.set(decrypted);
      
      // 安全清零libsodium返回的缓冲区
      this.secureZero(decrypted);

      return output;
    } catch (error) {
      throw new HomoEncError(
        HomoEncErrorCode.OPERATION_FAILED,
        ErrorLevel.CRITICAL,
        '解密操作失败',
        error instanceof Error ? error : undefined
      );
    }
  }

  // 计算HMAC
  public async calculateHMAC(data: Uint8Array, key: Uint8Array): Promise<Uint8Array> {
    await this.initialize();
    this.validateData(data);
    this.validateDEK(key);

    try {
      // 为HMAC结果预分配缓冲区
      const output = this.bufferPool.acquire(CONSTANTS.HMAC_SIZE);
      
      // 确保输入是有效的Uint8Array
      if (!(data instanceof Uint8Array) || !(key instanceof Uint8Array)) {
        throw new Error('输入必须是Uint8Array类型');
      }
      
      const hmac = this.sodium.crypto_auth(data, key);
      output.set(hmac);
      
      // 安全清零libsodium返回的缓冲区
      this.secureZero(hmac);
      
      return output;
    } catch (error) {
      throw new HomoEncError(
        HomoEncErrorCode.OPERATION_FAILED,
        ErrorLevel.CRITICAL,
        'HMAC计算失败',
        error instanceof Error ? error : undefined
      );
    }
  }

  // 验证HMAC
  public async verifyHMAC(hmac: Uint8Array, data: Uint8Array, key: Uint8Array): Promise<boolean> {
    await this.initialize();
    this.validateData(data);
    this.validateDEK(key);
    
    try {
      // 确保输入是有效的Uint8Array
      if (!(data instanceof Uint8Array) || !(key instanceof Uint8Array) || !(hmac instanceof Uint8Array)) {
        throw new Error('输入必须是Uint8Array类型');
      }
      
      return this.sodium.crypto_auth_verify(hmac, data, key);
    } catch (error) {
      return false;
    }
  }

  // 常量时间比较
  public constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    
    // 自定义常量时间比较实现
    let result = 0;
    for (let i = 0; i < a.length; i++) {
      result |= a[i] ^ b[i];
    }
    return result === 0;
  }

  // 安全清零
  public secureZero(data: Uint8Array): void {
    if (data && data.length > 0) {
      this.sodium.memzero(data);
    }
  }

  // 防御性检查 - 验证DEK
  public validateDEK(dek: Uint8Array): void {
    // 更宽松的类型检查，兼容0.7.11版本
    if (!dek || typeof dek !== 'object' || !('buffer' in dek) || !('length' in dek) || !('BYTES_PER_ELEMENT' in dek)) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_DEK,
        ErrorLevel.CRITICAL,
        "DEK必须是Uint8Array类型"
      );
    }

    if (dek.length !== CONSTANTS.DEK_SIZE) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_DEK_LENGTH,
        ErrorLevel.CRITICAL,
        `DEK长度必须为${CONSTANTS.DEK_SIZE}字节`
      );
    }

    // 检查DEK是否全为零
    let isZero = true;
    for (let i = 0; i < dek.length; i++) {
      if (dek[i] !== 0) {
        isZero = false;
        break;
      }
    }

    if (isZero) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_DEK,
        ErrorLevel.CRITICAL,
        "DEK不能全为零"
      );
    }
  }

  // 防御性检查 - 验证nonce
  private validateNonce(nonce: Uint8Array): void {
    // 更宽松的类型检查，兼容0.7.11版本
    if (!nonce || typeof nonce !== 'object' || !('buffer' in nonce) || !('length' in nonce) || !('BYTES_PER_ELEMENT' in nonce)) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_INPUT,
        ErrorLevel.CRITICAL,
        "nonce必须是Uint8Array类型"
      );
    }

    if (nonce.length !== CONSTANTS.NONCE_SIZE) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_INPUT,
        ErrorLevel.CRITICAL,
        `nonce长度必须为${CONSTANTS.NONCE_SIZE}字节`
      );
    }
  }

  // 防御性检查 - 验证数据
  private validateData(data: Uint8Array): void {
    // 更宽松的类型检查，兼容0.7.11版本
    if (!data || typeof data !== 'object' || !('buffer' in data) || !('length' in data) || !('BYTES_PER_ELEMENT' in data)) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_INPUT,
        ErrorLevel.CRITICAL,
        "数据必须是Uint8Array类型"
      );
    }

    if (data.length === 0) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_INPUT,
        ErrorLevel.CRITICAL,
        "数据不能为空"
      );
    }
  }

  // 防御性检查 - 验证加密数据
  private validateEncryptedData(data: Uint8Array): void {
    // 更宽松的类型检查，兼容0.7.11版本
    if (!data || typeof data !== 'object' || !('buffer' in data) || !('length' in data) || !('BYTES_PER_ELEMENT' in data)) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_INPUT,
        ErrorLevel.CRITICAL,
        "加密数据必须是Uint8Array类型"
      );
    }

    if (data.length < CONSTANTS.TAG_SIZE) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_INPUT,
        ErrorLevel.CRITICAL,
        "加密数据长度不足"
      );
    }
  }

  // 防御性检查 - 验证文件块
  public validateChunk(chunk: FileChunk): void {
    if (!chunk) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_INPUT,
        ErrorLevel.CRITICAL,
        "块不能为null或undefined"
      );
    }

    if (typeof chunk.chunkIndex !== 'bigint') {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_CHUNK_INDEX,
        ErrorLevel.CRITICAL,
        "块索引必须是bigint类型"
      );
    }

    if (typeof chunk.originalOffset !== 'bigint') {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_CHUNK_OFFSET,
        ErrorLevel.CRITICAL,
        "块偏移量必须是bigint类型"
      );
    }

    if (!(chunk.data instanceof Uint8Array)) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_INPUT,
        ErrorLevel.CRITICAL,
        "块数据必须是Uint8Array类型"
      );
    }

    if (chunk.data.length === 0 || chunk.data.length > CONSTANTS.CHUNK_SIZE) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_CHUNK_SIZE,
        ErrorLevel.CRITICAL,
        `块大小必须大于0且不超过${CONSTANTS.CHUNK_SIZE}字节`
      );
    }

    // 验证块偏移是否正确（块索引 * 块大小）
    const expectedOffset = chunk.chunkIndex * BigInt(CONSTANTS.CHUNK_SIZE);
    if (chunk.originalOffset !== expectedOffset) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_CHUNK_OFFSET,
        ErrorLevel.CRITICAL,
        `块偏移量无效: 期望${expectedOffset}，实际${chunk.originalOffset}`
      );
    }
  }

  // 创建一个新的文件块
  public createFileChunk(
    data: Uint8Array,
    chunkIndex: bigint,
    originalOffset?: bigint
  ): FileChunk {
    // 计算预期偏移
    const expectedOffset = originalOffset !== undefined
      ? originalOffset
      : chunkIndex * BigInt(CONSTANTS.CHUNK_SIZE);

    // 从池中分配缓冲区并复制数据
    const buffer = this.bufferPool.acquire(data.length);
    buffer.set(data);

    const chunk: FileChunk = {
      chunkIndex,
      originalOffset: expectedOffset,
      data: buffer
    };

    // 验证块正确性
    this.validateChunk(chunk);

    return chunk;
  }

  // 释放文件块使用的内存
  public releaseFileChunk(chunk: FileChunk): void {
    if (chunk && chunk.data instanceof Uint8Array) {
      this.bufferPool.release(chunk.data);
    }
  }

  // 加密文件块
  public async encryptChunk(chunk: FileChunk, dek: Uint8Array): Promise<EncryptedChunk> {
    this.validateChunk(chunk);
    this.validateDEK(dek);

    // 生成随机nonce
    const nonce = await this.generateRandomBytes(CONSTANTS.NONCE_SIZE);

    // 加密数据
    const ciphertext = await this.encrypt(chunk.data, dek, nonce);

    return {
      chunkIndex: chunk.chunkIndex,
      originalOffset: chunk.originalOffset,
      nonce,
      ciphertext
    };
  }

  // 释放加密块使用的内存
  public releaseEncryptedChunk(chunk: EncryptedChunk): void {
    if (chunk) {
      if (chunk.nonce instanceof Uint8Array && this.bufferPool['allocated'].has(chunk.nonce)) {
        this.bufferPool.release(chunk.nonce);
      }
      if (chunk.ciphertext instanceof Uint8Array && this.bufferPool['allocated'].has(chunk.ciphertext)) {
        this.bufferPool.release(chunk.ciphertext);
      }
    }
  }

  // 获取内存状态
  public getMemoryStats(): MemoryStats {
    try {
      const poolStats = this.bufferPool.getStats();
      
      return {
        heapUsed: poolStats.totalAllocated,
        heapTotal: poolStats.maxPoolSize,
        isExceeded: poolStats.usagePercentage > 90 // 使用率超过90%视为内存超限
      };
    } catch (error) {
      throw new HomoEncError(
        HomoEncErrorCode.MEMORY_STATS_UNAVAILABLE,
        ErrorLevel.WARNING,
        '无法获取内存统计信息',
        error instanceof Error ? error : undefined
      );
    }
  }
} 
