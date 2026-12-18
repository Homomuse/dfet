/**
 * Homomuse V2 分享链接系统（dFET 参考运行时版）
 *
 * 合并自 sharer 与 viewer 两端的 lib/share-link-v2.ts：
 * - encoder：encode 采用 sharer 版（d-only 压缩载荷，preview 走 query）；
 *   decode 采用 viewer 版（同时兼容 d-only 与 d+p 两种 fragment 格式）——
 *   顺带修复了 sharer 版 decode 不认自己 encode 产出的 d-only 格式的 bug
 * - generator：sharer 版 generateV2Link，逐字节保持线上格式
 * - parser/router：viewer 版（parseV2Link 从 query 重建 preview 并合并校验；
 *   handleShareLink/isShareRoute/extractShareParams）
 * - 已删除：LinkMigrationTool（V1 升级）与 generateUpgradeNotice——V1 链接已废弃（PHASE7 D8）；
 *   V1 解析路径（/share/<cid>?token=&seed=）不再保留，parseShareLink 仅接受 V2
 */

// ======================== 数据结构定义 ========================

/**
 * 链接标识符
 */
export interface LinkIdentifier {
  /** 8字符短ID，用于URL路径 */
  shortId: string;
  /** 完整标识符（内部使用） */
  fullId: string;
  /** 创建时间戳 */
  timestamp: number;
  /** 版本标识 */
  version: number;
}

/**
 * V2 分享载荷数据结构
 */
export interface SharePayload {
  /** 版本信息 */
  v: number;

  /** 核心分享数据（敏感信息） */
  data: {
    metadataCID: string;
    shareSeed: string;
    shareId: string;
    nonce?: string;        // 防重放随机数
    checksum?: string;     // 数据完整性校验
  };

  /** 公开展示信息（用于社交预览） */
  preview: {
    title: string;
    description?: string;
    thumbnailUrl?: string;
    sharerName?: string;
    fileCount?: number;
    contentType?: 'image' | 'video' | 'mixed';
    expiresAt?: number;
  };
}

/**
 * 链接生成选项
 */
export interface LinkGenerationOptions {
  /** 版本选择 */
  version?: 'auto' | 2;
  /** 自定义预览信息 */
  customPreview?: {
    title?: string;
    description?: string;
    thumbnailUrl?: string;
    showSharerName?: boolean;
    showFileCount?: boolean;
  };
  /** 基础URL */
  baseUrl?: string;
  /** 过期时间（毫秒） */
  expiresIn?: number;
}

/**
 * 链接解析结果
 */
export interface ParsedShareLink {
  /** 版本信息 */
  version: number;
  /** 链接ID */
  linkId: string;
  /** 访问令牌 */
  token: string;
  /** 解码后的载荷 */
  payload: SharePayload;
  /** 是否为传统格式 */
  isLegacy: boolean;
}

// ======================== Base64URL 编码器 ========================

/**
 * Web3友好的Base64URL编码器
 * 使用URL安全的字符集，避免+/=字符
 */
class ShareLinkEncoder {
  /**
   * 编码载荷为Base64URL字符串（优化版本 - 压缩字段名，仅敏感数据）
   */
  static encode(payload: SharePayload): string {
    try {
      // 创建仅包含敏感数据的载荷结构（压缩字段名）
      const optimizedPayload = {
        v: payload.v,
        d: {
          c: payload.data.metadataCID,
          s: payload.data.shareSeed,
          i: payload.data.shareId,
          ...(payload.data.nonce && { n: payload.data.nonce }),
          ...(payload.data.checksum && { h: payload.data.checksum }),
        }
      } as const;

      const jsonStr = JSON.stringify(optimizedPayload);
      // 先将UTF-8字符串转换为字节数组，再进行base64编码
      const utf8Bytes = new TextEncoder().encode(jsonStr);
      const binaryString = Array.from(utf8Bytes, byte => String.fromCharCode(byte)).join('');
      // 使用btoa进行base64编码，然后转换为URL安全格式
      return btoa(binaryString)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=/g, '');
    } catch (error) {
      throw new Error(`编码失败: ${error instanceof Error ? error.message : '未知错误'}`);
    }
  }

  /**
   * 从Base64URL字符串解码载荷（支持 d-only 与 d+p 两种优化格式及标准格式）
   */
  static decode(encoded: string): SharePayload {
    try {
      // 恢复padding并转换回标准base64
      const padded = encoded + '='.repeat((4 - encoded.length % 4) % 4);
      const base64 = padded.replace(/-/g, '+').replace(/_/g, '/');
      const binaryString = atob(base64);
      // 将二进制字符串转换回UTF-8字节数组，再解码为字符串
      const utf8Bytes = new Uint8Array(binaryString.length);
      for (let i = 0; i < binaryString.length; i++) {
        utf8Bytes[i] = binaryString.charCodeAt(i);
      }
      const jsonStr = new TextDecoder().decode(utf8Bytes);
      const rawPayload = JSON.parse(jsonStr);

      // 检查是否为仅敏感数据的优化格式（混合架构）
      if (rawPayload.d && !rawPayload.p) {
        // 仅包含 data，preview 需要由上层从查询参数中补齐
        const payload: SharePayload = {
          v: rawPayload.v,
          data: {
            metadataCID: rawPayload.d.c,
            shareSeed: rawPayload.d.s,
            shareId: rawPayload.d.i,
            nonce: rawPayload.d.n,
            checksum: rawPayload.d.h,
          },
          // 占位，解析器会覆盖
          preview: { title: '' }
        };
        return payload;
      }

      // 旧的完整优化格式（兼容）
      if (rawPayload.d && rawPayload.p) {
        const payload: SharePayload = {
          v: rawPayload.v,
          data: {
            metadataCID: rawPayload.d.c,
            shareSeed: rawPayload.d.s,
            shareId: rawPayload.d.i,
            nonce: rawPayload.d.n,
            checksum: rawPayload.d.h,
          },
          preview: {
            title: rawPayload.p.t,
            description: rawPayload.p.d,
            thumbnailUrl: rawPayload.p.u,
            sharerName: rawPayload.p.a,
            fileCount: rawPayload.p.f,
            contentType: rawPayload.p.c === 1 ? 'image' : rawPayload.p.c === 2 ? 'video' : rawPayload.p.c === 3 ? 'mixed' : undefined,
            expiresAt: rawPayload.p.e,
          }
        };
        return payload;
      }

      // 标准格式
      if (!rawPayload.v || !rawPayload.data) {
        throw new Error('载荷格式无效');
      }
      return rawPayload as SharePayload;
    } catch (error) {
      throw new Error(`解码失败: ${error instanceof Error ? error.message : '未知错误'}`);
    }
  }

  /**
   * 验证载荷完整性
   */
  static validatePayload(payload: SharePayload): boolean {
    try {
      // 检查必需字段
      if (!payload.v || !payload.data || !payload.preview) {
        return false;
      }

      if (!payload.data.metadataCID || !payload.data.shareSeed || !payload.data.shareId) {
        return false;
      }

      if (!payload.preview.title) {
        return false;
      }

      // 检查版本兼容性
      if (payload.v < 1 || payload.v > 2) {
        return false;
      }

      return true;
    } catch {
      return false;
    }
  }
}

// ======================== 链接生成器 ========================

/**
 * V2 分享链接生成器
 */
class ShareLinkGenerator {
  private baseUrl: string;

  constructor(baseUrl: string) {
    if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
      throw new Error('baseUrl 必须显式配置');
    }
    this.baseUrl = baseUrl.trim().replace(/\/+$/, '');
  }

  /**
   * 生成8字符短ID
   */
  generateShortId(): string {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let result = '';
    for (let i = 0; i < 8; i++) {
      result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result;
  }

  /**
   * 创建预览数据
   */
  createPreviewData(
    metadata: any,
    options: LinkGenerationOptions = {}
  ): SharePayload['preview'] {
    const { customPreview } = options;

    // 从元数据中提取信息
    const contentList = metadata.contentList || [];
    const fileCount = contentList.length;

    // 判断内容类型
    let contentType: 'image' | 'video' | 'mixed' = 'mixed';
    if (fileCount > 0) {
      const types = contentList.map((item: any) => item.fileInfo?.type || '');
      const imageCount = types.filter((type: string) => type.startsWith('image/')).length;
      const videoCount = types.filter((type: string) => type.startsWith('video/')).length;

      if (imageCount === fileCount) contentType = 'image';
      else if (videoCount === fileCount) contentType = 'video';
    }

    // 生成默认标题
    let defaultTitle = '分享的内容';
    if (contentType === 'image') {
      defaultTitle = fileCount > 1 ? `${fileCount}张图片分享` : '图片分享';
    } else if (contentType === 'video') {
      defaultTitle = fileCount > 1 ? `${fileCount}个视频分享` : '视频分享';
    } else if (fileCount > 1) {
      defaultTitle = `${fileCount}个文件分享`;
    }

    // 生成默认描述
    let defaultDescription = '点击查看分享的内容';
    if (fileCount > 1) {
      defaultDescription = `包含${fileCount}个文件，点击查看详情`;
    }

    return {
      title: customPreview?.title || defaultTitle,
      description: customPreview?.description || defaultDescription,
      thumbnailUrl: customPreview?.thumbnailUrl,
      fileCount: customPreview?.showFileCount !== false ? fileCount : undefined,
      contentType,
      expiresAt: options.expiresIn ? Date.now() + options.expiresIn : undefined,
    };
  }

  /**
   * 生成V2分享链接
   */
  generateV2Link(
    metadataCID: string,
    shareToken: string,
    shareSeed: string,
    metadata: any,
    options: LinkGenerationOptions = {}
  ): string {
    try {
      // 生成邀请标识符
      const shortId = this.generateShortId();
      const timestamp = Date.now();

      // 创建载荷
      const payload: SharePayload = {
        v: 2,
        data: {
          metadataCID,
          shareSeed,
          shareId: `share_${timestamp}_${shortId}`,
          nonce: this.generateNonce(),
          checksum: this.calculateChecksum({ metadataCID, shareSeed })
        },
        preview: this.createPreviewData(metadata, options)
      };

      // 编码载荷
      const encodedPayload = ShareLinkEncoder.encode(payload);

      // 构建V2链接（混合架构：公开信息进查询，敏感信息进fragment）
      const url = new URL(`${this.baseUrl}/s/${shortId}`);
      url.searchParams.set('v', '2');
      url.searchParams.set('t', shareToken);
      // 公开预览信息放入查询参数（便于社交平台抓取）
      const p = payload.preview;
      if (p.title) url.searchParams.set('title', p.title);
      if (p.description) url.searchParams.set('desc', p.description);
      if (typeof p.fileCount === 'number') url.searchParams.set('count', String(p.fileCount));
      if (p.contentType) {
        const type = p.contentType === 'image' ? 1 : p.contentType === 'video' ? 2 : 3;
        url.searchParams.set('type', String(type));
      }
      if (p.thumbnailUrl) url.searchParams.set('thumb', p.thumbnailUrl);
      if (p.expiresAt) url.searchParams.set('exp', String(p.expiresAt));
      // 敏感信息放入 fragment
      url.hash = encodedPayload;

      return url.toString();
    } catch (error) {
      throw new Error(`生成V2链接失败: ${error instanceof Error ? error.message : '未知错误'}`);
    }
  }

  /**
   * 生成防重放随机数
   */
  private generateNonce(): string {
    const array = new Uint8Array(16);
    crypto.getRandomValues(array);
    return Array.from(array, byte => byte.toString(16).padStart(2, '0')).join('');
  }

  /**
   * 计算数据校验和
   */
  private calculateChecksum(data: any): string {
    const jsonStr = JSON.stringify(data);
    const encoder = new TextEncoder();
    const dataBytes = encoder.encode(jsonStr);

    // 简单的校验和算法（实际项目中可以使用更强的哈希算法）
    let checksum = 0;
    for (let i = 0; i < dataBytes.length; i++) {
      checksum = (checksum + dataBytes[i]) % 65536;
    }

    return checksum.toString(16).padStart(4, '0');
  }
}

// ======================== 链接解析器 ========================

/**
 * V2 分享链接解析器（V1 已废弃，不再解析）
 */
class ShareLinkParser {
  /**
   * 解析分享链接（仅支持 V2；V1 链接已废弃，返回 null）
   */
  static parseShareLink(shareUrl: string): ParsedShareLink | null {
    try {
      const url = new URL(shareUrl);
      const version = url.searchParams.get('v');

      // 仅接受 V2 链接
      if (version === '2' || url.pathname.startsWith('/s/')) {
        return this.parseV2Link(url);
      }
      return null;
    } catch (error) {
      console.error('[ERROR] 链接解析失败:', error);
      return null;
    }
  }

  /**
   * 解析V2链接
   */
  private static parseV2Link(url: URL): ParsedShareLink | null {
    try {
      // 提取基本参数
      const pathParts = url.pathname.split('/');
      const linkId = pathParts[pathParts.length - 1];
      const token = url.searchParams.get('t');
      const encodedPayload = url.hash.substring(1); // 移除#前缀

      if (!linkId || !token || !encodedPayload) {
        throw new Error('V2链接参数不完整');
      }

      // 解码载荷（仅敏感数据）
      const payload = ShareLinkEncoder.decode(encodedPayload);

      // 从查询参数提取公开预览信息
      const title = url.searchParams.get('title') || '';
      const description = url.searchParams.get('desc') || undefined;
      const fileCount = url.searchParams.get('count');
      const type = url.searchParams.get('type');
      const thumb = url.searchParams.get('thumb') || undefined;
      const exp = url.searchParams.get('exp');

      const preview = {
        title,
        description,
        thumbnailUrl: thumb,
        fileCount: fileCount ? Number(fileCount) : undefined,
        contentType: type === '1' ? 'image' : type === '2' ? 'video' : type === '3' ? 'mixed' : undefined,
        expiresAt: exp ? Number(exp) : undefined,
      } as SharePayload['preview'];

      const merged: SharePayload = { v: payload.v, data: payload.data, preview };

      // 验证载荷（混合架构）
      if (!merged.data.metadataCID || !merged.data.shareSeed || !merged.data.shareId || !merged.preview.title) {
        throw new Error('载荷验证失败');
      }

      return {
        version: 2,
        linkId,
        token,
        payload: merged,
        isLegacy: false
      };
    } catch (error) {
      console.error('[ERROR] 链接解析失败:', error);
      return null;
    }
  }

  /**
   * 提取预览数据
   */
  static extractPreviewData(payload: SharePayload): SharePayload['preview'] {
    return payload.preview;
  }

  /**
   * 检查链接是否过期
   */
  static isExpired(payload: SharePayload): boolean {
    if (!payload.preview.expiresAt) {
      return false;
    }
    return Date.now() > payload.preview.expiresAt;
  }
}

// ======================== 版本检测 ========================

/**
 * 检测链接版本（2 = V2，1 = 已废弃的 V1，0 = 未知格式）
 */
export function detectLinkVersion(shareUrl: string): number {
  try {
    const url = new URL(shareUrl);
    const version = url.searchParams.get('v');

    if (version === '2' || url.pathname.startsWith('/s/')) {
      return 2;
    } else if (url.pathname.includes('/share/') && url.searchParams.has('token')) {
      return 1;
    }

    return 0; // 未知格式
  } catch {
    return 0;
  }
}

// ======================== 路由处理器 ========================

/** 类 React Router location 的最小结构 */
export interface ShareLinkLocation {
  pathname: string;
  search: string;
  hash: string;
}

/**
 * V2 链接路由处理器
 */
class ShareLinkRouter {
  /**
   * 处理分享链接路由
   * @param location 类 React Router 的 location 对象（pathname/search/hash）
   * @param origin 站点源（可选；不传时在浏览器环境回退 window.location.origin）
   */
  static handleShareLink(location: ShareLinkLocation, origin?: string): ParsedShareLink | null {
    try {
      const effectiveOrigin = origin
        || (typeof window !== 'undefined' && window.location ? window.location.origin : '');
      const fullUrl = `${effectiveOrigin}${location.pathname}${location.search}${location.hash}`;
      return ShareLinkParser.parseShareLink(fullUrl);
    } catch (error) {
      console.error('[ERROR] 路由处理失败:', error);
      return null;
    }
  }

  /**
   * 从当前URL提取分享参数
   */
  static extractShareParams(location: ShareLinkLocation, origin?: string): {
    metadataCID?: string;
    shareToken?: string;
    shareSeed?: string;
    linkId?: string;
    version: number;
    isLegacy: boolean;
  } | null {
    const parsed = this.handleShareLink(location, origin);
    if (!parsed) {
      return null;
    }

    return {
      metadataCID: parsed.payload.data.metadataCID,
      shareToken: parsed.token,
      shareSeed: parsed.payload.data.shareSeed,
      linkId: parsed.linkId,
      version: parsed.version,
      isLegacy: parsed.isLegacy
    };
  }

  /**
   * 检查是否为分享链接路由
   */
  static isShareRoute(pathname: string): boolean {
    return pathname.startsWith('/share/') || pathname.startsWith('/s/');
  }
}

// ======================== 导出 ========================

export {
  ShareLinkEncoder,
  ShareLinkGenerator,
  ShareLinkParser,
  ShareLinkRouter
};
