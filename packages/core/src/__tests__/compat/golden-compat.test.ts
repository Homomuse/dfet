/**
 * 公开黄金 replay 回归（compat 套件，每次 npm test 都运行）
 *
 * 读取随包的 fixtures/golden-vectors.json，仅用公开 dfet-core 实现逐层验证
 * wire format 兼容性。本文承诺 replay 可复现，不宣称向量生成过程可复现：
 *
 *   - Core      ：decrypt(B 密文) === 明文；dfet-core.encrypt 与 B 密文【逐字节相等】
 *                 （XChaCha20-Poly1305 确定性，若不相等 = 实现分叉，必须失败）
 *   - DEK       ：decryptDEK(B 的 EncryptedDEK) === 原 DEK；dfet-core.encryptDEK 可解密往返
 *                 （encryptDEK 内含随机 nonce，不做逐字节等值）
 *   - Header    ：deserializeHeader(B bytes) 字段全等；serializeHeader(同对象) 与 B bytes
 *                 【逐字节相等】
 *   - HMAC 流   ：init/update(3 段)/final === B 的 HMAC
 *   - homokey   ：hashToGroup / finalizeKey / unblind 固定输入输出 KAT（逐字节相等）
 *
 * 本文件不 import/require 任何生产版（sharer/viewer）文件。
 * 发现不一致时必须失败，禁止“修平”——不一致即阶段1硬指标未达成，需停下上报。
 */
import {
  b64decode, hexDecode, sha256hex,
  buildPlaintexts, splitForHmac, assertBytesEqual, loadFixture, GoldenVectors,
} from './compat-helpers';

import { HomoEncCore } from '../../core-xchacha20_v3';
import { HomoEncDEK } from '../../dek-xchacha20_v2';
import { HomoEncHeader } from '../../header-xchacha20_v3';
import { HmacStreamService } from '../../hmac-stream-service-xchacha20_v3';
import * as homokey from '../../homokey';
import { CONSTANTS } from '../../types-xchacha20_v3';

describe('dfet-core ↔ 生产版 wire format 黄金向量回归', () => {
  let fixture: GoldenVectors;
  let core: HomoEncCore;
  let dek: Uint8Array;
  let nonce: Uint8Array;
  let small: Uint8Array;
  let large: Uint8Array;

  beforeAll(async () => {
    fixture = loadFixture();
    core = new HomoEncCore();
    await core.initialize();
    dek = hexDecode(fixture.inputs.dekHex);
    nonce = hexDecode(fixture.inputs.nonceHex);
    ({ small, large } = buildPlaintexts());

    // 防漂移：fixture 记录的明文哈希必须与本地确定性重建一致
    expect(fixture.meta.suite).toBe('dfet-core-golden-vectors');
    expect(fixture.meta.schemaVersion).toBe(1);
    expect(sha256hex(small)).toBe(fixture.meta.plaintextSmallSha256);
    expect(sha256hex(large)).toBe(fixture.meta.plaintextLargeSha256);
  });

  describe('Core 层（XChaCha20-Poly1305）', () => {
    it('dfet-core 能解密 B 加密的小明文密文', async () => {
      const decrypted = await core.decrypt(b64decode(fixture.vectors.core.smallCiphertextB64), dek, nonce);
      assertBytesEqual(decrypted, small, 'core.decrypt(B 小密文)');
    });

    it('dfet-core 能解密 B 加密的 128KB 密文', async () => {
      const decrypted = await core.decrypt(b64decode(fixture.vectors.core.largeCiphertextB64), dek, nonce);
      assertBytesEqual(decrypted, large, 'core.decrypt(B 128KB 密文)');
    });

    it('dfet-core.encrypt 与 B 密文逐字节相等（确定性，不相等即实现分叉）', async () => {
      const reSmall = await core.encrypt(small, dek, nonce);
      assertBytesEqual(reSmall, b64decode(fixture.vectors.core.smallCiphertextB64), 'core.encrypt(small) vs B 密文');
      const reLarge = await core.encrypt(large, dek, nonce);
      assertBytesEqual(reLarge, b64decode(fixture.vectors.core.largeCiphertextB64), 'core.encrypt(large) vs B 密文');
    });
  });

  describe('DEK 层（EncryptedDEK 包装）', () => {
    it('dfet-core.decryptDEK(B 的 EncryptedDEK) === 原 DEK', async () => {
      const dekService = new HomoEncDEK(core);
      const bEncDek = {
        version: fixture.vectors.dek.version,
        nonce: b64decode(fixture.vectors.dek.nonceB64),
        ciphertext: b64decode(fixture.vectors.dek.ciphertextB64),
        hmac: b64decode(fixture.vectors.dek.hmacB64),
      };
      const recovered = await dekService.decryptDEK(bEncDek, fixture.inputs.homoKey);
      assertBytesEqual(recovered, dek, 'dek.decryptDEK(B EncryptedDEK)');
    });

    it('dfet-core.encryptDEK(同 DEK 同 homoKey) 可解密往返（含随机 nonce，不做逐字节等值）', async () => {
      const dekService = new HomoEncDEK(core);
      const encDek = await dekService.encryptDEK(dek, fixture.inputs.homoKey);
      expect(encDek.version).toBe(fixture.vectors.dek.version);
      expect(encDek.nonce.length).toBe(CONSTANTS.NONCE_SIZE);
      expect(encDek.ciphertext.length).toBe(CONSTANTS.DEK_SIZE + CONSTANTS.TAG_SIZE);
      expect(encDek.hmac.length).toBe(CONSTANTS.HMAC_SIZE);
      const recovered = await dekService.decryptDEK(encDek, fixture.inputs.homoKey);
      assertBytesEqual(recovered, dek, 'dek.encryptDEK→decryptDEK 往返');
    });
  });

  describe('Header 层（V3 文件头序列化）', () => {
    it('dfet-core.deserializeHeader(B bytes) 字段全等', async () => {
      const headerService = new HomoEncHeader(core);
      const parsed = await headerService.deserializeHeader(b64decode(fixture.vectors.header.bytesB64));
      assertBytesEqual(parsed.magic, CONSTANTS.MAGIC_BYTES, 'header.magic');
      expect(parsed.formatVersion).toBe(fixture.vectors.header.formatVersion);
      expect(parsed.originalSize).toBe(BigInt(fixture.vectors.header.originalSize));
      expect(parsed.encryptedContentLength).toBe(BigInt(fixture.vectors.header.encryptedContentLength));
      expect(parsed.dekHeader.version).toBe(fixture.vectors.dek.version);
      assertBytesEqual(parsed.dekHeader.nonce, b64decode(fixture.vectors.dek.nonceB64), 'header.dekHeader.nonce');
      assertBytesEqual(parsed.dekHeader.ciphertext, b64decode(fixture.vectors.dek.ciphertextB64), 'header.dekHeader.ciphertext');
      assertBytesEqual(parsed.dekHeader.hmac, b64decode(fixture.vectors.dek.hmacB64), 'header.dekHeader.hmac');
      assertBytesEqual(parsed.fileHmac!, b64decode(fixture.vectors.hmacStream.hmacB64), 'header.fileHmac');
    });

    it('dfet-core.serializeHeader(同对象) 与 B bytes 逐字节相等', async () => {
      const headerService = new HomoEncHeader(core);
      const headerObj = {
        magic: CONSTANTS.MAGIC_BYTES,
        formatVersion: fixture.vectors.header.formatVersion,
        originalSize: BigInt(fixture.vectors.header.originalSize),
        encryptedContentLength: BigInt(fixture.vectors.header.encryptedContentLength),
        dekHeader: {
          version: fixture.vectors.dek.version,
          nonce: b64decode(fixture.vectors.dek.nonceB64),
          ciphertext: b64decode(fixture.vectors.dek.ciphertextB64),
          hmac: b64decode(fixture.vectors.dek.hmacB64),
        },
        fileHmac: b64decode(fixture.vectors.hmacStream.hmacB64),
      };
      const serialized = await headerService.serializeHeader(headerObj);
      assertBytesEqual(serialized, b64decode(fixture.vectors.header.bytesB64), 'header.serializeHeader vs B bytes');
    });
  });

  describe('HMAC 流层（HMAC-SHA-512 截断 32 字节，分 3 段 update）', () => {
    it('dfet-core 流式 HMAC 复算 === B 的 HMAC', () => {
      const hmacService = new HmacStreamService(core.getSodiumInstance());
      const hmacKey = hexDecode(fixture.inputs.hmacKeyHex);
      const largeCiphertext = b64decode(fixture.vectors.core.largeCiphertextB64);
      const state = hmacService.hmacStreamInit(hmacKey);
      for (const part of splitForHmac(largeCiphertext)) hmacService.hmacStreamUpdate(state, part);
      const hmac = hmacService.hmacStreamFinal(state);
      assertBytesEqual(hmac, b64decode(fixture.vectors.hmacStream.hmacB64), 'HMAC流 vs B');
    });
  });

  describe('homokey 层（OPRF 客户端 KAT）', () => {
    it('hashToGroup(固定种子) 与 fixture 逐字节相等', async () => {
      const point = await homokey.hashToGroup(fixture.inputs.userSeed);
      assertBytesEqual(point, b64decode(fixture.vectors.homokey.hashToGroupB64), 'homokey.hashToGroup');
    });

    it('finalizeKey(固定种子, 固定评估点) 与 fixture 逐字节相等', async () => {
      const key = await homokey.finalizeKey(
        fixture.inputs.userSeed,
        b64decode(fixture.vectors.homokey.evalElementB64)
      );
      assertBytesEqual(key, b64decode(fixture.vectors.homokey.finalizeKeyB64), 'homokey.finalizeKey');
    });

    it('unblind(固定盲化点, 固定盲化标量) 与 fixture 逐字节相等', async () => {
      const unblinded = await homokey.unblind(
        b64decode(fixture.vectors.homokey.blindedElementB64),
        hexDecode(fixture.vectors.homokey.blindScalarHex)
      );
      assertBytesEqual(unblinded, b64decode(fixture.vectors.homokey.unblindedB64), 'homokey.unblind');
    });
  });
});
