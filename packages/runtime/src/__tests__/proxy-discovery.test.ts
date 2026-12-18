/**
 * ProxyDiscovery.resolveShareToken 测试
 * mock fetch：验证 URL 拼接（含尾部斜杠修剪）、identityToken 头存在与否两种形态、
 * 成功响应解析，以及 404/410/503/401 错误携带 err.status / err.responseData / 服务端错误文本。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ProxyDiscovery } from '../proxy-discovery';
import type { ProxyDiscoveryError } from '../proxy-discovery';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

function jsonResponse(status: number, body: any) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  } as Response;
}

const RESOLVE_OK = {
  owner_node_id: 'owner_001',
  view_auth_token: 'view-jwt-signed-by-proxy',
  addrs: ['/ip4/1.2.3.4/tcp/4001/p2p/12D3KooWRelay/p2p-circuit/p2p/12D3KooWOwner'],
  max_downloads: 100,
  expires_at: '2026-08-13T07:41:39Z',
  require_identity_auth: false
};

beforeEach(() => {
  fetchMock.mockReset();
});

describe('ProxyDiscovery.resolveShareToken', () => {
  it('新 CSPRNG token 经 createShare 和 resolve 保持完整字符串契约', async () => {
    fetchMock.mockImplementation(async (url) => String(url).includes('/api/share/create')
      ? jsonResponse(200, { success: true, message: 'ok', share_auth_token: 'share-auth-jwt', expires_in: 3600 })
      : jsonResponse(200, RESOLVE_OK));
    const { OPRFClient } = await import('../oprf-client');
    const token = new OPRFClient().generateShareToken();
    const discovery = new ProxyDiscovery('https://proxy.example.com');

    const created = await discovery.createShare(token, 'owner_001', 100, 3600, 'identity-jwt');
    const resolved = await discovery.resolveShareToken(token);

    expect(token).toMatch(/^share_token_[0-9a-f]{32}$/);
    expect(created.success).toBe(true);
    expect(resolved).toEqual(RESOLVE_OK);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).token).toBe(token);
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer identity-jwt');
    expect(fetchMock.mock.calls[1][0]).toBe(`https://proxy.example.com/api/share/resolve/${token}`);
  });

  it('URL 拼接：旧时间戳格式 token 原样解析；无 identityToken 不带 Authorization', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(200, RESOLVE_OK));
    const discovery = new ProxyDiscovery('https://proxy.example.com/');
    const legacyToken = 'share_token_1700000000000_legacy123';

    const result = await discovery.resolveShareToken(legacyToken);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://proxy.example.com/api/share/resolve/${legacyToken}`);
    expect(options.headers).toEqual({});
    expect(result).toEqual(RESOLVE_OK);
  });

  it('有 identityToken 时携带 Authorization: Bearer（Proxy 据此签发含用户信息的 ViewAuthToken）', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(200, RESOLVE_OK));
    const discovery = new ProxyDiscovery('https://proxy.example.com');

    await discovery.resolveShareToken('tok_abc123', 'identity-jwt');

    const [, options] = fetchMock.mock.calls[0];
    expect(options.headers).toEqual({ Authorization: 'Bearer identity-jwt' });
  });

  it('404 → 链接失效语义：err.status=404 + 服务端错误文本 + responseData', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(404, { error: '分享链接无效或已失效' }));
    const discovery = new ProxyDiscovery('https://proxy.example.com');

    const err = await discovery.resolveShareToken('tok_gone').catch((e) => e) as ProxyDiscoveryError;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('分享链接无效或已失效');
    expect(err.status).toBe(404);
    expect(err.responseData).toEqual({ error: '分享链接无效或已失效' });
  });

  it('410 → 已过期/次数用完语义：err.status=410', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(410, { error: '分享已过期' }));
    const discovery = new ProxyDiscovery('https://proxy.example.com');

    const err = await discovery.resolveShareToken('tok_expired').catch((e) => e) as ProxyDiscoveryError;
    expect(err.status).toBe(410);
    expect(err.message).toBe('分享已过期');
  });

  it('503 → Owner 离线语义：err.status=503', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(503, { error: 'Owner 节点暂不在线' }));
    const discovery = new ProxyDiscovery('https://proxy.example.com');

    const err = await discovery.resolveShareToken('tok_offline').catch((e) => e) as ProxyDiscoveryError;
    expect(err.status).toBe(503);
    expect(err.message).toBe('Owner 节点暂不在线');
  });

  it('401 → 需登录查看语义：err.status=401', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(401, { error: '该分享需要登录后查看' }));
    const discovery = new ProxyDiscovery('https://proxy.example.com');

    const err = await discovery.resolveShareToken('tok_auth').catch((e) => e) as ProxyDiscoveryError;
    expect(err.status).toBe(401);
    expect(err.message).toBe('该分享需要登录后查看');
  });

  it('错误响应体非 JSON 时回退默认错误文本，status 仍保留', async () => {
    fetchMock.mockImplementation(async () => ({
      ok: false,
      status: 502,
      json: async () => { throw new Error('not json'); }
    }) as unknown as Response);
    const discovery = new ProxyDiscovery('https://proxy.example.com');

    const err = await discovery.resolveShareToken('tok_badgw').catch((e) => e) as ProxyDiscoveryError;
    expect(err.status).toBe(502);
    expect(err.message).toBe('解析分享链接失败');
  });
});
