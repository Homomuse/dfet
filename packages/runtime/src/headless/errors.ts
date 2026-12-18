export const HEADLESS_OPEN_STAGES = [
  'validate',
  'resolve',
  'connect',
  'auth',
  'oprf',
  'metadata',
  'download',
  'dek',
  'decrypt',
  'verify',
  'cleanup'
] as const;

export type HeadlessOpenStage = typeof HEADLESS_OPEN_STAGES[number];

export type HeadlessOpenErrorCode =
  | 'INVALID_CAPABILITY'
  | 'FORBIDDEN_CAPABILITY_FIELD'
  | 'INVALID_OPTIONS'
  | 'SHARE_NOT_FOUND'
  | 'SHARE_EXPIRED_OR_EXHAUSTED'
  | 'IDENTITY_REQUIRED'
  | 'OWNER_OFFLINE'
  | 'PROXY_RESOLVE_FAILED'
  | 'P2P_CONNECT_FAILED'
  | 'P2P_AUTH_FAILED'
  | 'OPRF_FAILED'
  | 'METADATA_DOWNLOAD_FAILED'
  | 'METADATA_INVALID'
  | 'UNSUPPORTED_METADATA'
  | 'CONTENT_DOWNLOAD_FAILED'
  | 'DEK_DECRYPTION_FAILED'
  | 'CONTENT_DECRYPTION_FAILED'
  | 'INTEGRITY_MISMATCH'
  | 'CLEANUP_FAILED';

export interface HeadlessStageEvidence {
  name: HeadlessOpenStage;
  status: 'passed';
  durationMs: number;
}

export interface HeadlessOpenErrorOptions {
  status?: number;
  cause?: unknown;
  secrets?: readonly string[];
  completedStages?: readonly HeadlessStageEvidence[];
}

export class HeadlessOpenError extends Error {
  readonly code: HeadlessOpenErrorCode;
  readonly stage: HeadlessOpenStage;
  readonly status?: number;
  readonly cause?: Error;
  readonly completedStages: readonly HeadlessStageEvidence[];
  cleanupCause?: Error;

  constructor(
    code: HeadlessOpenErrorCode,
    stage: HeadlessOpenStage,
    message: string,
    options: HeadlessOpenErrorOptions = {}
  ) {
    super(sanitizeErrorMessage(message, options.secrets ?? []));
    this.name = 'HeadlessOpenError';
    this.code = code;
    this.stage = stage;
    this.status = options.status;
    this.cause = toSanitizedCause(options.cause, options.secrets ?? []);
    this.completedStages = [...(options.completedStages ?? [])];
  }
}

export function sanitizeErrorMessage(message: string, secrets: readonly string[]): string {
  let sanitized = message;
  const orderedSecrets = [...new Set(secrets.filter((value) => value.length >= 4))]
    .sort((a, b) => b.length - a.length);
  for (const secret of orderedSecrets) {
    sanitized = sanitized.split(secret).join('[redacted]');
  }
  return sanitized
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted-jwt]')
    .replace(/\/\/[^\s/@]+:[^\s/@]+@/g, '//[redacted-credentials]@')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 500);
}

function toSanitizedCause(cause: unknown, secrets: readonly string[]): Error | undefined {
  if (cause === undefined) return undefined;
  const message = cause instanceof Error ? cause.message : String(cause);
  const sanitized = new Error(sanitizeErrorMessage(message, secrets));
  sanitized.name = 'SanitizedCause';
  return sanitized;
}
