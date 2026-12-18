import { ByteOrder, CONSTANTS } from '../types-xchacha20_v1';

describe('ByteOrder', () => {
  describe('uint32ToLEBytes', () => {
    it('应该正确转换32位整数为小端序字节数组', () => {
      const value = 0x12345678;
      const bytes = ByteOrder.uint32ToLEBytes(value);
      expect(bytes.length).toBe(4);
      expect(Array.from(bytes)).toEqual([0x78, 0x56, 0x34, 0x12]);
    });

    it('应该正确处理0值', () => {
      const value = 0;
      const bytes = ByteOrder.uint32ToLEBytes(value);
      expect(bytes.length).toBe(4);
      expect(Array.from(bytes)).toEqual([0, 0, 0, 0]);
    });

    it('应该正确处理最大32位值', () => {
      const value = 0xFFFFFFFF;
      const bytes = ByteOrder.uint32ToLEBytes(value);
      expect(bytes.length).toBe(4);
      expect(Array.from(bytes)).toEqual([0xFF, 0xFF, 0xFF, 0xFF]);
    });
  });

  describe('uint64ToLEBytes', () => {
    it('应该正确转换64位整数为小端序字节数组', () => {
      const value = BigInt('0x1234567890ABCDEF');
      const bytes = ByteOrder.uint64ToLEBytes(value);
      expect(bytes.length).toBe(8);
      expect(Array.from(bytes)).toEqual([0xEF, 0xCD, 0xAB, 0x90, 0x78, 0x56, 0x34, 0x12]);
    });

    it('应该正确处理0值', () => {
      const value = BigInt(0);
      const bytes = ByteOrder.uint64ToLEBytes(value);
      expect(bytes.length).toBe(8);
      expect(Array.from(bytes)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    });

    it('应该正确处理最大64位值', () => {
      const value = BigInt('0xFFFFFFFFFFFFFFFF');
      const bytes = ByteOrder.uint64ToLEBytes(value);
      expect(bytes.length).toBe(8);
      expect(Array.from(bytes)).toEqual([0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
    });
  });

  describe('LEBytesToUint32', () => {
    it('应该正确将小端序字节数组转换为32位整数', () => {
      const bytes = new Uint8Array([0x78, 0x56, 0x34, 0x12]);
      const value = ByteOrder.LEBytesToUint32(bytes);
      expect(value).toBe(0x12345678);
    });

    it('应该正确处理全0字节数组', () => {
      const bytes = new Uint8Array([0, 0, 0, 0]);
      const value = ByteOrder.LEBytesToUint32(bytes);
      expect(value).toBe(0);
    });

    it('应该正确处理全1字节数组', () => {
      const bytes = new Uint8Array([0xFF, 0xFF, 0xFF, 0xFF]);
      const value = ByteOrder.LEBytesToUint32(bytes);
      expect(value).toBe(0xFFFFFFFF);
    });
  });

  describe('LEBytesToUint64', () => {
    it('应该正确将小端序字节数组转换为64位整数', () => {
      const bytes = new Uint8Array([0xEF, 0xCD, 0xAB, 0x90, 0x78, 0x56, 0x34, 0x12]);
      const value = ByteOrder.LEBytesToUint64(bytes);
      expect(value.toString(16).toUpperCase()).toBe('1234567890ABCDEF');
    });

    it('应该正确处理全0字节数组', () => {
      const bytes = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0]);
      const value = ByteOrder.LEBytesToUint64(bytes);
      expect(value.toString()).toBe('0');
    });

    it('应该正确处理全1字节数组', () => {
      const bytes = new Uint8Array([0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
      const value = ByteOrder.LEBytesToUint64(bytes);
      expect(value.toString(16).toUpperCase()).toBe('FFFFFFFFFFFFFFFF');
    });
  });
});

describe('CONSTANTS', () => {
  it('应该定义正确的常量值', () => {
    expect(CONSTANTS.CHUNK_SIZE).toBe(1024 * 1024); // 1MB
    expect(CONSTANTS.MAX_FILE_SIZE.toString()).toBe((BigInt(10 * 1024 * 1024 * 1024)).toString()); // 10GB
    expect(CONSTANTS.DEK_SIZE).toBe(32);
    expect(CONSTANTS.NONCE_SIZE).toBe(24);
    expect(CONSTANTS.TAG_SIZE).toBe(16);
    expect(CONSTANTS.HMAC_SIZE).toBe(32);
    expect(CONSTANTS.FORMAT_VERSION).toBe(1);
    expect(CONSTANTS.MAX_MEMORY_USAGE).toBe(300 * 1024 * 1024); // 300MB
    expect(CONSTANTS.PROGRESS_UPDATE_INTERVAL).toBe(1000); // 1秒
  });

  it('应该有正确的魔数值', () => {
    const magicBytes = CONSTANTS.MAGIC_BYTES;
    expect(magicBytes.length).toBe(8);
    expect(Array.from(magicBytes)).toEqual([
      0x48, 0x4F, 0x4D, 0x4F, 0x45, 0x4E, 0x43, 0x00 // "HOMOENC\0"
    ]);
  });
}); 