import { defineConfig } from 'vitest/config';

export default defineConfig({
  envDir: false,
  test: {
    include: ['src/app/core/xlsx/**/*.spec.ts'],
    globals: true,
    environment: 'happy-dom',
  },
});
