import { defineConfig } from 'vitest/config';

// Web unit tests. The *.test.ts files under src/ are excluded from tsconfig (see tsconfig.json)
// and run only here: `npm test` in web/.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
