import { HomoEncCore } from '../core-xchacha20_v3';
import { HomoEncDEK } from '../dek-xchacha20_v2';
import { HomoEncHeader } from '../header-xchacha20_v3';
import { HomoEncFile } from '../file-xchacha20_v3';
import { BufferPool } from '../buffer-pool-xchacha20_v2';
import { BlobURLRegistry } from '../blob-registry-xchacha20_v2';
import type { WorkerManager } from '../worker-manager-xchacha20_v3';
import { HmacStreamService } from '../hmac-stream-service-xchacha20_v3';
import { CONSTANTS_V3 } from '../types-xchacha20_v3';
import type { EncryptedChunk, FileChunk, EncryptionProgress } from '../types-xchacha20_v3';
import { createStreamWriter } from '../stream-writer';
import type { StreamWriter } from '../stream-writer';

jest.mock('../stream-writer', () => ({
  createStreamWriter: jest.fn(),
}));

interface OutputRecord {
  filename: string;
  estimatedSize?: number;
  chunks: Uint8Array[];
  closed: boolean;
  aborted: boolean;
}

class MemoryStreamWriter implements StreamWriter {
  constructor(private readonly output: OutputRecord) {}

  async write(chunk: Uint8Array): Promise<void> {
    if (this.output.closed || this.output.aborted) {
      throw new Error('output stream is not writable');
    }
    this.output.chunks.push(chunk.slice());
  }

  async close(): Promise<void> {
    this.output.closed = true;
  }

  async abort(): Promise<void> {
    this.output.aborted = true;
  }
}

class TestFile extends File {
  private readonly content: Uint8Array;

  constructor(content: Uint8Array, name: string, type = 'application/octet-stream') {
    const copy = content.slice();
    super([copy], name, { type });
    this.content = copy;
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    const buffer = new ArrayBuffer(this.content.length);
    new Uint8Array(buffer).set(this.content);
    return buffer;
  }

  slice(start = 0, end = this.content.length): Blob {
    return new Blob([this.content.slice(start, end)], { type: this.type });
  }

  stream(): ReadableStream<Uint8Array> {
    const content = this.content;
    const readChunkSize = 64 * 1024;
    return {
      getReader: () => {
        let position = 0;
        return {
          read: async () => {
            if (position >= content.length) {
              return { done: true, value: undefined };
            }
            const end = Math.min(position + readChunkSize, content.length);
            const value = content.slice(position, end);
            position = end;
            return { done: false, value };
          },
          cancel: async () => undefined,
          releaseLock: () => undefined,
        };
      },
    } as unknown as ReadableStream<Uint8Array>;
  }
}

class RealCryptoWorkerAdapter {
  constructor(private readonly core: HomoEncCore) {}

  async initialize(): Promise<void> {
    await this.core.initialize();
  }

  async encryptChunk(chunk: FileChunk, key: Uint8Array): Promise<EncryptedChunk> {
    return this.core.encryptChunk(chunk, key);
  }

  async decryptChunk(chunk: EncryptedChunk, key: Uint8Array): Promise<FileChunk> {
    const data = await this.core.decrypt(chunk.ciphertext, key, chunk.nonce);
    return {
      chunkIndex: chunk.chunkIndex,
      originalOffset: chunk.originalOffset,
      data,
    };
  }

  terminate(): void {}
}

function outputBytes(output: OutputRecord): Uint8Array {
  const result = new Uint8Array(output.chunks.reduce((size, chunk) => size + chunk.length, 0));
  let offset = 0;
  for (const chunk of output.chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

function patternedBytes(length: number): Uint8Array {
  const result = new Uint8Array(length);
  for (let i = 0; i < result.length; i++) {
    result[i] = (i * 31 + 17) % 256;
  }
  return result;
}

describe('HomoEncFile streaming integration', () => {
  const mockedCreateStreamWriter = createStreamWriter as jest.MockedFunction<typeof createStreamWriter>;
  let outputs: OutputRecord[];
  let homoEncFile: HomoEncFile;

  beforeEach(async () => {
    outputs = [];
    mockedCreateStreamWriter.mockReset();
    mockedCreateStreamWriter.mockImplementation((filename, estimatedSize) => {
      const output: OutputRecord = {
        filename,
        estimatedSize,
        chunks: [],
        closed: false,
        aborted: false,
      };
      outputs.push(output);
      return new MemoryStreamWriter(output);
    });

    const bufferPool = new BufferPool(CONSTANTS_V3.DEFAULT_POOL_SIZE);
    const core = new HomoEncCore(bufferPool);
    await core.initialize();
    const workerManager = new RealCryptoWorkerAdapter(core) as unknown as WorkerManager;
    homoEncFile = new HomoEncFile(
      core,
      new HomoEncDEK(core),
      new HomoEncHeader(core),
      bufferPool,
      workerManager,
      new BlobURLRegistry(),
      new HmacStreamService(core.getSodiumInstance()),
    );
  });

  afterEach(() => {
    homoEncFile.dispose();
  });

  async function encrypt(file: File, homoKey: string, onProgress?: (progress: EncryptionProgress) => void): Promise<File> {
    await homoEncFile.encryptFile(file, homoKey, onProgress);
    const output = outputs[outputs.length - 1];
    expect(output.closed).toBe(true);
    expect(output.aborted).toBe(false);
    return new TestFile(outputBytes(output), output.filename);
  }

  async function decrypt(file: File, homoKey: string, onProgress?: (progress: EncryptionProgress) => void): Promise<Uint8Array> {
    await homoEncFile.decryptFile(file, homoKey, onProgress);
    const output = outputs[outputs.length - 1];
    expect(output.filename).toBe(file.name.replace(/\.homoenc1763$/, ''));
    expect(output.closed).toBe(true);
    expect(output.aborted).toBe(false);
    return outputBytes(output);
  }

  test('encrypts and decrypts a file with real cryptography and byte equality', async () => {
    const plaintext = patternedBytes(CONSTANTS_V3.STREAM_CHUNK_SIZE + 257);
    const file = new TestFile(plaintext, 'test.txt', 'text/plain');
    const encryptionProgress: EncryptionProgress[] = [];
    const decryptionProgress: EncryptionProgress[] = [];

    const encrypted = await encrypt(file, 'test-homo-key-123456', progress => encryptionProgress.push(progress));
    expect(encrypted.name).toBe('test.txt.homoenc1763');
    expect(encrypted.size).toBeGreaterThan(plaintext.length);
    expect(encryptionProgress.at(-1)?.percentage).toBe(100);

    const decrypted = await decrypt(encrypted, 'test-homo-key-123456', progress => decryptionProgress.push(progress));
    expect(decrypted).toEqual(plaintext);
    expect(decryptionProgress.at(-1)?.percentage).toBe(100);
  });

  test('handles a 10 MB file across multiple stream chunks', async () => {
    const plaintext = patternedBytes(10 * CONSTANTS_V3.STREAM_CHUNK_SIZE);
    const file = new TestFile(plaintext, 'large-test.txt');

    const encrypted = await encrypt(file, 'test-homo-key-123456');
    const decrypted = await decrypt(encrypted, 'test-homo-key-123456');

    expect(decrypted).toEqual(plaintext);
  }, 30000);

  test('rejects a wrong key, empty file, and empty key without a successful output', async () => {
    const file = new TestFile(patternedBytes(1024), 'test.txt');
    const encrypted = await encrypt(file, 'test-homo-key-123456');
    const outputCount = outputs.length;

    await expect(homoEncFile.decryptFile(encrypted, 'wrong-key-123456')).rejects.toThrow();
    await expect(homoEncFile.encryptFile(new TestFile(new Uint8Array(0), 'empty.txt'), 'test-homo-key-123456')).rejects.toThrow();
    await expect(homoEncFile.encryptFile(file, '')).rejects.toThrow();

    expect(outputs.slice(outputCount).every(output => !output.closed)).toBe(true);
  });

  test('rejects ciphertext tampering without closing a plaintext output', async () => {
    const file = new TestFile(patternedBytes(2048), 'tamper.txt');
    const encrypted = await encrypt(file, 'test-homo-key-123456');
    const encryptedBytes = new Uint8Array(await encrypted.arrayBuffer());
    encryptedBytes[CONSTANTS_V3.V3_HEADER_SIZE + CONSTANTS_V3.CHUNK_METADATA_SIZE] ^= 1;
    const tampered = new TestFile(encryptedBytes, encrypted.name);
    const outputCount = outputs.length;

    await expect(homoEncFile.decryptFile(tampered, 'test-homo-key-123456')).rejects.toThrow();

    expect(outputs.slice(outputCount).every(output => !output.closed)).toBe(true);
  });
});
