export async function fetchVerifiedAsset({ url, expectedSha256 }) {
  if (typeof fetch !== 'function') {
    throw new Error('资产加载失败：当前环境没有 fetch');
  }
  if (!/^[0-9a-f]{64}$/.test(expectedSha256 || '')) {
    throw new Error('资产完整性配置无效');
  }

  const baseUrl = typeof window !== 'undefined' && window.location?.href
    ? window.location.href
    : undefined;
  const resolved = new URL(url, baseUrl);
  if (baseUrl && new URL(baseUrl).origin !== resolved.origin) {
    throw new Error(`禁止加载跨源运行资产: ${resolved.origin}`);
  }
  if (resolved.protocol !== 'https:' && !(baseUrl && new URL(baseUrl).protocol === 'http:' && resolved.protocol === 'http:')) {
    throw new Error(`运行资产协议不受支持: ${resolved.protocol}`);
  }
  const cryptoApi = typeof window !== 'undefined' && window.crypto ? window.crypto : globalThis.crypto;
  if (!cryptoApi?.subtle || typeof cryptoApi.subtle.digest !== 'function') {
    throw new Error('资产完整性校验不可用：缺少 Web Crypto SHA-256');
  }

  const response = await fetch(resolved.href, {
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer'
  });
  if (!response.ok) {
    throw new Error(`运行资产下载失败: HTTP ${response.status}`);
  }
  const bytes = await response.arrayBuffer();
  const digest = await cryptoApi.subtle.digest('SHA-256', bytes);
  const actualSha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  if (actualSha256 !== expectedSha256) {
    throw new Error('运行资产 SHA-256 不匹配，已拒绝执行');
  }
  return { bytes, url: resolved.href, sha256: actualSha256 };
}
