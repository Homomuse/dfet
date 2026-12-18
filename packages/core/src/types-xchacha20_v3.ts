// 导入v1版本的所有定义，并进行扩展
import * as V1Types from './types-xchacha20_v1';

// 重新导出V1的类型
export { CONSTANTS } from './types-xchacha20_v1';
export type { 
  ByteOrder, 
  BYTE_ORDER, 
  EncryptedDEK, 
  EncryptedChunk,
  EncryptionProgress,
  MemoryStats,
  // FileChunk, // 不再从v1导入，使用v2自己的定义
} from './types-xchacha20_v1';
export { ErrorLevel } from './types-xchacha20_v1';

// 导出V1的错误码供参考，但不直接继承
export { HomoEncErrorCode as HomoEncErrorCodeV1 } from './types-xchacha20_v1';

// V3 文件头结构 (移除了 fileHmac, 添加了 encryptedContentLength)
export interface HomoEncFileHeader {
  magic: Uint8Array; // 8字节 "HOMOENC\0"
  formatVersion: number; // 4字节格式版本（小端序）
  originalSize: bigint; // 8字节原始文件大小（小端序）
  encryptedContentLength: bigint; // 8字节加密内容长度（不含追加HMAC）（小端序）
  dekHeader: V1Types.EncryptedDEK; // DEK加密头 (复用V1类型)
  fileHmac?: Uint8Array | null; // 文件完整性HMAC (V3中通常是占位符或在末尾)
}

// 重新定义HomoEncErrorCode枚举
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
  CHUNK_DECRYPTION_FAILED = 'CHUNK_DECRYPTION_FAILED',
  INCOMPLETE_CHUNK_DATA = 'INCOMPLETE_CHUNK_DATA',
  
  // 文件加密/解密错误
  FILE_ENCRYPTION_FAILED = 'FILE_ENCRYPTION_FAILED',
  FILE_DECRYPTION_FAILED = 'FILE_DECRYPTION_FAILED',
  
  // HomoKey相关错误
  INVALID_HOMO_KEY = 'INVALID_HOMO_KEY',
  
  // 内存相关错误
  MEMORY_LIMIT_EXCEEDED = 'MEMORY_LIMIT_EXCEEDED',
  MEMORY_STATS_UNAVAILABLE = 'MEMORY_STATS_UNAVAILABLE',
  
  // 新增Buffer Pool相关错误码
  INVALID_BUFFER_SIZE = 'INVALID_BUFFER_SIZE',
  BUFFER_SIZE_EXCEEDED = 'BUFFER_SIZE_EXCEEDED',
  BUFFER_POOL_EXHAUSTED = 'BUFFER_POOL_EXHAUSTED',
  INVALID_BUFFER_RELEASE = 'INVALID_BUFFER_RELEASE',
  INVALID_BUFFER_POOL_SIZE = 'INVALID_BUFFER_POOL_SIZE',
  
  // BlobURLRegistry相关错误码
  BLOB_URL_CREATION_FAILED = 'BLOB_URL_CREATION_FAILED',
  BLOB_URL_NOT_FOUND = 'BLOB_URL_NOT_FOUND',
  INVALID_BLOB_URL = 'INVALID_BLOB_URL',
  BLOB_URL_REVOCATION_FAILED = 'BLOB_URL_REVOCATION_FAILED',
  
  // Web Worker相关错误码
  WORKER_INITIALIZATION_FAILED = 'WORKER_INITIALIZATION_FAILED',
  WORKER_TERMINATION_FAILED = 'WORKER_TERMINATION_FAILED',
  WORKER_COMMUNICATION_ERROR = 'WORKER_COMMUNICATION_ERROR',
  WORKER_TASK_FAILED = 'WORKER_TASK_FAILED',
  
  // 流处理相关错误码
  STREAM_CREATION_FAILED = 'STREAM_CREATION_FAILED',
  STREAM_READ_ERROR = 'STREAM_READ_ERROR',
  STREAM_WRITE_ERROR = 'STREAM_WRITE_ERROR',
  STREAM_CLOSED = 'STREAM_CLOSED',
  STREAM_ABORTED = 'STREAM_ABORTED',
  OPERATION_TIMEOUT = 'OPERATION_TIMEOUT',
  UNKNOWN_ERROR = 'UNKNOWN_ERROR',
  
  // 服务/模块错误
  SERVICE_NOT_INITIALIZED = 'SERVICE_NOT_INITIALIZED',
  STREAM_SAVE_ERROR = 'STREAM_SAVE_ERROR', // For StreamSaver errors
  HMAC_VALIDATION_FAILED = 'HMAC_VALIDATION_FAILED', // Specific HMAC failure
  INTERNAL_ERROR = 'INTERNAL_ERROR', // Added internal error code
  INVALID_SODIUM_INSTANCE = 'INVALID_SODIUM_INSTANCE', // Added for HmacStreamService
}

// 继承并扩展HomoEncError类
export class HomoEncError extends Error {
  constructor(
    public readonly code: HomoEncErrorCode,
    public readonly level: V1Types.ErrorLevel,
    message: string,
    public readonly cause?: Error
  ) {
    super(message);
    this.name = 'HomoEncError';
  }
}

// BlobURL注册表记录
export interface BlobURLRecord {
  url: string;
  type: string;
  size: number;
  created: Date;
  lastAccessed: Date;
  metadata?: any;
}

// 缓冲区池统计信息接口
export interface BufferPoolStats {
  totalAllocated: number;       // 当前已分配的总字节数
  maxPoolSize: number;          // 池的最大大小（字节）
  activeBuffers: number;        // 当前活动（已分配未释放）的缓冲区数量
  availableBuffers: number;     // 当前可用（已缓存）的缓冲区数量
  usagePercentage: number;      // 使用百分比
}

// 工作线程消息类型
export enum WorkerMessageType {
  INITIALIZE = 'INITIALIZE',
  ENCRYPT_CHUNK = 'ENCRYPT_CHUNK',
  DECRYPT_CHUNK = 'DECRYPT_CHUNK',
  CALCULATE_HMAC = 'CALCULATE_HMAC',
  ERROR = 'ERROR',
  COMPLETE = 'COMPLETE',
  PROGRESS = 'PROGRESS',
  TERMINATE = 'TERMINATE'
}

// 工作线程消息接口
export interface WorkerMessage {
  type: WorkerMessageType;
  data?: any;
  error?: string;
  chunkIndex?: bigint;
  payload?: ArrayBuffer;
}

// Define common sizes outside the main constant object to avoid self-reference issues
const HMAC_SIZE_BYTES = 32;
const TAG_SIZE_BYTES = 16;
const NONCE_SIZE_BYTES = V1Types.CONSTANTS.NONCE_SIZE; // 24
const DEK_SIZE_BYTES = V1Types.CONSTANTS.DEK_SIZE; // 32
const DEK_CIPHERTEXT_SIZE_BYTES = DEK_SIZE_BYTES + TAG_SIZE_BYTES; // 48
const MAGIC_BYTES_ARRAY = V1Types.CONSTANTS.MAGIC_BYTES; // [72, 79, 77, 79, 69, 78, 67, 0]
const MAGIC_BYTES_LENGTH = MAGIC_BYTES_ARRAY.length; // 8

// 增强版常量定义
export const CONSTANTS_V3 = {
  ...V1Types.CONSTANTS,
  
  // Buffer Pool Constants
  DEFAULT_POOL_SIZE: 1024 * 1024 * 256,    // 256MB
  MAX_BUFFER_SIZE: 50 * 1024 * 1024,       // 50MB
  
  // Worker Constants
  WORKER_POOL_SIZE: 4, 
  WORKER_MAX_IDLE_TIME: 30 * 1000,         // 30s
  
  // BlobURL Constants
  BLOB_URL_MAX_AGE: 5 * 60 * 1000,         // 5min
  
  // Stream Constants
  STREAM_CHUNK_SIZE: 1024 * 1024,          // 1MB
  STREAM_HIGH_WATER_MARK: 10 * 1024 * 1024, // 10MB
  
  // V3 Specific Constants
  FORMAT_VERSION: 3, 
  DEK_VERSION: 1, 
  CHUNK_METADATA_SIZE: 20, // index 8B + offset 8B + len 4B
  HMAC_SIZE: HMAC_SIZE_BYTES, // Use external constant (32)
  TAG_SIZE: TAG_SIZE_BYTES, // Use external constant (16)
  NONCE_SIZE: NONCE_SIZE_BYTES, // Use external constant (24)
  DEK_SIZE: DEK_SIZE_BYTES, // Use external constant (32)
  MAGIC_BYTES: MAGIC_BYTES_ARRAY, // Use external constant
  
  // DEK Header Size (calculated using external constants)
  DEK_HEADER_SERIALIZED_SIZE: 
      4 + // DEK Version
      NONCE_SIZE_BYTES + // DEK Nonce (24)
      DEK_CIPHERTEXT_SIZE_BYTES + // DEK Ciphertext (48)
      HMAC_SIZE_BYTES, // DEK HMAC (32)
      // Total = 4 + 24 + 48 + 32 = 108 bytes
      
  // V3 Header Size (calculated using external constants)
  V3_HEADER_SIZE: 
      MAGIC_BYTES_LENGTH + // Magic (8)
      4 + // Format Version
      8 + // Original Size
      8 + // Encrypted Content Length
      ( // DEK Header 
          4 + // DEK Version
          NONCE_SIZE_BYTES + // DEK Nonce (24)
          DEK_CIPHERTEXT_SIZE_BYTES + // DEK Ciphertext (48)
          HMAC_SIZE_BYTES // DEK HMAC (32)
      ) + 
      HMAC_SIZE_BYTES, // File HMAC Placeholder (32)
      // Total = 8 + 4 + 8 + 8 + 108 + 32 = 168 bytes

  PROGRESS_UPDATE_INTERVAL: 500, // ms
}; 

// 文件块接口
export interface FileChunk {
  chunkIndex: bigint;       // 块索引
  originalOffset: bigint;   // 原始文件中的偏移量
  data: Uint8Array;         // 块数据
  isLastChunk?: boolean;    // 是否是最后一个块
}
