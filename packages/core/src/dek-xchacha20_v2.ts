import { 
  HomoEncError, 
  HomoEncErrorCode, 
  ErrorLevel,
  EncryptedDEK,
  CONSTANTS
} from './types-xchacha20_v3';
import { HomoEncCore } from './core-xchacha20_v3';

export class HomoEncDEK {
  constructor(private core: HomoEncCore) {}

  /**
   * 生成新的数据加密密钥(DEK)
   * @returns 生成的DEK
   */
  public async generateDEK(): Promise<Uint8Array> {
    try {
      // 确保生成256位(32字节)的密钥
      const dek = await this.core.generateRandomBytes(CONSTANTS.DEK_SIZE);
      
      return dek;
    } catch (error) {
      throw new HomoEncError(
        HomoEncErrorCode.DEK_GENERATION_FAILED,
        ErrorLevel.CRITICAL,
        'DEK生成失败',
        error instanceof Error ? error : undefined
      );
    }
  }

  /**
   * 使用HomoKey加密DEK
   * @param dek 要加密的DEK
   * @param homoKey 用于加密的同态密钥
   * @returns 加密后的DEK
   */
  public async encryptDEK(dek: Uint8Array, homoKey: string): Promise<EncryptedDEK> {
    try {
      // 验证输入
      this.validateInput(dek, homoKey);

      // 将homoKey标准化为32字节密钥
      const normalizedKey = await this.normalizeKey(homoKey);
      
      // 生成随机nonce
      const nonce = await this.core.generateRandomBytes(CONSTANTS.NONCE_SIZE);
      
      // 使用标准化的密钥加密DEK
      const ciphertext = await this.core.encrypt(dek, normalizedKey, nonce);
      
      // 计算HMAC
      const hmac = await this.core.calculateHMAC(ciphertext, normalizedKey);
      
      return {
        version: CONSTANTS.VERSION,
        nonce,
        ciphertext,
        hmac
      };
    } catch (error) {
      throw new HomoEncError(
        HomoEncErrorCode.DEK_ENCRYPTION_FAILED,
        ErrorLevel.CRITICAL,
        'DEK加密失败',
        error instanceof Error ? error : undefined
      );
    }
  }

  /**
   * 使用HomoKey解密DEK
   * @param encryptedDEK 要解密的加密DEK
   * @param homoKey 用于解密的同态密钥
   * @returns 解密后的DEK
   */
  public async decryptDEK(encryptedDEK: EncryptedDEK, homoKey: string): Promise<Uint8Array> {
    try {
      // 验证输入
      if (!homoKey || typeof homoKey !== 'string' || homoKey.length === 0) {
        throw new HomoEncError(
          HomoEncErrorCode.INVALID_HOMO_KEY,
          ErrorLevel.CRITICAL,
          '无效的同态密钥'
        );
      }
      
      // 验证加密DEK
      this.validateEncryptedDEK(encryptedDEK);
      
      // 将homoKey标准化为32字节密钥
      const normalizedKey = await this.normalizeKey(homoKey);
      
      // 验证HMAC
      const calculatedHmac = await this.core.calculateHMAC(encryptedDEK.ciphertext, normalizedKey);
      if (!this.core.constantTimeEqual(calculatedHmac, encryptedDEK.hmac)) {
        throw new HomoEncError(
          HomoEncErrorCode.DEK_HMAC_VERIFICATION_FAILED,
          ErrorLevel.CRITICAL,
          'DEK HMAC验证失败'
        );
      }
      
      // 解密DEK
      const dek = await this.core.decrypt(encryptedDEK.ciphertext, normalizedKey, encryptedDEK.nonce);
      
      return dek;
    } catch (error) {
      throw new HomoEncError(
        HomoEncErrorCode.DEK_DECRYPTION_FAILED,
        ErrorLevel.CRITICAL,
        'DEK解密失败',
        error instanceof Error ? error : undefined
      );
    }
  }

  /**
   * 将同态密钥标准化为32字节密钥
   * @param homoKey 同态密钥
   * @returns 标准化的密钥
   * @private
   */
  private async normalizeKey(homoKey: string): Promise<Uint8Array> {
    // 将字符串转换为Uint8Array
    let keyBytes: Uint8Array;
    
    // 检查环境中是否有TextEncoder
    if (typeof TextEncoder !== 'undefined') {
      const encoder = new TextEncoder();
      keyBytes = encoder.encode(homoKey);
    } else {
      // 替代实现，将字符串转换为UTF-8 Uint8Array
      keyBytes = new Uint8Array(homoKey.length);
      for (let i = 0; i < homoKey.length; i++) {
        keyBytes[i] = homoKey.charCodeAt(i) & 0xff;
      }
    }
    
    // 使用BLAKE2b派生固定长度的密钥
    return await this.core.deriveKey(keyBytes, CONSTANTS.DEK_SIZE);
  }

  /**
   * 验证输入参数
   * @param data 要验证的数据
   * @param homoKey 要验证的同态密钥
   * @private
   */
  private validateInput(data: Uint8Array, homoKey: string): void {
    if (!(data instanceof Uint8Array)) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_INPUT,
        ErrorLevel.CRITICAL,
        '输入必须是Uint8Array类型'
      );
    }
    
    if (data.length !== CONSTANTS.DEK_SIZE) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_DEK_LENGTH,
        ErrorLevel.CRITICAL,
        `DEK长度必须为${CONSTANTS.DEK_SIZE}字节`
      );
    }
    
    if (!homoKey || typeof homoKey !== 'string' || homoKey.length === 0) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_HOMO_KEY,
        ErrorLevel.CRITICAL,
        '无效的同态密钥'
      );
    }
  }

  /**
   * 验证加密DEK
   * @param encryptedDEK 要验证的加密DEK
   * @private
   */
  private validateEncryptedDEK(encryptedDEK: EncryptedDEK): void {
    if (!encryptedDEK) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_DEK,
        ErrorLevel.CRITICAL,
        '加密DEK不能为空'
      );
    }
    
    if (encryptedDEK.version !== CONSTANTS.VERSION) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_DEK_FORMAT,
        ErrorLevel.CRITICAL,
        `不支持的DEK版本: ${encryptedDEK.version}`
      );
    }
    
    if (!(encryptedDEK.nonce instanceof Uint8Array) || encryptedDEK.nonce.length !== CONSTANTS.NONCE_SIZE) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_DEK_FORMAT,
        ErrorLevel.CRITICAL,
        `无效的nonce: 长度必须为${CONSTANTS.NONCE_SIZE}字节`
      );
    }
    
    if (!(encryptedDEK.ciphertext instanceof Uint8Array) || encryptedDEK.ciphertext.length <= CONSTANTS.TAG_SIZE) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_DEK_FORMAT,
        ErrorLevel.CRITICAL,
        '无效的密文'
      );
    }
    
    if (!(encryptedDEK.hmac instanceof Uint8Array) || encryptedDEK.hmac.length !== CONSTANTS.HMAC_SIZE) {
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_DEK_FORMAT,
        ErrorLevel.CRITICAL,
        `无效的HMAC: 长度必须为${CONSTANTS.HMAC_SIZE}字节`
      );
    }
  }
} 