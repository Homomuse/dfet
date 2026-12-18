/**
 * P2P 客户端（dFET 参考运行时版）
 *
 * 上传与下载行为分别对齐 Homomuse Sharer／Viewer 的 P2PClient。
 *
 * 行为差异（有意为之）：
 * - init 接受显式配置（构造参数 P2PClientConfig.relayMultiaddr 或 init(relayAddr) 实参），
 *   不读取任何 window 全局变量（viewer 版的 window.HOMOMUSE_P2P_TARGET 与通用 call() 不搬迁）
 * - 各操作保持参数化（ownerMultiaddr / authToken 逐参传入），与 sharer 版一致
 * - 单例 getInstance() 保留（仅为便捷构造，配置仍须显式传入）；也允许直接 new P2PClient(config)
 *
 * AUTH 合流语义（sharer 隐式握手 × viewer 显式握手 的共存方式）：
 * - 上传路径（隐式）：getAuthenticatedStream(owner, token) 在新建流时立即 AUTH，
 *   并缓存 lastAuthToken/lastTargetCid；存活流复用时不再重复 AUTH（sharer 语义不变）。
 * - 下载路径（显式）：performAuth(owner, token, targetCid?) 是公开握手（viewer 开箱流程：
 *   connect 后显式调用），无论流新旧都发送 AUTH 并缓存凭据；
 *   各下载操作经 ensureStream 建流，新流上若存在缓存凭据则自动重 AUTH（viewer 语义不变）。
 * - 两条路径共用同一份流缓存（stream/streamOwner）与凭据缓存（lastAuthToken/lastTargetCid），
 *   任一路径成功的 AUTH 都会刷新凭据缓存，断流重建时对另一路径同样生效。
 * - 下载操作全部经 withStreamLock 串行化（单流复用下并发读写会导致帧错乱）；
 *   上传操作维持 sharer 原样（其调用方本身串行），不加锁。
 */

import { createHelia } from 'helia';
import { createLibp2p } from 'libp2p';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { identify } from '@libp2p/identify';
import { ping } from '@libp2p/ping';
import { webSockets } from '@libp2p/websockets';
import { webRTC } from '@libp2p/webrtc';
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import { multiaddr } from '@multiformats/multiaddr';
import { buildRequest, parseResponse } from './protocol-message';
import type { GetInfoResult, DownloadRangeResult, VerifyCreatorResult, AuthResult, ShareStatsAggregated } from './types';

export const PROTOCOL = '/homomuse/block-transfer/2.1.0';

// 注：helia/libp2p 的泛型服务映射（DefaultLibp2pServices vs 实际 {identify, ping}）
// 与多副本 @libp2p/interface 的具名类型会让 tsc 陷入无意义的类型体操；
// 这两个字段是私有实现细节（不暴露于公共 API），与原 sharer 代码的宽松风格保持一致。
/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * P2PClient 显式配置
 */
export interface P2PClientConfig {
    /** Relay 节点的完整 multiaddr（初始化时自动 dial；也可在 init(relayAddr) 时传入覆盖） */
    relayMultiaddr?: string;
    /** WebRTC ICE 服务器列表；缺省为空，公共服务只能由部署方显式配置。 */
    iceServers?: RTCIceServer[];
}

export class P2PClient {
    private helia: any = null;
    private node: any = null;
    private stream: any = null;
    private streamOwner: string | null = null;
    private lastAuthToken: string | null = null;
    private lastTargetCid: string | null = null;
    /** 单流复用下的请求队列：确保同一 stream 上不会并发读写导致响应错乱（下载侧） */
    private requestQueue: Promise<any> = Promise.resolve();
    private static instance: P2PClient;
    private loggedPeers: Set<string> = new Set(); // 已打印过连接日志的 peerId
    private config: P2PClientConfig;

    constructor(config: P2PClientConfig = {}) {
        this.config = config;
    }

    static getInstance(config: P2PClientConfig = {}) {
        if (!P2PClient.instance) {
            P2PClient.instance = new P2PClient(config);
        }
        return P2PClient.instance;
    }

    async init(relayAddr?: string) {
        if (this.helia) return;

        const libp2p = await createLibp2p({
            addresses: {
                listen: [
                    '/p2p-circuit',
                    '/webrtc'
                ]
            },
            transports: [
                webSockets(),
                webRTC({
                    rtcConfiguration: {
                        iceServers: this.config.iceServers ?? [],
                        iceCandidatePoolSize: 10,      // 预先收集候选
                        iceTransportPolicy: 'all',     // 尝试所有候选（IPv4 + IPv6）
                        bundlePolicy: 'max-bundle',    // 优化连接建立
                        rtcpMuxPolicy: 'require'       // 强制复用端口
                    }
                }),
                circuitRelayTransport({ discoverRelays: 1 } as any)
            ],
            connectionEncrypters: [noise()],
            // 流窗口：默认初始 256KB 在 WAN 高 RTT（5G 直连 50–150ms）下起始天花板
            // 仅 ~14–40Mbps，且翻倍增长依赖"数据 4 RTT 内持续到达"（stream.js sendWindowUpdate）——
            // node-datachannel 供块端丢包时满足不了，信用滚不起来，视频码率一冲高压线即卡
            // （2026-10-14 外网实测定位）。预发 4MB 起步信用（4MB/100ms ≈ 320Mbps，远超线速），
            // 上限维持包内默认 16MB。对端（Owner）未调时不影响正确性，只是 credit 仍按对端授予值走。
            streamMuxers: [yamux({
                streamOptions: {
                    initialStreamWindowSize: 4 * 1024 * 1024,
                    maxStreamWindowSize: 16 * 1024 * 1024
                }
            })],
            connectionGater: {
                denyDialMultiaddr: () => false
            },
            services: {
                identify: identify(),
                ping: ping()
            }
        });

        const helia = await createHelia({ libp2p });
        this.helia = helia;
        this.node = helia.libp2p;
        const node = this.node;

        // 连接到 Relay（验证成功的关键步骤）
        const effectiveRelayAddr = relayAddr || this.config.relayMultiaddr;
        if (effectiveRelayAddr) {
            try {
                const ma = multiaddr(effectiveRelayAddr);
                await node.dial(ma);
            } catch (error) {
                console.error(`[ERROR] 中继连接失败:`, error);
            }
        }

        // 监听连接事件（详细版）
        node.addEventListener('connection:open', (event: any) => {
            const conn = event.detail;
            if (!conn || !conn.remotePeer) return;

            const remotePeer = conn.remotePeer.toString();
            const remoteAddr = conn.remoteAddr?.toString() || 'unknown';

            // 去重：同一 peerId 只打印一次连接日志
            if (!this.loggedPeers.has(remotePeer)) {
                this.loggedPeers.add(remotePeer);
                let connType = '未知';
                if (remoteAddr.includes('/webrtc') && !remoteAddr.includes('/p2p-circuit/webrtc')) {
                    connType = 'WebRTC 直连 ✅';
                } else if (remoteAddr.includes('/p2p-circuit/webrtc')) {
                    connType = 'WebRTC over Relay';
                } else if (remoteAddr.includes('p2p-circuit')) {
                    connType = 'Circuit Relay';
                }
                // 已建立连接
            }
        });
    }

    /**
     * 判断 P2PClient 是否已完成底层 libp2p 节点初始化
     */
    isReady(): boolean {
        return !!this.node;
    }

    /**
     * 重置到某个 Owner 的连接（关闭流并 hangUp），用于从坏状态恢复
     */
    async reset(ownerMultiaddr?: string): Promise<void> {
        await this.closeStream();
        if (this.node && ownerMultiaddr) {
            try {
                await this.node.hangUp(multiaddr(ownerMultiaddr));
            } catch {
                // 忽略 hangUp 错误
            }
        }
    }

    /**
     * 确保已初始化并完成到 Owner 的预热连接
     * 供上传服务在首次上传前兜底调用
     */
    async ensureConnection(relayAddr: string, ownerMultiaddr: string): Promise<boolean> {
        if (!this.node) {
            await this.init(relayAddr);
        }
        return this.connect(ownerMultiaddr);
    }

    async connect(ownerMultiaddr: string, timeoutMs = 30000): Promise<boolean> {
        if (!this.node) await this.init();

        const ma = multiaddr(ownerMultiaddr);

        try {
            // 使用 ping 服务触发连接建立，包含 ICE 候选收集和 SDP 交换
            const services = this.node!.services as any;
            const latency = await services.ping.ping(ma, {
                signal: AbortSignal.timeout(timeoutMs)
            });


            // 检查连接详情 - 获取所有连接并筛选与目标 peer 的连接
            const allConnections = this.node!.getConnections();
            // 从 multiaddr 中提取 PeerId（最后一个 /p2p/ 后面的部分）
            const peerIdStr = ma.toString().split('/p2p/').pop();
            const targetConnections = allConnections.filter((conn: any) =>
                conn.remotePeer.toString() === peerIdStr
            );

            if (targetConnections.length > 0) {
                const conn = targetConnections[0];
                const addr = conn.remoteAddr.toString();
                if (addr.includes('/webrtc') && !addr.includes('p2p-circuit')) {
                } else {
                }
            }

            return true;
        } catch (error) {
            console.error(`[ERROR] 连接失败:`, error);
            // 清理可能留下的半开连接，避免后续复用坏连接
            await this.closeStream();
            try {
                await this.node!.hangUp(ma);
            } catch {
                // 忽略 hangUp 错误
            }
            return false;
        }
    }

    /**
     * 在流上执行 Auth 握手
     */
    private async performAuthOnStream(stream: any, token: string, targetCid?: string): Promise<AuthResult> {
        await buildRequest(stream, {
            operation: 'AUTH',
            version: '2.1.0',
            headers: {},
            body: {
                token: token,
                target_cid: targetCid // Viewer 场景可能需要
            }
        });
        const response = await parseResponse(stream);
        if (response.status !== 'OK') {
            throw new Error(`Auth failed: ${response.headers['Error-Message'] || 'Unknown error'}`);
        }
        // (a)-lite：新 Owner 在响应体携带当前 allowDownload；旧 Owner 无此字段 → undefined
        const body = response.body ?? {};
        return { allowDownload: typeof body.allowDownload === 'boolean' ? body.allowDownload : undefined };
    }

    /**
     * 获取已认证的流 (复用或新建)
     */
    private async getAuthenticatedStream(ownerMultiaddr: string, authToken: string): Promise<any> {
        if (!this.node) await this.init();

        const ma = multiaddr(ownerMultiaddr);

        // 检查流是否有效且是同一个 Owner
        if (!this.stream || this.streamOwner !== ownerMultiaddr) {
            if (this.stream) await this.closeStream();

            try {
                this.stream = await this.node!.dialProtocol(ma, PROTOCOL, {
                    signal: AbortSignal.timeout(60000)
                });
                this.streamOwner = ownerMultiaddr;
            } catch (error) {
                // dialProtocol 失败时确保不保留无效流引用
                await this.closeStream();
                throw error;
            }

            // 新流必须先握手
            try {
                await this.performAuthOnStream(this.stream, authToken);
                // 与 viewer 版合流：缓存凭据，断流重建后由 ensureStream 自动重 AUTH
                this.lastAuthToken = authToken;
                this.lastTargetCid = null;
            } catch (error) {
                console.error('[ERROR] 鉴权握手失败，关闭流');
                await this.closeStream();
                throw error;
            }
        }
        return this.stream;
    }

    /**
     * 关闭当前缓存的流
     */
    async closeStream() {
        if (this.stream) {
            try { await this.stream.close(); } catch {}
            this.stream = null;
            this.streamOwner = null;
        }
    }

    /** 关闭主流、下载流池和底层 libp2p 节点，释放 Node 进程持有的全部传输资源。 */
    async close(): Promise<void> {
        await this.closeStream();
        const poolStreams = this.downloadPool.flatMap((slot) => slot ? [slot.stream] : []);
        this.downloadPool = [];
        this.poolCursor = 0;
        this.lastAuthToken = null;
        this.lastTargetCid = null;
        this.loggedPeers.clear();
        await Promise.allSettled(poolStreams.map((stream) => stream.close()));

        const helia = this.helia;
        const node = this.node;
        this.helia = null;
        this.node = null;
        if (helia) {
            await helia.stop();
        } else if (node) {
            await node.stop();
        }
    }

    /**
     * 串行化所有 stream 读写操作（上传与下载两侧）。
     * P2PClient 复用单条 libp2p stream，并发请求会导致 request/response 帧错乱，
     * 从而抛出 `Invalid response: ` 等错误（3.2 验收时视频 6 路并发上传实证）。
     * 该队列保证同一时刻只有一个请求在使用 stream；不可重入（操作内不得再调
     * 本锁，getAuthenticatedStream 不加锁即是为此）。
     */
    private async withStreamLock<T>(operation: () => Promise<T>): Promise<T> {
        const next = this.requestQueue.then(async () => {
            return await operation();
        });
        // 即使当前操作失败，也要让队列继续，避免阻塞后续请求重试
        this.requestQueue = next.catch(() => {});
        return next;
    }

    // -----------------------------------------------------------------------
    // 下载流池（WAN 高 RTT 链路吞吐修复，2026-10-15）
    // 单流串行下每块 ≥1 个 RTT，RTT 400ms+ 即跌破视频码率；池化 N 条独立流后
    // 块级并发 = N 块在途，吞吐 ×N。每槽：独立 dialProtocol + 独立 AUTH（协议语义：
    // AUTH 绑定流授权）+ 独立槽内锁（3.2 帧错乱教训：同一流上并发写会交错——
    // 池的并发性来自"多条流各写各的"，绝不是共享流并发）。Owner 侧零改动
    // （block-server 每流独立 handler，天然支持多流并发）。
    // -----------------------------------------------------------------------

    /** 池大小 = 块级并发度；4 条在 50Mbps 线速/150ms RTT 下足够顶满线速 */
    private static readonly DOWNLOAD_POOL_SIZE = 4;

    /** 下载流池槽位 */
    private downloadPool: Array<{ stream: any; owner: string; queue: Promise<any>; dead: boolean } | undefined> = [];
    private poolCursor = 0;

    /** 轮询取一个可用槽位；槽空/死亡/owner 变化则重建（新流自动重 AUTH） */
    private async acquirePoolSlot(ownerMultiaddr: string) {
        if (!this.node) await this.init();
        if (!this.lastAuthToken) {
            throw new Error('下载流池需要已缓存的 AUTH 凭据（先执行 performAuth）');
        }
        const size = P2PClient.DOWNLOAD_POOL_SIZE;
        this.poolCursor = (this.poolCursor + 1) % size;
        const idx = this.poolCursor;
        let slot = this.downloadPool[idx];
        if (!slot || slot.dead || slot.owner !== ownerMultiaddr) {
            if (slot && !slot.dead) { try { await slot.stream.close(); } catch { /* 忽略 */ } }
            const stream = await this.node!.dialProtocol(multiaddr(ownerMultiaddr), PROTOCOL, {
                signal: AbortSignal.timeout(30000)
            });
            await this.performAuthOnStream(stream, this.lastAuthToken, this.lastTargetCid ?? undefined);
            slot = { stream, owner: ownerMultiaddr, queue: Promise.resolve(), dead: false };
            this.downloadPool[idx] = slot;
        }
        return slot;
    }

    /** 在池槽上执行操作：槽内串行；失败即标记槽死亡（下次重建），调用方重试 */
    private async withPooledStream<T>(ownerMultiaddr: string, operation: (stream: any) => Promise<T>): Promise<T> {
        const slot = await this.acquirePoolSlot(ownerMultiaddr);
        const next = slot.queue.then(async () => {
            try {
                return await operation(slot.stream);
            } catch (e) {
                slot.dead = true;
                try { await slot.stream.close(); } catch { /* 忽略 */ }
                throw e;
            }
        });
        slot.queue = next.catch(() => {});
        return next;
    }

    /** downloadRange 的单流实现（帧构造 + 响应解析），供单流/池两种路径复用 */
    private async downloadRangeOnStream(stream: any, contentCID: string, rangeStart: number, rangeEnd: number): Promise<DownloadRangeResult> {
        await buildRequest(stream, {
            operation: 'DOWNLOAD_RANGE',
            version: '2.1.0',
            headers: {
                'Content-CID': contentCID,
                'Range-Start': rangeStart.toString(),
                'Range-End': rangeEnd.toString()
            },
            body: {}
        });
        const response = await parseResponse(stream);
        if (response.status !== 'OK') {
            throw new Error(response.headers['Error-Message'] || 'Download range failed');
        }
        const data = response.body as Uint8Array;
        return {
            data,
            contentLength: parseInt(response.headers['Content-Length']),
            contentRange: response.headers['Content-Range']
        };
    }

    /**
     * 并发下载一组闭区间（保序返回 data）：内部经下载流池分发（并发度 = 池大小）。
     * 单个 range 失败重试 4 次（退避 1s/2s/4s——WAN 抖动窗口可能持续数秒，
     * 固定 1s×3 会在同一抖动内全军覆没，2026-10-16 实报多张同刻失败后的上调），
     * 仍失败整体抛错。onProgress 回调累计已完成字节数（与 downloadFile 同语义）。
     */
    async downloadRanges(
        ownerMultiaddr: string,
        contentCID: string,
        ranges: Array<{ start: number; end: number }>,
        onProgress?: (bytes: number) => void
    ): Promise<Uint8Array[]> {
        if (!this.node) await this.init();
        const results = new Array<Uint8Array>(ranges.length);
        let doneBytes = 0;
        await Promise.all(ranges.map(async (r, i) => {
            let lastErr: unknown;
            for (let attempt = 0; attempt < 4; attempt++) {
                try {
                    const { data } = await this.withPooledStream(ownerMultiaddr, (stream) =>
                        this.downloadRangeOnStream(stream, contentCID, r.start, r.end)
                    );
                    results[i] = data;
                    doneBytes += data.length;
                    if (onProgress) onProgress(doneBytes);
                    return;
                } catch (e) {
                    lastErr = e;
                    if (attempt < 3) await new Promise(res => setTimeout(res, 1000 * Math.pow(2, attempt)));
                }
            }
            throw lastErr;
        }));
        return results;
    }

    /**
     * 公开的 AUTH 握手（viewer 开箱流程：connect 之后显式调用）
     * 无论流新旧都会发送 AUTH，并缓存凭据供断流重建时自动重 AUTH。
     * @param ownerMultiaddr - Owner 的完整 multiaddr
     * @param token - View Auth Token（或 Identity JWT）
     * @param targetCid - 可选的目标 CID（Viewer 场景）
     */
    async performAuth(ownerMultiaddr: string, token: string, targetCid?: string): Promise<AuthResult> {
        if (!this.node) await this.init();

        const ma = multiaddr(ownerMultiaddr);

        return this.withStreamLock(async () => {
            try {
                if (!this.stream || this.streamOwner !== ownerMultiaddr) {
                    if (this.stream) await this.closeStream();
                    this.stream = await this.node!.dialProtocol(ma, PROTOCOL, {
                        signal: AbortSignal.timeout(30000)
                    });
                    this.streamOwner = ownerMultiaddr;
                }

                // 缓存 auth 信息，stream 重建后自动重新 AUTH
                this.lastAuthToken = token;
                this.lastTargetCid = targetCid || null;

                const authResult = await this.performAuthOnStream(this.stream, token, targetCid);

                // 认证成功（返回增量字段：allowDownload 等）
                return authResult;
            } catch (error: any) {
                const safeMsg = error.message?.replace(/CID/g, '内容') || error.message;
                console.error('[ERROR] 认证失败:', safeMsg);
                await this.closeStream();
                throw new Error(safeMsg);
            }
        });
    }

    /**
     * 确保流已建立（下载侧），并在创建新流后用缓存凭据自动重新 AUTH
     */
    private async ensureStream(ownerMultiaddr: string): Promise<void> {
        if (!this.node) await this.init();

        const isNewStream = !this.stream || this.streamOwner !== ownerMultiaddr;

        if (isNewStream) {
            if (this.stream) await this.closeStream();
            const ma = multiaddr(ownerMultiaddr);
            this.stream = await this.node!.dialProtocol(ma, PROTOCOL, {
                signal: AbortSignal.timeout(30000)
            });
            this.streamOwner = ownerMultiaddr;

            // 如果之前有过 AUTH，在新流上自动重新 AUTH
            if (this.lastAuthToken) {
                // 新流已建立，自动重新 AUTH
                await buildRequest(this.stream, {
                    operation: 'AUTH',
                    version: '2.1.0',
                    headers: {},
                    body: {
                        token: this.lastAuthToken,
                        target_cid: this.lastTargetCid
                    }
                });
                const response = await parseResponse(this.stream);
                if (response.status !== 'OK') {
                    throw new Error(`Auto-reauth failed: ${response.headers['Error-Message'] || 'Unknown error'}`);
                }
                // 自动重新 AUTH 成功
            }
        }
    }

    /**
     * 上传块（复用流模式）
     * @param ownerMultiaddr - Owner的完整 multiaddr
     * @param authToken - Identity JWT
     */
    async uploadChunk(
        ownerMultiaddr: string,
        sessionId: string,
        chunkIndex: number,
        totalChunks: number,
        data: Uint8Array,
        filename: string,
        authToken: string
    ) {
        try {
            // 与下载侧同一把锁：单流复用下并发读写会导致帧错乱（视频多块并发上传暴露）
            return await this.withStreamLock(async () => {
                const stream = await this.getAuthenticatedStream(ownerMultiaddr, authToken);

                try {
                    await buildRequest(stream, {
                        operation: 'UPLOAD_CHUNK',
                        version: '2.1.0',
                        headers: {
                            'Session-ID': sessionId,
                            'Chunk-Index': chunkIndex.toString(),
                            'Total-Chunks': totalChunks.toString(),
                            'Filename': filename,
                            'Chunk-Size': data.length.toString()
                        },
                        body: data
                    });

                    const response = await parseResponse(stream);
                    return response;
                } catch (err: any) {
                    console.warn(`[WARN] 上传流错误: ${err.message}，重置流`);
                    await this.closeStream();
                    throw err;
                }
            });
        } catch (error) {
            console.error(`[ERROR] 块上传失败:`, error);
            throw error;
        }
    }

    /**
     * 完成上传
     * @param ownerMultiaddr - Owner的完整 multiaddr
     * @param authToken - Identity JWT
     */
    async completeUpload(
        ownerMultiaddr: string,
        sessionId: string,
        totalChunks: number,
        chunkCIDs: string[],
        totalSize: number,
        authToken: string,
        albumData?: { album_id: string; encrypted_dek: string; content_type: string }
    ) {
        try {
            return await this.withStreamLock(async () => {
                const stream = await this.getAuthenticatedStream(ownerMultiaddr, authToken);

                try {
                    await buildRequest(stream, {
                        operation: 'COMPLETE_UPLOAD',
                        version: '2.1.0',
                        headers: {
                            'Session-ID': sessionId,
                            'Total-Chunks': totalChunks.toString(),
                            'Total-Size': totalSize.toString(),
                            'Filename': 'merged'
                        },
                        body: { chunkCIDs, ...albumData } // 附带相册信息
                    });

                    const response = await parseResponse(stream);
                    return response;
                } catch (err: any) {
                    console.warn(`[WARN] 完成上传流错误: ${err.message}`);
                    await this.closeStream();
                    throw err;
                } finally {
                    await this.closeStream();
                }
            });
        } catch (error) {
             console.error(`[ERROR] 完成上传失败:`, error);
             throw error;
        }
    }

    /**
     * 更新分享权限（如 allowDownload）
     */
    async updateShareMetadata(
        ownerMultiaddr: string,
        shareToken: string,
        updates: { allowDownload?: boolean; requireIdentityAuth?: boolean },
        authToken: string,
        userId: string
    ): Promise<{ success: boolean }> {
        try {
            return await this.withStreamLock(async () => {
                const stream = await this.getAuthenticatedStream(ownerMultiaddr, authToken);

                try {
                    const bodyUpdates: { allowDownload?: boolean; requireIdentityAuth?: boolean } = {};
                    if (updates.allowDownload !== undefined) bodyUpdates.allowDownload = updates.allowDownload !== false;
                    if (updates.requireIdentityAuth !== undefined) bodyUpdates.requireIdentityAuth = updates.requireIdentityAuth === true;

                    await buildRequest(stream, {
                        operation: 'UPDATE_SHARE',
                        version: '2.1.0',
                        headers: {},
                        body: {
                            shareToken,
                            userId,
                            updates: bodyUpdates
                        }
                    });

                    const response = await parseResponse(stream);
                    return response.body || { success: true };
                } catch (err: any) {
                    console.warn(`[WARN] 更新分享权限流错误: ${err.message}`);
                    await this.closeStream();
                    throw err;
                } finally {
                    await this.closeStream();
                }
            });
        } catch (error) {
            console.error('[ERROR] 更新分享权限失败:', error);
            throw error;
        }
    }

    /**
     * 同步分享元数据给 Owner
     * @param ownerMultiaddr - Owner的完整 multiaddr
     * @param metadata - 分享元数据
     * @param authToken - Identity JWT
     */
    async sendMetadata(
        ownerMultiaddr: string,
        metadata: {
            shareToken: string;
            contentId: string;
            creatorId: string;
            fileName: string;
            allowDownload: boolean;
            requireIdentityAuth?: boolean;
            expiresAt?: string;
            ownerNickname?: string;
        },
        authToken: string
    ): Promise<{ success: boolean }> {
        try {
            return await this.withStreamLock(async () => {
                const stream = await this.getAuthenticatedStream(ownerMultiaddr, authToken);

                try {
                    await buildRequest(stream, {
                        operation: 'SHARE_METADATA',
                        version: '2.1.0',
                        headers: {},
                        body: metadata
                    });

                    const response = await parseResponse(stream);
                    return response.body || { success: true };
                } catch (err: any) {
                    console.warn(`[WARN] 发送元数据流错误: ${err.message}`);
                    await this.closeStream();
                    throw err;
                } finally {
                    await this.closeStream();
                }
            });
        } catch (error) {
            console.error('[ERROR] 发送元数据失败:', error);
            throw error;
        }
    }

    // -----------------------------------------------------------------------
    // 下载侧操作（移植自 viewer 版 P2PClient，行为逐行对齐）
    // 前提：先 connect(ownerMultiaddr) 再 performAuth(...)（开箱流程），
    // 各操作经 ensureStream 复用已认证流，断流重建时自动重 AUTH。
    // -----------------------------------------------------------------------

    /**
     * 按 CID 获取数据块（GET_BLOCK）
     */
    async getBlock(ownerMultiaddr: string, cid: string): Promise<Uint8Array> {
        if (!this.node) await this.init();

        return this.withStreamLock(async () => {
            try {
                await this.ensureStream(ownerMultiaddr);

                await buildRequest(this.stream, {
                    operation: 'GET_BLOCK',
                    version: '2.1.0',
                    headers: {},
                    body: { cid }
                });

                const response = await parseResponse(this.stream);

                if (response.status !== 'OK') {
                    throw new Error(response.headers['Error-Message'] || 'Block fetch failed');
                }

                // Response body is Uint8Array
                return response.body as Uint8Array;
            } catch (error: any) {
                const safeMsg = error.message?.replace(/CID/g, '内容') || error.message;
                console.warn(`[WARN] 获取数据块失败: ${safeMsg}. 重置连接.`);
                await this.closeStream();
                throw new Error(safeMsg);
            }
        });
    }

    /**
     * 获取文件信息（GET_INFO，Content-CID 走请求头）
     */
    async getInfo(ownerMultiaddr: string, contentCID: string): Promise<GetInfoResult> {
        if (!this.node) await this.init();

        return this.withStreamLock(async () => {
            try {
                await this.ensureStream(ownerMultiaddr);

                await buildRequest(this.stream, {
                    operation: 'GET_INFO',
                    version: '2.1.0',
                    headers: {
                        'Content-CID': contentCID
                    },
                    body: {}
                });

                const response = await parseResponse(this.stream);

                if (response.status !== 'OK') {
                    throw new Error(response.headers['Error-Message'] || 'Get info failed');
                }

                return {
                    size: parseInt(response.headers['File-Size']),
                    contentType: response.headers['Content-Type'],
                    acceptRanges: response.headers['Accept-Ranges']
                };
            } catch (error: any) {
                const safeMsg = error.message?.replace(/CID/g, '内容') || error.message;
                console.warn(`[WARN] 获取文件信息失败: ${safeMsg}. 重置连接.`);
                await this.closeStream();
                throw new Error(safeMsg);
            }
        });
    }

    /**
     * 下载指定范围的数据（DOWNLOAD_RANGE，闭区间 [rangeStart, rangeEnd]）
     * 单流串行路径（小块/元数据用）；块级并发请用 downloadRanges（流池）
     */
    async downloadRange(ownerMultiaddr: string, contentCID: string, rangeStart: number, rangeEnd: number): Promise<DownloadRangeResult> {
        if (!this.node) await this.init();

        return this.withStreamLock(async () => {
            try {
                await this.ensureStream(ownerMultiaddr);
                return await this.downloadRangeOnStream(this.stream, contentCID, rangeStart, rangeEnd);
            } catch (error: any) {
                const safeMsg = error.message?.replace(/CID/g, '内容') || error.message;
                console.warn(`[WARN] 下载失败: ${safeMsg}. 重置连接.`);
                await this.closeStream();
                throw new Error(safeMsg);
            }
        });
    }

    /**
     * 下载完整文件（分块并发下载 + 按序拼装，经下载流池）
     * onProgress 回调累计字节数；concurrency 参数保留仅为签名兼容
     * （实际并发度 = 下载流池大小 DOWNLOAD_POOL_SIZE）。
     */
    async downloadFile(
        ownerMultiaddr: string,
        contentCID: string,
        onProgress?: (bytes: number) => void,
        chunkSize = 1024 * 1024,
        concurrency = 3
    ): Promise<Uint8Array> {
        // 1. 获取文件信息
        const info = await this.getInfo(ownerMultiaddr, contentCID);
        const totalSize = info.size;

        // 2. 分块并发下载（downloadRanges 内部保序 + 单块 3 次重试）
        const ranges: Array<{ start: number; end: number }> = [];
        for (let start = 0; start < totalSize; start += chunkSize) {
            ranges.push({ start, end: Math.min(start + chunkSize - 1, totalSize - 1) });
        }
        const chunks = await this.downloadRanges(ownerMultiaddr, contentCID, ranges, onProgress);

        // 3. 按序合并
        const fileData = new Uint8Array(totalSize);
        let offset = 0;
        for (let i = 0; i < chunks.length; i++) {
            fileData.set(chunks[i], offset);
            offset += chunks[i].length;
        }
        return fileData;
    }

    /**
     * 验证创建者身份（VERIFY_CREATOR）
     * 与 viewer 版一致：任何失败都吞掉并返回 { isCreator: false }，不抛出
     */
    async verifyCreator(
        ownerMultiaddr: string,
        shareToken: string,
        userId: string
    ): Promise<VerifyCreatorResult> {
        return this.withStreamLock(async () => {
            try {
                await this.ensureStream(ownerMultiaddr);

                await buildRequest(this.stream!, {
                    operation: 'VERIFY_CREATOR',
                    version: '2.1.0',
                    headers: {},
                    body: { shareToken, userId }
                });

                const response = await parseResponse(this.stream!);
                return response.body || { isCreator: false };
            } catch (error: any) {
                console.error('[ERROR] 验证创建者失败:', error);
                await this.closeStream();
                return { isCreator: false };
            }
        });
    }

    /**
     * 撤销分享（A7 本人管理态；仅创建者可调，Owner 侧校验 creator_id）。
     * 成功后该分享元数据删除、全部活跃 stream 授权清除——链接即刻失效。
     */
    async revokeShare(
        ownerMultiaddr: string,
        shareToken: string,
        userId: string
    ): Promise<{ success: boolean }> {
        return this.withStreamLock(async () => {
            try {
                await this.ensureStream(ownerMultiaddr);
                await buildRequest(this.stream!, {
                    operation: 'REVOKE_SHARE',
                    version: '2.1.0',
                    headers: {},
                    body: { shareToken, userId }
                });
                const response = await parseResponse(this.stream!);
                return { success: !!response.body?.success };
            } catch (error: any) {
                console.error('[ERROR] 撤销分享失败:', error);
                await this.closeStream();
                throw error;
            }
        });
    }

    /**
     * 聚合统计（A7 本人管理态；仅创建者可调，Owner 侧校验 creator_id）。
     * 粒度跟随授权形态：匿名分享 viewers 多为 null 身份，身份鉴权分享带 userId/nickname。
     */
    async getShareStatsAggregated(
        ownerMultiaddr: string,
        shareToken: string,
        userId: string
    ): Promise<ShareStatsAggregated> {
        return this.withStreamLock(async () => {
            try {
                await this.ensureStream(ownerMultiaddr);
                await buildRequest(this.stream!, {
                    operation: 'GET_SHARE_STATS_AGGREGATED',
                    version: '2.1.0',
                    headers: {},
                    body: { shareToken, userId }
                });
                const response = await parseResponse(this.stream!);
                return response.body as ShareStatsAggregated;
            } catch (error: any) {
                console.error('[ERROR] 获取分享统计失败:', error);
                await this.closeStream();
                throw error;
            }
        });
    }
}
