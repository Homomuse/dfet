import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

import * as nodeEntry from '../node';
import * as browserFileEntry from '../browser-file';
import * as experimentalEntry from '../experimental';

let publicDefaultEntry: Record<string, unknown>;

beforeAll(async () => {
  publicDefaultEntry = await import(
    existsSync(join(__dirname, '..', 'index.public.ts')) ? '../index.public' : '../index'
  );
});

describe('L0 source entry scope', () => {
  it('keeps the public default entry limited to protocol primitives and public browser upload', () => {
    expect(publicDefaultEntry.HomoEncCore).toBeDefined();
    expect(publicDefaultEntry.HomoEncDEK).toBeDefined();
    expect(publicDefaultEntry.serializeEncryptedChunk).toBeDefined();
    expect(publicDefaultEntry.deserializeEncryptedChunk).toBeDefined();
    expect(publicDefaultEntry.WorkerManager).toBeDefined();
    expect(publicDefaultEntry.hashToGroup).toBeDefined();

    expect(publicDefaultEntry).not.toHaveProperty('StreamingDecryptionPlayer');
    expect(publicDefaultEntry).not.toHaveProperty('HomoEncFile');
    expect(publicDefaultEntry).not.toHaveProperty('HomoEncServiceV3');
    expect(publicDefaultEntry).not.toHaveProperty('HomoEncService');
    expect(publicDefaultEntry).not.toHaveProperty('deriveShareKey');
    expect(publicDefaultEntry).not.toHaveProperty('deriveShareKeyV3');
  });

  it('exposes browser-file only through its explicit optional entry', () => {
    expect(browserFileEntry.HomoEncFile).toBeDefined();
    expect(browserFileEntry.HomoEncServiceV3).toBeDefined();
    expect(browserFileEntry.HomoEncService).toBe(browserFileEntry.HomoEncServiceV3);
    expect(browserFileEntry.createStreamWriter).toBeDefined();
    expect(browserFileEntry).not.toHaveProperty('StreamingDecryptionPlayer');
    expect(browserFileEntry).not.toHaveProperty('deriveShareKey');
  });

  it('exposes PQ only through its explicit experimental entry', () => {
    expect(experimentalEntry.deriveShareKey).toBeDefined();
    expect(experimentalEntry.deriveShareKeyV3).toBeDefined();
    expect(experimentalEntry.pqEncapsulate).toBeDefined();
    expect(experimentalEntry).not.toHaveProperty('HomoEncFile');
    expect(experimentalEntry).not.toHaveProperty('StreamingDecryptionPlayer');
  });

  it('keeps Node and public replay helpers free of optional, experimental, player, and private-production paths', () => {
    expect(nodeEntry).not.toHaveProperty('HomoEncFile');
    expect(nodeEntry).not.toHaveProperty('HomoEncServiceV3');
    expect(nodeEntry).not.toHaveProperty('StreamingDecryptionPlayer');
    expect(nodeEntry).not.toHaveProperty('deriveShareKey');
    expect(nodeEntry).not.toHaveProperty('deriveShareKeyV3');

    const helpers = readFileSync(join(__dirname, 'compat', 'compat-helpers.ts'), 'utf8');
    for (const forbidden of ['PROD_B_LIB', 'PROD_C_LIB', 'requireProd', 'homomuse_sharer', 'homomuse_viewer', 'writeFixture']) {
      expect(helpers).not.toContain(forbidden);
    }
  });
});
