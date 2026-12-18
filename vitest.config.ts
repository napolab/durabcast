import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig, defineProject } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      // Node-only unit tests (pure modules). mutator runs this config on its own.
      './vitest.unit.config.ts',
      defineProject({
        plugins: [
          cloudflareTest({
            miniflare: {
              compatibilityFlags: ['nodejs_compat', 'service_binding_extra_handlers'],
            },
            wrangler: {
              configPath: './wrangler.toml',
              environment: 'test',
            },
          }),
        ],
        test: {
          globals: true,
          name: 'e2e',
          include: ['src/**/*.e2e.test.ts'],
        },
      }),
    ],
  },
});
