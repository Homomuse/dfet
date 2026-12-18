/**
 * OPRF HTTP 客户端（dFET 参考运行时版）
 *
 * 合并 Sharer／Viewer 的 OPRF HTTP 客户端行为及 intent 透传。
 * 行为差异（有意为之）：
 * - 数学内核替换为 @dfet/core 的 hashToGroup/blind/unblind/finalizeKey，
 *   删除文件内自带的重复实现；数学语义与生产逐字节一致（同一 libsodium 运算序列）
 * - onProgress 回调从文案字符串改为结构化 (step, phase)——文案归上层
 *   （现状的字符串匹配已在生产失效两处）
 * - initialize() 不再要求 window.sodium 预置：通过 dfet-core 的 loader 就绪探测完成初始化
 * - requestEvaluation/generateShareKey 改为 options 对象签名（原位置参数过多）；
 *   线上报文字段保持逐字节一致：POST {proxyBaseUrl}/oprf，
 *   body {request_id?, blinded_element(base64), share_token, timeout, intent?, jwt?, user_id?, nickname?}
 *   （request_id/intent/jwt/user_id/nickname 仅在传入时携带；intent 是 viewer 的线上行为差异，必须保留透传）
 */

import {
  hashToGroup as coreHashToGroup,
  blind as coreBlind,
  unblind as coreUnblind,
  finalizeKey as coreFinalizeKey
} from '@dfet/core';

export interface OPRFBlindingResult {
  blindScalar: string;      // Base64编码的盲化标量
  blindedElement: string;   // Base64编码的盲化元素
  inputElement: string;     // Base64编码的输入元素（调试用）
}

export interface OPRFEvaluationRequest {
  request_id?: string;
  blinded_element: string;
  share_token: string;
  timeout?: number;
  intent?: 'PLAY' | 'DOWNLOAD';
  jwt?: string;
  user_id?: string;
  nickname?: string;
  /** F5 · per-share 匿名 ID（报信去重维度；非安全机制，客户端生成即可） */
  anon_id?: string;
}

export interface OPRFEvaluationResponse {
  success: boolean;
  request_id: string;
  result?: string;
  error?: string;
}

/** 结构化进度回调：step 1=blind 2=evaluate 3=unblind 4=finalize */
export type OPRFProgressPhase = 'blind' | 'evaluate' | 'unblind' | 'finalize';
export type OPRFProgressCallback = (step: 1 | 2 | 3 | 4, phase: OPRFProgressPhase) => void;

export interface OPRFEvaluationOptions {
  /** 超时时间（秒），默认 30 */
  timeout?: number;
  /** 操作令牌（Share Auth JWT / View Auth JWT），携带时放入 Authorization: Bearer 头 */
  authToken?: string;
  /** Viewer 行为差异：播放/下载意图（线上必须透传） */
  intent?: 'PLAY' | 'DOWNLOAD';
  /** 请求 ID（可选，仅传入时携带） */
  requestId?: string;
  /** 显式 JWT（可选，仅传入时携带；Proxy 缺省用 Authorization token 填充） */
  jwt?: string;
  /** 登录用户 ID（可选，仅传入时携带） */
  userId?: string;
  /** 登录用户昵称（可选，仅传入时携带） */
  nickname?: string;
  /** F5 · per-share 匿名 ID（可选，仅传入时携带；报信按 shareToken+(userId‖anonId) 去重） */
  anonId?: string;
}

export interface OPRFShareKeyOptions extends OPRFEvaluationOptions {
  onProgress?: OPRFProgressCallback;
}

export class OPRFClient {
  private isInitialized: boolean = false;

  /**
   * 初始化加密库（通过 dfet-core 的 libsodium loader 做就绪探测）
   */
  public async initialize(): Promise<void> {
    try {
      // 触发一次真实的群运算，确保 dfet-core 的 libsodium 已就绪
      await coreHashToGroup('__oprf_init_probe__');
      this.isInitialized = true;
    } catch (error) {
      console.error('[ERROR] 加密库初始化失败:', error);
      throw new Error(`加密库初始化失败: ${error instanceof Error ? error.message : '未知错误'}`);
    }
  }

  /**
   * 确保已初始化
   */
  private ensureInitialized(): void {
    if (!this.isInitialized) {
      throw new Error('钥匙服务还没准备好，请刷新页面后重试。');
    }
  }

  /**
   * 兼容编码函数 - 将 Uint8Array 转为 Base64
   */
  private bufferToBase64(data: Uint8Array): string {
    return btoa(String.fromCharCode(...data));
  }

  /**
   * 兼容编码函数 - 将 Base64 转为 Uint8Array
   */
  private bufferFromBase64(data: string): Uint8Array {
    return Uint8Array.from(atob(data), c => c.charCodeAt(0));
  }

  /**
   * 客户端盲化过程
   * @param shareSeed 分享种子
   * @returns 盲化结果
   */
  public async blind(shareSeed: string): Promise<OPRFBlindingResult> {
    this.ensureInitialized();

    try {
      // 1. 将 shareSeed 哈希到群元素
      const inputElement = await coreHashToGroup(shareSeed);

      // 2. 生成随机盲化标量并计算盲化元素 = blindScalar * inputElement
      const { blindedElement, blindScalar } = await coreBlind(inputElement);

      return {
        blindScalar: this.bufferToBase64(blindScalar),
        blindedElement: this.bufferToBase64(blindedElement),
        inputElement: this.bufferToBase64(inputElement)
      };
    } catch (error) {
      console.error('[ERROR] 密钥协商盲化失败:', error);
      throw new Error(`盲化计算失败: ${error instanceof Error ? error.message : '未知错误'}`);
    }
  }

  /**
   * 客户端解盲过程
   * @param evaluationBase64 服务器评估结果（Base64）
   * @param blindScalarBase64 盲化标量（Base64）
   * @returns 解盲结果（Base64）
   */
  public async unblind(evaluationBase64: string, blindScalarBase64: string): Promise<string> {
    this.ensureInitialized();

    try {
      const evaluation = this.bufferFromBase64(evaluationBase64);
      const blindScalar = this.bufferFromBase64(blindScalarBase64);

      // dfet-core 内核：验证评估点/结果点有效性 + 逆元解盲（与生产语义一致）
      const result = await coreUnblind(evaluation, blindScalar);

      return this.bufferToBase64(result);
    } catch (error) {
      console.error('[ERROR] 密钥协商去盲失败:', error);
      throw new Error(`解盲计算失败: ${error instanceof Error ? error.message : '未知错误'}`);
    }
  }

  /**
   * 最终密钥生成
   * @param shareSeed 分享种子
   * @param unblindedElementBase64 解盲结果（Base64）
   * @returns 最终密钥（Base64，32字节）
   */
  public async finalizeKey(shareSeed: string, unblindedElementBase64: string): Promise<string> {
    this.ensureInitialized();

    try {
      const unblindedElement = this.bufferFromBase64(unblindedElementBase64);

      // dfet-core 内核：len(seed)||seed||len(element)||element||"Finalize" → SHA-512 → 前32字节
      const finalKey = await coreFinalizeKey(shareSeed, unblindedElement);

      return this.bufferToBase64(finalKey);
    } catch (error) {
      console.error('[ERROR] 密钥协商生成失败:', error);
      throw new Error(`密钥生成失败: ${error instanceof Error ? error.message : '未知错误'}`);
    }
  }

  /**
   * 发送OPRF评估请求到代理服务器
   * @param blindedElement 盲化元素（Base64）
   * @param shareToken 分享Token
   * @param proxyBaseUrl 代理服务器URL
   * @param options 可选参数（timeout/authToken/intent/requestId/jwt/userId/nickname）
   * @returns 评估结果（Base64）
   */
  public async requestEvaluation(
    blindedElement: string,
    shareToken: string,
    proxyBaseUrl: string,
    options: OPRFEvaluationOptions = {}
  ): Promise<string> {
    try {
      const request: OPRFEvaluationRequest = {
        blinded_element: blindedElement,
        share_token: shareToken,
        timeout: options.timeout ?? 30
      };
      // 可选字段仅在传入时携带（保持线上报文逐字节一致）
      if (options.requestId) request.request_id = options.requestId;
      if (options.intent) request.intent = options.intent;
      if (options.jwt) request.jwt = options.jwt;
      if (options.userId) request.user_id = options.userId;
      if (options.nickname) request.nickname = options.nickname;
      if (options.anonId) request.anon_id = options.anonId;

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      };

      if (options.authToken) {
        headers['Authorization'] = `Bearer ${options.authToken}`;
      }

      const response = await fetch(`${proxyBaseUrl}/oprf`, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(request),
        mode: 'cors'
      });

      if (!response.ok) {
        throw new Error(`代理服务器响应错误: ${response.status} ${response.statusText}`);
      }

      const result: OPRFEvaluationResponse = await response.json();

      if (!result.success) {
        throw new Error(`Momo 核对身份失败: ${result.error}`);
      }

      if (!result.result) {
        throw new Error('没有收到 Momo 的回应，请刷新后再试。');
      }

      return result.result;

    } catch (error) {
      console.error('[ERROR] 密钥协商请求失败:', error);

      // 提供更详细的错误信息
      if (error instanceof TypeError && error.message === 'Failed to fetch') {
        throw new Error(`网络连接失败: 无法连接到代理服务器 ${proxyBaseUrl}。可能原因：CORS策略、网络连接问题或服务器不可达`);
      } else if (error instanceof Error) {
        throw new Error(`代理服务器请求失败: ${error.message}`);
      } else {
        throw new Error(`代理服务器请求失败: 未知错误`);
      }
    }
  }

  /**
   * 完整的OPRF流程：生成ShareKey
   * @param shareSeed 分享种子
   * @param shareToken 分享Token
   * @param proxyBaseUrl 代理服务器URL
   * @param options 可选参数（含结构化 onProgress 回调）
   * @returns 最终的ShareKey（Base64）
   */
  public async generateShareKey(
    shareSeed: string,
    shareToken: string,
    proxyBaseUrl: string,
    options: OPRFShareKeyOptions = {}
  ): Promise<string> {
    const { onProgress, ...evalOptions } = options;
    try {
      // 1. 客户端盲化
      onProgress?.(1, 'blind');
      const blindingResult = await this.blind(shareSeed);

      // 2. 发送评估请求（不发送shareSeed）
      onProgress?.(2, 'evaluate');
      const evaluationResult = await this.requestEvaluation(
        blindingResult.blindedElement,
        shareToken,
        proxyBaseUrl,
        evalOptions
      );

      // 3. 客户端解盲
      onProgress?.(3, 'unblind');
      const unblindedResult = await this.unblind(evaluationResult, blindingResult.blindScalar);

      // 4. 生成最终密钥
      onProgress?.(4, 'finalize');
      const finalKey = await this.finalizeKey(shareSeed, unblindedResult);

      return finalKey;

    } catch (error) {
      console.error('[ERROR] 密钥协商流程失败:', error);
      throw error;
    }
  }

  /**
   * 生成随机的分享种子
   */
  public generateShareSeed(): string {
    return this.generateCredential('share_seed_');
  }

  /**
   * 生成随机的分享Token
   */
  public generateShareToken(): string {
    return this.generateCredential('share_token_');
  }

  private generateCredential(prefix: 'share_seed_' | 'share_token_'): string {
    const cryptoApi = globalThis.crypto;
    if (!cryptoApi || typeof cryptoApi.getRandomValues !== 'function') {
      throw new Error('安全随机源不可用，无法生成分享凭证');
    }

    const random = new Uint8Array(16);
    cryptoApi.getRandomValues(random);
    const encoded = Array.from(random, byte => byte.toString(16).padStart(2, '0')).join('');
    return `${prefix}${encoded}`;
  }
}
