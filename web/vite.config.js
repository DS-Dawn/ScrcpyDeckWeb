import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5173,
    strictPort: true,
    watch: {
      ignored: ['**/node_modules/**', '**/.git/**', '**/*.tmp', '**/*.tmpdir/**'],
    },
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3210',
        changeOrigin: false,
      },
      '/ws': {
        target: 'ws://127.0.0.1:3210',
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    target: 'es2022',
  },
});
