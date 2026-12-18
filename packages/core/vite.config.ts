import { defineConfig } from 'vite';
import { resolve } from 'path';

export default defineConfig(({ mode }) => {
  const subpaths = mode === 'subpaths';
  return {
    build: {
      lib: {
        entry: subpaths ? {
          node: resolve(__dirname, 'src/node.ts'),
          'browser-file': resolve(__dirname, 'src/browser-file.ts'),
          experimental: resolve(__dirname, 'src/experimental.ts')
        } : resolve(__dirname, 'src/index.ts'),
        name: 'DfetCore',
        fileName: (format, entryName) => `${entryName}.${format}.js`,
        formats: subpaths ? ['es'] : ['es', 'iife']
      },
      rollupOptions: {
        external: subpaths ? ['streamsaver', 'libsodium-wrappers-sumo'] : ['streamsaver'],
        output: {
          globals: {
            streamsaver: 'streamSaver'
          }
        }
      },
      outDir: 'dist',
      emptyOutDir: !subpaths,
      sourcemap: true
    },
    resolve: {
      alias: [
        { find: '@', replacement: resolve(__dirname, 'src') },
        ...(subpaths ? [{ find: /^\.\/libsodium-loader\.js$/, replacement: resolve(__dirname, 'src/libsodium-loader-node.js') }] : [])
      ]
    },
    define: {
      __VERSION__: JSON.stringify('0.1.0')
    }
  };
});
