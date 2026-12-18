import { CONSTANTS_V3 } from './types-xchacha20_v3';

/**
 * Worker 任务类型枚举
 */
export enum WorkerTaskType {
  ENCRYPT_CHUNK = 'ENCRYPT_CHUNK',
  DECRYPT_CHUNK = 'DECRYPT_CHUNK',
  CALCULATE_HMAC = 'CALCULATE_HMAC',
  DERIVE_KEY = 'DERIVE_KEY',
  VERIFY_HMAC = 'VERIFY_HMAC'
}

/**
 * Worker 任务接口
 */
export interface WorkerTask {
  taskId: string;
  taskType: WorkerTaskType;
  payload: any;
  assignedWorker: Worker | null;
}

/**
 * Worker 响应接口
 */
export interface WorkerResponse {
  taskId: string;
  success: boolean;
  result?: any;
  error?: {
    code: number;
    message: string;
  };
}

/**
 * Worker 错误代码枚举 - 扩展现有的 HomoEncErrorCode
 */
export enum WorkerErrorCode {
  WORKER_INITIALIZATION_FAILED = 5000,
  WORKER_NOT_INITIALIZED = 5001,
  WORKER_EXECUTION_FAILED = 5002,
  WORKER_TERMINATED = 5003,
  WORKER_TASK_TIMEOUT = 5004
}

/**
 * Worker 常量
 */
export const WORKER_CONSTANTS = {
  DEFAULT_WORKER_POOL_SIZE: 4,
  WORKER_MAX_IDLE_TIME: 60000, // 60 秒
  WORKER_TASK_TIMEOUT: 30000 // 30 秒
}; 