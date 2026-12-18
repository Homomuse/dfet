import { HomoEncCore } from '../core-xchacha20_v3';
import { BufferPool } from '../buffer-pool-xchacha20_v2';
import { CONSTANTS } from '../types-xchacha20_v3';
import { TextEncoder, TextDecoder } from 'util';

describe('HomoEncCore_v2 测试', () => {
  let core: HomoEncCore;
  let bufferPool: BufferPool;

  beforeEach(async () => {
    bufferPool = new BufferPool();
    core = new HomoEncCore(bufferPool);
    await core.initialize();
  });

  test('创建实例测试', () => {
    expect(core).toBeInstanceOf(HomoEncCore);
  });

  test('缓冲池管理测试', () => {
    const myPool = new BufferPool(1024 * 1024);
    core.setBufferPool(myPool);
    expect(core.getBufferPool()).toBe(myPool);
  });

  test('生成随机字节测试', async () => {
    const size = 32;
    const random = await core.generateRandomBytes(size);
    expect(random).toBeInstanceOf(Uint8Array);
    expect(random.length).toBe(size);

    // 验证从缓冲池分配
    const stats = bufferPool.getStats();
    expect(stats.totalAllocated).toBeGreaterThan(0);
    expect(stats.activeBuffers).toBeGreaterThan(0);
  });

  test('密钥派生测试', async () => {
    // 使用Array.from创建确保兼容0.7.11版本的Uint8Array
    const testData = [116, 101, 115, 116, 32, 107, 101, 121]; // "test key"的ASCII码
    const inputData = new Uint8Array(testData);
    const keySize = 32;
    const derivedKey = await core.deriveKey(inputData, keySize);

    expect(derivedKey).toBeInstanceOf(Uint8Array);
    expect(derivedKey.length).toBe(keySize);
  });

  test('加密解密测试', async () => {
    // 使用Array.from创建确保兼容0.7.11版本的Uint8Array
    const testData = [116, 101, 115, 116, 32, 100, 97, 116, 97]; // "test data"的ASCII码
    const originalData = new Uint8Array(testData);
    const key = await core.generateRandomBytes(CONSTANTS.DEK_SIZE);
    const nonce = await core.generateRandomBytes(CONSTANTS.NONCE_SIZE);

    // 加密
    const encrypted = await core.encrypt(originalData, key, nonce);
    expect(encrypted.length).toBe(originalData.length + CONSTANTS.TAG_SIZE);

    // 解密
    const decrypted = await core.decrypt(encrypted, key, nonce);
    expect(decrypted.length).toBe(originalData.length);

    // 检查解密结果是否与原始数据匹配
    for (let i = 0; i < originalData.length; i++) {
      expect(decrypted[i]).toBe(originalData[i]);
    }
  });

  test('HMAC生成与验证测试', async () => {
    // 使用Array.from创建确保兼容0.7.11版本的Uint8Array
    const testData = [116, 101, 115, 116, 32, 100, 97, 116, 97]; // "test data"的ASCII码
    const data = new Uint8Array(testData);
    const key = await core.generateRandomBytes(CONSTANTS.DEK_SIZE);

    const hmac = await core.calculateHMAC(data, key);
    expect(hmac).toBeInstanceOf(Uint8Array);
    expect(hmac.length).toBe(CONSTANTS.HMAC_SIZE);

    const isValid = await core.verifyHMAC(hmac, data, key);
    expect(isValid).toBe(true);

    // 修改数据后验证应该失败
    const modifiedData = new Uint8Array([116, 101, 115, 116, 32, 109, 111, 100, 105, 102, 105, 101, 100]); // "test modified"的ASCII码
    const isValidAfterModify = await core.verifyHMAC(hmac, modifiedData, key);
    expect(isValidAfterModify).toBe(false);
  });

  test('常量时间比较测试', () => {
    const a = new Uint8Array([1, 2, 3]);
    const b = new Uint8Array([1, 2, 3]);
    const c = new Uint8Array([1, 2, 4]);

    expect(core.constantTimeEqual(a, b)).toBe(true);
    expect(core.constantTimeEqual(a, c)).toBe(false);
    expect(core.constantTimeEqual(a, new Uint8Array([1, 2]))).toBe(false); // 长度不同
  });

  test('文件块创建和处理测试', async () => {
    const data = new Uint8Array([1, 2, 3, 4, 5]);
    const chunkIndex = BigInt(0);
    
    // 创建文件块
    const chunk = core.createFileChunk(data, chunkIndex);
    expect(chunk.chunkIndex).toBe(chunkIndex);
    expect(chunk.originalOffset).toBe(BigInt(0));
    expect(chunk.data.length).toBe(data.length);
    
    // 验证块有效性
    expect(() => core.validateChunk(chunk)).not.toThrow();
    
    // 加密块
    const dek = await core.generateRandomBytes(CONSTANTS.DEK_SIZE);
    const encryptedChunk = await core.encryptChunk(chunk, dek);
    
    expect(encryptedChunk.chunkIndex).toBe(chunkIndex);
    expect(encryptedChunk.nonce).toBeInstanceOf(Uint8Array);
    expect(encryptedChunk.nonce.length).toBe(CONSTANTS.NONCE_SIZE);
    expect(encryptedChunk.ciphertext.length).toBe(data.length + CONSTANTS.TAG_SIZE);
    
    // 释放内存测试
    core.releaseFileChunk(chunk);
    core.releaseEncryptedChunk(encryptedChunk);
    
    // 检查内存状态
    const memStats = core.getMemoryStats();
    expect(memStats).toBeDefined();
    expect(typeof memStats.heapUsed).toBe('number');
  });
}); 