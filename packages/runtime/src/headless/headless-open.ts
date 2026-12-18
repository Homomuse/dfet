import { createHash } from 'node:crypto';
import {
  CONSTANTS,
  HomoEncCore,
  HomoEncDEK,
  deserializeEncryptedChunk
} from '@dfet/core';
import { OPRFClient } from '../oprf-client';
import { P2PClient } from '../p2p-client';
import { ProxyDiscovery } from '../proxy-discovery';
import type { ResolveShareResponse } from '../proxy-discovery';
import { validateCapability } from './capability';
import type { HeadlessOpenCapability } from './capability';
import {
  HeadlessOpenError,
  sanitizeErrorMessage
} from './errors';
import type {
  HeadlessOpenErrorCode,
  HeadlessOpenStage,
  HeadlessStageEvidence
} from './errors';

export interface HeadlessOpenOptions {
  expectedPlaintextSHA256?: string;
  connectTimeoutMs?: number;
  iceServers?: RTCIceServer[];
}

export interface HeadlessOpenMetadata {
  shareId: string;
  filename?: string;
  mimeType?: string;
  size?: number;
  allowDownload: boolean;
  maxOpens?: number;
  expiresAt?: string;
  requireIdentityAuth: boolean;
}

export interface HeadlessOpenEvidence {
  metadataCID: string;
  contentCID: string;
  ciphertextBytes: number;
  ciphertextSHA256: string;
  plaintextBytes: number;
  plaintextSHA256: string;
  transport: 'circuit' | 'websocket' | 'other';
  ownerFingerprint: string;
  stages: HeadlessStageEvidence[];
}

export interface HeadlessOpenResult {
  bytes: Uint8Array;
  metadata: HeadlessOpenMetadata;
  evidence: HeadlessOpenEvidence;
}

interface ParsedMetadata {
  shareInfo: {
    shareId: string;
    allowDownload?: boolean;
  };
  contentList: Array<{
    contentCID: string;
    encryptedDEK: {
      version: number;
      nonce: Uint8Array;
      ciphertext: Uint8Array;
      hmac: Uint8Array;
    };
    fileInfo?: {
      filename?: string;
      size?: number;
      type?: string;
      mimeType?: string;
    };
  }>;
}

export async function headlessOpen(
  input: HeadlessOpenCapability,
  options: HeadlessOpenOptions = {}
): Promise<HeadlessOpenResult> {
  const secrets = collectInitialSecrets(input);
  const completedStages: HeadlessStageEvidence[] = [];
  let currentStage: HeadlessOpenStage = 'validate';
  let p2p: P2PClient | null = null;
  const core = new HomoEncCore();
  let dek: Uint8Array | null = null;
  let plaintext: Uint8Array | null = null;
  let result: HeadlessOpenResult | null = null;
  let failure: HeadlessOpenError | null = null;

  const runStage = async <T>(name: HeadlessOpenStage, operation: () => Promise<T>): Promise<T> => {
    currentStage = name;
    const startedAt = Date.now();
    const value = await operation();
    completedStages.push({ name, status: 'passed', durationMs: Date.now() - startedAt });
    return value;
  };

  try {
    const { capability, expectedSHA256, connectTimeoutMs } = await runStage('validate', async () => {
      const validCapability = validateCapability(input);
      const expected = validateOptions(options);
      return {
        capability: validCapability,
        expectedSHA256: expected,
        connectTimeoutMs: options.connectTimeoutMs ?? 30000
      };
    });

    const discovery = new ProxyDiscovery(capability.proxyBaseUrl);
    const resolved = await runStage('resolve', () =>
      discovery.resolveShareToken(capability.shareToken, capability.identityToken)
    );
    if (typeof resolved.view_auth_token !== 'string' || !resolved.view_auth_token) {
      throw new HeadlessOpenError('PROXY_RESOLVE_FAILED', 'resolve', '发现响应缺少临时视图凭证');
    }
    secrets.push(resolved.view_auth_token);
    if (resolved.require_identity_auth && !capability.identityToken) {
      throw new HeadlessOpenError('IDENTITY_REQUIRED', 'resolve', '该分享要求有效身份凭证', { status: 401 });
    }

    const target = pickTarget(resolved.addrs);
    if (!target) {
      throw new HeadlessOpenError('OWNER_OFFLINE', 'connect', 'Owner 当前没有可连接地址', { status: 503 });
    }

    p2p = new P2PClient({ iceServers: options.iceServers ?? [] });
    const activeP2P = p2p;
    await runStage('connect', async () => {
      await activeP2P.init(extractRelay(target));
      const connected = await activeP2P.connect(target, connectTimeoutMs);
      if (!connected) {
        throw new HeadlessOpenError('OWNER_OFFLINE', 'connect', 'Owner 节点不可达', { status: 503 });
      }
    });

    const authResult = await runStage('auth', () =>
      activeP2P.performAuth(target, resolved.view_auth_token)
    );

    const shareKey = await runStage('oprf', async () => {
      const oprf = new OPRFClient();
      await oprf.initialize();
      return oprf.generateShareKey(capability.shareSeed, capability.shareToken, capability.proxyBaseUrl, {
        authToken: resolved.view_auth_token,
        intent: 'PLAY',
        ...(!capability.identityToken && capability.anonId ? { anonId: capability.anonId } : {})
      });
    });
    secrets.push(shareKey);

    const { metadata, item } = await runStage('metadata', async () => {
      const metadataBytes = await activeP2P.downloadFile(target, capability.metadataCID);
      const parsed = parseMetadata(metadataBytes);
      return { metadata: parsed, item: parsed.contentList[0]! };
    });

    const encryptedContent = await runStage('download', () =>
      activeP2P.downloadFile(target, item.contentCID)
    );
    const ciphertextSHA256 = sha256(encryptedContent);

    dek = await runStage('dek', async () => {
      await core.initialize();
      return new HomoEncDEK(core).decryptDEK(item.encryptedDEK, shareKey);
    });

    plaintext = await runStage('decrypt', () => decryptContent(core!, encryptedContent, dek!));

    const plaintextSHA256 = await runStage('verify', async () => {
      const actual = sha256(plaintext!);
      if (expectedSHA256 && actual !== expectedSHA256) {
        plaintext!.fill(0);
        throw new HeadlessOpenError('INTEGRITY_MISMATCH', 'verify', '解密字节 SHA-256 与 fixture 期望值不一致');
      }
      return actual;
    });

    result = {
      bytes: plaintext,
      metadata: publicMetadata(metadata, resolved, authResult.allowDownload),
      evidence: {
        metadataCID: capability.metadataCID,
        contentCID: item.contentCID,
        ciphertextBytes: encryptedContent.length,
        ciphertextSHA256,
        plaintextBytes: plaintext.length,
        plaintextSHA256,
        transport: target.includes('/p2p-circuit')
          ? 'circuit'
          : target.includes('/ws')
            ? 'websocket'
            : 'other',
        ownerFingerprint: createHash('sha256').update(resolved.owner_node_id).digest('hex').slice(0, 16),
        stages: completedStages
      }
    };
  } catch (error) {
    failure = mapHeadlessError(error, currentStage, secrets, completedStages);
  }

  const cleanupStartedAt = Date.now();
  try {
    if (dek && core) core.secureZero(dek);
    if (p2p) await p2p.close();
    if (!failure) {
      completedStages.push({ name: 'cleanup', status: 'passed', durationMs: Date.now() - cleanupStartedAt });
    }
  } catch (error) {
    if (failure) {
      failure.cleanupCause = new Error(sanitizeErrorMessage(
        error instanceof Error ? error.message : String(error),
        secrets
      ));
    } else {
      failure = mapHeadlessError(error, 'cleanup', secrets, completedStages);
    }
  }

  if (failure) {
    if (plaintext) plaintext.fill(0);
    throw failure;
  }
  return result!;
}

function validateOptions(options: HeadlessOpenOptions): string | undefined {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new HeadlessOpenError('INVALID_OPTIONS', 'validate', 'Headless Open options 必须是对象');
  }
  if (options.connectTimeoutMs !== undefined
    && (!Number.isInteger(options.connectTimeoutMs)
      || options.connectTimeoutMs < 1
      || options.connectTimeoutMs > 120000)) {
    throw new HeadlessOpenError('INVALID_OPTIONS', 'validate', 'connectTimeoutMs 必须是 1～120000 的整数');
  }
  if (options.expectedPlaintextSHA256 === undefined) return undefined;
  if (!/^[0-9a-f]{64}$/i.test(options.expectedPlaintextSHA256)) {
    throw new HeadlessOpenError('INVALID_OPTIONS', 'validate', 'expectedPlaintextSHA256 必须是 64 位十六进制 SHA-256');
  }
  return options.expectedPlaintextSHA256.toLowerCase();
}

function pickTarget(addrs: string[] | undefined): string | null {
  if (!Array.isArray(addrs)) return null;
  const valid = addrs.filter((addr): addr is string => typeof addr === 'string' && addr.length > 0);
  return valid.find((addr) => addr.includes('/p2p-circuit'))
    ?? valid.find((addr) => addr.includes('/ws'))
    ?? valid[0]
    ?? null;
}

function extractRelay(target: string): string | undefined {
  const index = target.indexOf('/p2p-circuit');
  return index > 0 ? target.slice(0, index) : undefined;
}

function parseMetadata(bytes: Uint8Array): ParsedMetadata {
  let metadata: any;
  try {
    metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    throw new HeadlessOpenError('METADATA_INVALID', 'metadata', 'metadata 不是有效 UTF-8 JSON', { cause: error });
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new HeadlessOpenError('METADATA_INVALID', 'metadata', 'metadata 顶层结构无效');
  }
  if ((metadata.version !== undefined && metadata.version !== 2) || metadata.pqKemCt || metadata.kemSuite) {
    throw new HeadlessOpenError('UNSUPPORTED_METADATA', 'metadata', 'Headless Open 当前仅支持 V2 metadata');
  }
  if (!metadata.shareInfo || typeof metadata.shareInfo.shareId !== 'string' || !metadata.shareInfo.shareId) {
    throw new HeadlessOpenError('METADATA_INVALID', 'metadata', 'metadata 缺少 shareInfo.shareId');
  }
  if (!Array.isArray(metadata.contentList) || metadata.contentList.length !== 1) {
    throw new HeadlessOpenError('UNSUPPORTED_METADATA', 'metadata', 'Headless Open 第一版仅支持单文件 fixture');
  }
  const item = metadata.contentList[0];
  if (!item || typeof item.contentCID !== 'string' || !item.contentCID || /\s/.test(item.contentCID)) {
    throw new HeadlessOpenError('METADATA_INVALID', 'metadata', 'metadata 缺少有效 contentCID');
  }
  if (!item.encryptedDEK || typeof item.encryptedDEK !== 'object') {
    throw new HeadlessOpenError('METADATA_INVALID', 'metadata', 'metadata 缺少 encryptedDEK');
  }
  for (const field of ['nonce', 'ciphertext', 'hmac'] as const) {
    try {
      item.encryptedDEK[field] = toBytes(item.encryptedDEK[field]);
    } catch (error) {
      throw new HeadlessOpenError('METADATA_INVALID', 'metadata', `encryptedDEK.${field} 字节编码无效`, { cause: error });
    }
  }
  if (item.fileInfo?.size !== undefined
    && (typeof item.fileInfo.size !== 'number' || !Number.isFinite(item.fileInfo.size) || item.fileInfo.size < 0)) {
    throw new HeadlessOpenError('METADATA_INVALID', 'metadata', 'fileInfo.size 无效');
  }
  return metadata as ParsedMetadata;
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length > 0 && keys.every((key) => /^\d+$/.test(key))) {
      keys.sort((a, b) => Number(a) - Number(b));
      return Uint8Array.from(keys.map((key) => Number(record[key])));
    }
  }
  throw new Error('期望 Uint8Array、字节数组或数字键对象');
}

function publicMetadata(
  metadata: ParsedMetadata,
  resolved: ResolveShareResponse,
  liveAllowDownload: boolean | undefined
): HeadlessOpenMetadata {
  const fileInfo = metadata.contentList[0]!.fileInfo;
  return {
    shareId: metadata.shareInfo.shareId,
    filename: fileInfo?.filename,
    mimeType: fileInfo?.mimeType || fileInfo?.type,
    size: fileInfo?.size,
    allowDownload: liveAllowDownload ?? metadata.shareInfo.allowDownload === true,
    maxOpens: resolved.max_downloads,
    expiresAt: resolved.expires_at,
    requireIdentityAuth: resolved.require_identity_auth === true
  };
}

async function decryptContent(
  core: HomoEncCore,
  encryptedContent: Uint8Array,
  dek: Uint8Array
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let offset = 0;
  let total = 0;
  let expectedIndex = 0n;
  try {
    if (encryptedContent.length === 0) throw new Error('密文为空');
    while (offset < encryptedContent.length) {
      const { chunk, parsedSize } = deserializeEncryptedChunk(encryptedContent.slice(offset));
      if (parsedSize <= 0 || offset + parsedSize > encryptedContent.length) {
        throw new Error('加密封装块长度无效');
      }
      if (chunk.chunkIndex !== expectedIndex || chunk.originalOffset !== BigInt(total)) {
        throw new Error('加密封装块顺序或偏移无效');
      }
      const part = await core.decrypt(chunk.ciphertext, dek, chunk.nonce);
      parts.push(part);
      total += part.length;
      offset += parsedSize;
      expectedIndex += 1n;
      if (total > Number.MAX_SAFE_INTEGER - CONSTANTS.CHUNK_SIZE) {
        throw new Error('解密结果超出本入口支持的字节范围');
      }
    }
    const output = new Uint8Array(total);
    let outputOffset = 0;
    for (const part of parts) {
      output.set(part, outputOffset);
      outputOffset += part.length;
    }
    return output;
  } catch (error) {
    for (const part of parts) part.fill(0);
    throw error;
  } finally {
    for (const part of parts) part.fill(0);
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function collectInitialSecrets(input: HeadlessOpenCapability): string[] {
  if (!input || typeof input !== 'object') return [];
  return [input.shareToken, input.shareSeed, input.identityToken]
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
}

function mapHeadlessError(
  error: unknown,
  stage: HeadlessOpenStage,
  secrets: readonly string[],
  completedStages: readonly HeadlessStageEvidence[]
): HeadlessOpenError {
  if (error instanceof HeadlessOpenError) {
    return new HeadlessOpenError(error.code, error.stage, error.message, {
      status: error.status,
      cause: error.cause ?? error,
      secrets,
      completedStages
    });
  }
  const status = typeof (error as any)?.status === 'number' ? (error as any).status : undefined;
  const message = error instanceof Error ? error.message : String(error);
  let code: HeadlessOpenErrorCode;
  let publicMessage = message;
  if (stage === 'resolve') {
    if (status === 404) {
      code = 'SHARE_NOT_FOUND';
      publicMessage = '分享不存在或已失效';
    } else if (status === 410) {
      code = 'SHARE_EXPIRED_OR_EXHAUSTED';
      publicMessage = '分享已过期或打开次数已耗尽';
    } else if (status === 401) {
      code = 'IDENTITY_REQUIRED';
      publicMessage = '该分享要求有效身份凭证';
    } else if (status === 503) {
      code = 'OWNER_OFFLINE';
      publicMessage = 'Owner 节点当前离线';
    } else {
      code = 'PROXY_RESOLVE_FAILED';
    }
  } else {
    const codes: Partial<Record<HeadlessOpenStage, HeadlessOpenErrorCode>> = {
      validate: 'INVALID_CAPABILITY',
      connect: 'P2P_CONNECT_FAILED',
      auth: 'P2P_AUTH_FAILED',
      oprf: 'OPRF_FAILED',
      metadata: 'METADATA_DOWNLOAD_FAILED',
      download: 'CONTENT_DOWNLOAD_FAILED',
      dek: 'DEK_DECRYPTION_FAILED',
      decrypt: 'CONTENT_DECRYPTION_FAILED',
      verify: 'INTEGRITY_MISMATCH',
      cleanup: 'CLEANUP_FAILED'
    };
    code = codes[stage] ?? 'PROXY_RESOLVE_FAILED';
  }
  return new HeadlessOpenError(code, stage, publicMessage, {
    status,
    cause: error,
    secrets,
    completedStages
  });
}
