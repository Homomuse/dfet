import { createHash } from 'node:crypto';
import {
  HomoEncCore,
  HomoEncDEK,
  serializeEncryptedChunk
} from '@dfet/core';

export const HEADLESS_SHARE_KEY = 'synthetic-unit-share-key';
export const HEADLESS_CAPABILITY = {
  shareToken: 'share_token_1700000000000_legacy123',
  shareSeed: 'share_seed_1700000000000_legacy123',
  metadataCID: 'bafy-synthetic-metadata',
  proxyBaseUrl: 'http://127.0.0.1:18083',
  anonId: 'anon-synthetic-headless'
};
export const HEADLESS_OWNER = '/ip4/127.0.0.1/tcp/19090/ws/p2p/12D3KooWSyntheticOwner';
export const HEADLESS_CONTENT_CID = 'bafy-synthetic-content';
export const HEADLESS_RESOLVED = {
  owner_node_id: 'owner_synthetic_headless',
  view_auth_token: 'view-token-from-real-resolve-shape',
  addrs: [HEADLESS_OWNER],
  max_downloads: 10,
  expires_at: '2027-01-01T00:00:00.000Z',
  require_identity_auth: false
};

export async function createHeadlessFixture() {
  const plaintext = new TextEncoder().encode(JSON.stringify({
    synthetic: true,
    fixtureVersion: 1,
    traveler: 'Synthetic Traveler A',
    destination: 'Test City',
    departure: '2027-01-15T09:00:00+08:00',
    document: { type: 'synthetic-passport', number: 'DUMMY-ONLY-0001' }
  }, null, 2) + '\n');
  const core = new HomoEncCore();
  await core.initialize();
  const dekService = new HomoEncDEK(core);
  const dek = await dekService.generateDEK();
  const encryptedDEK = await dekService.encryptDEK(dek, HEADLESS_SHARE_KEY);
  const chunk = await core.encryptChunk(core.createFileChunk(plaintext, 0n), dek);
  const encryptedContent = serializeEncryptedChunk(chunk);
  const metadata = {
    shareInfo: {
      shareId: 'share_synthetic_headless_fixture_v1',
      shareTime: 1767225600000,
      allowDownload: true
    },
    contentList: [{
      contentCID: HEADLESS_CONTENT_CID,
      encryptedDEK,
      fileInfo: {
        filename: 'travel-bundle.json',
        size: plaintext.length,
        type: 'application/json'
      }
    }]
  };
  const metadataBytes = new TextEncoder().encode(JSON.stringify(metadata));
  core.secureZero(dek);
  return {
    plaintext,
    plaintextSHA256: createHash('sha256').update(plaintext).digest('hex'),
    encryptedContent,
    metadataBytes
  };
}

export type HeadlessFixture = Awaited<ReturnType<typeof createHeadlessFixture>>;
