import {
  HomoEncError,
  HomoEncErrorCode,
  ErrorLevel,
  CONSTANTS_V3
} from './types-xchacha20_v3';
import type { EncryptedChunk } from './types-xchacha20_v3';

export function serializeEncryptedChunk(chunk: EncryptedChunk): Uint8Array {
  const metadataSize = CONSTANTS_V3.CHUNK_METADATA_SIZE;
  const totalLength = metadataSize + chunk.nonce.length + chunk.ciphertext.length;
  const buffer = new ArrayBuffer(totalLength);
  const view = new DataView(buffer);
  const result = new Uint8Array(buffer);

  view.setBigUint64(0, chunk.chunkIndex, true);
  view.setBigUint64(8, chunk.originalOffset, true);
  view.setUint32(16, chunk.ciphertext.length, true);

  result.set(chunk.nonce, metadataSize);
  result.set(chunk.ciphertext, metadataSize + chunk.nonce.length);
  return result;
}

export function deserializeEncryptedChunk(data: Uint8Array): { chunk: EncryptedChunk; parsedSize: number } {
  const metadataSize = CONSTANTS_V3.CHUNK_METADATA_SIZE;

  if (data.length < metadataSize) {
    throw new HomoEncError(
      HomoEncErrorCode.INVALID_FILE_FORMAT,
      ErrorLevel.CRITICAL,
      `反序列化加密块数据长度不足: 需要 ${metadataSize} 字节元数据, 实际 ${data.length} 字节`
    );
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const chunkIndex = view.getBigUint64(0, true);
  const originalOffset = view.getBigUint64(8, true);
  const ciphertextLength = view.getUint32(16, true);
  const expectedTotalSize = metadataSize + CONSTANTS_V3.NONCE_SIZE + ciphertextLength;

  if (data.length < expectedTotalSize) {
    throw new HomoEncError(
      HomoEncErrorCode.INVALID_FILE_FORMAT,
      ErrorLevel.CRITICAL,
      `反序列化加密块数据长度不足: 需要 ${expectedTotalSize} 字节, 实际 ${data.length} 字节`
    );
  }

  return {
    chunk: {
      chunkIndex,
      originalOffset,
      nonce: data.slice(metadataSize, metadataSize + CONSTANTS_V3.NONCE_SIZE),
      ciphertext: data.slice(metadataSize + CONSTANTS_V3.NONCE_SIZE, expectedTotalSize)
    },
    parsedSize: expectedTotalSize
  };
}
