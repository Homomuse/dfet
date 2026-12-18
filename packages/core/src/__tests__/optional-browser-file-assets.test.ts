import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { BROWSER_FILE_ASSETS, WebStreamWriter } from '../stream-writer';
import { fetchVerifiedAsset } from '../asset-integrity.js';

const mockCreateWriteStream = jest.fn(() => ({
  getWriter: () => ({
    write: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
    abort: jest.fn(async () => {})
  })
}));

jest.mock('streamsaver', () => ({
  __esModule: true,
  default: {
    mitm: null,
    createWriteStream: mockCreateWriteStream
  }
}));

function exactArrayBuffer(buffer: Buffer): ArrayBuffer {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

function mockAsset(tamper = false, missing = false) {
  (global as any).fetch = jest.fn(async (url: string) => {
    if (missing && url.endsWith('/mitm.html')) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    const name = url.endsWith('/sw.js') ? 'sw.js' : 'mitm.html';
    const bytes = readFileSync(join(__dirname, '..', '..', 'assets', 'optional', 'streamsaver', name));
    if (tamper && name === 'sw.js') bytes[bytes.length - 1] ^= 1;
    return { ok: true, status: 200, arrayBuffer: async () => exactArrayBuffer(bytes) };
  });
}

describe('OPTIONAL browser-file assets', () => {
  const originalFetch = (global as any).fetch;

  beforeEach(() => {
    mockCreateWriteStream.mockClear();
    mockCreateWriteStream.mockImplementation(() => ({
      getWriter: () => ({
        write: jest.fn(async () => {}),
        close: jest.fn(async () => {}),
        abort: jest.fn(async () => {})
      })
    }));
  });

  afterEach(() => {
    (global as any).fetch = originalFetch;
    jest.clearAllMocks();
  });

  it('records every required field and matches fixed npm bytes and notices', () => {
    const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'assets', 'asset-manifest.json'), 'utf8'));
    const required = ['name', 'purpose', 'runtime', 'sourceProject', 'package', 'version', 'upstreamUrl', 'sha256', 'license', 'notice', 'installation', 'candidatePath', 'deploymentPath', 'loading'];
    for (const name of ['StreamSaver.js', 'mitm.html', 'sw.js']) {
      const asset = manifest.assets.find((item: any) => item.name === name);
      expect(asset).toBeDefined();
      for (const field of required) expect(asset[field]).toBeTruthy();
      const bytes = readFileSync(join(__dirname, '..', '..', 'assets', 'optional', 'streamsaver', name));
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(asset.sha256);
      expect(asset.package).toBe('streamsaver');
      expect(asset.version).toBe('2.0.6');
      expect(asset.license).toBe('MIT');
    }
    expect(manifest.optionalBrowserFile.remoteMode).toBe('not enabled');
    expect(manifest.optionalBrowserFile.failurePolicy).toContain('Fail closed');
    expect(manifest.optionalBrowserFile.loadingBoundary).toContain('Node/Headless');
    const optionalAssets = manifest.assets.filter((asset: any) => ['StreamSaver.js', 'mitm.html', 'sw.js'].includes(asset.name));
    expect(JSON.stringify(optionalAssets)).not.toMatch(/FFmpeg|MP4Box|HEIC|StreamingDecryptionPlayer/);
    const notices = readFileSync(join(__dirname, '..', '..', 'assets', 'THIRD_PARTY_NOTICES.md'), 'utf8');
    expect(notices).toContain('libsodium-wrappers-sumo');
    expect(notices).toContain('streamsaver@2.0.6');
    expect(notices).not.toMatch(/LEGAL-01|WP8|Gate A|Owner-approved/);
    expect(readFileSync(join(__dirname, '..', '..', 'assets', 'licenses', 'streamsaver-LICENSE.txt'), 'utf8')).toContain('MIT License');
    expect(readFileSync(join(__dirname, '..', '..', 'assets', 'licenses', 'libsodium-LICENSE.txt'), 'utf8')).toContain('Permission to use, copy, modify');
  });

  it('verifies both HTML and Service Worker before creating a stream', async () => {
    mockAsset();
    const writer = new WebStreamWriter('synthetic.txt', 4);
    await writer.write(new Uint8Array([1, 2, 3, 4]));
    await writer.close();
    expect(mockCreateWriteStream).toHaveBeenCalledTimes(1);
    expect((global as any).fetch).toHaveBeenCalledWith('http://localhost/mitm.html', expect.any(Object));
    expect((global as any).fetch).toHaveBeenCalledWith('http://localhost/sw.js', expect.any(Object));
    const streamSaver = (await import('streamsaver')).default;
    expect(streamSaver.mitm).toBe(BROWSER_FILE_ASSETS.mitm.url);
  });

  it('fails closed on a missing mitm.html before creating a stream', async () => {
    mockAsset(false, true);
    const writer = new WebStreamWriter('synthetic.txt', 1);
    await expect(writer.write(new Uint8Array([1]))).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringContaining('HTTP 404') })
    });
    expect(mockCreateWriteStream).not.toHaveBeenCalled();
  });

  it('fails closed on tampered sw.js before creating a stream', async () => {
    mockAsset(true);
    const writer = new WebStreamWriter('synthetic.txt', 1);
    await expect(writer.write(new Uint8Array([1]))).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringContaining('SHA-256 不匹配') })
    });
    expect(mockCreateWriteStream).not.toHaveBeenCalled();
  });

  it('fails closed when the asset network is unavailable', async () => {
    (global as any).fetch = jest.fn(async () => { throw new Error('network disabled'); });
    const writer = new WebStreamWriter('synthetic.txt', 1);
    await expect(writer.write(new Uint8Array([1]))).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringContaining('network disabled') })
    });
    expect(mockCreateWriteStream).not.toHaveBeenCalled();
  });

  it('rejects cross-origin assets before fetching', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    await expect(fetchVerifiedAsset({ url: 'https://assets.example.invalid/mitm.html', expectedSha256: BROWSER_FILE_ASSETS.mitm.sha256 })).rejects.toThrow('跨源');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
