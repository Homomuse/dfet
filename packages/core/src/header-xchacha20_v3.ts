import { 
  HomoEncError, 
  HomoEncErrorCode, 
  ErrorLevel,
  HomoEncFileHeader,
  CONSTANTS,
  CONSTANTS_V3
} from './types-xchacha20_v3';
import { ByteOrder, BYTE_ORDER } from './types-xchacha20_v1';
import { HomoEncCore } from './core-xchacha20_v3';

export class HomoEncHeader {
  constructor(private core: HomoEncCore) {}

  /**
   * 获取文件头的大小 (V3)
   * @returns 文件头的字节大小
   */
  public getHeaderSize(): number {
    return CONSTANTS.MAGIC_BYTES.length + // 魔数
           4 + // 格式版本
           8 + // 原始文件大小
           4 + // DEK版本
           CONSTANTS_V3.NONCE_SIZE + // DEK nonce
           (CONSTANTS_V3.DEK_SIZE + CONSTANTS_V3.TAG_SIZE) + // DEK密文
           CONSTANTS_V3.HMAC_SIZE + // DEK HMAC
           CONSTANTS_V3.HMAC_SIZE; // 文件HMAC
  }

  /**
   * 序列化文件头 (V3)
   * Important: This serialization assumes the caller provides a header object
   * suitable for V3, potentially with a placeholder (e.g., zeroed) fileHmac
   * if called during encryption before the final HMAC is known.
   * NO VALIDATION IS PERFORMED HERE.
   * @param header 要序列化的文件头 (V3 format expected)
   * @returns 序列化后的文件头
   */
  public async serializeHeader(header: HomoEncFileHeader): Promise<Uint8Array> {
    // REMOVED: Header validation should happen during deserialization, not serialization.
    // await this.validateHeader(header);

    // --- Basic sanity checks on provided header object structure --- 
    if (!header || !header.magic || !header.dekHeader || !header.dekHeader.nonce || !header.dekHeader.ciphertext || !header.dekHeader.hmac) {
        throw new HomoEncError(HomoEncErrorCode.INVALID_INPUT, ErrorLevel.CRITICAL, "Provided header object is missing required fields for serialization.");
    }
    if (typeof header.formatVersion !== 'number' || typeof header.originalSize !== 'bigint' || typeof header.encryptedContentLength !== 'bigint') {
        throw new HomoEncError(HomoEncErrorCode.INVALID_INPUT, ErrorLevel.CRITICAL, "Provided header object has incorrect types for version/size fields.");
    }

    // --- Calculate total length based on V3 structure --- 
    const expectedDekCiphertextLen = CONSTANTS_V3.DEK_SIZE + CONSTANTS_V3.TAG_SIZE;
    if (header.dekHeader.ciphertext.length !== expectedDekCiphertextLen) {
        console.warn(`[WARN] Provided DEK ciphertext length (${header.dekHeader.ciphertext.length}) differs from expected (${expectedDekCiphertextLen}). Using provided length.`);
    }
    // Assume fileHmac might be a placeholder (e.g., Uint8Array of zeros) or null/undefined during encryption
    const fileHmacLength = header.fileHmac?.length ?? CONSTANTS_V3.HMAC_SIZE; // Use constant size if not provided
    if (header.fileHmac && header.fileHmac.length !== CONSTANTS_V3.HMAC_SIZE) {
        console.warn(`[WARN] Provided file HMAC length (${header.fileHmac.length}) differs from constant (${CONSTANTS_V3.HMAC_SIZE}). Using provided length.`);
    }

    const totalLength = header.magic.length + 
                       4 + // formatVersion
                       8 + // originalSize
                       8 + // encryptedContentLength (V3 feature)
                       4 + // dekVersion
                       header.dekHeader.nonce.length + 
                       header.dekHeader.ciphertext.length + 
                       header.dekHeader.hmac.length + 
                       fileHmacLength; // Use calculated or constant size
    
    // Ensure calculated total length matches the expected V3 header size constant
    // We might allow variable length if certain parts change, but for V3 it should be fixed.
    if (totalLength !== CONSTANTS_V3.V3_HEADER_SIZE) {
        console.error(`[ERROR] Calculated header size (${totalLength}) does not match V3 constant (${CONSTANTS_V3.V3_HEADER_SIZE}). Check structure/constants.`);
        // Decide whether to throw or proceed with calculated length
        // For now, let's throw to enforce the constant size for V3
        throw new HomoEncError(HomoEncErrorCode.INTERNAL_ERROR, ErrorLevel.CRITICAL, "Calculated V3 header size mismatch.");
    }

    const result = new Uint8Array(totalLength);
    let offset = 0;

    // --- Write fields in V3 order --- 
    result.set(header.magic, offset);
    offset += header.magic.length;

    const formatVersionBytes = ByteOrder.uint32ToLEBytes(header.formatVersion);
    result.set(formatVersionBytes, offset);
    offset += 4;

    const originalSizeBytes = ByteOrder.uint64ToLEBytes(header.originalSize);
    result.set(originalSizeBytes, offset);
    offset += 8;

    const encryptedContentLengthBytes = ByteOrder.uint64ToLEBytes(header.encryptedContentLength);
    result.set(encryptedContentLengthBytes, offset);
    offset += 8;

    const dekVersionBytes = ByteOrder.uint32ToLEBytes(header.dekHeader.version);
    result.set(dekVersionBytes, offset);
    offset += 4;

    result.set(header.dekHeader.nonce, offset);
    offset += header.dekHeader.nonce.length;

    result.set(header.dekHeader.ciphertext, offset);
    offset += header.dekHeader.ciphertext.length;

    result.set(header.dekHeader.hmac, offset);
    offset += header.dekHeader.hmac.length;

    // Write fileHmac - use placeholder if not provided
    const fileHmacToWrite = header.fileHmac ?? new Uint8Array(CONSTANTS_V3.HMAC_SIZE); // Default to zeros if null/undefined
    if (fileHmacToWrite.length !== CONSTANTS_V3.HMAC_SIZE) {
        // Should not happen if logic above is correct, but double-check
        throw new Error("Internal error: fileHmacToWrite length mismatch before writing."); 
    }
    result.set(fileHmacToWrite, offset);
    offset += CONSTANTS_V3.HMAC_SIZE;

    if (offset !== totalLength) {
        console.error("[ERROR] Serialization offset mismatch", { offset, totalLength });
        throw new Error("Internal serialization error: offset does not match total length.");
    }

    return result;
  }

  /**
   * 解析文件头 (V3)
   * @param headerBlob 序列化的文件头
   * @returns 解析后的文件头
   */
  public async deserializeHeader(headerBlob: Uint8Array): Promise<HomoEncFileHeader> {
    const expectedHeaderSize = CONSTANTS_V3.V3_HEADER_SIZE; // Use the constant for V3
    if (headerBlob.length < expectedHeaderSize) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_FILE_FORMAT,
        ErrorLevel.CRITICAL,
        `文件头太短，需要至少 ${expectedHeaderSize} 字节，实际只有 ${headerBlob.length} 字节。`
      );
    }

    let offset = 0;

    // 读取魔数 (Magic Number)
    const magicBytes = headerBlob.slice(offset, offset + CONSTANTS.MAGIC_BYTES.length);
    offset += CONSTANTS.MAGIC_BYTES.length;
    if (!this.core.constantTimeEqual(magicBytes, CONSTANTS.MAGIC_BYTES)) {
      throw new HomoEncError(HomoEncErrorCode.INVALID_FILE_FORMAT, ErrorLevel.CRITICAL, '无效的文件格式：魔数不匹配');
    }

    // 读取格式版本 (Format Version)
    const formatVersionBytes = headerBlob.slice(offset, offset + 4);
    const formatVersion = ByteOrder.LEBytesToUint32(formatVersionBytes);
    offset += 4;
    // Basic version check - more specific checks later in validateHeader
    if (formatVersion !== CONSTANTS_V3.FORMAT_VERSION && formatVersion !== 1) {
         console.warn(`[WARN] Encountered unexpected format version ${formatVersion} during deserialization.`);
         // Allow processing for now, validateHeader will perform stricter checks.
    }

    // 读取原始文件大小 (Original Size)
    const originalSizeBytes = headerBlob.slice(offset, offset + 8);
    const originalSize = ByteOrder.LEBytesToUint64(originalSizeBytes);
    offset += 8;

    // 读取加密内容长度 (Encrypted Content Length) - V3 Only
    const encryptedContentLengthBytes = headerBlob.slice(offset, offset + 8);
    const encryptedContentLength = ByteOrder.LEBytesToUint64(encryptedContentLengthBytes);
    offset += 8;

    // 读取DEK版本 (DEK Version)
    const dekVersionBytes = headerBlob.slice(offset, offset + 4);
    const dekVersion = ByteOrder.LEBytesToUint32(dekVersionBytes);
    offset += 4;
    // Basic check - compare against the already read formatVersion variable
    if (dekVersion !== formatVersion) {
        console.warn(`[WARN] DEK version (${dekVersion}) does not match format version (${formatVersion}).`);
    }

    // 读取DEK nonce (DEK Nonce)
    const dekNonceSize = CONSTANTS_V3.NONCE_SIZE; // Use V3 constant
    const dekNonce = headerBlob.slice(offset, offset + dekNonceSize);
    offset += dekNonceSize;

    // 读取DEK密文 (DEK Ciphertext)
    const dekCiphertextLen = CONSTANTS_V3.DEK_SIZE + CONSTANTS_V3.TAG_SIZE; // Use V3 constants
    const dekCiphertext = headerBlob.slice(offset, offset + dekCiphertextLen);
    offset += dekCiphertextLen;

    // 读取DEK HMAC (DEK HMAC)
    const dekHmacLen = CONSTANTS_V3.HMAC_SIZE; // Use V3 constant
    const dekHmac = headerBlob.slice(offset, offset + dekHmacLen);
    offset += dekHmacLen;

    // 读取文件HMAC (File HMAC)
    const fileHmacLen = CONSTANTS_V3.HMAC_SIZE; // Use V3 constant
    const fileHmac = headerBlob.slice(offset, offset + fileHmacLen);
    offset += fileHmacLen;

    // Final check on offset vs expected size
    if (offset !== expectedHeaderSize) {
        console.warn(`[WARN] Deserialization offset (${offset}) does not match expected header size (${expectedHeaderSize}).`);
        // Allow proceeding but validation might fail later.
    }
    if (offset > headerBlob.length) {
        // This indicates a more serious issue where we tried to read past the end.
        throw new HomoEncError(HomoEncErrorCode.INVALID_FILE_FORMAT, ErrorLevel.CRITICAL, "文件头解析错误：尝试读取超出边界。" );
    }

    // Construct the header object INCLUDING encryptedContentLength
    const header: HomoEncFileHeader = {
      magic: magicBytes,
      formatVersion,
      originalSize,
      encryptedContentLength,
      dekHeader: {
        version: dekVersion,
        nonce: dekNonce,
        ciphertext: dekCiphertext,
        hmac: dekHmac
      },
      fileHmac
    };

    // Perform validation on the fully constructed header object
    await this.validateHeader(header);

    return header;
  }

  /**
   * 验证文件头 (V3)
   * @param header 要验证的文件头
   * @returns 如果验证通过，返回true
   */
  public async validateHeader(header: HomoEncFileHeader): Promise<boolean> {
    try {
      // 验证魔数
      if (!header.magic || !this.core.constantTimeEqual(header.magic, CONSTANTS.MAGIC_BYTES)) {
        throw new HomoEncError(
          HomoEncErrorCode.INVALID_FILE_FORMAT,
          ErrorLevel.CRITICAL,
          '无效的文件格式：魔数不匹配'
        );
      }

      // 验证格式版本 (使用 V3 版本号)
      if (header.formatVersion !== CONSTANTS_V3.FORMAT_VERSION) {
          if (header.formatVersion !== 1) {
        throw new HomoEncError(
          HomoEncErrorCode.INVALID_FILE_VERSION,
          ErrorLevel.CRITICAL,
                `不支持的文件版本：${header.formatVersion}，期望 1 或 ${CONSTANTS_V3.FORMAT_VERSION}`
        );
          }
      }

      // 验证原始文件大小
      if (header.originalSize <= BigInt(0)) {
        throw new HomoEncError(
          HomoEncErrorCode.INVALID_FILE_SIZE,
          ErrorLevel.CRITICAL,
          '无效的文件大小'
        );
      }

      // 验证DEK头
      if (!header.dekHeader) {
        throw new HomoEncError(
          HomoEncErrorCode.INVALID_DEK,
          ErrorLevel.CRITICAL,
          'DEK头不能为空'
        );
      }

      // 验证DEK版本 (使用 CONSTANTS_V3.DEK_VERSION)
      if (header.dekHeader.version !== CONSTANTS_V3.DEK_VERSION) {
        throw new HomoEncError(
          HomoEncErrorCode.INVALID_DEK_FORMAT,
          ErrorLevel.CRITICAL,
          `不支持的DEK版本：${header.dekHeader.version}，期望 ${CONSTANTS_V3.DEK_VERSION}`
        );
      }

      // 验证DEK nonce (使用 V3 常量)
      if (!header.dekHeader.nonce || header.dekHeader.nonce.length !== CONSTANTS_V3.NONCE_SIZE) {
        throw new HomoEncError(
          HomoEncErrorCode.INVALID_DEK_FORMAT,
          ErrorLevel.CRITICAL,
          'DEK nonce无效'
        );
      }

      // 验证DEK密文 (使用 V3 常量)
      if (!header.dekHeader.ciphertext || header.dekHeader.ciphertext.length !== (CONSTANTS_V3.DEK_SIZE + CONSTANTS_V3.TAG_SIZE)) {
        throw new HomoEncError(
          HomoEncErrorCode.INVALID_DEK_FORMAT,
          ErrorLevel.CRITICAL,
          'DEK密文长度无效'
        );
      }

      // 验证DEK HMAC (使用 V3 常量)
      if (!header.dekHeader.hmac || header.dekHeader.hmac.length !== CONSTANTS_V3.HMAC_SIZE) {
        throw new HomoEncError(
          HomoEncErrorCode.INVALID_DEK_FORMAT,
          ErrorLevel.CRITICAL,
          'DEK HMAC无效'
        );
      }

      // 验证文件HMAC (使用 V3 常量)
      if (!header.fileHmac || header.fileHmac.length !== CONSTANTS_V3.HMAC_SIZE) {
        throw new HomoEncError(
          HomoEncErrorCode.INVALID_FILE_HMAC,
          ErrorLevel.CRITICAL,
          '文件HMAC无效'
        );
      }

      return true;
    } catch (error) {
      throw error;
    }
  }
} 