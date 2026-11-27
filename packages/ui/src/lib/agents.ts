import type { AgentId, PermissionMode, SessionStatus } from '../../../shared/types.ts';

export interface AgentVisual {
  label: string;
  short: string;
  color: string;
  bg: string;
}

const AGENT_MAP: Record<string, AgentVisual> = {
  claude: { label: 'Claude Code', short: 'CC', color: '#e67e45', bg: 'rgba(230, 126, 69, 0.16)' },
  codex: { label: 'Codex', short: 'CX', color: '#38bdf8', bg: 'rgba(56, 189, 248, 0.16)' },
  codebuddy: { label: 'CodeBuddy', short: 'CB', color: '#34d399', bg: 'rgba(52, 211, 153, 0.16)' },
  hermes: { label: 'Hermes Agent', short: 'HM', color: '#c084fc', bg: 'rgba(192, 132, 252, 0.16)' },
  pi: { label: 'Pi', short: 'PI', color: '#f472b6', bg: 'rgba(244, 114, 182, 0.16)' },
};

const CUSTOM_PALETTE: Array<{ color: string; bg: string }> = [
  { color: '#60a5fa', bg: 'rgba(96, 165, 250, 0.16)' },
  { color: '#a78bfa', bg: 'rgba(167, 139, 250, 0.16)' },
  { color: '#2dd4bf', bg: 'rgba(45, 212, 191, 0.16)' },
  { color: '#fbbf24', bg: 'rgba(251, 191, 36, 0.16)' },
  { color: '#fb7185', bg: 'rgba(251, 113, 133, 0.16)' },
  { color: '#4ade80', bg: 'rgba(74, 222, 128, 0.16)' },
];

function hashString(str: string): number {
  let h = 0;
  for (let i = 0; i < str.length; i += 1) {
    h = (h * 31 + str.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

export function agentVisual(id: AgentId, fallbackName?: string): AgentVisual {
  const builtin = AGENT_MAP[id];
  if (builtin) return builtin;
  const label = fallbackName || String(id);
  const shortSource = label.replace(/[^a-zA-Z0-9\u4e00-\u9fa5]/g, '') || String(id);
  const short = shortSource.slice(0, 2).toUpperCase();
  const palette = CUSTOM_PALETTE[hashString(String(id)) % CUSTOM_PALETTE.length];
  return {
    label,
    short,
    color: palette.color,
    bg: palette.bg,
  };
}

export const PERMISSION_MODES: Array<{ value: PermissionMode; label: string; short: string; desc: string }> = [
  { value: 'ask', label: 'Ask (每次确认)', short: 'ask', desc: '写入和命令执行需手动批准' },
  { value: 'auto-edit', label: 'Auto-Edit (自动编辑)', short: 'auto-edit', desc: '自动允许编辑文件，命令仍需确认' },
  { value: 'yolo', label: 'YOLO (全自动)', short: 'yolo', desc: '自动批准所有工具和命令' },
];

export function statusLabel(status: SessionStatus): string {
  switch (status) {
    case 'starting':
      return '启动中';
    case 'ready':
      return '就绪';
    case 'running':
      return '运行中';
    case 'waiting_approval':
      return '待审批';
    case 'error':
      return '错误';
    case 'stopped':
      return '已休眠';
    default:
      return status;
  }
}

export function formatRelativeTime(ts: number): string {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m 前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h 前`;
  const day = Math.floor(hr / 24);
  return `${day}d 前`;
}

export function formatBytes(n?: number): string {
  if (n === undefined) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function joinWinOrPosixPath(cwd: string, rel: string): string {
  const cleanRel = rel.replace(/^[/\\]+/, '');
  const useBackslash = cwd.includes('\\') && !cwd.startsWith('/');
  const sep = useBackslash ? '\\' : '/';
  const base = cwd.replace(/[/\\]+$/, '');
  const joinedRel = useBackslash ? cleanRel.replace(/\//g, '\\') : cleanRel.replace(/\\/g, '/');
  return joinedRel ? `${base}${sep}${joinedRel}` : base;
}

export function basenameOf(p: string): string {
  const parts = p.replace(/[/\\]+$/, '').split(/[/\\]/);
  return parts[parts.length - 1] || p;
}

export function normalizePathKey(p?: string): string {
  if (!p) return '';
  let s = p.trim().replace(/\\/g, '/');
  // Strip trailing slashes except root '/' or 'C:/'
  while (s.length > 1 && s.endsWith('/') && !/^[a-zA-Z]:\/$/.test(s)) {
    s = s.slice(0, -1);
  }
  // Case-insensitive normalization for Windows paths (drive letter or UNC)
  if (/^[a-zA-Z]:/.test(s) || p.includes('\\')) {
    s = s.toLowerCase();
  }
  return s;
}

export function sameWorkspacePath(a?: string, b?: string): boolean {
  const na = normalizePathKey(a);
  const nb = normalizePathKey(b);
  return Boolean(na && nb && na === nb);
}

const EFFORT_LABELS: Record<string, string> = {
  disabled: 'Off',
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  ultra: 'Ultra',
  enabled: 'Auto',
};

export function formatEffortLabel(effort?: string): string {
  if (!effort) return '';
  return EFFORT_LABELS[effort.toLowerCase()] ?? effort;
}
