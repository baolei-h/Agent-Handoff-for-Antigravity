import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowseResult, FileNode, GitChange } from '../shared/types.ts';

const SKIP = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.idea', '.vscode']);
const BROWSE_SKIP_LOWER = new Set([
  '$recycle.bin',
  'system volume information',
  'config.msi',
  'recovery',
  '$winreagent',
  'msocache',
  'documents and settings',
]);

function isExistingDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function normKey(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/** Resolve `rel` inside `root`, refusing to escape it. */
export function safeJoin(root: string, rel: string): string {
  const base = path.resolve(root);
  const full = path.resolve(base, rel || '.');
  const r = path.relative(base, full);
  if (r.startsWith('..') || path.isAbsolute(r)) throw new Error('Path escapes the workspace');
  return full;
}

export function listDir(root: string, rel = ''): FileNode[] {
  const dir = safeJoin(root, rel);
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const nodes: FileNode[] = [];
  for (const e of entries) {
    if (e.isDirectory() && SKIP.has(e.name)) continue;
    const p = path.join(rel, e.name).replace(/\\/g, '/');
    let size: number | undefined;
    if (e.isFile()) {
      try {
        size = fs.statSync(path.join(dir, e.name)).size;
      } catch {
        /* ignore */
      }
    }
    nodes.push({ name: e.name, path: p, dir: e.isDirectory(), size });
  }
  nodes.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
  return nodes.slice(0, 1500);
}

function listDrives(): string[] {
  if (process.platform !== 'win32') return ['/'];
  const drives: string[] = [];
  for (let code = 65; code <= 90; code++) {
    const drive = `${String.fromCharCode(code)}:\\`;
    if (isExistingDir(drive)) drives.push(drive);
  }
  return drives;
}

function buildBreadcrumbs(targetDir: string): { label: string; path: string }[] {
  const resolved = path.resolve(targetDir);
  const parsed = path.parse(resolved);
  const root = parsed.root;
  const crumbs: { label: string; path: string }[] = [{ label: root, path: root }];
  const rest = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let cur = root;
  for (const seg of rest) {
    cur = path.join(cur, seg);
    crumbs.push({ label: seg, path: cur });
  }
  return crumbs;
}

export function browseDir(dirPath?: string, recentWorkspaces: string[] = []): BrowseResult {
  const drives = listDrives();
  const home = os.homedir();

  const seenLinks = new Set<string>();
  const quickLinks: { label: string; path: string }[] = [];
  const addQuick = (label: string, p: string) => {
    if (!p || !isExistingDir(p)) return;
    const resolved = path.resolve(p);
    const key = normKey(resolved);
    if (seenLinks.has(key)) return;
    seenLinks.add(key);
    quickLinks.push({ label, path: resolved });
  };

  addQuick('主目录 (Home)', home);
  addQuick('桌面 (Desktop)', path.join(home, 'Desktop'));
  addQuick('文档 (Documents)', path.join(home, 'Documents'));
  for (const w of recentWorkspaces) {
    if (typeof w === 'string' && w.trim()) {
      const resolved = path.resolve(w.trim());
      addQuick(path.basename(resolved) || resolved, resolved);
    }
  }

  let rawTarget = typeof dirPath === 'string' ? dirPath.trim() : '';
  if (!rawTarget) {
    rawTarget = recentWorkspaces.find((w) => typeof w === 'string' && isExistingDir(w)) || home;
  }
  // Normalize bare Windows drive letter like "C:" -> "C:\"
  if (process.platform === 'win32' && /^[a-zA-Z]:$/.test(rawTarget)) {
    rawTarget += '\\';
  }
  const currentPath = path.resolve(rawTarget);
  if (!isExistingDir(currentPath)) {
    const err = new Error(`Directory does not exist: ${currentPath}`) as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  }

  const parent = path.dirname(currentPath);
  const parentPath = parent === currentPath ? null : parent;
  const breadcrumbs = buildBreadcrumbs(currentPath);

  const dirs: { name: string; path: string }[] = [];
  try {
    const entries = fs.readdirSync(currentPath, { withFileTypes: true });
    for (const e of entries) {
      if (BROWSE_SKIP_LOWER.has(e.name.toLowerCase())) continue;
      let isDir = e.isDirectory();
      if (!isDir && e.isSymbolicLink()) {
        isDir = isExistingDir(path.join(currentPath, e.name));
      }
      if (!isDir) continue;
      dirs.push({ name: e.name, path: path.join(currentPath, e.name) });
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code !== 'EACCES' && code !== 'EPERM') throw e;
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

  return {
    currentPath,
    parentPath,
    breadcrumbs,
    dirs: dirs.slice(0, 1000),
    drives,
    quickLinks,
  };
}

export function makeDir(parentPath: string, name: string): string {
  const rawParent = typeof parentPath === 'string' ? parentPath.trim() : '';
  const rawName = typeof name === 'string' ? name.trim() : '';
  if (!rawParent) throw new Error('parentPath is required');
  if (!rawName) throw new Error('Folder name is required');
  if (rawName.length > 200) throw new Error('Folder name is too long');
  if (
    rawName === '.' ||
    rawName === '..' ||
    rawName.includes('/') ||
    rawName.includes('\\') ||
    rawName.includes('\0') ||
    /[<>:"|?*]/.test(rawName)
  ) {
    throw new Error('Invalid folder name');
  }

  let normalizedParent = rawParent;
  if (process.platform === 'win32' && /^[a-zA-Z]:$/.test(normalizedParent)) {
    normalizedParent += '\\';
  }
  const base = path.resolve(normalizedParent);
  if (!isExistingDir(base)) {
    throw new Error(`Parent directory does not exist: ${base}`);
  }

  const full = path.join(base, rawName);
  if (path.dirname(full) !== base) {
    throw new Error('Invalid folder name');
  }

  fs.mkdirSync(full, { recursive: false });
  return full;
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico']);
const MAX_TEXT = 512 * 1024;

export interface FileContent {
  path: string;
  kind: 'text' | 'image' | 'binary' | 'toolarge';
  text?: string;
  dataUrl?: string;
  size: number;
  ext: string;
}

export function readFileContent(root: string, rel: string): FileContent {
  const full = safeJoin(root, rel);
  const st = fs.statSync(full);
  const ext = path.extname(full).toLowerCase();
  if (IMAGE_EXT.has(ext)) {
    if (st.size > 4 * 1024 * 1024) return { path: rel, kind: 'toolarge', size: st.size, ext };
    const mime = ext === '.svg' ? 'image/svg+xml' : `image/${ext.slice(1).replace('jpg', 'jpeg')}`;
    return { path: rel, kind: 'image', dataUrl: `data:${mime};base64,${fs.readFileSync(full).toString('base64')}`, size: st.size, ext };
  }
  if (st.size > MAX_TEXT) return { path: rel, kind: 'toolarge', size: st.size, ext };
  const buf = fs.readFileSync(full);
  if (buf.subarray(0, 4096).includes(0)) return { path: rel, kind: 'binary', size: st.size, ext };
  return { path: rel, kind: 'text', text: buf.toString('utf8'), size: st.size, ext };
}

function git(cwd: string, args: string[], timeout = 10000): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile('git', ['-c', 'core.quotepath=false', ...args], { cwd, timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: (stdout || '') + (err ? stderr || '' : '') });
    });
  });
}

export async function gitStatus(cwd: string): Promise<{ isRepo: boolean; changes: GitChange[]; raw: string }> {
  const r = await git(cwd, ['status', '--porcelain=v1', '-uall']);
  if (!r.ok) return { isRepo: false, changes: [], raw: '' };
  const changes: GitChange[] = r.out
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => ({ status: l.slice(0, 2).trim() || '?', path: l.slice(3).replace(/^"|"$/g, '') }))
    .slice(0, 500);
  return { isRepo: true, changes, raw: r.out.trim() };
}

export async function gitDiff(cwd: string, rel: string): Promise<string> {
  safeJoin(cwd, rel);
  const tracked = await git(cwd, ['diff', 'HEAD', '--', rel]);
  if (tracked.ok && tracked.out.trim()) return tracked.out.slice(0, 400_000);
  const untracked = await git(cwd, ['diff', '--no-index', '--', process.platform === 'win32' ? 'NUL' : '/dev/null', rel]);
  return (untracked.out || '').slice(0, 400_000);
}
