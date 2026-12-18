/**
 * oprf-client 测试
 * - mock fetch 断言请求体形状（字段名/base64/timeout/可选字段透传）
 * - 完整 blind → mock evaluate（固定标量）→ unblind → finalizeKey 在 node 跑通
 *   （sodium 资产经固定字节与 SHA-256 校验后接入本地锁定实现）
 * - 错误路径（success:false → 抛错）
 */

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import _sodium from 'libsodium-wrappers-sumo';
import { existsSync, readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { join } from 'node:path';
import { OPRFClient } from '../oprf-client';

const coreAssetsRoot = ['core', 'dfet_core']
  .map(name => join(__dirname, '..', '..', '..', name, 'assets'))
  .find(path => existsSync(path));
if (!coreAssetsRoot) throw new Error('Core public assets are missing');
const sodiumAssetBytes = readFileSync(join(coreAssetsRoot, 'lib', 'sodium.js'));
const browserWindow: any = {
  sodium: _sodium,
  location: new URL('http://localhost/'),
  crypto: webcrypto
};
(globalThis as any).window = browserWindow;
(globalThis as any).document = {
  createElement: () => ({}),
  head: {
    appendChild: (script: any) => {
      browserWindow.sodium = _sodium;
      setTimeout(() => script.onload(), 0);
      return script;
    }
  }
};
(globalThis as any).fetch = async (url: any) => {
  const resolved = new URL(String(url), browserWindow.location.href);
  if (resolved.origin !== browserWindow.location.origin || resolved.pathname !== '/lib/sodium.js') {
    return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
  }
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () => sodiumAssetBytes.buffer.slice(
      sodiumAssetBytes.byteOffset,
      sodiumAssetBytes.byteOffset + sodiumAssetBytes.byteLength
    )
  };
};

const PROXY = 'https://proxy.example.com';

function makeFetchMock(evaluate: (blindedElementB64: string) => string) {
  const calls: Array<{ url: string; init: any; body: any }> = [];
  const mock = vi.fn(async (url: any, init: any) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), init, body });
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        success: true,
        request_id: 'req_test_1',
        result: evaluate(body.blinded_element)
      })
    } as any;
  });
  return { mock, calls };
}

describe('oprf-client', () => {
  beforeAll(async () => {
    await _sodium.ready;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('initialize() 就绪；seed/token 使用 CSPRNG 和 128-bit hex 随机量', async () => {
    const getRandomValues = vi.fn((array: Uint8Array) => {
      array.forEach((_, index) => { array[index] = index; });
      return array;
    });
    vi.stubGlobal('crypto', { getRandomValues, subtle: webcrypto.subtle });
    const mathRandom = vi.spyOn(Math, 'random');
    const client = new OPRFClient();
    await client.initialize();

    expect(client.generateShareSeed()).toBe('share_seed_000102030405060708090a0b0c0d0e0f');
    expect(client.generateShareToken()).toBe('share_token_000102030405060708090a0b0c0d0e0f');
    expect(getRandomValues).toHaveBeenCalledTimes(2);
    expect(getRandomValues.mock.calls[0][0]).toBeInstanceOf(Uint8Array);
    expect(getRandomValues.mock.calls[0][0].length).toBe(16);
    expect(mathRandom).not.toHaveBeenCalled();
  });

  it('批量生成保持前缀和编码且无重复', () => {
    const client = new OPRFClient();
    const seeds = Array.from({ length: 128 }, () => client.generateShareSeed());
    const tokens = Array.from({ length: 128 }, () => client.generateShareToken());

    for (const value of [...seeds, ...tokens]) {
      expect(value).toMatch(/^share_(?:seed|token)_[0-9a-f]{32}$/);
    }
    expect(new Set(seeds).size).toBe(seeds.length);
    expect(new Set(tokens).size).toBe(tokens.length);
  });

  it('随机源缺失或报错时 fail closed，不回退 Date.now 或 Math.random', () => {
    const mathRandom = vi.spyOn(Math, 'random');
    const dateNow = vi.spyOn(Date, 'now');
    const client = new OPRFClient();

    vi.stubGlobal('crypto', undefined);
    expect(() => client.generateShareSeed()).toThrow('安全随机源不可用');
    expect(() => client.generateShareToken()).toThrow('安全随机源不可用');

    vi.stubGlobal('crypto', {
      getRandomValues: vi.fn(() => { throw new Error('CSPRNG unavailable'); })
    });
    expect(() => client.generateShareSeed()).toThrow('CSPRNG unavailable');
    expect(() => client.generateShareToken()).toThrow('CSPRNG unavailable');
    expect(mathRandom).not.toHaveBeenCalled();
    expect(dateNow).not.toHaveBeenCalled();
  });

  it('blind 产出 base64 三元组（32 字节元素）', async () => {
    const client = new OPRFClient();
    await client.initialize();

    const r = await client.blind('share_seed_test');
    const decode = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
    expect(decode(r.blindScalar).length).toBe(32);
    expect(decode(r.blindedElement).length).toBe(32);
    expect(decode(r.inputElement).length).toBe(32);
  });

  it('requestEvaluation 请求体形状：必填字段 + 可选字段仅在传入时携带', async () => {
    const sodium: any = _sodium;
    const serverScalar = sodium.crypto_core_ristretto255_scalar_random();
    const { mock, calls } = makeFetchMock((blindedB64) => {
      const element = Uint8Array.from(atob(blindedB64), c => c.charCodeAt(0));
      const evaluated = sodium.crypto_scalarmult_ristretto255(serverScalar, element);
      return btoa(String.fromCharCode(...evaluated));
    });
    vi.stubGlobal('fetch', mock);

    const client = new OPRFClient();
    await client.initialize();
    const blinding = await client.blind('share_seed_shape');

    // 1) 最小调用：只带 blinded_element/share_token/timeout，无 Authorization 头
    await client.requestEvaluation(blinding.blindedElement, 'share_token_min', PROXY);
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe(`${PROXY}/oprf`);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.mode).toBe('cors');
    expect(calls[0].init.headers['Content-Type']).toBe('application/json');
    expect(calls[0].init.headers['Authorization']).toBeUndefined();
    expect(Object.keys(calls[0].body).sort()).toEqual(['blinded_element', 'share_token', 'timeout']);
    expect(calls[0].body.share_token).toBe('share_token_min');
    expect(calls[0].body.timeout).toBe(30);
    // base64 还原后应为 32 字节
    expect(Uint8Array.from(atob(calls[0].body.blinded_element), c => c.charCodeAt(0)).length).toBe(32);

    // 2) 全量调用：intent/jwt/user_id/nickname/request_id 透传 + Authorization 头 + 自定义 timeout
    await client.requestEvaluation(blinding.blindedElement, 'share_token_full', PROXY, {
      timeout: 15,
      authToken: 'view-auth-jwt',
      intent: 'DOWNLOAD',
      requestId: 'req_42',
      jwt: 'explicit-jwt',
      userId: 'user_001',
      nickname: '小明'
    });
    expect(calls.length).toBe(2);
    expect(calls[1].init.headers['Authorization']).toBe('Bearer view-auth-jwt');
    expect(calls[1].body).toEqual({
      blinded_element: blinding.blindedElement,
      share_token: 'share_token_full',
      timeout: 15,
      intent: 'DOWNLOAD',
      jwt: 'explicit-jwt',
      user_id: 'user_001',
      nickname: '小明',
      request_id: 'req_42'
    });
  });

  it('完整流程：blind → mock evaluate（固定标量）→ unblind → finalizeKey，两次运行结果一致', async () => {
    const sodium: any = _sodium;
    // 固定服务器标量 K：evaluation = K * blindedElement
    const serverScalar = sodium.crypto_core_ristretto255_scalar_random();
    const { mock } = makeFetchMock((blindedB64) => {
      const element = Uint8Array.from(atob(blindedB64), c => c.charCodeAt(0));
      const evaluated = sodium.crypto_scalarmult_ristretto255(serverScalar, element);
      return btoa(String.fromCharCode(...evaluated));
    });
    vi.stubGlobal('fetch', mock);

    const client = new OPRFClient();
    await client.initialize();

    const shareSeed = 'share_seed_e2e_1';
    const shareToken = 'share_token_e2e_1';

    const progress: Array<[number, string]> = [];
    const key1 = await client.generateShareKey(shareSeed, shareToken, PROXY, {
      intent: 'PLAY',
      onProgress: (step, phase) => progress.push([step, phase])
    });

    // 结构化进度回调：1/blind → 2/evaluate → 3/unblind → 4/finalize
    expect(progress).toEqual([[1, 'blind'], [2, 'evaluate'], [3, 'unblind'], [4, 'finalize']]);

    // 最终密钥：base64 解码 32 字节
    const keyBytes = Uint8Array.from(atob(key1), c => c.charCodeAt(0));
    expect(keyBytes.length).toBe(32);

    // 第二次运行（盲化标量随机不同）必须得到同一个 ShareKey —— 证明数学内核与 OPRF 语义一致
    const key2 = await client.generateShareKey(shareSeed, shareToken, PROXY, { intent: 'PLAY' });
    expect(key2).toBe(key1);

    // 独立验证：手工计算 K * hashToGroup(seed) → finalizeKey，应与客户端结果一致
    const { hashToGroup, finalizeKey } = await import('@dfet/core');
    const inputElement = await hashToGroup(shareSeed);
    const expected = sodium.crypto_scalarmult_ristretto255(serverScalar, inputElement);
    const expectedKey = await finalizeKey(shareSeed, expected);
    expect(key1).toBe(btoa(String.fromCharCode(...expectedKey)));
  });

  it('错误路径：success:false → 抛错', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ success: false, request_id: 'r', error: 'token 已过期' })
    })));

    const client = new OPRFClient();
    await client.initialize();

    await expect(
      client.requestEvaluation('AAAA', 'share_token_x', PROXY)
    ).rejects.toThrow('Momo 核对身份失败: token 已过期');
  });

  it('错误路径：HTTP 非 200 → 抛错；缺少 result → 抛错', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      json: async () => ({})
    })));
    const client = new OPRFClient();
    await client.initialize();
    await expect(client.requestEvaluation('AAAA', 't', PROXY)).rejects.toThrow('代理服务器响应错误: 500');

    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ success: true, request_id: 'r' })
    })));
    await expect(client.requestEvaluation('AAAA', 't', PROXY)).rejects.toThrow('没有收到 Momo 的回应');
  });
});
