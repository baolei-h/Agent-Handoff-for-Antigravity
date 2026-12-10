import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_SRC = path.join(ROOT, 'plugin');
const DIST_SRC = path.join(ROOT, 'dist');
const TARGET =
  process.env.AHA_PLUGIN_TARGET || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agent-handoff');

function copyRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyRecursive(src, dst);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

const requiredDist = ['daemon.mjs', 'mcp.mjs', 'hook.mjs', 'workbench.html', 'aux.html', 'aha.mjs', 'aha.cmd'];
for (const file of requiredDist) {
  const full = path.join(DIST_SRC, file);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing built artifact: ${full}. Run "npm run build" first.`);
  }
}

// 1. Copy plugin manifest, mcp_config.json, hooks.json, sidecars, assets.
copyRecursive(PLUGIN_SRC, TARGET);

// 2. Copy all built dist artifacts into <plugin>/dist/.
const targetDist = path.join(TARGET, 'dist');
fs.mkdirSync(targetDist, { recursive: true });
for (const file of requiredDist) {
  const src = path.join(DIST_SRC, file);
  const dst = path.join(targetDist, file);
  fs.copyFileSync(src, dst);
  const size = fs.statSync(dst).size;
  console.log(`[deploy:plugin] ${path.relative(TARGET, dst)} (${(size / 1024).toFixed(1)} KiB)`);
}

// 3. Copy daemon.mjs into <plugin>/sidecars/aha-daemon/daemon.mjs as well.
const sidecarDaemon = path.join(TARGET, 'sidecars', 'aha-daemon', 'daemon.mjs');
fs.mkdirSync(path.dirname(sidecarDaemon), { recursive: true });
fs.copyFileSync(path.join(DIST_SRC, 'daemon.mjs'), sidecarDaemon);
console.log(`[deploy:plugin] ${path.relative(TARGET, sidecarDaemon)}`);

// 4. Write install-meta.json into deployed <plugin>/dist/ for auto-update checks & self-update.
let pluginVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
try {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_SRC, 'plugin.json'), 'utf8'));
  if (typeof manifest?.version === 'string' && manifest.version.trim()) {
    pluginVersion = manifest.version.trim();
  }
} catch {
  /* fallback */
}

let commit;
if (fs.existsSync(path.join(ROOT, '.git'))) {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    if (/^[0-9a-f]{7,40}$/i.test(sha)) commit = sha;
  } catch {
    /* ignore */
  }
}

const installMeta = {
  version: pluginVersion,
  repo: 'baolei-h/Agent-Handoff-for-Antigravity',
  branch: 'main',
  sourceDir: ROOT,
  deployedAt: Date.now(),
  ...(commit ? { commit } : {}),
};
const installMetaPath = path.join(targetDist, 'install-meta.json');
fs.writeFileSync(installMetaPath, JSON.stringify(installMeta, null, 2) + '\n', 'utf8');
console.log(`[deploy:plugin] ${path.relative(TARGET, installMetaPath)}`);

console.log(`[deploy:plugin] Deployed AHA plugin to ${TARGET}`);
