import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');

fs.mkdirSync(DIST, { recursive: true });

const banner = {
  js: "import { createRequire as __ahaCreateRequire } from 'node:module'; const require = __ahaCreateRequire(import.meta.url);",
};

const targets = [
  { entry: 'packages/daemon/main.ts', outfile: 'dist/daemon.mjs' },
  { entry: 'packages/daemon/task-cli.ts', outfile: 'dist/aha.mjs' },
  { entry: 'packages/mcp-server/index.ts', outfile: 'dist/mcp.mjs' },
  { entry: 'packages/hook/index.ts', outfile: 'dist/hook.mjs' },
];

for (const t of targets) {
  await esbuild.build({
    entryPoints: [path.join(ROOT, t.entry)],
    outfile: path.join(ROOT, t.outfile),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['node:*'],
    banner,
    logLevel: 'info',
  });
  const size = fs.statSync(path.join(ROOT, t.outfile)).size;
  console.log(`[build:server] ${t.outfile} (${(size / 1024).toFixed(1)} KiB)`);
}

fs.writeFileSync(path.join(DIST, 'aha.cmd'), '@echo off\r\nnode "%~dp0aha.mjs" %*\r\n');
