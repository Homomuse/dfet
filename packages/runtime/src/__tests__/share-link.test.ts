/**
 * share-link 合并模块测试
 * 覆盖：generateV2Link → parseShareLink round trip；d-only fragment 回归（sharer bug）；
 * d+p 旧格式兼容；detectLinkVersion；Router
 */

import { describe, it, expect } from 'vitest';
import {
  ShareLinkEncoder,
  ShareLinkGenerator,
  ShareLinkParser,
  ShareLinkRouter,
  detectLinkVersion
} from '../share-link';
import type { SharePayload } from '../share-link';

const SAMPLE_METADATA = {
  contentList: [
    { contentCID: 'bafy1', fileInfo: { filename: 'a.jpg', size: 100, type: 'image/jpeg' } },
    { contentCID: 'bafy2', fileInfo: { filename: 'b.jpg', size: 200, type: 'image/jpeg' } }
  ]
};

describe('share-link', () => {
  it('generateV2Link → parseShareLink round trip 字段全等', () => {
    const generator = new ShareLinkGenerator('https://example.com');
    const link = generator.generateV2Link(
      'bafyMetadataCID',
      'share_token_123_abc',
      'share_seed_123_xyz',
      SAMPLE_METADATA,
      { expiresIn: 3600_000 }
    );

    expect(link).toContain('https://example.com/s/');
    expect(link).toContain('v=2');
    expect(link).toContain('t=share_token_123_abc');
    expect(link).toContain('#');

    const parsed = ShareLinkParser.parseShareLink(link);
    expect(parsed).not.toBeNull();
    expect(parsed!.version).toBe(2);
    expect(parsed!.token).toBe('share_token_123_abc');
    expect(parsed!.isLegacy).toBe(false);
    expect(parsed!.linkId).toMatch(/^[a-z0-9]{8}$/);

    // data 字段（来自 fragment）
    expect(parsed!.payload.data.metadataCID).toBe('bafyMetadataCID');
    expect(parsed!.payload.data.shareSeed).toBe('share_seed_123_xyz');
    expect(parsed!.payload.data.shareId).toMatch(/^share_\d+_[a-z0-9]{8}$/);
    expect(parsed!.payload.data.nonce).toBeTruthy();
    expect(parsed!.payload.data.checksum).toBeTruthy();

    // preview 字段（来自 query 重建）
    expect(parsed!.payload.preview.title).toBe('2张图片分享');
    expect(parsed!.payload.preview.fileCount).toBe(2);
    expect(parsed!.payload.preview.contentType).toBe('image');
    expect(parsed!.payload.preview.thumbnailUrl).toBeUndefined();
    expect(new URL(link).searchParams.has('thumb')).toBe(false);
    expect(typeof parsed!.payload.preview.expiresAt).toBe('number');
  });

  it('要求显式 baseUrl，不注入默认外部缩略图', () => {
    expect(() => new ShareLinkGenerator(undefined as unknown as string)).toThrow(/baseUrl/);
    expect(() => new ShareLinkGenerator('  ')).toThrow(/baseUrl/);
    const generator = new ShareLinkGenerator('https://example.com/root/');
    const link = generator.generateV2Link('bafyMetadataCID', 'token', 'seed', SAMPLE_METADATA, {
      customPreview: { thumbnailUrl: 'https://example.com/preview.png' }
    });
    expect(new URL(link).searchParams.get('thumb')).toBe('https://example.com/preview.png');
    expect(link).toContain('https://example.com/root/s/');
  });

  it('新 CSPRNG hex 凭证保持 V2 链接 round trip', () => {
    const shareToken = 'share_token_000102030405060708090a0b0c0d0e0f';
    const shareSeed = 'share_seed_0f0e0d0c0b0a09080706050403020100';
    const generator = new ShareLinkGenerator('https://example.com');
    const link = generator.generateV2Link('bafyMetadataCID', shareToken, shareSeed, SAMPLE_METADATA);

    const parsed = ShareLinkParser.parseShareLink(link);
    expect(parsed).not.toBeNull();
    expect(parsed!.version).toBe(2);
    expect(parsed!.token).toBe(shareToken);
    expect(parsed!.payload.data.shareSeed).toBe(shareSeed);
    expect(parsed!.payload.data.metadataCID).toBe('bafyMetadataCID');
  });

  it('d-only 格式 encode → decode 还原（回归 sharer 版 decode 不认自己产出的 bug）', () => {
    const payload: SharePayload = {
      v: 2,
      data: {
        metadataCID: 'bafyMeta',
        shareSeed: 'share_seed_t_r',
        shareId: 'share_1_abcdefgh',
        nonce: '0123456789abcdef0123456789abcdef',
        checksum: '0a1b'
      },
      preview: { title: '将被丢弃的 preview（d-only 不携带）' }
    };

    const encoded = ShareLinkEncoder.encode(payload);
    // d-only：解码后 data 全等，preview 为占位（由 parseV2Link 从 query 补齐）
    const decoded = ShareLinkEncoder.decode(encoded);
    expect(decoded.v).toBe(2);
    expect(decoded.data).toEqual(payload.data);
    expect(decoded.preview.title).toBe('');
  });

  it('d+p 旧格式 decode 兼容', () => {
    // 手工构造旧的完整优化格式（viewer 早期 encode 产出：同时携带 d 与 p）
    const legacyOptimized = {
      v: 2,
      d: { c: 'bafyOld', s: 'share_seed_old', i: 'share_old_x', n: 'nn', h: 'cc' },
      p: { t: '旧标题', d: '旧描述', u: 'https://thumb', a: '老张', f: 3, c: 2, e: 1893456000000 }
    };
    const jsonStr = JSON.stringify(legacyOptimized);
    const utf8 = new TextEncoder().encode(jsonStr);
    const binary = Array.from(utf8, b => String.fromCharCode(b)).join('');
    const encoded = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');

    const decoded = ShareLinkEncoder.decode(encoded);
    expect(decoded.v).toBe(2);
    expect(decoded.data.metadataCID).toBe('bafyOld');
    expect(decoded.data.shareSeed).toBe('share_seed_old');
    expect(decoded.data.shareId).toBe('share_old_x');
    expect(decoded.data.nonce).toBe('nn');
    expect(decoded.data.checksum).toBe('cc');
    expect(decoded.preview.title).toBe('旧标题');
    expect(decoded.preview.description).toBe('旧描述');
    expect(decoded.preview.thumbnailUrl).toBe('https://thumb');
    expect(decoded.preview.sharerName).toBe('老张');
    expect(decoded.preview.fileCount).toBe(3);
    expect(decoded.preview.contentType).toBe('video');
    expect(decoded.preview.expiresAt).toBe(1893456000000);
  });

  it('detectLinkVersion：V2 → 2，废弃 V1 → 1，未知 → 0', () => {
    const generator = new ShareLinkGenerator('https://example.com');
    const v2 = generator.generateV2Link('cid', 'token', 'seed', SAMPLE_METADATA);
    expect(detectLinkVersion(v2)).toBe(2);

    expect(detectLinkVersion('https://example.com/share/bafyX?token=t&seed=s')).toBe(1);
    expect(detectLinkVersion('https://example.com/other')).toBe(0);
    expect(detectLinkVersion('not a url')).toBe(0);
  });

  it('parseShareLink 拒绝 V1 链接（V1 解析路径已移除）', () => {
    const v1 = 'https://example.com/share/bafyX?token=t&seed=s';
    expect(ShareLinkParser.parseShareLink(v1)).toBeNull();
  });

  it('ShareLinkRouter：isShareRoute / handleShareLink / extractShareParams（显式 origin）', () => {
    expect(ShareLinkRouter.isShareRoute('/s/abcd1234')).toBe(true);
    expect(ShareLinkRouter.isShareRoute('/share/bafy')).toBe(true);
    expect(ShareLinkRouter.isShareRoute('/home')).toBe(false);

    const generator = new ShareLinkGenerator('https://example.com');
    const link = generator.generateV2Link('bafyMeta', 'token_t', 'seed_s', SAMPLE_METADATA);
    const url = new URL(link);

    const location = { pathname: url.pathname, search: url.search, hash: url.hash };
    const parsed = ShareLinkRouter.handleShareLink(location, 'https://example.com');
    expect(parsed).not.toBeNull();
    expect(parsed!.payload.data.metadataCID).toBe('bafyMeta');

    const params = ShareLinkRouter.extractShareParams(location, 'https://example.com');
    expect(params).toEqual({
      metadataCID: 'bafyMeta',
      shareToken: 'token_t',
      shareSeed: 'seed_s',
      linkId: url.pathname.split('/').pop(),
      version: 2,
      isLegacy: false
    });
  });
});
