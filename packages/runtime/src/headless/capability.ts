import { createHash } from 'node:crypto';
import { HeadlessOpenError } from './errors';

export interface HeadlessOpenCapability {
  shareToken: string;
  shareSeed: string;
  metadataCID: string;
  proxyBaseUrl: string;
  identityToken?: string;
  anonId?: string;
}

export interface RedactedCapability {
  shareToken: { present: boolean; length: number; sha256Prefix?: string };
  shareSeed: { present: boolean; length: number; sha256Prefix?: string };
  identityToken: { present: boolean; length: number };
  anonId: { present: boolean; length: number };
  metadataCID: string;
  proxyBaseUrl: string;
}

const FORBIDDEN_FIELDS = [
  'url',
  'input',
  'viewAuthToken',
  'view_auth_token',
  'ownerNodeId',
  'owner_node_id',
  'addrs'
] as const;

export function validateCapability(input: HeadlessOpenCapability): HeadlessOpenCapability {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('Capability 必须是结构化对象');
  }
  const candidate = input as unknown as Record<string, unknown>;
  for (const field of FORBIDDEN_FIELDS) {
    if (field in candidate) {
      throw new HeadlessOpenError(
        'FORBIDDEN_CAPABILITY_FIELD',
        'validate',
        `Capability 不允许包含字段: ${field}`
      );
    }
  }

  const shareToken = requiredString(candidate.shareToken, 'shareToken');
  const shareSeed = requiredString(candidate.shareSeed, 'shareSeed');
  const metadataCID = requiredString(candidate.metadataCID, 'metadataCID');
  const proxyBaseUrl = requiredString(candidate.proxyBaseUrl, 'proxyBaseUrl');
  if (!/^[A-Za-z0-9._~-]+$/.test(shareToken)) {
    throw invalid('shareToken 含不支持的字符');
  }
  if (/[\u0000-\u001f\u007f]/.test(shareSeed)) {
    throw invalid('shareSeed 含控制字符');
  }
  if (/\s/.test(metadataCID)) {
    throw invalid('metadataCID 不能包含空白字符');
  }

  let parsedProxy: URL;
  try {
    parsedProxy = new URL(proxyBaseUrl);
  } catch {
    throw invalid('proxyBaseUrl 不是有效 URL');
  }
  if (parsedProxy.protocol !== 'http:' && parsedProxy.protocol !== 'https:') {
    throw invalid('proxyBaseUrl 仅支持 HTTP/HTTPS');
  }
  if (parsedProxy.username || parsedProxy.password || parsedProxy.search || parsedProxy.hash) {
    throw invalid('proxyBaseUrl 不得包含凭证、查询串或 fragment');
  }

  return {
    shareToken,
    shareSeed,
    metadataCID,
    proxyBaseUrl: proxyBaseUrl.replace(/\/+$/, ''),
    identityToken: optionalString(candidate.identityToken, 'identityToken'),
    anonId: optionalString(candidate.anonId, 'anonId')
  };
}

export function redactCapability(capability: HeadlessOpenCapability): RedactedCapability {
  return {
    shareToken: secretSummary(capability.shareToken, true),
    shareSeed: secretSummary(capability.shareSeed, true),
    identityToken: secretSummary(capability.identityToken, false),
    anonId: secretSummary(capability.anonId, false),
    metadataCID: capability.metadataCID,
    proxyBaseUrl: capability.proxyBaseUrl
  };
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalid(`${name} 必须是非空字符串`);
  }
  return value;
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalid(`${name} 存在时必须是非空字符串`);
  }
  return value;
}

function invalid(message: string): HeadlessOpenError {
  return new HeadlessOpenError('INVALID_CAPABILITY', 'validate', message);
}

function secretSummary(value: string | undefined, fingerprint: boolean) {
  return {
    present: typeof value === 'string' && value.length > 0,
    length: value?.length ?? 0,
    ...(fingerprint && value ? { sha256Prefix: createHash('sha256').update(value).digest('hex').slice(0, 12) } : {})
  };
}
