import { describe, expect, it, vi } from 'vitest';

vi.mock('@libp2p/webrtc', () => ({ webRTC: vi.fn(() => ({})) }));

import { P2PClient } from '../p2p-client';

describe('P2PClient.close', () => {
  it('关闭主流、下载流池及底层 Helia 节点，并清理授权缓存', async () => {
    const client = new P2PClient();
    const streams = Array.from({ length: 5 }, () => ({ close: vi.fn(async () => {}) }));
    const stop = vi.fn(async () => {});
    (client as any).stream = streams[0];
    (client as any).streamOwner = 'owner';
    (client as any).downloadPool = streams.slice(1).map((stream) => ({
      stream,
      owner: 'owner',
      queue: Promise.resolve(),
      dead: false
    }));
    (client as any).helia = { stop };
    (client as any).node = {};
    (client as any).lastAuthToken = 'secret';
    (client as any).lastTargetCid = 'bafy-target';

    await client.close();

    for (const stream of streams) expect(stream.close).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect((client as any).stream).toBeNull();
    expect((client as any).downloadPool).toEqual([]);
    expect((client as any).lastAuthToken).toBeNull();
    expect((client as any).lastTargetCid).toBeNull();
    expect((client as any).helia).toBeNull();
    expect((client as any).node).toBeNull();
    expect(client.isReady()).toBe(false);
  });
});
