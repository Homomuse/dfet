/**
 * Proxy 只读发现服务（dFET 参考运行时版）
 *
 * 从 sharer 的 ProxyService 抽取的三个只读 HTTP 调用，无单例、无 localStorage、
 * 凭证（token / jwt）逐参显式传入。
 */

export interface RelayConfig {
  relay_addr: string;
  addrs: string[];
}

export interface P2PAddressResponse {
  owner_id: string;
  addrs: string[];
}

export interface CreateShareResponse {
  success: boolean;
  message: string;
  share_auth_token: string;
  expires_in: number;          // Share Auth JWT 有效期（秒）
  share_expires_at?: string;   // 分享本身的过期时间（ISO 8601）
}

/**
 * 解析分享链接的响应
 * 形状以 viewer ProxyService.ResolveShareResponse 为准，并按 Proxy 端
 * handleResolveShare（share_handlers.go）的实际返回如实补充 require_identity_auth。
 */
export interface ResolveShareResponse {
  owner_node_id: string;
  view_auth_token: string;
  addrs: string[];
  max_downloads?: number;
  expires_at?: string;
  require_identity_auth?: boolean;
}

/** 带服务端响应体的错误（上层依赖 err.responseData 识别 quota_exceeded 等） */
export interface ProxyDiscoveryError extends Error {
  status?: number;
  responseData?: any;
}

export class ProxyDiscovery {
  private proxyBaseUrl: string;

  constructor(proxyBaseUrl: string) {
    // 移除尾部斜杠
    this.proxyBaseUrl = proxyBaseUrl.replace(/\/+$/, '');
  }

  /**
   * 获取 Relay 配置
   * GET {proxyBaseUrl}/api/config/relay
   */
  async getRelayConfig(): Promise<RelayConfig> {
    const response = await fetch(`${this.proxyBaseUrl}/api/config/relay`);

    if (!response.ok) {
      const error = await response.json().catch(() => ({} as any));
      throw new Error(error.error || `获取 Relay 配置失败: ${response.status}`);
    }

    return await response.json();
  }

  /**
   * 获取 Owner 的 P2P 地址
   * GET {proxyBaseUrl}/api/p2p/address/{ownerId}（Bearer 鉴权）
   */
  async getOwnerAddress(ownerId: string, token: string): Promise<string[]> {
    const response = await fetch(`${this.proxyBaseUrl}/api/p2p/address/${ownerId}`, {
      headers: {
        'Authorization': `Bearer ${token}`
      }
    });

    if (!response.ok) {
      throw new Error('获取 Owner 地址失败');
    }

    const data = await response.json() as P2PAddressResponse;
    return data.addrs;
  }

  /**
   * 创建分享（获取 Share Auth JWT）
   * POST {proxyBaseUrl}/api/share/create
   *
   * 错误行为与生产 ProxyService.createShare 一致：401/403/429 等错误抛出
   * 带服务端 error 字段的 Error，并把完整响应体挂在 err.responseData 上
   * （现有调用方依赖 err.responseData 识别 quota_exceeded）。
   */
  async createShare(
    token: string,
    ownerNodeId: string,
    maxDownloads: number = 100,
    expiresIn: number = 7 * 24 * 3600,
    jwt: string,
    notifyStrategy?: 'never' | 'first-open' | 'every-open'
  ): Promise<CreateShareResponse> {
    const response = await fetch(`${this.proxyBaseUrl}/api/share/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${jwt}`
      },
      body: JSON.stringify({
        token,
        owner_node_id: ownerNodeId,
        max_downloads: maxDownloads,
        expires_in: expiresIn,
        require_identity_auth: false,
        // 打开通知策略（阶段 4 服务号推送）；缺省由服务端按 first-open 处理
        ...(notifyStrategy ? { notify_strategy: notifyStrategy } : {})
      })
    });

    if (!response.ok) {
      const error = await response.json();
      // 保留后端返回的完整错误对象，便于上层识别 quota_exceeded
      const err = new Error(error.error || error.message || '创建分享失败') as ProxyDiscoveryError;
      err.responseData = error;
      err.status = response.status;
      throw err;
    }

    return await response.json();
  }

  /**
   * 解析分享链接（viewer 开箱第一步）
   * GET {proxyBaseUrl}/api/share/resolve/{token}
   *
   * identityToken 存在时携带 Authorization Bearer，Proxy 据此签发含用户信息的
   * ViewAuthToken（匿名访问则签发匿名 ViewAuthToken）。
   *
   * 错误语义（HTTP status 原样保留在 err.status，服务端错误文本在 err.message /
   * err.responseData，与 createShare 同款）：
   * - 404 → 分享链接无效或已失效
   * - 410 → 分享已过期 / 下载次数已用完
   * - 503 → Owner 节点暂不在线
   * - 401 → 该分享要求登录后查看（require_identity_auth）
   */
  async resolveShareToken(token: string, identityToken?: string): Promise<ResolveShareResponse> {
    const headers: Record<string, string> = {};
    if (identityToken) {
      headers['Authorization'] = `Bearer ${identityToken}`;
    }

    const response = await fetch(`${this.proxyBaseUrl}/api/share/resolve/${token}`, {
      headers
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({} as any));
      const err = new Error(error.error || error.message || '解析分享链接失败') as ProxyDiscoveryError;
      err.responseData = error;
      err.status = response.status;
      throw err;
    }

    return await response.json();
  }
}
