import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      'ston-checkout': resolve(__dirname, 'src/index.ts'),
    },
  },
});
