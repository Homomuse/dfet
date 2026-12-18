// dFET Core public L0 default entry.

export * from './types-xchacha20_v3';

export { HomoEncCore } from './core-xchacha20_v3';
export { HomoEncDEK } from './dek-xchacha20_v2';
export { serializeEncryptedChunk, deserializeEncryptedChunk } from './encrypted-chunk-codec';
export { HomoEncHeader } from './header-xchacha20_v3';

export { WorkerManager, WORKER_ASSET } from './worker-manager-xchacha20_v3';
export { BufferPool } from './buffer-pool-xchacha20_v2';
export { BlobURLRegistry } from './blob-registry-xchacha20_v2';
export { HmacStreamService } from './hmac-stream-service-xchacha20_v3';
export { FileStream } from './file-stream-xchacha20_v2';
export { fetchVerifiedAsset } from './asset-integrity.js';
export type { VerifiedAsset } from './asset-integrity.js';
export { LIBSODIUM_ASSET } from './libsodium-loader.js';

export { hashToGroup, blind, unblind, finalizeKey, generateHomoKey } from './homokey';

export default {
  version: '1.0.0',
  name: '@dfet/core',
  description: 'dFET Core - OPRF-gated encryption core'
};
