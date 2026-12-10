import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentDescriptor,
  ModelPrefs,
  NativeSessionInfo,
  SessionRecord,
  StoredEvent,
} from '../../../shared/types.ts';
import { ChatView } from '../components/ChatView.tsx';
import { NewSessionView } from '../components/NewSessionView.tsx';
import { RightPane } from '../components/RightPane.tsx';
import {
  agentVisual,
  basenameOf,
  formatEffortLabel,
  formatRelativeTime,
  normalizePathKey,
  sameWorkspacePath,
  statusLabel,
} from '../lib/agents.ts';
import type { CreateSessionInput, TransportMode } from '../lib/client.ts';
import { Icon } from '../components/Icon.tsx';
import { TaskPanel } from '../components/TaskPanel.tsx';

interface WorkbenchProps {
  agents: AgentDescriptor[];
  sessions: SessionRecord[];
  nativeSessions: NativeSessionInfo[];
  modelPrefs: ModelPrefs;
  draftsByKey: Record<string, string>;
  onDraftChange: (key: string, text: string) => void;
  workspaces: string[];
  selectedCwd: string;
  onCwdChange: (cwd: string) => void;
  onOpenFolderBrowser: () => void;
  onOpenSettings: () => void;
  updateAvailable?: boolean;
  activeSessionId: string | null;
  onSelectSession: (id: string | null) => void;
  eventsBySession: Record<string, StoredEvent[]>;
  transport: TransportMode;
  canUpdateContext: boolean;
  onCreateSession: (input: CreateSessionInput) => Promise<void>;
  onUpdateSession: (id: string, patch: { title?: string; archived?: boolean }) => Promise<void>;
  onRequestDeleteSession: (session: SessionRecord) => void;
  onSessionPatched: (session: SessionRecord) => void;
  onToggleFavorite: (agentId: string, modelId: string, favorite: boolean) => Promise<void>;
  onProbeAgent: (id: string) => Promise<void>;
  onProbeAllAgents: () => Promise<void>;
  onRefreshNative: () => Promise<void>;
  onSendContextBack: (text: string) => Promise<void>;
  activeRunnerCount: number;
  onReleaseSession: (id: string) => Promise<void>;
  onReleaseAllIdle: () => Promise<void>;
  onToast: (msg: string) => void;
}

interface ProjectGroup {
  key: string;
  cwd: string;
  name: string;
  isCurrent: boolean;
  sessions: SessionRecord[];
  latestAt: number;
}

export const Workbench: React.FC<WorkbenchProps> = ({
  agents,
  sessions,
  nativeSessions,
  modelPrefs,
  draftsByKey,
  onDraftChange,
  workspaces,
  selectedCwd,
  onCwdChange,
  onOpenFolderBrowser,
  onOpenSettings,
  updateAvailable = false,
  activeSessionId,
  onSelectSession,
  eventsBySession,
  transport,
  canUpdateContext,
  onCreateSession,
  onUpdateSession,
  onRequestDeleteSession,
  onSessionPatched,
  onToggleFavorite,
  onProbeAgent,
  onProbeAllAgents,
  onRefreshNative,
  onSendContextBack,
  activeRunnerCount,
  onReleaseSession,
  onReleaseAllIdle,
  onToast,
}) => {
  const [launcherMode, setLauncherMode] = useState<'new' | 'handoff'>('new');
  const [taskMode, setTaskMode] = useState<'list' | 'compose' | null>(null);
  const [taskListHost, setTaskListHost] = useState<HTMLDivElement | null>(null);
  const [taskFormKey, setTaskFormKey] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(() => {
    try { return localStorage.getItem('aha.rightPaneOpen') === 'true'; } catch { return false; }
  });
  const [probingAll, setProbingAll] = useState(false);

  useEffect(() => {
    try { localStorage.setItem('aha.rightPaneOpen', String(rightOpen)); } catch {}
  }, [rightOpen]);

  // Sidebar filtering & project grouping
  const [scope, setScope] = useState<'current' | 'all'>('current');
  const [sessionSearch, setSessionSearch] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [archivedExpanded, setArchivedExpanded] = useState(false);

  // Session card menu & inline rename
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameComposingRef = useRef(false);

  // Close session menu on outside click / Escape
  useEffect(() => {
    if (!openMenuId) return;
    const onDocClick = () => setOpenMenuId(null);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setOpenMenuId(null);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [openMenuId]);

  useEffect(() => {
    if (renamingId) {
      window.setTimeout(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      }, 20);
    }
  }, [renamingId]);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const activeAgent = activeSession
    ? agents.find((a) => a.id === activeSession.agentId)
    : undefined;
  const inspectorCwd = activeSession?.cwd || selectedCwd;

  const handleRefreshModels = async () => {
    setProbingAll(true);
    try {
      await onProbeAllAgents();
    } finally {
      setProbingAll(false);
    }
  };

  const startRename = (s: SessionRecord) => {
    setOpenMenuId(null);
    setRenamingId(s.id);
    setRenameValue(s.title);
  };

  const commitRename = async (s: SessionRecord) => {
    const trimmed = renameValue.trim();
    setRenamingId(null);
    if (!trimmed || trimmed === s.title) return;
    await onUpdateSession(s.id, { title: trimmed });
  };

  const matchesSearch = (s: SessionRecord): boolean => {
    const q = sessionSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      s.title.toLowerCase().includes(q) ||
      s.cwd.toLowerCase().includes(q) ||
      String(s.agentId).toLowerCase().includes(q) ||
      (s.effectiveModel || s.modelId).toLowerCase().includes(q)
    );
  };

  const activeAllSessions = useMemo(
    () => sessions.filter((s) => !s.archived && matchesSearch(s)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessions, sessionSearch],
  );

  const currentProjectSessions = useMemo(
    () => activeAllSessions.filter((s) => sameWorkspacePath(s.cwd, selectedCwd)),
    [activeAllSessions, selectedCwd],
  );

  const archivedSessions = useMemo(
    () =>
      sessions.filter((s) => {
        if (!s.archived) return false;
        if (!matchesSearch(s)) return false;
        if (scope === 'current' && selectedCwd && !sameWorkspacePath(s.cwd, selectedCwd)) {
          return false;
        }
        return true;
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessions, sessionSearch, scope, selectedCwd],
  );

  const projectGroups = useMemo<ProjectGroup[]>(() => {
    const map = new Map<string, ProjectGroup>();
    for (const s of activeAllSessions) {
      const key = normalizePathKey(s.cwd) || '__unknown__';
      let g = map.get(key);
      if (!g) {
        g = {
          key,
          cwd: s.cwd,
          name: basenameOf(s.cwd) || s.cwd,
          isCurrent: sameWorkspacePath(s.cwd, selectedCwd),
          sessions: [],
          latestAt: 0,
        };
        map.set(key, g);
      }
      g.sessions.push(s);
      if (s.updatedAt > g.latestAt) g.latestAt = s.updatedAt;
    }
    return [...map.values()].sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      return b.latestAt - a.latestAt;
    });
  }, [activeAllSessions, selectedCwd]);

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const renderSessionCard = (s: SessionRecord, hideProjectName = false) => {
    const desc = agents.find((a) => a.id === s.agentId);
    const v = agentVisual(s.agentId, desc?.name);
    const isActive = s.id === activeSessionId;
    const isRenaming = renamingId === s.id;
    const isMenuOpen = openMenuId === s.id;
    const modelBase = s.effectiveModel || (s.modelId === 'default' ? 'default' : s.modelId);
    const eff = s.effectiveEffort ?? s.effort;
    const modelShort = eff ? `${modelBase} (${formatEffortLabel(eff)})` : modelBase;

    return (
      <div
        key={s.id}
        role="button"
        tabIndex={0}
        className={`aha-session-item ${isActive ? 'active' : ''} ${s.archived ? 'archived' : ''}`}
        onClick={() => {
          if (!isRenaming) { onSelectSession(s.id); setSidebarOpen(false); }
        }}
        onKeyDown={(e) => {
          if (isRenaming) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectSession(s.id);
            setSidebarOpen(false);
          }
        }}
      >
        <div className="aha-session-top">
          <span className={`aha-dot aha-dot-${s.status}`} title={statusLabel(s.status)} />
          <span
            style={{
              fontSize: 10,
              fontWeight: 700,
              padding: '0 5px',
              borderRadius: 4,
              color: v.color,
              background: v.bg,
              flexShrink: 0,
            }}
          >
            {v.short}
          </span>
          {isRenaming ? (
            <input
              ref={renameInputRef}
              className="aha-input"
              value={renameValue}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setRenameValue(e.target.value)}
              onCompositionStart={() => {
                renameComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                renameComposingRef.current = false;
              }}
              onBlur={() => void commitRename(s)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (renameComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                  return;
                }
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void commitRename(s);
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setRenamingId(null);
                }
              }}
              style={{ fontSize: 12, padding: '1px 5px', flex: 1, minWidth: 0 }}
            />
          ) : (
            <span className="aha-session-title" title={s.title}>
              {s.title}
            </span>
          )}
          <button
            type="button"
            className="aha-session-menu-btn"
            title="会话操作"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              setOpenMenuId((cur) => (cur === s.id ? null : s.id));
            }}
          >
            ···
          </button>
        </div>

        <div className="aha-session-meta">
          <span
            style={{
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              maxWidth: hideProjectName ? 155 : 115,
            }}
            title={modelShort}
          >
            {modelShort}
          </span>
          {!hideProjectName && (
            <>
              <span>·</span>
              <span
                title={s.cwd}
                style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}
              >
                {basenameOf(s.cwd)}
              </span>
            </>
          )}
          <span style={{ marginLeft: hideProjectName ? 'auto' : 0, flexShrink: 0 }}>
            {formatRelativeTime(s.updatedAt)}
          </span>
        </div>

        {isMenuOpen && (
          <div
            className="aha-card-menu"
            role="menu"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="aha-card-menu-item"
              onClick={() => startRename(s)}
            >
              ✏️ 重命名
            </button>
            <button
              type="button"
              className="aha-card-menu-item"
              onClick={() => {
                setOpenMenuId(null);
                void onUpdateSession(s.id, { archived: !s.archived });
              }}
            >
              {s.archived ? '📂 取消归档' : '📦 归档'}
            </button>
            {s.runnerAlive && s.status === 'ready' && (
              <button
                type="button"
                className="aha-card-menu-item"
                onClick={() => {
                  setOpenMenuId(null);
                  void onReleaseSession(s.id);
                }}
              >
                💤 释放进程 (休眠)
              </button>
            )}
            <button
              type="button"
              className="aha-card-menu-item danger"
              onClick={() => {
                setOpenMenuId(null);
                onRequestDeleteSession(s);
              }}
            >
              🗑 删除
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className={`aha-workbench ${rightOpen ? '' : 'right-collapsed'} ${sidebarOpen ? 'sidebar-open' : ''}`}>
      <button type="button" className="aha-btn aha-btn-ghost aha-sidebar-toggle" aria-label={sidebarOpen ? '收起会话列表' : '展开会话列表'} aria-expanded={sidebarOpen} onClick={() => setSidebarOpen((open) => !open)}>☰</button>
      {sidebarOpen && <button type="button" className="aha-sidebar-dismiss" aria-label="关闭会话列表" onClick={() => setSidebarOpen(false)} />}
      {/* Left Sidebar */}
      <aside className="aha-sidebar">
        <div className="aha-sidebar-head">
          <div className="aha-brand">
            <div className="aha-brand-title">
              <span className="aha-brand-logo">A</span>
              <span>Agent Handoff</span>
            </div>
            <span
              className={`aha-pill ${
                transport === 'ws'
                  ? 'aha-pill-success'
                  : transport === 'poll'
                    ? 'aha-pill-info'
                    : 'aha-pill-warning'
              }`}
              title={
                transport === 'ws'
                  ? '实时流: WebSocket 已连接'
                  : transport === 'poll'
                    ? '实时流: MCP 长轮询回退模式'
                    : '正在连接实时流'
              }
            >
              {transport === 'ws' ? 'WS' : transport === 'poll' ? 'Poll' : '…'}
            </span>
          </div>

          {/* Workspace header + built-in FolderBrowserModal button */}
          <div className="aha-workspace-box">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
              <span className="aha-label">当前工作区</span>
              <button
                type="button"
                className="aha-btn aha-btn-xs"
                onClick={onOpenFolderBrowser}
                title="使用内置目录浏览器选择工作区"
              >
                <Icon name="folder" size={13} />浏览
              </button>
            </div>
            {workspaces.length > 0 ? (
              <select
                className="aha-select"
                value={workspaces.includes(selectedCwd) ? selectedCwd : '__current__'}
                onChange={(e) => {
                  if (e.target.value !== '__current__') {
                    onCwdChange(e.target.value);
                  }
                }}
                style={{ fontSize: 12, padding: '5px 8px' }}
                title={selectedCwd}
              >
                {!workspaces.includes(selectedCwd) && selectedCwd && (
                  <option value="__current__">{basenameOf(selectedCwd)} — {selectedCwd}</option>
                )}
                {workspaces.map((w) => (
                  <option key={w} value={w}>
                    {basenameOf(w)} — {w}
                  </option>
                ))}
              </select>
            ) : (
              <div
                className="aha-mono"
                style={{
                  fontSize: 11.5,
                  color: 'var(--aha-fg-2)',
                  padding: '4px 7px',
                  borderRadius: 5,
                  border: '1px solid var(--aha-border)',
                  background: 'var(--aha-bg)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
                title={selectedCwd}
              >
                {selectedCwd ? basenameOf(selectedCwd) : '未选择目录'}
              </div>
            )}
          </div>

          <div className="aha-sidebar-actions">
            <button
              type="button"
              className="aha-btn aha-btn-primary aha-btn-sm"
              onClick={() => {
                setTaskMode(null);
                setLauncherMode('new');
                setSidebarOpen(false);
                onSelectSession(null);
              }}
            >
              + 新建会话
            </button>
            <button
              type="button"
              className="aha-btn aha-btn-sm"
              onClick={() => {
                setTaskMode(null);
                setLauncherMode('handoff');
                setSidebarOpen(false);
                onSelectSession(null);
                void onRefreshNative();
              }}
              title="从 Antigravity 原生对话生成接力上下文"
            >
              接力
            </button>
          </div>
          <div className="aha-sidebar-actions">
            <button type="button" className="aha-btn aha-btn-sm"
              onClick={() => { setTaskMode('compose'); setTaskFormKey((key) => key + 1); setSidebarOpen(false); }}>+ 委派任务</button>
            <button type="button" className="aha-btn aha-btn-sm" aria-pressed={Boolean(taskMode)}
              onClick={() => { setTaskMode(taskMode ? null : 'list'); setSidebarOpen(false); }}>{taskMode ? '会话' : '子任务'}</button>
          </div>

          {/* Project filter toggle + quick search */}
          <div className="aha-sidebar-filter" hidden={Boolean(taskMode)}>
            <div className="aha-tabs" style={{ width: '100%', display: 'grid', gridTemplateColumns: '1fr 1fr' }}>
              <button
                type="button"
                className={`aha-tab ${scope === 'current' ? 'active' : ''}`}
                style={{ padding: '4px 6px', fontSize: 11.5 }}
                onClick={() => setScope('current')}
              >
                当前项目 ({currentProjectSessions.length})
              </button>
              <button
                type="button"
                className={`aha-tab ${scope === 'all' ? 'active' : ''}`}
                style={{ padding: '4px 6px', fontSize: 11.5 }}
                onClick={() => setScope('all')}
              >
                全部项目 ({activeAllSessions.length})
              </button>
            </div>
            <div style={{ position: 'relative' }}>
              <input
                type="text"
                className="aha-input"
                value={sessionSearch}
                onChange={(e) => setSessionSearch(e.target.value)}
                placeholder="搜索会话标题、模型或目录…"
                style={{ fontSize: 11.5, padding: '4px 24px 4px 8px' }}
              />
              {sessionSearch && (
                <button
                  type="button"
                  className="aha-search-clear"
                  onClick={() => setSessionSearch('')}
                  title="清空搜索"
                >
                  ×
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Session List (Current Project flat OR All Projects collapsible tree groups) */}
        <div className="aha-session-list" hidden={Boolean(taskMode)}>
          {scope === 'current' ? (
            currentProjectSessions.length === 0 ? (
              <div style={{ padding: '18px 10px', textAlign: 'center', color: 'var(--aha-fg-3)', fontSize: 12, display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'center' }}>
                <span>
                  {sessionSearch.trim()
                    ? '当前项目无匹配的会话。'
                    : '当前工作区暂无会话。点击上方「新建会话」或「接力」开始。'}
                </span>
                {activeAllSessions.length > 0 && (
                  <button
                    type="button"
                    className="aha-btn aha-btn-xs"
                    onClick={() => setScope('all')}
                  >
                    查看全部项目 ({activeAllSessions.length})
                  </button>
                )}
              </div>
            ) : (
              currentProjectSessions.map((s) => renderSessionCard(s, true))
            )
          ) : projectGroups.length === 0 ? (
            <div style={{ padding: '18px 10px', textAlign: 'center', color: 'var(--aha-fg-3)', fontSize: 12 }}>
              {sessionSearch.trim() ? '无匹配的会话。' : '暂无会话。点击上方「新建会话」或「接力」开始。'}
            </div>
          ) : (
            projectGroups.map((group) => {
              const collapsed = Boolean(collapsedGroups[group.key]);
              return (
                <div key={group.key} className="aha-proj-group">
                  <button
                    type="button"
                    className={`aha-proj-group-head ${group.isCurrent ? 'current' : ''}`}
                    onClick={() => toggleGroup(group.key)}
                    title={group.cwd}
                  >
                    <span className="aha-proj-chevron">{collapsed ? '▸' : '▾'}</span>
                    <span className="aha-proj-name">📁 {group.name}</span>
                    {group.isCurrent && (
                      <span className="aha-pill aha-pill-info" style={{ fontSize: 9.5, padding: '0 4px' }}>
                        当前
                      </span>
                    )}
                    <span className="aha-pill" style={{ fontSize: 10, padding: '0 5px', marginLeft: 'auto' }}>
                      {group.sessions.length}
                    </span>
                  </button>
                  {!collapsed && (
                    <div className="aha-proj-group-body">
                      {group.sessions.map((s) => renderSessionCard(s, true))}
                    </div>
                  )}
                </div>
              );
            })
          )}

          {/* Collapsible Archived Group */}
          {archivedSessions.length > 0 && (
            <div className="aha-archived-group">
              <button
                type="button"
                className="aha-proj-group-head"
                onClick={() => setArchivedExpanded((v) => !v)}
              >
                <span className="aha-proj-chevron">{archivedExpanded ? '▾' : '▸'}</span>
                <span className="aha-proj-name">📦 已归档</span>
                <span className="aha-pill" style={{ fontSize: 10, padding: '0 5px', marginLeft: 'auto' }}>
                  {archivedSessions.length}
                </span>
              </button>
              {archivedExpanded && (
                <div className="aha-proj-group-body">
                  {archivedSessions.map((s) => renderSessionCard(s, false))}
                </div>
              )}
            </div>
          )}
        </div>

        {taskMode && <div ref={setTaskListHost} className="aha-task-sidebar" />}
        {/* Bottom Agent Status Strip + Settings */}
        <div className="aha-agent-strip">
          <div className="aha-agent-strip-head">
            <span className="aha-label">
              本地 CLIs ({agents.filter((a) => a.installed).length}/{agents.length})
            </span>
            <div style={{ display: 'flex', gap: 4 }}>
              {activeRunnerCount > 0 && (
                <button
                  type="button"
                  className="aha-btn aha-btn-ghost aha-btn-xs"
                  onClick={() => void onReleaseAllIdle()}
                  title={`当前有 ${activeRunnerCount} 个活跃 Agent 进程，点击释放全部空闲进程`}
                >
                  💤 {activeRunnerCount}
                </button>
              )}
              <button
                type="button"
                className="aha-btn aha-btn-ghost aha-btn-xs"
                disabled={probingAll}
                onClick={() => void handleRefreshModels()}
                title="重新探测已安装 ACP CLI 的模型与命令列表"
              >
                {probingAll ? '刷新中…' : '↻'}
              </button>
              <button
                type="button"
                className="aha-btn aha-btn-xs aha-settings-btn"
                onClick={onOpenSettings}
                title={updateAvailable ? '发现新版本，点击查看更新' : '管理内置 CLI、自定义 ACP Agents 与更新'}
              >
                ⚙ 设置
                {updateAvailable && <span className="aha-update-dot" aria-label="发现新版本" />}
              </button>
            </div>
          </div>
          <div className="aha-agent-chips">
            {agents.map((a) => {
              const v = agentVisual(a.id, a.name);
              return (
                <span
                  key={a.id}
                  className={`aha-agent-chip ${a.installed ? '' : 'missing'}`}
                  title={
                    a.installed
                      ? `${a.name}${a.version ? ` (${a.version})` : ''} · ${Math.max(0, a.models.length - 1)} 个模型${a.probing ? ' · 探测中' : ''}`
                      : `${a.name}: ${a.probeError || '未安装'}`
                  }
                >
                  <span
                    className="aha-dot"
                    style={{
                      width: 6,
                      height: 6,
                      background: a.installed ? v.color : 'var(--aha-fg-3)',
                    }}
                  />
                  <span>{a.id}</span>
                  {a.probing && <span style={{ color: 'var(--aha-info)' }}>…</span>}
                </span>
              );
            })}
          </div>
        </div>
      </aside>

      {/* Center Pane */}
      <main className="aha-center">
        {taskMode ? (
          <TaskPanel key={taskFormKey} agents={agents} sessions={sessions} modelPrefs={modelPrefs}
            nativeSessions={nativeSessions} cwd={selectedCwd} source={activeSession?.sourceNativeConversationId ?? activeSession?.id}
            compose={taskMode === 'compose'} listHost={taskListHost} onProbe={onProbeAgent}
            onFavorite={onToggleFavorite} onToast={onToast} />
        ) : activeSession ? (
          <ChatView
            key={activeSession.id}
            session={activeSession}
            agent={activeAgent}
            events={eventsBySession[activeSession.id] ?? []}
            modelPrefs={modelPrefs}
            draft={draftsByKey[activeSession.id] ?? ''}
            onDraftChange={(val) => onDraftChange(activeSession.id, val)}
            onToggleFavorite={onToggleFavorite}
            onProbeAgent={onProbeAgent}
            onSessionPatched={onSessionPatched}
            rightPaneOpen={rightOpen}
            onToggleRightPane={() => setRightOpen((o) => !o)}
            canUpdateContext={canUpdateContext}
            onSendContextBack={onSendContextBack}
            onReleaseSession={onReleaseSession}
            onToast={onToast}
          />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
            <div className="aha-chat-header">
              <div className="aha-chat-title">Agent Handoff</div>
              <button
                type="button"
                className="aha-btn aha-btn-sm"
                onClick={() => setRightOpen((o) => !o)}
              >
                {rightOpen ? '隐藏文件 ◨' : '文件 / Diff ◨'}
              </button>
            </div>
            <NewSessionView
              mode={launcherMode}
              onModeChange={setLauncherMode}
              agents={agents}
              modelPrefs={modelPrefs}
              workspaces={workspaces}
              selectedCwd={selectedCwd}
              onCwdChange={onCwdChange}
              onOpenFolderBrowser={onOpenFolderBrowser}
              nativeSessions={nativeSessions}
              newPromptDraft={draftsByKey['__new__'] ?? ''}
              onNewPromptDraftChange={(val) => onDraftChange('__new__', val)}
              handoffNextDraft={draftsByKey['__handoff_next__'] ?? ''}
              onHandoffNextDraftChange={(val) => onDraftChange('__handoff_next__', val)}
              onRefreshNative={onRefreshNative}
              onProbeAgent={onProbeAgent}
              onToggleFavorite={onToggleFavorite}
              onCreateSession={onCreateSession}
              onToast={onToast}
            />
          </div>
        )}
      </main>

      {/* Right Pane */}
      {rightOpen && <RightPane cwd={inspectorCwd} onToast={onToast} />}
    </div>
  );
};
