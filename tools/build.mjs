import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const outDir = path.join(root, 'scripts');
mkdirSync(outDir, { recursive: true });

const entries = [
  { entry: 'src/mcp-server.ts', out: 'scripts/mcp-server.mjs' },
  { entry: 'src/hook-runner.ts', out: 'scripts/hook-runner.mjs' },
  { entry: 'src/statusline.ts', out: 'scripts/statusline.mjs' },
  { entry: 'src/headless-runner.ts', out: 'scripts/headless-runner.mjs' },
];

for (const item of entries) {
  const outfile = path.join(root, item.out);
  await build({
    banner: {
      js: '#!/usr/bin/env node',
    },
    bundle: true,
    entryPoints: [path.join(root, item.entry)],
    format: 'esm',
    minify: false,
    outfile,
    platform: 'node',
    sourcemap: false,
    target: 'node22',
  });
  chmodSync(outfile, 0o755);
  process.stdout.write(`built ${item.out}\n`);
}
