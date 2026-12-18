import { defineConfig } from 'vite';
import { resolve } from 'path';

export default defineConfig({
  build: {
    lib: {
      entry: resolve(__dirname, 'src/index.ts'),
      name: 'DfetRuntime',
      fileName: (format) => `index.${format}.js`,
      formats: ['es', 'iife']
    },
    rollupOptions: {
      // 与 dfet-core 一致：streamsaver 是其 dist 中 try/catch 包裹的可选动态导入，
      // 保持 external 以维持懒加载语义（打进单文件产物会在 import 时执行其浏览器检测
      // 顶层代码，导致 Node 无法导入）。本运行时的上传路径不经过 streamsaver。
      external: ['streamsaver'],
      output: {
        globals: {
          streamsaver: 'streamSaver'
        }
      }
    },
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src')
    }
  },
  define: {
    __VERSION__: JSON.stringify('0.1.0')
  }
});
