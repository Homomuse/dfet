import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { headlessOpen, HeadlessOpenError } from '../headless';
import { OPRFClient } from '../oprf-client';
import { P2PClient } from '../p2p-client';
import { ProxyDiscovery } from '../proxy-discovery';
import {
  createHeadlessFixture,
  HEADLESS_CAPABILITY,
  HEADLESS_CONTENT_CID,
  HEADLESS_OWNER,
  HEADLESS_RESOLVED,
  HEADLESS_SHARE_KEY
} from './headless-fixture';
import type { HeadlessFixture } from './headless-fixture';

let fixture: HeadlessFixture;
let resolveSpy: any;
let initSpy: any;
let connectSpy: any;
let authSpy: any;
let downloadSpy: any;
let closeSpy: any;
let oprfInitializeSpy: any;
let oprfKeySpy: any;

beforeAll(async () => {
  fixture = await createHeadlessFixture();
});

beforeEach(() => {
  resolveSpy = vi.spyOn(ProxyDiscovery.prototype, 'resolveShareToken')
    .mockResolvedValue({ ...HEADLESS_RESOLVED });
  initSpy = vi.spyOn(P2PClient.prototype, 'init').mockResolvedValue(undefined);
  connectSpy = vi.spyOn(P2PClient.prototype, 'connect').mockResolvedValue(true);
  authSpy = vi.spyOn(P2PClient.prototype, 'performAuth').mockResolvedValue({ allowDownload: true });
  downloadSpy = vi.spyOn(P2PClient.prototype, 'downloadFile').mockImplementation(
    async (_target: string, cid: string) => cid === HEADLESS_CAPABILITY.metadataCID
      ? fixture.metadataBytes.slice()
      : fixture.encryptedContent.slice()
  );
  closeSpy = vi.spyOn(P2PClient.prototype, 'close').mockResolvedValue(undefined);
  oprfInitializeSpy = vi.spyOn(OPRFClient.prototype, 'initialize').mockResolvedValue(undefined);
  oprfKeySpy = vi.spyOn(OPRFClient.prototype, 'generateShareKey').mockResolvedValue(HEADLESS_SHARE_KEY);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('headlessOpen 字节编排', () => {
  it('无 DOM/Worker，依次执行真实 DEK 解封、内容解密、SHA-256 与清理', async () => {
    expect(typeof window).toBe('undefined');
    expect(typeof document).toBe('undefined');
    expect(typeof Worker).toBe('undefined');

    const result = await headlessOpen(HEADLESS_CAPABILITY, {
      expectedPlaintextSHA256: fixture.plaintextSHA256
    });

    expect(result.bytes).toEqual(fixture.plaintext);
    expect(result.evidence.plaintextSHA256).toBe(fixture.plaintextSHA256);
    expect(result.evidence.contentCID).toBe(HEADLESS_CONTENT_CID);
    expect(result.evidence.ciphertextBytes).toBe(fixture.encryptedContent.length);
    expect(result.evidence.stages.map((stage) => stage.name)).toEqual([
      'validate', 'resolve', 'connect', 'auth', 'oprf', 'metadata',
      'download', 'dek', 'decrypt', 'verify', 'cleanup'
    ]);
    expect(result.metadata).toEqual({
      shareId: 'share_synthetic_headless_fixture_v1',
      filename: 'travel-bundle.json',
      mimeType: 'application/json',
      size: fixture.plaintext.length,
      allowDownload: true,
      maxOpens: 10,
      expiresAt: HEADLESS_RESOLVED.expires_at,
      requireIdentityAuth: false
    });
    expect(initSpy).toHaveBeenCalledWith(undefined);
    expect(connectSpy).toHaveBeenCalledWith(HEADLESS_OWNER, 30000);
    expect(authSpy).toHaveBeenCalledWith(
      HEADLESS_OWNER,
      HEADLESS_RESOLVED.view_auth_token
    );
    expect(oprfInitializeSpy).toHaveBeenCalledTimes(1);
    expect(oprfKeySpy.mock.calls[0][0]).toBe(HEADLESS_CAPABILITY.shareSeed);
    expect(oprfKeySpy.mock.calls[0][3]).toMatchObject({
      authToken: HEADLESS_RESOLVED.view_auth_token,
      intent: 'PLAY',
      anonId: HEADLESS_CAPABILITY.anonId
    });
    expect(downloadSpy.mock.calls.map((call: any[]) => call[1])).toEqual([
      HEADLESS_CAPABILITY.metadataCID,
      HEADLESS_CONTENT_CID
    ]);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const evidence = JSON.stringify(result.evidence) + JSON.stringify(result.metadata);
    expect(evidence).not.toContain(HEADLESS_CAPABILITY.shareToken);
    expect(evidence).not.toContain(HEADLESS_CAPABILITY.shareSeed);
    expect(evidence).not.toContain(HEADLESS_RESOLVED.view_auth_token);
    expect(evidence).not.toContain(HEADLESS_SHARE_KEY);
  });

  it.each([
    [404, 'SHARE_NOT_FOUND'],
    [410, 'SHARE_EXPIRED_OR_EXHAUSTED'],
    [401, 'IDENTITY_REQUIRED'],
    [503, 'OWNER_OFFLINE']
  ])('resolve HTTP %i 保留为 %s', async (status, code) => {
    resolveSpy.mockRejectedValue(Object.assign(
      new Error(`resolve failed for ${HEADLESS_CAPABILITY.shareToken}`),
      { status }
    ));
    const error = await expectFailure(headlessOpen(HEADLESS_CAPABILITY), 'resolve', code);
    expect(error.status).toBe(status);
    expect(error.cause?.message).not.toContain(HEADLESS_CAPABILITY.shareToken);
    expect(initSpy).not.toHaveBeenCalled();
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('Owner 拨号失败映射离线业务态并清理节点', async () => {
    connectSpy.mockResolvedValue(false);
    const error = await expectFailure(headlessOpen(HEADLESS_CAPABILITY), 'connect', 'OWNER_OFFLINE');
    expect(error.status).toBe(503);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(oprfKeySpy).not.toHaveBeenCalled();
  });

  it('AUTH 失败有独立阶段和错误码，cause 不含视图令牌', async () => {
    authSpy.mockRejectedValue(new Error(`AUTH rejected ${HEADLESS_RESOLVED.view_auth_token}`));
    const error = await expectFailure(headlessOpen(HEADLESS_CAPABILITY), 'auth', 'P2P_AUTH_FAILED');
    expect(error.cause?.message).not.toContain(HEADLESS_RESOLVED.view_auth_token);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('OPRF 失败不继续下载 metadata，并清理 P2P', async () => {
    oprfKeySpy.mockRejectedValue(new Error('synthetic OPRF rejection'));
    await expectFailure(headlessOpen(HEADLESS_CAPABILITY), 'oprf', 'OPRF_FAILED');
    expect(downloadSpy).not.toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('metadata 下载失败与 metadata 格式错误使用不同稳定错误码', async () => {
    downloadSpy.mockRejectedValueOnce(new Error('metadata range failed'));
    await expectFailure(headlessOpen(HEADLESS_CAPABILITY), 'metadata', 'METADATA_DOWNLOAD_FAILED');
    expect(closeSpy).toHaveBeenCalledTimes(1);

    closeSpy.mockClear();
    downloadSpy.mockResolvedValueOnce(new TextEncoder().encode('not-json'));
    await expectFailure(headlessOpen(HEADLESS_CAPABILITY), 'metadata', 'METADATA_INVALID');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('内容下载失败不进入 DEK/解密阶段', async () => {
    downloadSpy.mockImplementation(async (_target: string, cid: string) => {
      if (cid === HEADLESS_CAPABILITY.metadataCID) return fixture.metadataBytes.slice();
      throw new Error('content range failed');
    });
    await expectFailure(headlessOpen(HEADLESS_CAPABILITY), 'download', 'CONTENT_DOWNLOAD_FAILED');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('结构合法的错误种子导致真实 DEK HMAC 失败，不输出明文', async () => {
    oprfKeySpy.mockImplementation(async (seed: string) => seed === HEADLESS_CAPABILITY.shareSeed
      ? HEADLESS_SHARE_KEY
      : 'structurally-valid-wrong-share-key');
    const error = await expectFailure(
      headlessOpen({ ...HEADLESS_CAPABILITY, shareSeed: 'share_seed_structurally_valid_but_wrong' }),
      'dek',
      'DEK_DECRYPTION_FAILED'
    );
    expect(error).not.toHaveProperty('bytes');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('密文篡改导致真实 AEAD 失败，不返回部分明文并执行清理', async () => {
    const tampered = fixture.encryptedContent.slice();
    tampered[tampered.length - 1]! ^= 1;
    downloadSpy.mockImplementation(async (_target: string, cid: string) => cid === HEADLESS_CAPABILITY.metadataCID
      ? fixture.metadataBytes.slice()
      : tampered);
    const error = await expectFailure(headlessOpen(HEADLESS_CAPABILITY), 'decrypt', 'CONTENT_DECRYPTION_FAILED');
    expect(error).not.toHaveProperty('bytes');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('驱动器期望 SHA 不匹配时 fail-closed', async () => {
    const wrongSHA256 = '0'.repeat(64);
    const error = await expectFailure(
      headlessOpen(HEADLESS_CAPABILITY, { expectedPlaintextSHA256: wrongSHA256 }),
      'verify',
      'INTEGRITY_MISMATCH'
    );
    expect(error).not.toHaveProperty('bytes');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('成功后的清理失败不能伪装成功，错误消息不泄露 Capability', async () => {
    closeSpy.mockRejectedValue(new Error(
      `cleanup failed ${HEADLESS_CAPABILITY.shareToken} ${HEADLESS_CAPABILITY.shareSeed}`
    ));
    const error = await expectFailure(
      headlessOpen(HEADLESS_CAPABILITY, { expectedPlaintextSHA256: fixture.plaintextSHA256 }),
      'cleanup',
      'CLEANUP_FAILED'
    );
    expect(error.message).not.toContain(HEADLESS_CAPABILITY.shareToken);
    expect(error.message).not.toContain(HEADLESS_CAPABILITY.shareSeed);
    expect(error.cause?.message).not.toContain(HEADLESS_CAPABILITY.shareToken);
    expect(error.cause?.message).not.toContain(HEADLESS_CAPABILITY.shareSeed);
  });
});

async function expectFailure(promise: Promise<unknown>, stage: string, code: string): Promise<HeadlessOpenError> {
  const error = await promise.catch((e) => e);
  expect(error).toBeInstanceOf(HeadlessOpenError);
  expect(error).toMatchObject({ stage, code });
  return error as HeadlessOpenError;
}
