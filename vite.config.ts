import { defineConfig } from 'vite';
import { alphaTab } from '@coderline/alphatab-vite';

export default defineConfig({
  plugins: [alphaTab()],
  build: { target: 'es2022', chunkSizeWarningLimit: 4000 },
});
