// dFET Runtime - dFET 参考运行时
// P2P 传输 + 上传管道 + 下载服务 + OPRF HTTP 传输 + 分享链接
// 框架无关（无 UI 框架依赖），无隐式全局（配置全部显式注入）

// 协议消息（REQUEST/RESPONSE 行框架 + headers + body）
export {
  parseRequest,
  buildRequest,
  parseResponse,
  buildResponse,
  concat
} from './protocol-message';
export type { Request, Response } from './protocol-message';

// P2P 客户端（Helia/libp2p：webSockets + webRTC + noise + yamux + identify + ping）
export { P2PClient, PROTOCOL } from './p2p-client';
export type { P2PClientConfig } from './p2p-client';

// OPRF HTTP 客户端（数学内核来自 @dfet/core）
export { OPRFClient } from './oprf-client';
export type {
  OPRFBlindingResult,
  OPRFEvaluationRequest,
  OPRFEvaluationResponse,
  OPRFEvaluationOptions,
  OPRFShareKeyOptions,
  OPRFProgressCallback,
  OPRFProgressPhase
} from './oprf-client';

// 分享链接（V2；V1 已废弃）
export {
  ShareLinkEncoder,
  ShareLinkGenerator,
  ShareLinkParser,
  ShareLinkRouter,
  detectLinkVersion
} from './share-link';
export type {
  LinkIdentifier,
  SharePayload,
  LinkGenerationOptions,
  ParsedShareLink,
  ShareLinkLocation
} from './share-link';

// 上传管道（纯 P2P 模式：管道加密上传 + 流式上传 + 元数据上传）
export { UploadPipeline } from './upload-pipeline';
export type {
  PipelineUploadProgress,
  PipelineUploadResult,
  PipelineUploadOptions,
  StreamUploadProgress,
  StreamUploadResult,
  ChunkEncryptor,
  UploadPipelineDeps
} from './upload-pipeline';

// 分块下载服务（纯 P2P 模式：downloadContentStreaming / ReadableStream / downloadFile）
export { DownloadService } from './download-service';
export type {
  DownloadServiceDeps,
  ChunkDownloadResult
} from './download-service';

// Proxy 只读发现服务
export { ProxyDiscovery } from './proxy-discovery';
export type {
  RelayConfig,
  P2PAddressResponse,
  CreateShareResponse,
  ResolveShareResponse,
  ProxyDiscoveryError
} from './proxy-discovery';

// 共享类型
export type {
  EncryptedDEK,
  SharedFileInfo,
  ShareContentItem,
  CompleteMetadata,
  ContentUploadResult,
  MetadataUploadResult,
  GetInfoResult,
  DownloadRangeResult,
  VerifyCreatorResult,
  ShareStatsAggregated,
  DownloadProgress,
  ContentInfo
} from './types';

