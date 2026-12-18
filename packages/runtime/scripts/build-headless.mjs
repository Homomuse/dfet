import { build } from 'esbuild';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const coreRoot = resolve(packageRoot, '../core');
const coreSourceRoot = resolve(coreRoot, 'src');
const nodeSodiumLoader = resolve(coreSourceRoot, 'libsodium-loader-node.js');

await build({
  entryPoints: {
    headless: resolve(packageRoot, 'src/headless/index.ts'),
    'headless-cli': resolve(packageRoot, 'src/headless/cli.ts')
  },
  outdir: resolve(packageRoot, 'dist'),
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  alias: {
    '@dfet/core': resolve(coreSourceRoot, 'node.ts')
  },
  plugins: [{
    name: 'dfet-core-node-sodium',
    setup(context) {
      context.onResolve({ filter: /^\.\/libsodium-loader\.js$/ }, (args) => {
        if (args.importer.startsWith(coreSourceRoot)) {
          return { path: nodeSodiumLoader };
        }
        return undefined;
      });
    }
  }]
});
