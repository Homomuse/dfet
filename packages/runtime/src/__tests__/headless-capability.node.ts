import { describe, expect, it, vi } from 'vitest';
import {
  HeadlessOpenError,
  headlessOpen,
  redactCapability,
  validateCapability
} from '../headless';
import { HEADLESS_CAPABILITY } from './headless-fixture';
import { ProxyDiscovery } from '../proxy-discovery';

describe('Headless Capability', () => {
  it.each(['shareToken', 'shareSeed', 'metadataCID', 'proxyBaseUrl'])('%s 为必填非空字段', (field) => {
    const input = { ...HEADLESS_CAPABILITY, [field]: '' };
    expect(() => validateCapability(input)).toThrowError(expect.objectContaining({
      stage: 'validate',
      code: 'INVALID_CAPABILITY'
    }));
  });

  it.each(['url', 'input', 'viewAuthToken', 'view_auth_token', 'addrs'])('拒绝浏览器或预填发现字段 %s', (field) => {
    expect(() => validateCapability({ ...HEADLESS_CAPABILITY, [field]: 'forbidden' } as any))
      .toThrowError(expect.objectContaining({
        stage: 'validate',
        code: 'FORBIDDEN_CAPABILITY_FIELD'
      }));
  });

  it('脱敏摘要只保留长度和哈希指纹，不泄露完整秘密', () => {
    const summary = redactCapability({
      ...HEADLESS_CAPABILITY,
      identityToken: 'identity-secret-for-redaction'
    });
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain(HEADLESS_CAPABILITY.shareToken);
    expect(serialized).not.toContain(HEADLESS_CAPABILITY.shareSeed);
    expect(serialized).not.toContain('identity-secret-for-redaction');
    expect(summary.shareToken.sha256Prefix).toMatch(/^[0-9a-f]{12}$/);
    expect(summary.shareSeed.sha256Prefix).toMatch(/^[0-9a-f]{12}$/);
    expect(summary.identityToken).toEqual({ present: true, length: 29 });
  });

  it('无效期望 SHA 在任何网络调用前失败', async () => {
    const resolve = vi.spyOn(ProxyDiscovery.prototype, 'resolveShareToken');
    const error = await headlessOpen(HEADLESS_CAPABILITY, { expectedPlaintextSHA256: 'bad' }).catch((e) => e);
    expect(error).toBeInstanceOf(HeadlessOpenError);
    expect(error).toMatchObject({ stage: 'validate', code: 'INVALID_OPTIONS' });
    expect(resolve).not.toHaveBeenCalled();
    resolve.mockRestore();
  });
});
