import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const coreSourceRoot = resolve(__dirname, '../core/src');

export default defineConfig({
  resolve: {
    alias: [
      { find: '@dfet/core', replacement: resolve(coreSourceRoot, 'node.ts') },
      { find: /^\.\/libsodium-loader\.js$/, replacement: resolve(coreSourceRoot, 'libsodium-loader-node.js') }
    ]
  },
  test: {
    environment: 'node',
    include: ['src/__tests__/headless-*.node.ts']
  }
});
