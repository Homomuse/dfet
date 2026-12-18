// 错误级别
export enum ErrorLevel {
  WARNING = 'WARNING',
  CRITICAL = 'CRITICAL'
}

// 错误码
export enum HomoEncErrorCode {
  // 通用错误
  OPERATION_FAILED = 'OPERATION_FAILED',
  INVALID_INPUT = 'INVALID_INPUT',
  
  // DEK相关错误
  INVALID_DEK = 'INVALID_DEK',
  INVALID_DEK_LENGTH = 'INVALID_DEK_LENGTH',
  INVALID_DEK_FORMAT = 'INVALID_DEK_FORMAT',
  DEK_ENCRYPTION_FAILED = 'DEK_ENCRYPTION_FAILED',
  DEK_DECRYPTION_FAILED = 'DEK_DECRYPTION_FAILED',
  DEK_HMAC_VERIFICATION_FAILED = 'DEK_HMAC_VERIFICATION_FAILED',
  DEK_GENERATION_FAILED = 'DEK_GENERATION_FAILED',
  
  // 文件头相关错误
  INVALID_FILE_FORMAT = 'INVALID_FILE_FORMAT',
  INVALID_FILE_VERSION = 'INVALID_FILE_VERSION',
  INVALID_FILE_SIZE = 'INVALID_FILE_SIZE',
  INVALID_FILE_HMAC = 'INVALID_FILE_HMAC',
  
  // 块相关错误
  INVALID_CHUNK_INDEX = 'INVALID_CHUNK_INDEX',
  INVALID_CHUNK_OFFSET = 'INVALID_CHUNK_OFFSET',
  INVALID_CHUNK_SIZE = 'INVALID_CHUNK_SIZE',
  CHUNK_HMAC_VERIFICATION_FAILED = 'CHUNK_HMAC_VERIFICATION_FAILED',
  
  // 文件加密/解密错误
  FILE_ENCRYPTION_FAILED = 'FILE_ENCRYPTION_FAILED',
  FILE_DECRYPTION_FAILED = 'FILE_DECRYPTION_FAILED',
  
  // HomoKey相关错误
  INVALID_HOMO_KEY = 'INVALID_HOMO_KEY',
  
  // 内存相关错误
  MEMORY_LIMIT_EXCEEDED = 'MEMORY_LIMIT_EXCEEDED',
  MEMORY_STATS_UNAVAILABLE = 'MEMORY_STATS_UNAVAILABLE',
}

// 错误类型
export class HomoEncError extends Error {
  constructor(
    public readonly code: HomoEncErrorCode,
    public readonly level: ErrorLevel,
    message: string,
    public readonly cause?: Error
  ) {
    super(message);
    this.name = 'HomoEncError';
  }
}

// 字节序常量和工具函数
export const BYTE_ORDER = {
  LITTLE_ENDIAN: true, // 使用小端序
};

// 字节序转换工具
export const ByteOrder = {
  // 32位整数转小端序字节数组
  uint32ToLEBytes(value: number): Uint8Array {
    if (value < 0 || value > 0xFFFFFFFF) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_INPUT,
        ErrorLevel.CRITICAL,
        '值必须是32位无符号整数'
      );
    }
    const buffer = new ArrayBuffer(4);
    new DataView(buffer).setUint32(0, value, true);
    return new Uint8Array(buffer);
  },

  // 64位整数转小端序字节数组
  uint64ToLEBytes(value: bigint): Uint8Array {
    if (value < BigInt(0) || value > BigInt('0xFFFFFFFFFFFFFFFF')) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_INPUT,
        ErrorLevel.CRITICAL,
        '值必须是64位无符号整数'
      );
    }
    const buffer = new ArrayBuffer(8);
    const view = new DataView(buffer);
    const low = Number(value & BigInt(0xFFFFFFFF));
    const high = Number(value >> BigInt(32));
    view.setUint32(0, low, true);
    view.setUint32(4, high, true);
    return new Uint8Array(buffer);
  },

  // 小端序字节数组转32位整数
  LEBytesToUint32(bytes: Uint8Array): number {
    if (bytes.length < 4) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_INPUT,
        ErrorLevel.CRITICAL,
        '字节数组长度必须至少为4'
      );
    }
    return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
  },

  // 小端序字节数组转64位整数
  LEBytesToUint64(bytes: Uint8Array): bigint {
    if (bytes.length < 8) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_INPUT,
        ErrorLevel.CRITICAL,
        '字节数组长度必须至少为8'
      );
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, 8);
    const low = BigInt(view.getUint32(0, true));
    const high = BigInt(view.getUint32(4, true));
    return (high << BigInt(32)) | low;
  },
};

// 加密的DEK结构
export interface EncryptedDEK {
  version: number;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  hmac: Uint8Array;
}

// 文件头结构（所有整数字段使用小端序）
export interface HomoEncFileHeader {
  magic: Uint8Array;
  formatVersion: number;
  originalSize: bigint;
  dekHeader: EncryptedDEK;
  fileHmac: Uint8Array;
}

// 加密块结构（所有整数字段使用小端序）
export interface EncryptedChunk {
  chunkIndex: bigint;
  originalOffset: bigint;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
}

// 加密进度接口
export interface EncryptionProgress {
  processedBytes: number;
  totalBytes: number;
  percentage: number;
  timestamp: number;
}

// 内存统计接口
export interface MemoryStats {
  heapUsed: number;
  heapTotal: number;
  isExceeded: boolean;
}

// 常量定义
export const CONSTANTS = {
  FORMAT_VERSION: 1,
  VERSION: 1,
  DEK_SIZE: 32,
  NONCE_SIZE: 24,
  TAG_SIZE: 16,
  HMAC_SIZE: 32,
  CHUNK_SIZE: 1024 * 1024, // 1MB
  MAX_FILE_SIZE: BigInt(1024 * 1024 * 1024 * 10), // 10GB
  MAX_MEMORY_USAGE: 300 * 1024 * 1024, // 300MB
  PROGRESS_UPDATE_INTERVAL: 1000, // 1秒
  HEADER_SIZE: 8 + 4 + 8 + 4 + 24 + 48 + 32 + 32, // magic + version + size + dek_version + dek_nonce + dek_ciphertext + dek_hmac + file_hmac
  MAGIC_BYTES: new Uint8Array([0x48, 0x4F, 0x4D, 0x4F, 0x45, 0x4E, 0x43, 0x00]) // "HOMOENC\0"
} as const;

export interface FileChunk {
  chunkIndex: bigint;
  originalOffset: bigint;
  data: Uint8Array;
} 