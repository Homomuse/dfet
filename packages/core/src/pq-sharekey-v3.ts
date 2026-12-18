/**
 * D9: V3.1 版本化混合 ShareKey 派生（Ristretto255 OPRF + ML-KEM-768）
 *
 * 协议（参考实现：docs/PQ poc/protocol.mjs，13 项验证全过）：
 *   V2（现状，逐字节不变）:
 *     ShareKey = finalizeKey(shareSeed, Z)
 *              = SHA-512( BE16(len(seed))‖seed‖BE16(len(Z))‖Z‖"Finalize" )[0:32]
 *     其中 Z = OPRF 去盲输出。注意：PoC 里的 deriveShareKeyV2（HKDF）是演示简化，
 *     与生产不一致——本模块 v2 路径直接调用 homokey.finalizeKey（生产逻辑），
 *     保证行为逐字节不变。
 *
 *   V3.1（混合派生）:
 *     ShareKey = HKDF-SHA256(ikm = Z‖ssPq, salt = shareSeed(UTF-8),
 *                            info = "homomuse/sharekey/v3", L = 32)
 *     ssPq = ML-KEM-768 共享秘密。Sharer 建分享时对 Owner PQ 公钥封装得到
 *     (pqKemCt, ssPq)，pqKemCt 随 metadata（version 3）上传；Viewer 经
 *     Owner 门控解封装接口取回 ssPq。
 *
 * 边界与职责：
 *   - OPRF 层（盲化/去盲/求值）不动，继续走 homokey.ts 的 libsodium 实现；
 *     本模块只改 derive 阶段。
 *   - 前端（Sharer/Viewer）只做 ML-KEM 公钥操作（encapsulate）与 AEAD 解包；
 *     keygen/decapsulate 不从此模块导出。
 *   - Owner 侧（Go/Electron）：pqEvaluate、分享注册表白名单、限流不在本包范围。
 *     对接契约（wire format，供 Owner Go 侧对齐）：
 *       请求  = sessionCt(1088B) ‖ shareToken
 *       响应  = nonce(24B) ‖ AEAD_ss2(ssPq, AAD=pqKemCt)(48B)  → 共 72B
 *     其中 ss2 = Decaps(pqSk, sessionCt)（Viewer 每次请求新鲜封装），
 *     ssPq = Decaps(pqSk, pqKemCt)，pqKemCt 由 Owner 按 shareToken 查本地
 *     metadata 注册表得到（调用方不提交）。Owner 解封装必须用恒定时间实现
 *    （Go crypto/mlkem 或 liboqs），禁止纯 JS 接触 pqSk。
 *
 * 防降级：分享链接 fragment payload 的 v 字段为版本标志（2=现状，3=V3.1）。
 *   fragment v=3 而 metadata 缺 pqKemCt → assertNoDowngrade 抛错硬失败，
 *   禁止回落 v2；fragment v=2 而 metadata 带 v3 标记 → 同样抛错（疑似篡改）。
 *   V3 默认不可达：无 pqPk 输入时不产生任何 v3 输出；v2 路径与现状逐字节一致。
 */
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { finalizeKey } from './homokey';

// ---------------------------------------------------------------- 常量

/** V3.1 HKDF info（域分离标签，与 PoC 一致） */
export const SHAREKEY_V3_INFO = 'homomuse/sharekey/v3';

/** 本模块支持的唯一 PQ KEM 套件 */
export const PQ_KEM_SUITE = 'ML-KEM-768' as const;
export type PqKemSuite = typeof PQ_KEM_SUITE;

/** ML-KEM-768 尺寸（FIPS 203） */
export const PQ_KEM_PUBLIC_KEY_SIZE = 1184;
export const PQ_KEM_CIPHERTEXT_SIZE = 1088; // pqKemCt / sessionCt
export const PQ_SHARED_SECRET_SIZE = 32;    // ssPq / ss2

/** 响应包裹 wire format：nonce(24B)‖AEAD(ssPq 32B + tag 16B) = 72B */
export const PQ_WRAP_NONCE_SIZE = 24; // XChaCha20-Poly1305
export const PQ_WRAPPED_RESPONSE_SIZE = PQ_WRAP_NONCE_SIZE + PQ_SHARED_SECRET_SIZE + 16; // 72

/** OPRF 去盲输出 Z 的长度（Ristretto255 压缩点） */
export const OPRF_Z_SIZE = 32;

/** ShareKey 输出长度 */
export const SHARE_KEY_SIZE = 32;

// ---------------------------------------------------------------- 类型

/** 分享链接 fragment payload 的版本标志（SharePayload.v） */
export type ShareKeyFragmentVersion = 2 | 3;

/** V3 metadata 扩展（随分享 metadata 一并上传 Owner 并登记） */
export interface PqShareMetadataV3 {
  version: 3;
  /** Sharer 建分享时对 Owner PQ 公钥封装的密文（1088B） */
  pqKemCt: Uint8Array;
  kemSuite: PqKemSuite;
}

/**
 * 版本检测/防降级所需的最小 metadata 形状。
 * 生产 metadata 是任意 JSON，按此结构探针；v2 分享的 metadata 没有这些字段。
 */
export interface ShareMetadataVersionProbe {
  version?: number;
  pqKemCt?: Uint8Array;
  kemSuite?: string;
}

/** ML-KEM 封装结果（Sharer 建分享 / Viewer 会话封装共用） */
export interface PqEncapsulation {
  /** 1088B：建分享时= pqKemCt（进 metadata）；打开分享时= sessionCt（发 Owner） */
  cipherText: Uint8Array;
  /** 32B：建分享时= ssPq（不离开本地）；打开分享时= ss2（解包会话密钥） */
  sharedSecret: Uint8Array;
}

// ---------------------------------------------------------------- 内部工具

function utf8Encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** shareSeed 归一化为字节：字符串按 UTF-8 编码（与 finalizeKey 的 seedBytes 完全一致） */
function normalizeSeed(shareSeed: string | Uint8Array): Uint8Array {
  return typeof shareSeed === 'string' ? utf8Encode(shareSeed) : shareSeed;
}

function ensureBytes(name: string, bytes: Uint8Array, expectedLength: number): void {
  if (!(bytes instanceof Uint8Array) || bytes.length !== expectedLength) {
    throw new Error(`${name} 必须是 ${expectedLength} 字节的 Uint8Array`);
  }
}

// ---------------------------------------------------------------- V3 派生

/**
 * V3.1 混合派生：ShareKey = HKDF-SHA256(Z‖ssPq, salt=shareSeed, info="homomuse/sharekey/v3")
 *
 * @param Z         OPRF 去盲输出（32B，来自 homokey.unblind）
 * @param ssPq      ML-KEM-768 共享秘密（32B）
 * @param shareSeed 分享种子（字符串按 UTF-8 编码，与 v2 finalizeKey 同一语义）
 */
export function deriveShareKeyV3(
  Z: Uint8Array,
  ssPq: Uint8Array,
  shareSeed: string | Uint8Array
): Uint8Array {
  ensureBytes('Z（OPRF 去盲输出）', Z, OPRF_Z_SIZE);
  ensureBytes('ssPq（PQ 共享秘密）', ssPq, PQ_SHARED_SECRET_SIZE);
  const salt = normalizeSeed(shareSeed);
  const ikm = new Uint8Array(Z.length + ssPq.length);
  ikm.set(Z, 0);
  ikm.set(ssPq, Z.length);
  return hkdf(sha256, ikm, salt, utf8Encode(SHAREKEY_V3_INFO), SHARE_KEY_SIZE);
}

// ---------------------------------------------------------------- PQ 封装 / 解包

/**
 * 对 Owner 的 ML-KEM-768 公钥封装（前端唯一 PQ 操作，纯公钥）。
 * Sharer 建分享与 Viewer 会话封装共用：
 *   - Sharer：cipherText = pqKemCt → metadata（version 3）；sharedSecret = ssPq
 *   - Viewer：cipherText = sessionCt → 发 Owner pqEvaluate；sharedSecret = ss2
 */
export function pqEncapsulate(pqPk: Uint8Array): PqEncapsulation {
  ensureBytes('pqPk（Owner PQ 公钥）', pqPk, PQ_KEM_PUBLIC_KEY_SIZE);
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(pqPk);
  return { cipherText, sharedSecret };
}

/**
 * 解包 Owner 的 V3.1 门控解封装响应：
 *   wrapped = nonce(24B)‖AEAD_ss2(ssPq, AAD=pqKemCt)
 * metadataPqKemCt 作为 AAD，防 Owner/中间人替换密文。
 * 篡改/替换/AAD 不匹配 → AEAD 解密抛异常（可检测的 DoS，不会静默出错）。
 *
 * @param wrapped           Owner 响应（72B）
 * @param sessionSecret     Viewer 本次会话封装的 sharedSecret（ss2，32B）
 * @param metadataPqKemCt   metadata 中的 pqKemCt（1088B，AAD）
 * @returns ssPq（32B）
 */
export function unwrapPqResponse(
  wrapped: Uint8Array,
  sessionSecret: Uint8Array,
  metadataPqKemCt: Uint8Array
): Uint8Array {
  ensureBytes('wrapped（Owner 包裹响应）', wrapped, PQ_WRAPPED_RESPONSE_SIZE);
  ensureBytes('sessionSecret（ss2）', sessionSecret, PQ_SHARED_SECRET_SIZE);
  ensureBytes('metadataPqKemCt（AAD）', metadataPqKemCt, PQ_KEM_CIPHERTEXT_SIZE);
  const nonce = wrapped.subarray(0, PQ_WRAP_NONCE_SIZE);
  const sealed = wrapped.subarray(PQ_WRAP_NONCE_SIZE);
  return xchacha20poly1305(sessionSecret, nonce, metadataPqKemCt).decrypt(sealed);
}

// ---------------------------------------------------------------- 版本检测与防降级

/**
 * 从 metadata 探测分享派生版本：带完整 v3 标记（version=3 + kemSuite + 合法
 * pqKemCt）→ 3，否则 → 2。仅作探测，安全判定必须用 assertNoDowngrade。
 */
export function detectShareVersion(
  metadata: ShareMetadataVersionProbe | null | undefined
): ShareKeyFragmentVersion {
  if (
    metadata &&
    metadata.version === 3 &&
    metadata.kemSuite === PQ_KEM_SUITE &&
    metadata.pqKemCt instanceof Uint8Array &&
    metadata.pqKemCt.length === PQ_KEM_CIPHERTEXT_SIZE
  ) {
    return 3;
  }
  return 2;
}

/**
 * 防降级硬检查（打开分享前必须调用）：
 *   - fragment v=3：metadata 必须携带完整 v3 标记，否则抛错硬失败，禁止回落 v2；
 *   - fragment v=2：metadata 不得携带任何 v3 标记，否则视为链接被降级/篡改，抛错；
 *   - 其他 fragment 版本：不支持，抛错。
 */
export function assertNoDowngrade(
  fragmentVersion: number,
  metadata: ShareMetadataVersionProbe | null | undefined
): void {
  if (fragmentVersion === 3) {
    if (detectShareVersion(metadata) !== 3) {
      throw new Error(
        '防降级检查失败：链接声明 v3 分享，但 metadata 缺少有效的 PQ 标记' +
        '（version/kemSuite/pqKemCt），疑似降级攻击，已中止（禁止回落 v2）'
      );
    }
    return;
  }
  if (fragmentVersion === 2) {
    if (metadata && (metadata.version === 3 || metadata.pqKemCt !== undefined)) {
      throw new Error(
        '防降级检查失败：链接声明 v2，但 metadata 携带 v3 PQ 标记，' +
        '疑似链接被降级/篡改，已中止'
      );
    }
    return;
  }
  throw new Error(`不支持的分享链接版本: v=${fragmentVersion}（仅支持 2/3）`);
}

// ---------------------------------------------------------------- 统一分派入口

/**
 * 版本化 ShareKey 统一派生入口。
 *
 * @param fragmentVersion 分享链接 fragment payload 的 v 字段（2=现状，3=V3.1）
 * @param Z               OPRF 去盲输出（32B，v2/v3 相同的一次往返）
 * @param shareSeed       分享种子（生产为字符串；v2 路径与 finalizeKey 逐字节一致）
 * @param ssPq            v3 必填（32B）；v2 忽略
 *
 * v2 → homokey.finalizeKey（生产现状逻辑，行为逐字节不变）；
 * v3 → deriveShareKeyV3（HKDF 混合派生）。无 ssPq 的 v3 调用抛错——
 * V3 默认不可达，绝不静默回落 v2。
 */
export async function deriveShareKey(
  fragmentVersion: ShareKeyFragmentVersion,
  Z: Uint8Array,
  shareSeed: string | Uint8Array,
  ssPq?: Uint8Array
): Promise<Uint8Array> {
  if (fragmentVersion === 3) {
    if (!ssPq) {
      throw new Error('v3 派生缺少 ssPq：V3 默认不可达，禁止静默回落 v2');
    }
    return deriveShareKeyV3(Z, ssPq, shareSeed);
  }
  if (fragmentVersion === 2) {
    // finalizeKey 接收字符串种子；生产 shareSeed 恒为字符串。
    // 字节输入按 UTF-8 解码回字符串（等价于 normalizeSeed 的逆操作）。
    const seedStr =
      typeof shareSeed === 'string' ? shareSeed : new TextDecoder().decode(shareSeed);
    return finalizeKey(seedStr, Z);
  }
  throw new Error(`不支持的分享链接版本: v=${fragmentVersion}（仅支持 2/3）`);
}
