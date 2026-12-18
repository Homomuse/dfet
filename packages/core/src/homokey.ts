// import * as sodium from 'libsodium-wrappers-sumo';
// 替换为使用loader
import { loadLibsodium } from './libsodium-loader.js';

// 扩展sodium类型以解决类型检查问题
interface SodiumExtended {
  ready: Promise<void>;
  crypto_core_ristretto255_from_hash(hash: Uint8Array): Uint8Array;
  crypto_core_ristretto255_is_valid_point(point: Uint8Array): number;
  crypto_core_ristretto255_scalar_invert(scalar: Uint8Array): Uint8Array;
  crypto_core_ristretto255_scalar_random(): Uint8Array;
  crypto_scalarmult_ristretto255(scalar: Uint8Array, point: Uint8Array): Uint8Array;
  crypto_hash_sha512(message: Uint8Array): Uint8Array;
}

export const hashToGroup = async (input: string): Promise<Uint8Array> => {
  const sodium = await loadLibsodium() as SodiumExtended;
  const hash = sodium.crypto_hash_sha512(new TextEncoder().encode(input));
  return sodium.crypto_core_ristretto255_from_hash(hash);
};

/**
 * OPRF 盲化：生成随机盲化标量并计算盲化元素（与生产 oprf-client 语义一致）
 * @param inputElement hashToGroup 的输出（32B Ristretto255 元素）
 * @returns blindedElement（发送给 Owner 求值）与 blindScalar（本地保留，用于 unblind）
 */
export const blind = async (inputElement: Uint8Array): Promise<{ blindedElement: Uint8Array; blindScalar: Uint8Array }> => {
  const sodium = await loadLibsodium() as SodiumExtended;
  const blindScalar = sodium.crypto_core_ristretto255_scalar_random();
  const blindedElement = sodium.crypto_scalarmult_ristretto255(blindScalar, inputElement);
  return { blindedElement, blindScalar };
};

export const unblind = async (evaluation: Uint8Array, blindScalar: Uint8Array): Promise<Uint8Array> => {
  const sodium = await loadLibsodium() as SodiumExtended;
  // 1. 验证评估点的有效性
  const isEvaluationValid = sodium.crypto_core_ristretto255_is_valid_point(evaluation);
  if (isEvaluationValid === 0) {
    throw new Error('OPRF operation failed: Invalid evaluation point');
  }

  // 2. 计算盲化标量的逆元
  const inverseScalar = sodium.crypto_core_ristretto255_scalar_invert(blindScalar);

  // 3. 使用逆元解盲
  const result = sodium.crypto_scalarmult_ristretto255(inverseScalar, evaluation);

  // 4. 验证结果点的有效性
  const isValid = sodium.crypto_core_ristretto255_is_valid_point(result);
  if (isValid === 0) {
    throw new Error('OPRF operation failed: Invalid unblinded point');
  }

  return result;
};

export const finalizeKey = async (userSeed: string, evaluatedElement: Uint8Array): Promise<Uint8Array> => {
  const sodium = await loadLibsodium() as SodiumExtended;
  const seedBytes = new TextEncoder().encode(userSeed);
  const inputLengthBytes = new Uint8Array(2);
  new DataView(inputLengthBytes.buffer).setUint16(0, seedBytes.length, false);
  const elementLengthBytes = new Uint8Array(2);
  new DataView(elementLengthBytes.buffer).setUint16(0, evaluatedElement.length, false);
  
  const finalizeInput = new Uint8Array([
    ...Array.from(inputLengthBytes),
    ...Array.from(seedBytes),
    ...Array.from(elementLengthBytes),
    ...Array.from(evaluatedElement),
    ...Array.from(new TextEncoder().encode("Finalize"))
  ]);

  const finalHash = sodium.crypto_hash_sha512(finalizeInput);
  return finalHash.slice(0, 32);
};

export const generateHomoKey = async (
  userSeed: string,
  phoneNumber: string,
  verifyToken: string,
  onProgress?: (status: string) => void
): Promise<string> => {
  if (!verifyToken || !userSeed) {
    throw new Error('请先完成手机验证并输入用户种子');
  }

  try {
    onProgress?.('初始化加密库...');
    // 使用loader加载libsodium
    const sodium = await loadLibsodium();
    
    onProgress?.('生成输入元素...');
    const inputElement = await hashToGroup(userSeed);
    const blindScalar = sodium.crypto_core_ristretto255_scalar_random();
    const blindedElement = sodium.crypto_scalarmult_ristretto255(blindScalar, inputElement);
    const blindedElementStr = btoa(String.fromCharCode(...blindedElement));

    onProgress?.('发送服务器评估请求...');
    const response = await fetch('/evaluate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        phone_number: phoneNumber,
        verify_token: verifyToken,
        blinded: blindedElementStr,
      })
    });

    if (!response.ok) {
      const responseText = await response.text();
      throw new Error(`服务器评估失败: ${responseText}`);
    }

    const responseText = await response.text();
    let data;
    try {
      data = JSON.parse(responseText);
    } catch (e) {
      throw new Error(`解析服务器响应失败: ${responseText}`);
    }

    if (!data.evaluation) {
      throw new Error(`服务器响应缺少evaluation字段: ${responseText}`);
    }
    
    onProgress?.('处理服务器响应...');
    const evaluatedElement = Uint8Array.from(atob(data.evaluation), c => c.charCodeAt(0));
    const unblindedElement = await unblind(evaluatedElement, blindScalar);
    const homoKeyBytes = await finalizeKey(userSeed, unblindedElement);
    const base64HomoKey = btoa(String.fromCharCode(...homoKeyBytes));
    
    onProgress?.('HomoKey生成成功');
    return base64HomoKey;
  } catch (error: any) {
    throw error;
  }
}; 