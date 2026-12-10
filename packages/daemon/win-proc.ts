import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from './paths.ts';

const WIN_HIDE_PRELOAD_CONTENT = `'use strict';
const cp = require('node:child_process');
function patchWithOpts(fn) {
  return function (cmd, args, opts, cb) {
    if (Array.isArray(args)) {
      if (typeof opts === 'function') {
        return fn.call(this, cmd, args, { windowsHide: true }, opts);
      }
      const nextOpts = opts && typeof opts === 'object' ? { ...opts, windowsHide: true } : { windowsHide: true };
      return cb !== undefined ? fn.call(this, cmd, args, nextOpts, cb) : fn.call(this, cmd, args, nextOpts);
    }
    if (typeof args === 'function') {
      return fn.call(this, cmd, { windowsHide: true }, args);
    }
    const nextOpts = args && typeof args === 'object' ? { ...args, windowsHide: true } : { windowsHide: true };
    return opts !== undefined ? fn.call(this, cmd, nextOpts, opts) : fn.call(this, cmd, nextOpts);
  };
}
function patchExec(fn) {
  return function (cmd, opts, cb) {
    if (typeof opts === 'function') {
      return fn.call(this, cmd, { windowsHide: true }, opts);
    }
    const nextOpts = opts && typeof opts === 'object' ? { ...opts, windowsHide: true } : { windowsHide: true };
    return cb !== undefined ? fn.call(this, cmd, nextOpts, cb) : fn.call(this, cmd, nextOpts);
  };
}
cp.spawn = patchWithOpts(cp.spawn);
cp.spawnSync = patchWithOpts(cp.spawnSync);
cp.execFile = patchWithOpts(cp.execFile);
cp.execFileSync = patchWithOpts(cp.execFileSync);
cp.exec = patchExec(cp.exec);
cp.execSync = patchExec(cp.execSync);
try {
  require('node:module').syncBuiltinESMExports();
} catch {
  /* ignore */
}
`;

/**
 * On Windows, writes a small CJS preload script into AHA's dataDir that patches
 * node:child_process to always pass `windowsHide: true`, preventing nested Node
 * subprocesses (such as @agentclientprotocol/codex-acp -> @openai/codex) from
 * allocating visible blank console windows.
 */
export function ensureWinHidePreload(): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const file = path.join(dataDir(), 'win-hide.cjs');
    let existing = '';
    try {
      existing = fs.readFileSync(file, 'utf8');
    } catch {
      /* missing */
    }
    if (existing !== WIN_HIDE_PRELOAD_CONTENT) {
      fs.writeFileSync(file, WIN_HIDE_PRELOAD_CONTENT, 'utf8');
    }
    return file;
  } catch {
    return null;
  }
}

export interface LaunchSpec {
  command: string;
  args: string[];
  /** For display only. */
  label: string;
  /** Optional process-only env overrides (never serialized to UI / API responses). */
  env?: Record<string, string>;
  /** On Windows, pass raw pre-quoted cmd.exe /c string via windowsVerbatimArguments. */
  verbatimArgs?: boolean;
}

function quoteCmdToken(arg: string): string {
  if (!arg) return '""';
  if (!/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

function cmdLaunchSpec(
  scriptPath: string,
  extraArgs: string[],
  label: string,
  env?: Record<string, string>,
): LaunchSpec {
  const envField = env && Object.keys(env).length ? { env } : {};
  const commandLine = [scriptPath, ...extraArgs].map(quoteCmdToken).join(' ');
  return {
    command: 'cmd.exe',
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    label,
    verbatimArgs: true,
    ...envField,
  };
}

/** Find an executable on PATH (Windows aware). */
export function which(name: string): string[] {
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';') : [''];
  const dirs = (process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  const found: string[] = [];
  for (const d of dirs) {
    for (const e of ['', ...exts]) {
      const p = path.join(d, name + e.toLowerCase());
      const p2 = path.join(d, name + e);
      for (const c of [p, p2]) {
        try {
          if (fs.statSync(c).isFile() && !found.includes(c)) found.push(c);
        } catch {
          /* ignore */
        }
      }
    }
  }
  return found;
}

/**
 * npm global shims (`foo.cmd`) just launch `node <entry.js>`; resolve the entry so we can spawn node
 * directly (no cmd.exe quoting problems, clean stdio pipes, reliable process-tree kill).
 */
export function resolveNpmShim(cmdPath: string): { entry: string } | null {
  try {
    const base = path.basename(cmdPath).toLowerCase();
    if (base === 'npm.cmd' || base === 'npx.cmd') {
      const cliName = base === 'npx.cmd' ? 'npx-cli.js' : 'npm-cli.js';
      const direct = path.join(path.dirname(cmdPath), 'node_modules', 'npm', 'bin', cliName);
      if (fs.existsSync(direct)) return { entry: direct };
    }
    const txt = fs.readFileSync(cmdPath, 'utf8');
    const m =
      txt.match(/"%dp0%\\([^"]+)"\s+%\*/i) ||
      txt.match(/"%~dp0\\([^"]+)"\s+%\*/i) ||
      txt.match(/(?:%dp0%|%~dp0)[\\/](node_modules[\\/]+npm[\\/]+bin[\\/]+(?:npm|npx)-cli\.js)/i);
    if (!m) return null;
    const entry = path.join(path.dirname(cmdPath), m[1]);
    return fs.existsSync(entry) ? { entry } : null;
  } catch {
    return null;
  }
}

function specFromFilePath(filePath: string, extraArgs: string[], env?: Record<string, string>): LaunchSpec | null {
  const candidates: string[] = [filePath];
  if (process.platform === 'win32' && !path.extname(filePath)) {
    const exts = (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';');
    for (const e of exts) {
      candidates.push(filePath + e.toLowerCase(), filePath + e);
    }
  }
  let resolved: string | undefined;
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) {
        resolved = path.resolve(c);
        break;
      }
    } catch {
      /* ignore */
    }
  }
  if (!resolved) return null;
  const displayName = path.basename(resolved);
  const label = [displayName, ...extraArgs].join(' ');
  const envField = env && Object.keys(env).length ? { env } : {};
  if (/\.cmd$/i.test(resolved)) {
    const r = resolveNpmShim(resolved);
    if (r) return { command: process.execPath, args: [r.entry, ...extraArgs], label, ...envField };
    return cmdLaunchSpec(resolved, extraArgs, label, env);
  }
  if (/\.bat$/i.test(resolved)) {
    return cmdLaunchSpec(resolved, extraArgs, label, env);
  }
  if (/\.(m|c)?js$/i.test(resolved)) {
    return { command: process.execPath, args: [resolved, ...extraArgs], label, ...envField };
  }
  return { command: resolved, args: extraArgs, label, ...envField };
}

/** Build a launch spec for an executable found on PATH or an explicit file path. */
export function launchFor(execName: string, extraArgs: string[] = [], env?: Record<string, string>): LaunchSpec | null {
  const trimmed = execName.trim();
  if (!trimmed) return null;
  if (path.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    return specFromFilePath(trimmed, extraArgs, env);
  }
  const hits = which(trimmed);
  if (!hits.length) return null;
  const envField = env && Object.keys(env).length ? { env } : {};
  const real = hits.find((h) => /\.exe$/i.test(h));
  if (real) return { command: real, args: extraArgs, label: [path.basename(real), ...extraArgs].join(' '), ...envField };
  const cmd = hits.find((h) => /\.cmd$/i.test(h));
  if (cmd) {
    const r = resolveNpmShim(cmd);
    if (r) return { command: process.execPath, args: [r.entry, ...extraArgs], label: [trimmed, ...extraArgs].join(' '), ...envField };
    return cmdLaunchSpec(cmd, extraArgs, [trimmed, ...extraArgs].join(' '), env);
  }
  const any = hits[0];
  return { command: any, args: extraArgs, label: [path.basename(any), ...extraArgs].join(' '), ...envField };
}

export function childEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    FORCE_COLOR: '0',
    NO_COLOR: '1',
    ...extra,
  };
  if (process.platform === 'win32') {
    const preloadPath = ensureWinHidePreload();
    if (preloadPath) {
      const existing = (env.NODE_OPTIONS || '').trim();
      if (!existing.includes(preloadPath)) {
        const flag = /\s/.test(preloadPath) ? `--require "${preloadPath}"` : `--require ${preloadPath}`;
        env.NODE_OPTIONS = existing ? `${existing} ${flag}` : flag;
      }
    }
  }
  return env;
}

export function spawnHidden(spec: LaunchSpec, cwd: string, extraEnv: Record<string, string | undefined> = {}, ownGroup = false): ChildProcess {
  const opts: SpawnOptions = {
    cwd,
    env: childEnv({ ...(spec.env ?? {}), ...extraEnv }),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: ownGroup && process.platform !== 'win32',
    ...(spec.verbatimArgs && process.platform === 'win32' ? { windowsVerbatimArguments: true } : {}),
  };
  return spawn(spec.command, spec.args, opts);
}

/** Kill a whole process tree (Windows: taskkill /T /F). */
const pendingStops = new WeakMap<ChildProcess, Promise<void>>();

export function killProcessTree(child: ChildProcess | undefined | null): Promise<void> {
  if (!child) return Promise.resolve();
  const stop = pendingStops.get(child) ?? terminate(child);
  pendingStops.set(child, stop);
  return stop;
}

async function terminate(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  if (process.platform === 'win32') {
    const killed = await new Promise<boolean>((resolve) => {
      try {
        const taskkill = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        taskkill.once('error', () => resolve(false));
        taskkill.once('close', (code) => resolve(code === 0));
      } catch {
        resolve(false);
      }
    });
    if (!killed && child.exitCode === null && child.signalCode === null) child.kill();
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
  await exited;
}

export function runOnce(spec: LaunchSpec, cwd: string, timeoutMs = 10000): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    let child: ChildProcess;
    try {
      child = spawnHidden(spec, cwd);
    } catch (e) {
      resolve({ code: -1, out: String(e) });
      return;
    }
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killProcessTree(child);
      resolve({ code, out });
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    child.stdout?.on('data', (d) => (out += d.toString('utf8')));
    child.stderr?.on('data', (d) => (out += d.toString('utf8')));
    child.on('error', (e) => {
      out += String(e);
      finish(-1);
    });
    child.on('close', (c) => finish(c));
    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
  });
}
