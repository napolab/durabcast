import { defineConfig } from 'vitest/config';

// Node-only unit tests (pure modules). Used by the `unit` project and by mutator,
// so no mutant has to run inside workerd.
export default defineConfig({
  test: {
    globals: true,
    name: 'unit',
    include: ['src/**/*.unit.test.ts'],
  },
});
