/**
 * V3.1 版本化混合 ShareKey 派生（D9）测试
 *
 * 覆盖：V3 派生 KAT、版本分派、防降级、PQ 封装/解包 wire format、
 * 篡改检测、AAD 绑定、量子攻击者（无 ssPq 推导失败）、Owner 限流契约。
 *
 * 说明：测试内使用 ml_kem768.keygen/decapsulate 仅用于**模拟 Owner**
 * （生产 Owner 侧为 Go 恒定时间实现，pqSk 永不出 Go 进程——见 pq-sharekey-v3.ts
 * 头部契约注释）；被测代码路径只涉及前端公钥操作（encapsulate）与 AEAD 解包。
 */
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  deriveShareKey,
  deriveShareKeyV3,
  pqEncapsulate,
  unwrapPqResponse,
  detectShareVersion,
  assertNoDowngrade,
  PQ_KEM_SUITE,
  PQ_KEM_CIPHERTEXT_SIZE,
  PQ_SHARED_SECRET_SIZE,
  PQ_WRAP_NONCE_SIZE,
  PQ_WRAPPED_RESPONSE_SIZE,
} from '../pq-sharekey-v3';
import { finalizeKey } from '../homokey';

// ---------- 固定输入
const Z = new Uint8Array(32).map((_, i) => i);           // 00..1f
const SS_PQ = new Uint8Array(32).map((_, i) => i + 32);  // 20..3f
const SEED = 'share_seed_1785141494675_xf7vqfzlt9f';

// V3 派生 KAT：2026-07-30 用本模块实现首次计算并锁定。
// 结构 = HKDF-SHA256(ikm = Z‖ssPq, salt = UTF8(shareSeed), info = "homomuse/sharekey/v3", L = 32)
const V3_KAT_HEX = 'd35c9bcfa4d03f31ae7e2055ccb0b859a6dac1e1b95f8570b35be69deaa97865';
const V3_KAT2_HEX = 'bec274e68dafc469379e269abeaafa455ce7c5633028df6edad35de36fc85697';

const hex = (b: Uint8Array) => Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/** 模拟 Owner（见文件头说明）。契约：响应 = nonce(24B)‖AEAD_ss2(ssPq, AAD=pqKemCt)（72B） */
function makeMockOwner(rateLimit = 10) {
  const keys = ml_kem768.keygen();
  const queries = new Map<string, number>();
  return {
    pqPk: keys.publicKey,
    pqEvaluate(sessionCt: Uint8Array, pqKemCt: Uint8Array, shareToken: string): Uint8Array {
      const used = queries.get(shareToken) ?? 0;
      if (used >= rateLimit) throw new Error('Owner: rate limited');
      queries.set(shareToken, used + 1);
      const ss2 = ml_kem768.decapsulate(sessionCt, keys.secretKey);
      const ssPq = ml_kem768.decapsulate(pqKemCt, keys.secretKey);
      const nonce = new Uint8Array(PQ_WRAP_NONCE_SIZE); // 测试用零 nonce；生产必须随机
      const sealed = xchacha20poly1305(ss2, nonce, pqKemCt).encrypt(ssPq);
      const out = new Uint8Array(PQ_WRAPPED_RESPONSE_SIZE);
      out.set(nonce, 0);
      out.set(sealed, PQ_WRAP_NONCE_SIZE);
      return out;
    },
  };
}

describe('V3 派生 KAT', () => {
  it('固定输入 → 锁定输出（HKDF 结构防回归）', () => {
    expect(hex(deriveShareKeyV3(Z, SS_PQ, SEED))).toBe(V3_KAT_HEX);
  });
  it('第二组固定输入 → 锁定输出', () => {
    expect(hex(deriveShareKeyV3(new Uint8Array(32).fill(0xaa), new Uint8Array(32).fill(0xbb), 'demo-seed'))).toBe(V3_KAT2_HEX);
  });
  it('确定性：同输入多次派生一致', () => {
    expect(eq(deriveShareKeyV3(Z, SS_PQ, SEED), deriveShareKeyV3(Z, SS_PQ, SEED))).toBe(true);
  });
  it('输入校验：Z / ssPq 尺寸错误抛错', () => {
    expect(() => deriveShareKeyV3(new Uint8Array(31), SS_PQ, SEED)).toThrow();
    expect(() => deriveShareKeyV3(Z, new Uint8Array(31), SEED)).toThrow();
  });
});

describe('版本分派 deriveShareKey', () => {
  it('v2 → 与生产 finalizeKey 逐字节一致', async () => {
    const viaDispatch = await deriveShareKey(2, Z, SEED);
    const direct = await finalizeKey(SEED, Z);
    expect(eq(viaDispatch, direct)).toBe(true);
  });
  it('v3 → HKDF 混合派生', async () => {
    const viaDispatch = await deriveShareKey(3, Z, SEED, SS_PQ);
    expect(eq(viaDispatch, deriveShareKeyV3(Z, SS_PQ, SEED))).toBe(true);
  });
  it('v3 无 ssPq → 抛错（V3 默认不可达，禁止静默回落 v2）', async () => {
    await expect(deriveShareKey(3, Z, SEED)).rejects.toThrow();
  });
  it('不支持的版本 → 抛错', async () => {
    await expect(deriveShareKey(4 as any, Z, SEED)).rejects.toThrow();
  });
});

describe('防降级 assertNoDowngrade / detectShareVersion', () => {
  const goodV3 = {
    version: 3,
    kemSuite: PQ_KEM_SUITE,
    pqKemCt: new Uint8Array(PQ_KEM_CIPHERTEXT_SIZE),
  } as any;

  it('v3 链接 + 完整 v3 metadata → 通过，探测为 3', () => {
    expect(() => assertNoDowngrade(3, goodV3)).not.toThrow();
    expect(detectShareVersion(goodV3)).toBe(3);
  });
  it('v3 链接 + metadata 缺 pqKemCt / 为 null → 硬失败', () => {
    expect(() => assertNoDowngrade(3, { version: 3 } as any)).toThrow();
    expect(() => assertNoDowngrade(3, null)).toThrow();
  });
  it('v3 链接 + pqKemCt 尺寸错误 / kemSuite 错误 → 硬失败', () => {
    expect(() =>
      assertNoDowngrade(3, { version: 3, kemSuite: PQ_KEM_SUITE, pqKemCt: new Uint8Array(100) } as any)
    ).toThrow();
    expect(() =>
      assertNoDowngrade(3, { version: 3, kemSuite: 'ML-KEM-512', pqKemCt: new Uint8Array(PQ_KEM_CIPHERTEXT_SIZE) } as any)
    ).toThrow();
  });
  it('v2 链接 + metadata 携带 v3 标记 → 抛错（疑似降级/篡改）', () => {
    expect(() => assertNoDowngrade(2, goodV3)).toThrow();
  });
  it('v2 链接 + 普通 metadata → 通过，探测为 2', () => {
    expect(() => assertNoDowngrade(2, { version: 2 } as any)).not.toThrow();
    expect(detectShareVersion({ version: 2 } as any)).toBe(2);
    expect(detectShareVersion(null)).toBe(2);
  });
});

describe('PQ 封装与响应解包（wire format）', () => {
  it('pqEncapsulate 输出尺寸与公钥校验', () => {
    const owner = makeMockOwner();
    const enc = pqEncapsulate(owner.pqPk);
    expect(enc.cipherText.length).toBe(PQ_KEM_CIPHERTEXT_SIZE);
    expect(enc.sharedSecret.length).toBe(PQ_SHARED_SECRET_SIZE);
    expect(() => pqEncapsulate(new Uint8Array(100))).toThrow();
  });

  it('E2E：Sharer 建分享 → Viewer 两次打开，ShareKey 一致且确定', async () => {
    const owner = makeMockOwner();
    // Sharer：OPRF 得 Z（本测试以固定 Z 模拟）→ PQ 封装 → v3 派生
    const seal = pqEncapsulate(owner.pqPk);
    const metadataV3 = { version: 3, kemSuite: PQ_KEM_SUITE, pqKemCt: seal.cipherText } as any;
    assertNoDowngrade(3, metadataV3);
    const shareKeySharer = await deriveShareKey(3, Z, SEED, seal.sharedSecret);

    // Viewer 打开（每次新鲜会话封装）
    const openOnce = () => {
      const ses = pqEncapsulate(owner.pqPk);
      const wrapped = owner.pqEvaluate(ses.cipherText, metadataV3.pqKemCt, 'token-e2e');
      const ssPq = unwrapPqResponse(wrapped, ses.sharedSecret, metadataV3.pqKemCt);
      return deriveShareKeyV3(Z, ssPq, SEED);
    };
    const open1 = openOnce();
    const open2 = openOnce();
    expect(eq(open1, shareKeySharer)).toBe(true);
    expect(eq(open2, shareKeySharer)).toBe(true);
  });

  it('篡改检测：响应改一字节 → 解包抛错', () => {
    const owner = makeMockOwner();
    const seal = pqEncapsulate(owner.pqPk);
    const ses = pqEncapsulate(owner.pqPk);
    const wrapped = owner.pqEvaluate(ses.cipherText, seal.cipherText, 'token-tamper');
    const tampered = new Uint8Array(wrapped);
    tampered[30] ^= 1;
    expect(() => unwrapPqResponse(tampered, ses.sharedSecret, seal.cipherText)).toThrow();
  });

  it('AAD 绑定：用另一个分享的 pqKemCt 解包 → 抛错', () => {
    const owner = makeMockOwner();
    const sealA = pqEncapsulate(owner.pqPk);
    const sealB = pqEncapsulate(owner.pqPk);
    const ses = pqEncapsulate(owner.pqPk);
    const wrapped = owner.pqEvaluate(ses.cipherText, sealA.cipherText, 'token-aad');
    expect(() => unwrapPqResponse(wrapped, ses.sharedSecret, sealB.cipherText)).toThrow();
  });

  it('量子攻击者：仅持 Z（无 ssPq）推不出 ShareKey', async () => {
    const shareKey = await deriveShareKey(3, Z, SEED, SS_PQ);
    // 攻击者（量子后拿到 skO 与链接）可复现 Z，但没有 ssPq——只能以猜测值（此处全零）尝试
    const attackerTry = deriveShareKeyV3(Z, new Uint8Array(32), SEED);
    expect(eq(attackerTry, shareKey)).toBe(false);
  });

  it('限流：同一 shareToken 超过限额 → Owner 拒绝（Owner 侧契约演示）', () => {
    const owner = makeMockOwner(3);
    const seal = pqEncapsulate(owner.pqPk);
    const ses = pqEncapsulate(owner.pqPk);
    owner.pqEvaluate(ses.cipherText, seal.cipherText, 'token-rl');
    owner.pqEvaluate(ses.cipherText, seal.cipherText, 'token-rl');
    owner.pqEvaluate(ses.cipherText, seal.cipherText, 'token-rl');
    expect(() => owner.pqEvaluate(ses.cipherText, seal.cipherText, 'token-rl')).toThrow(/rate limited/);
    // 其他 token 不受影响
    expect(() => owner.pqEvaluate(ses.cipherText, seal.cipherText, 'token-other')).not.toThrow();
  });
});
