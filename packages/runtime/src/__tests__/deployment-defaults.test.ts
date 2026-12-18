import { describe, expect, it, vi } from 'vitest';

vi.mock('helia', () => ({
  createHelia: vi.fn(async ({ libp2p }) => ({ libp2p, stop: vi.fn(async () => {}) }))
}));
vi.mock('libp2p', () => ({
  createLibp2p: vi.fn(async options => ({
    ...options,
    addEventListener: vi.fn(),
    stop: vi.fn(async () => {})
  }))
}));
vi.mock('@libp2p/webrtc', () => ({ webRTC: vi.fn(options => options) }));

import { webRTC } from '@libp2p/webrtc';
import { P2PClient } from '../p2p-client';

describe('deployment-neutral defaults', () => {
  it('缺省 ICE 列表为空，不隐式使用公共 STUN', async () => {
    const client = new P2PClient();
    await client.init();
    expect(vi.mocked(webRTC).mock.calls.at(-1)?.[0]).toMatchObject({
      rtcConfiguration: expect.objectContaining({ iceServers: [] })
    });
  });

  it('部署方显式提供的 ICE 列表保持不变', async () => {
    const iceServers = [{ urls: 'stun:stun.example.invalid:3478' }];
    const client = new P2PClient({ iceServers });
    await client.init();
    expect(vi.mocked(webRTC).mock.calls.at(-1)?.[0]).toMatchObject({
      rtcConfiguration: expect.objectContaining({ iceServers })
    });
  });
});
