import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: [...(cloudflare.ignorePatterns ?? []), 'scripts/*.mjs'],
  overrides: [
    {
      files: ['tools/**/*.mjs'],
      rules: {
        'no-console': 'off',
      },
    },
  ],
});
