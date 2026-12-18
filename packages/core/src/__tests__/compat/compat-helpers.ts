/**
 * 公开黄金 replay 辅助：确定性输入、编解码和随包向量读取。
 */
import * as path from 'path';
import * as fs from 'fs';
import { createHash } from 'crypto';
import { TextDecoder as NodeTextDecoder } from 'util';

/**
 * jsdom 环境缺少 TextEncoder/TextDecoder，而 homokey/DEK 的 normalizeKey 依赖
 * TextEncoder 的 UTF-8 语义（浏览器生产环境必存在）。在此补齐。
 *
 * 关键：不能直接用 Node util.TextEncoder——它产出的 Uint8Array 属于 Node realm，
 * 而 jest jsdom sandbox 内运行的 libsodium 用 sandbox realm 的 Uint8Array 做
 * instanceof 校验，跨 realm 输入会被拒绝（"unsupported input type for message"）。
 * 因此这里的 polyfill 经由 sandbox 全局 Uint8Array 复制，保证 realm 一致。
 * （本文件经 jest transform 后在 sandbox 内执行，其全局 Uint8Array 即 sandbox realm。）
 */
export function utf8Bytes(text: string): Uint8Array {
  const buf = Buffer.from(text, 'utf8');
  const out = new Uint8Array(buf.length);
  out.set(buf);
  return out;
}

if (typeof (global as any).TextEncoder === 'undefined') {
  (global as any).TextEncoder = class {
    encode(input: string): Uint8Array {
      return utf8Bytes(input);
    }
  };
}
if (typeof (global as any).TextDecoder === 'undefined') {
  (global as any).TextDecoder = NodeTextDecoder; // 解码不进入 sodium 校验路径，realm 无关
}

/* ---------------- 路径 ---------------- */

export const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'golden-vectors.json');

/* ---------------- 确定性固定输入 ---------------- */

export const FIXED = {
  /** 固定 homoKey（encryptDEK/decryptDEK 的包装密钥，ASCII 字符串） */
  homoKey: 'dfet-compat-golden-homokey-v1',
  /** homokey KAT 的用户种子 */
  userSeed: 'dfet-compat-user-seed-v1',
  /** finalizeKey/unblind KAT 中“服务器评估点”的来源输入（hashToGroup 的输入） */
  evalInput: 'dfet-compat-eval-input-v1',
  /** unblind KAT 盲化标量的派生输入（sha512 后 scalar_reduce，确定性） */
  blindScalarInput: 'dfet-compat-blind-scalar-v1',
  /** 固定 32 字节 DEK：00..1f */
  dekHex: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
  /** 固定 24 字节 nonce：20..37 */
  nonceHex: '202122232425262728292a2b2c2d2e2f3031323334353637',
  /** 固定 32 字节流式 HMAC 密钥：40..5f */
  hmacKeyHex: '404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f',
  /** 小明文（< 1KB 的 UTF-8 文本，含中文以覆盖多字节） */
  plaintextSmallUtf8:
    'Homomuse dFET-core 黄金向量小明文。The quick brown fox jumps over the lazy dog. 0123456789.',
  /** 大明文：128KB，xorshift32 确定性伪随机 */
  largeSeed: 0x9e3779b9,
  largeLength: 128 * 1024,
  /** 流式 HMAC 分 3 段 update 的分段点（作用于大密文） */
  hmacChunkBoundaries: [50000, 100000] as [number, number],
} as const;

/* ---------------- 编解码 ---------------- */

export function b64encode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

export function b64decode(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

export function hexDecode(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, 'hex'));
}

export function hexEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

export function sha256hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/* ---------------- 确定性伪随机（xorshift32，小端填充） ---------------- */

export function deterministicBytes(length: number, seed: number): Uint8Array {
  let s = seed >>> 0;
  if (s === 0) s = 0x1badb002; // xorshift 种子不可为 0
  const next = (): number => {
    s ^= s << 13; s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5; s >>>= 0;
    return s;
  };
  const out = new Uint8Array(length);
  let r = 0;
  for (let i = 0; i < length; i++) {
    if (i % 4 === 0) r = next();
    out[i] = r & 0xff;
    r >>>= 8;
  }
  return out;
}

/** 由 inputs 重建 replay 明文 */
export function buildPlaintexts(): { small: Uint8Array; large: Uint8Array } {
  return {
    small: utf8Bytes(FIXED.plaintextSmallUtf8),
    large: deterministicBytes(FIXED.largeLength, FIXED.largeSeed),
  };
}

/** 把大密文按固定分段点切成 3 段（流式 HMAC 用） */
export function splitForHmac(data: Uint8Array): [Uint8Array, Uint8Array, Uint8Array] {
  const [b1, b2] = FIXED.hmacChunkBoundaries;
  return [data.subarray(0, b1), data.subarray(b1, b2), data.subarray(b2)];
}

/* ---------------- 字节比较（失败时给出首个不一致位置，而非海量 hex diff） ---------------- */

export function firstMismatch(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) return Math.min(a.length, b.length);
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return i;
  }
  return -1;
}

export function assertBytesEqual(actual: Uint8Array, expected: Uint8Array, label: string): void {
  const idx = firstMismatch(actual, expected);
  if (idx !== -1) {
    throw new Error(
      `${label}: 字节不一致 — len(actual)=${actual.length}, len(expected)=${expected.length}, ` +
      `firstMismatch@${idx}: actual=0x${(actual[idx] ?? -1).toString(16)} expected=0x${(expected[idx] ?? -1).toString(16)}`
    );
  }
}

/* ---------------- fixture 结构与读写 ---------------- */

export interface GoldenVectors {
  meta: {
    suite: string;
    schemaVersion: number;
    generatedAt: string;
    generatedBy: string;
    dfetCore: string;
    plaintextSmallSha256: string;
    plaintextLargeSha256: string;
  };
  inputs: {
    homoKey: string; userSeed: string; evalInput: string; blindScalarInput: string;
    dekHex: string; nonceHex: string; hmacKeyHex: string; plaintextSmallUtf8: string;
    largeSeed: number; largeLength: number; hmacChunkBoundaries: [number, number];
  };
  vectors: {
    core: { smallCiphertextB64: string; largeCiphertextB64: string };
    dek: { version: number; nonceB64: string; ciphertextB64: string; hmacB64: string };
    header: {
      bytesB64: string;
      formatVersion: number;
      originalSize: string;       // bigint 以十进制字符串存储
      encryptedContentLength: string;
    };
    hmacStream: { hmacB64: string };
    homokey: {
      hashToGroupB64: string;
      evalElementB64: string;
      finalizeKeyB64: string;
      blindScalarHex: string;
      blindedElementB64: string;
      unblindedB64: string;
    };
  };
}

export function loadFixture(): GoldenVectors {
  if (!fs.existsSync(FIXTURE_PATH)) {
    throw new Error(`黄金向量 fixture 不存在: ${FIXTURE_PATH}`);
  }
  return JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf-8')) as GoldenVectors;
}
