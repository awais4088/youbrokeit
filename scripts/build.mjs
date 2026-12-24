// Bundles the program and copies Playwright beside it: installed plugins get no `npm install`.
import { cpSync, rmSync } from 'node:fs';
import { build } from 'esbuild';

rmSync('dist', { recursive: true, force: true });
await build({
  entryPoints: ['src/cli.ts'],
  outfile: 'dist/youbrokeit.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['playwright-core'],
});
cpSync('node_modules/playwright-core', 'dist/vendor/playwright-core', {
  recursive: true,
  filter: (file) => !/\.(d\.ts|md|map)$/.test(file) && !/vite\/(traceViewer|htmlReport|recorder|dashboard)/.test(file),
});
