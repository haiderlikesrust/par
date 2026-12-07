import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // The same `@/` the app uses (see `paths` in tsconfig.json), so a test can import any module of it.
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
});
