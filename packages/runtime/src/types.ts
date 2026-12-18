/**
 * dFET 运行时共享类型
 * 形状与 Homomuse 的存储服务契约保持一致
 */

/**
 * 加密后的 DEK（Data Encryption Key）
 */
export interface EncryptedDEK {
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  hmac: Uint8Array;
  version: number;
}

/**
 * 分享内容的文件信息
 */
export interface SharedFileInfo {
  filename: string;
  size: number;
  type: string;
  duration?: number;  // 视频时长（秒）
  width?: number;     // 视频宽度
  height?: number;    // 视频高度
  mimeType?: string;  // RFC 6381 格式的 MIME 类型，如 'video/mp4; codecs="hvc1.1.6.L120.90,mp4a.40.2"'
  rotation?: number;  // 视频旋转角度（0/90/180/270，tkhd matrix；iOS MSE 不回读 displaymatrix，viewer 舞台纠偏硬依赖）
}

/**
 * 分享内容条目
 */
export interface ShareContentItem {
  contentCID: string;
  encryptedDEK: EncryptedDEK;
  fileInfo: SharedFileInfo;
  orderIndex?: number;
}

/**
 * 完整元数据结构（上传后得到 allMetadataCID）
 */
export interface CompleteMetadata {
  shareInfo: {
    shareId: string;
    shareTime: number;
    expiresAt?: string;
    /** 整箱下载权限（展示提示；最终裁决在 Owner 侧 DOWNLOAD 门控）。
     *  向后兼容的可选新增字段：旧 metadata 无此字段时按 false 处理 */
    allowDownload?: boolean;
  };
  contentList: ShareContentItem[];
}

/**
 * 内容上传结果
 */
export interface ContentUploadResult {
  contentCID: string;
  url: string;
  size: number;
  duration?: number;  // 视频时长（秒）
  width?: number;     // 视频宽度
  height?: number;    // 视频高度
  mimeType?: string;  // RFC 6381 格式的 MIME 类型
  rotation?: number;  // 视频旋转角度（0, 90, 180, 270）
}

/**
 * 元数据上传结果
 */
export interface MetadataUploadResult {
  allMetadataCID: string;
  url: string;
  size: number;
}

// ---------------------------------------------------------------------------
// 下载侧类型（形状与 Homomuse Viewer 的 P2PClient /
// StreamingDownloadService 保持一致）
// ---------------------------------------------------------------------------

/**
 * GET_INFO 结果（P2PClient.getInfo 返回值）
 * 字段来自响应头 File-Size / Content-Type / Accept-Ranges
 */
export interface GetInfoResult {
  size: number;
  contentType?: string;
  acceptRanges?: string;
}

/**
 * DOWNLOAD_RANGE 结果（P2PClient.downloadRange 返回值）
 */
export interface DownloadRangeResult {
  data: Uint8Array;
  contentLength: number;
  contentRange?: string;
}

/**
 * VERIFY_CREATOR 结果（P2PClient.verifyCreator 返回值）
 */
export interface VerifyCreatorResult {
  isCreator: boolean;
  metadata?: any;
}

/**
 * GET_SHARE_STATS_AGGREGATED 结果（A7 本人管理态；仅创建者可查，Owner 侧校验 creator_id）。
 * 粒度跟随授权形态：匿名分享 viewers 多为 null 身份（UI 给计数）；
 * 身份鉴权分享 viewers 带 userId/nickname（UI 可给明细）。
 */
export interface ShareStatsAggregated {
  totalViews: number;
  totalDownloads: number;
  viewerCount: number;
  lastAccessedAt: string | null;
  viewers: Array<{
    userId: string | null;
    nickname: string | null;
    viewCount: number;
    downloadCount: number;
    lastAccessedAt: string;
  }>;
}

/**
 * AUTH 握手结果（2.1.0 响应体的增量字段）。
 * allowDownload：Owner 侧当前下载权限（(a)-lite，覆盖 metadata.json 快照）；
 * 旧 Owner 无此字段 → undefined，调用方回退快照。
 */
export interface AuthResult {
  allowDownload?: boolean;
}

/**
 * 分块下载进度信息（与 viewer 的 DownloadProgress 字段逐一对应）
 */
export interface DownloadProgress {
  downloadedChunks: number;
  totalChunks: number;
  downloadedBytes: number;
  totalBytes: number;
  percentage: number;
  currentChunkIndex: number;
  timestamp: number;
}

/**
 * 文件信息（DownloadService.getContentInfo 返回值）
 */
export interface ContentInfo {
  size: number;
  contentType?: string;
  filename?: string;
}
