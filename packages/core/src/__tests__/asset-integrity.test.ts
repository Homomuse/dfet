import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { loadLibsodium, LIBSODIUM_ASSET } from '../libsodium-loader.js';
import { WorkerManager, WORKER_ASSET } from '../worker-manager-xchacha20_v3';

function exactArrayBuffer(buffer: Buffer): ArrayBuffer {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function mockAsset(path: string, mutate = false): void {
  const bytes = readFileSync(path);
  if (mutate) bytes[bytes.length - 1] ^= 1;
  (global as any).fetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => exactArrayBuffer(bytes),
  }));
}

describe('public runtime asset integrity', () => {
  const originalFetch = (global as any).fetch;
  const originalWorker = (global as any).Worker;

  afterEach(() => {
    (global as any).fetch = originalFetch;
    (global as any).Worker = originalWorker;
    jest.restoreAllMocks();
  });

  it('locks sodium and the self-contained Worker to reviewed bytes', () => {
    const sodium = readFileSync(join(__dirname, '..', '..', 'assets', 'lib', 'sodium.js'));
    const workerBody = readFileSync(join(__dirname, '..', '..', 'assets', 'worker-body.js'));
    const worker = readFileSync(join(__dirname, '..', '..', 'assets', 'worker.js'));
    const expectedWorker = Buffer.concat([sodium, Buffer.from('\n\n'), workerBody]);
    const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'assets', 'asset-manifest.json'), 'utf8'));

    expect(manifest.assets.find((asset: any) => asset.name === 'sodium.js')?.sha256).toBe(LIBSODIUM_ASSET.sha256);
    expect(manifest.assets.find((asset: any) => asset.name === 'worker-body.js')?.sha256).toBe(sha256(workerBody));
    expect(manifest.assets.find((asset: any) => asset.name === 'worker.js')?.sha256).toBe(WORKER_ASSET.sha256);
    expect(manifest.excludedMedia.status).toBe('NOT-APPLICABLE');
    expect(sha256(sodium)).toBe(LIBSODIUM_ASSET.sha256);
    expect(worker.equals(expectedWorker)).toBe(true);
    expect(sha256(worker)).toBe(WORKER_ASSET.sha256);
    expect(workerBody.toString('utf8')).not.toContain('importScripts');
    expect(workerBody.toString('utf8')).not.toMatch(/https?:\/\//);
  });

  it('rejects a missing local sodium asset before script execution', async () => {
    (global as any).fetch = jest.fn(async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }));
    const append = jest.spyOn(document.head, 'appendChild');

    await expect(loadLibsodium()).rejects.toThrow('HTTP 404');
    expect(append).not.toHaveBeenCalled();
  });

  it('rejects tampered sodium bytes before script execution', async () => {
    mockAsset(join(__dirname, '..', '..', 'assets', 'lib', 'sodium.js'), true);
    const append = jest.spyOn(document.head, 'appendChild');

    await expect(loadLibsodium()).rejects.toThrow('SHA-256 不匹配');
    expect(append).not.toHaveBeenCalled();
  });

  it('fails closed when the asset network is unavailable', async () => {
    (global as any).fetch = jest.fn(async () => { throw new Error('network disabled'); });
    const append = jest.spyOn(document.head, 'appendChild');

    await expect(loadLibsodium()).rejects.toThrow('network disabled');
    expect(append).not.toHaveBeenCalled();
  });

  it('rejects remote URLs and legacy scriptUrls without fetching or executing', async () => {
    const append = jest.spyOn(document.head, 'appendChild');
    const fetchSpy = jest.spyOn(global, 'fetch');

    await expect(loadLibsodium({ scriptUrl: 'https://cdn.example.com/sodium.js' })).rejects.toThrow('跨源');
    await expect(loadLibsodium({ scriptUrls: ['/lib/sodium.js'] } as any)).rejects.toThrow('scriptUrls 已停用');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  it('loads only verified sodium and completes a real AEAD round trip', async () => {
    mockAsset(join(__dirname, '..', '..', 'assets', 'lib', 'sodium.js'));
    const sodium = await loadLibsodium({ scriptUrl: '/custom/sodium.js' });
    const plaintext = new Uint8Array([1, 2, 3, 4]);
    const nonce = new Uint8Array(24).fill(7);
    const key = new Uint8Array(32).fill(9);

    const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, null, null, nonce, key);
    const decrypted = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, null, nonce, key);

    expect(decrypted).toEqual(plaintext);
    ciphertext[ciphertext.length - 1] ^= 1;
    expect(() => sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, null, nonce, key)).toThrow();
  });

  it('rejects a tampered Worker before constructing any Worker', async () => {
    mockAsset(join(__dirname, '..', '..', 'assets', 'worker.js'), true);
    (global as any).Worker = jest.fn();
    const manager = new WorkerManager('/worker.js');

    await expect(manager.initialize(1)).rejects.toThrow();
    expect((global as any).Worker).not.toHaveBeenCalled();
    manager.terminate();
  });
});
