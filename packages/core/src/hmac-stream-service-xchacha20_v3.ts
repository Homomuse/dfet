import { HomoEncError, HomoEncErrorCode, ErrorLevel, CONSTANTS_V3 } from './types-xchacha20_v3';
// Use 'any' for SodiumType and StateAddress if specific types are unavailable or complex
import type { /* SodiumType, StateAddress */ } from './types-xchacha20_v3';

// Placeholder for the state object returned by crypto_auth_hmacsha512_init
type HmacState = any;

/**
 * Provides streaming HMAC-SHA-512 calculation capabilities, truncated to 32 bytes.
 * Requires an initialized libsodium instance.
 */
export class HmacStreamService {
  private sodium: any; // Changed SodiumType to any
  private state: any | null = null; // Changed StateAddress to any

  /**
   * Creates an instance of HmacStreamService.
   * @param sodiumInstance An initialized libsodium-wrappers instance.
   */
  constructor(sodiumInstance: any) { // Changed SodiumType to any
    // Validate Sodium instance for HMAC-SHA-512 streaming functions
    let checkFailed = false;
    let failReason = '';

    if (!sodiumInstance) {
        checkFailed = true;
        failReason = 'sodiumInstance is null or undefined.';
    // crypto_auth_KEYBYTES is for standard crypto_auth, hmacsha512 might use a different default or allow variable key sizes
    // Let's check the core hmacsha512 functions instead of KEYBYTES here for validation.
    } else if (typeof sodiumInstance.crypto_auth_hmacsha512_BYTES === 'undefined') {
        checkFailed = true;
        failReason = 'crypto_auth_hmacsha512_BYTES is undefined (needed for SHA512 HMAC).';
    } else if (typeof sodiumInstance.crypto_auth_hmacsha512_init !== 'function') {
        checkFailed = true;
        failReason = 'crypto_auth_hmacsha512_init is not a function.';
    } else if (typeof sodiumInstance.crypto_auth_hmacsha512_update !== 'function') {
        checkFailed = true;
        failReason = 'crypto_auth_hmacsha512_update is not a function.';
    } else if (typeof sodiumInstance.crypto_auth_hmacsha512_final !== 'function') {
        checkFailed = true;
        failReason = 'crypto_auth_hmacsha512_final is not a function.';
    }

    if (checkFailed) {
      console.error('[ERROR] 加密库校验失败:', failReason);
      throw new HomoEncError(
        HomoEncErrorCode.INVALID_SODIUM_INSTANCE,
        ErrorLevel.CRITICAL,
        `HmacStreamService requires a valid sodium instance with streaming HMAC SHA512 support. Reason: ${failReason}`
      );
    }
    
    this.sodium = sodiumInstance;
  }

  /**
   * Initializes a streaming HMAC-SHA-512 calculation.
   * @param key The secret key for the HMAC. Length depends on underlying libsodium implementation, often flexible for HMAC-SHA512 but 32 bytes is typical and secure.
   * @returns The initial state for the HMAC calculation.
   * @throws {HomoEncError} If initialization fails or the key is invalid.
   */
  public hmacStreamInit(key: Uint8Array): HmacState {
    // Key length validation for HMAC-SHA512 is more flexible than crypto_auth.
    // Often, keys shorter than the block size (128 bytes for SHA512) are padded,
    // and keys longer are hashed. However, using a key of the hash output size (64 bytes)
    // or the standard crypto_auth key size (32 bytes) is common practice.
    // Let's enforce 32 bytes to match our DEK size and previous crypto_auth assumptions.
    const expectedKeyLength = 32;
    if (!key || key.length !== expectedKeyLength) {
         throw new HomoEncError(
            HomoEncErrorCode.INVALID_INPUT, 
            ErrorLevel.CRITICAL, 
            `Invalid HMAC key size. Expected ${expectedKeyLength} bytes for consistency, got ${key?.length || 0}.` // Updated message
        );
    }

    try {
      // Use crypto_auth_hmacsha512_init
      const state = this.sodium.crypto_auth_hmacsha512_init(key);
      if (!state) {
          throw new Error("libsodium crypto_auth_hmacsha512_init returned invalid state.");
      }
      this.state = state; 
      return state;
    } catch (error) {
      console.error('[ERROR] 加密初始化失败:', error);
      this.state = null; // Ensure state is null on failure
      throw new HomoEncError(
        HomoEncErrorCode.OPERATION_FAILED,
        ErrorLevel.CRITICAL,
        'Failed to initialize HMAC (crypto_auth_hmacsha512) stream.',
        error instanceof Error ? error : undefined
      );
    }
  }

  /**
   * Updates the HMAC-SHA-512 calculation with a new data chunk.
   * @param state The current HMAC state, obtained from hmacStreamInit or a previous update.
   * @param data The data chunk to add. Can be empty, but not null/undefined.
   * @throws {HomoEncError} If the update fails or inputs are invalid.
   */
  public hmacStreamUpdate(state: HmacState, data: Uint8Array): void {
     if (!this.state || state !== this.state) { 
        throw new HomoEncError(HomoEncErrorCode.SERVICE_NOT_INITIALIZED, ErrorLevel.CRITICAL, "HmacStreamService not initialized or invalid state passed for update.");
     }
     if (data === null || data === undefined) {
        throw new HomoEncError(HomoEncErrorCode.INVALID_INPUT, ErrorLevel.CRITICAL, "Invalid data provided for HMAC update (null or undefined).");
     }

    try {
      // Use crypto_auth_hmacsha512_update
      this.sodium.crypto_auth_hmacsha512_update(state, data);
    } catch (error) {
       console.error('[ERROR] 加密更新失败:', error);
      throw new HomoEncError(
        HomoEncErrorCode.OPERATION_FAILED,
        ErrorLevel.CRITICAL,
        'Failed to update HMAC (crypto_auth_hmacsha512) stream.',
        error instanceof Error ? error : undefined
      );
    }
  }

  /**
   * Finalizes the HMAC-SHA-512 calculation and returns the truncated 32-byte tag.
   * @param state The final HMAC state after all updates.
   * @returns The calculated HMAC tag (Uint8Array, 32 bytes).
   * @throws {HomoEncError} If finalization fails or the state is invalid.
   */
  public hmacStreamFinal(state: HmacState): Uint8Array {
    if (!this.state || state !== this.state) { 
      throw new HomoEncError(HomoEncErrorCode.SERVICE_NOT_INITIALIZED, ErrorLevel.CRITICAL, "HmacStreamService not initialized or invalid state passed for finalization.");
    }

    try {
      // Use crypto_auth_hmacsha512_final to get the full 64-byte HMAC
      const fullHmac = this.sodium.crypto_auth_hmacsha512_final(state);
      this.state = null; // Clear internal state after finalization
      
      // Check if the full HMAC is valid (should be 64 bytes)
      const expectedFullLength = this.sodium.crypto_auth_hmacsha512_BYTES; // Should be 64
      if (!fullHmac || fullHmac.length !== expectedFullLength) {
           throw new Error(`libsodium crypto_auth_hmacsha512_final returned invalid HMAC. Expected ${expectedFullLength} bytes, got ${fullHmac?.length || 0}.`);
      }
      
      // --- TRUNCATE to 32 bytes ---      
      const truncatedHmac = fullHmac.slice(0, CONSTANTS_V3.HMAC_SIZE); // Use CONSTANTS_V3.HMAC_SIZE (should be 32)
      
      if (truncatedHmac.length !== CONSTANTS_V3.HMAC_SIZE) {
          // This should not happen if slice works correctly and CONSTANTS_V3.HMAC_SIZE is 32
          throw new Error(`HMAC truncation failed. Expected ${CONSTANTS_V3.HMAC_SIZE} bytes, got ${truncatedHmac.length}.`);
      }
      
      return truncatedHmac; // Return the first 32 bytes
      
    } catch (error) {
       console.error('[ERROR] 加密收尾失败:', error);
       this.state = null; // Ensure state is cleared on error too
       throw new HomoEncError(
        HomoEncErrorCode.OPERATION_FAILED,
        ErrorLevel.CRITICAL,
        'Failed to finalize HMAC (crypto_auth_hmacsha512) stream.',
        error instanceof Error ? error : undefined
      );
    }
  }
}
