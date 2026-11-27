import React, { useEffect, useMemo, useState } from 'react';
import type {
  AgentDescriptor,
  AgentId,
  HandoffBrief,
  ModelPrefs,
  NativeSessionInfo,
  PermissionMode,
  SessionRecord,
  StoredEvent,
} from '../../../shared/types.ts';
import { ChatView } from '../components/ChatView.tsx';
import { composeHandoffPrompt, HandoffPanel } from '../components/HandoffPanel.tsx';
import { ModelPicker } from '../components/ModelPicker.tsx';
import { agentVisual, PERMISSION_MODES, statusLabel } from '../lib/agents.ts';
import { ahaClient, type CreateSessionInput, type TransportMode } from '../lib/client.ts';

interface AuxHandoffProps {
  agents: AgentDescriptor[];
  sessions: SessionRecord[];
  nativeSessions: NativeSessionInfo[];
  modelPrefs: ModelPrefs;
  draftsByKey: Record<string, string>;
  onDraftChange: (key: string, text: string) => void;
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
  initialConversationId?: string;
  onCreateSession: (input: CreateSessionInput) => Promise<void>;
  onSessionPatched: (session: SessionRecord) => void;
  onToggleFavorite: (agentId: string, modelId: string, favorite: boolean) => Promise<void>;
  onProbeAgent: (id: string) => Promise<void>;
  onRefreshNative: () => Promise<void>;
  onSendContextBack: (text: string) => Promise<void>;
  onToast: (msg: string) => void;
}

export const AuxHandoff: React.FC<AuxHandoffProps> = ({
  agents,
  sessions,
  nativeSessions,
  modelPrefs,
  draftsByKey,
  onDraftChange,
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
  initialConversationId,
  onCreateSession,
  onSessionPatched,
  onToggleFavorite,
  onProbeAgent,
  onRefreshNative,
  onSendContextBack,
  onToast,
}) => {
  const [tab, setTab] = useState<'handoff' | 'chat'>('handoff');

  const firstInstalled = useMemo(
    () => agents.find((a) => a.installed)?.id ?? agents[0]?.id ?? 'claude',
    [agents],
  );
  const [agentId, setAgentId] = useState<AgentId>(firstInstalled);
  const [modelId, setModelId] = useState<string>('default');
  const [effort, setEffort] = useState<string | undefined>(undefined);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('ask');

  const [selectedNativeId, setSelectedNativeId] = useState<string | null>(null);
  const [briefLoading, setBriefLoading] = useState(false);
  const [briefData, setBriefData] = useState<HandoffBrief | null>(null);
  const [contextText, setContextText] = useState('');
  const [launching, setLaunching] = useState(false);

  useEffect(() => {
    if (!agents.some((a) => a.id === agentId && a.installed)) {
      const avail = agents.find((a) => a.installed);
      if (avail) setAgentId(avail.id);
    }
  }, [agents, agentId]);

  const currentAgent = useMemo(
    () => agents.find((a) => a.id === agentId),
    [agents, agentId],
  );

  useEffect(() => {
    const models = currentAgent?.models ?? [];
    if (modelId !== 'default' && !models.some((m) => m.id === modelId)) {
      setModelId('default');
      setEffort(undefined);
    }
  }, [currentAgent?.models, modelId]);

  const loadBriefFor = async (conversationId: string, cwdHint?: string) => {
    setSelectedNativeId(conversationId);
    setBriefLoading(true);
    try {
      const brief = await ahaClient.buildNativeBrief({
        conversationId,
        cwd: cwdHint || selectedCwd || undefined,
      });
      setBriefData(brief);
      setContextText(brief.contextText || brief.brief || '');
      if (brief.cwd) onCwdChange(brief.cwd);
    } catch (err) {
      onToast(`加载接力摘要失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBriefLoading(false);
    }
  };

  // Auto-select hinted conversationId or first non-empty / quota-exhausted native session
  useEffect(() => {
    if (selectedNativeId || nativeSessions.length === 0) return;
    const hinted = initialConversationId
      ? nativeSessions.find((n) => n.conversationId === initialConversationId)
      : undefined;
    const nonEmpty = nativeSessions.filter((n) => (n.turns ?? 0) > 0);
    const pool = nonEmpty.length > 0 ? nonEmpty : nativeSessions;
    const target = hinted ?? pool.find((n) => n.quotaExhausted) ?? pool[0];
    if (target) {
      void loadBriefFor(target.conversationId, target.cwd);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialConversationId, nativeSessions]);

  const nextStep = draftsByKey['__handoff_next__'] ?? '';

  const handleLaunch = async () => {
    const cwd = selectedCwd.trim();
    if (!cwd) {
      onToast('请填写工作区目录');
      return;
    }
    if (!currentAgent?.installed) {
      onToast(`目标 Agent (${agentId}) 未安装`);
      return;
    }
    const initialPrompt = composeHandoffPrompt(contextText, nextStep);
    if (!initialPrompt) {
      onToast('请先选择对话或输入接力内容');
      return;
    }

    setLaunching(true);
    try {
      await onCreateSession({
        cwd,
        agentId,
        modelId,
        effort,
        permissionMode,
        title: briefData ? `接力: ${briefData.title}` : undefined,
        initialPrompt,
        sourceNativeConversationId: selectedNativeId ?? undefined,
      });
      onDraftChange('__handoff_next__', '');
      setTab('chat');
    } finally {
      setLaunching(false);
    }
  };

  const visibleSessions = useMemo(
    () => sessions.filter((s) => !s.archived),
    [sessions],
  );

  const visibleNativeCount = useMemo(
    () => nativeSessions.filter((n) => (n.turns ?? 0) > 0).length,
    [nativeSessions],
  );

  const activeSession =
    visibleSessions.find((s) => s.id === activeSessionId) ??
    sessions.find((s) => s.id === activeSessionId) ??
    visibleSessions[0] ??
    null;
  const activeAgent = activeSession
    ? agents.find((a) => a.id === activeSession.agentId)
    : undefined;

  return (
    <div className="aha-aux">
      {/* Compact Header */}
      <div className="aha-aux-head">
        <div className="aha-tabs">
          <button
            type="button"
            className={`aha-tab ${tab === 'handoff' ? 'active' : ''}`}
            onClick={() => setTab('handoff')}
          >
            ⚡ 接力 ({visibleNativeCount})
          </button>
          <button
            type="button"
            className={`aha-tab ${tab === 'chat' ? 'active' : ''}`}
            onClick={() => {
              setTab('chat');
              if (!activeSessionId && visibleSessions[0]) onSelectSession(visibleSessions[0].id);
            }}
          >
            💬 会话 ({visibleSessions.length})
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
          <span
            className={`aha-pill ${transport === 'ws' ? 'aha-pill-success' : 'aha-pill-info'}`}
            style={{ fontSize: 10 }}
          >
            {transport === 'ws' ? 'WS' : transport === 'poll' ? 'Poll' : '…'}
          </span>
          <button
            type="button"
            className="aha-btn aha-btn-ghost aha-btn-xs aha-settings-btn"
            onClick={onOpenSettings}
            title={updateAvailable ? '发现新版本，点击查看更新' : 'Agent、自定义 ACP 与更新设置'}
          >
            ⚙ 设置
            {updateAvailable && <span className="aha-update-dot" aria-label="发现新版本" />}
          </button>
        </div>
      </div>

      {tab === 'handoff' ? (
        <div className="aha-aux-body">
          {/* Redesigned Handoff Source List + Collapsible Context Preview + Next Step */}
          <HandoffPanel
            nativeSessions={nativeSessions}
            selectedCwd={selectedCwd}
            selectedNativeId={selectedNativeId}
            briefLoading={briefLoading}
            briefData={briefData}
            contextText={contextText}
            onContextTextChange={setContextText}
            nextStep={nextStep}
            onNextStepChange={(val) => onDraftChange('__handoff_next__', val)}
            onSelectNative={(ns) => void loadBriefFor(ns.conversationId, ns.cwd)}
            onRefreshNative={onRefreshNative}
            compact
          />

          {/* Target Agent, Model & Permission */}
          <div className="aha-field">
            <label className="aha-label">目标 CLI Agent / 模型 / 权限</label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
              <select
                className="aha-select"
                value={agentId}
                onChange={(e) => setAgentId(e.target.value)}
                style={{ fontSize: 12 }}
              >
                {agents.map((a) => (
                  <option key={a.id} value={a.id} disabled={!a.installed}>
                    {a.name}
                    {a.installed ? '' : ' (未安装)'}
                  </option>
                ))}
              </select>

              <select
                className="aha-select"
                value={permissionMode}
                onChange={(e) => setPermissionMode(e.target.value as PermissionMode)}
                style={{ fontSize: 12 }}
              >
                {PERMISSION_MODES.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.short}
                  </option>
                ))}
              </select>
            </div>

            <ModelPicker
              agent={currentAgent}
              modelId={modelId}
              effort={effort}
              modelPrefs={modelPrefs}
              onChange={(nextModel, nextEffort) => {
                setModelId(nextModel);
                setEffort(nextEffort);
              }}
              onToggleFavorite={onToggleFavorite}
              onProbeAgent={onProbeAgent}
              placement="up"
              align="left"
              inlineEffort
            />

            <div style={{ display: 'flex', gap: 5 }}>
              <input
                className="aha-input"
                value={selectedCwd}
                onChange={(e) => onCwdChange(e.target.value)}
                placeholder="工作区目录 (cwd)"
                style={{ fontSize: 11.5, fontFamily: 'var(--aha-mono)', flex: 1 }}
              />
              <button
                type="button"
                className="aha-btn aha-btn-xs"
                onClick={onOpenFolderBrowser}
                title="浏览选择目录"
              >
                📁 浏览
              </button>
            </div>
          </div>

          <button
            type="button"
            className="aha-btn aha-btn-primary"
            style={{ width: '100%', padding: '8px 12px', flexShrink: 0 }}
            disabled={launching || briefLoading || !currentAgent?.installed}
            onClick={() => void handleLaunch()}
          >
            {launching ? '正在启动接力会话…' : '新建接力会话并开始'}
          </button>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          {/* Compact Session Switcher */}
          {visibleSessions.length > 0 && (
            <div
              style={{
                display: 'flex',
                gap: 4,
                padding: '6px 8px',
                borderBottom: '1px solid var(--aha-border)',
                overflowX: 'auto',
                background: 'var(--aha-bg-2)',
                flexShrink: 0,
              }}
            >
              {visibleSessions.map((s) => {
                const desc = agents.find((a) => a.id === s.agentId);
                const v = agentVisual(s.agentId, desc?.name);
                const selected = s.id === activeSession?.id;
                return (
                  <button
                    key={s.id}
                    type="button"
                    className={`aha-btn aha-btn-xs ${selected ? 'aha-btn-primary' : ''}`}
                    onClick={() => onSelectSession(s.id)}
                    title={`${v.label} · ${statusLabel(s.status)} · ${s.title}`}
                  >
                    <span className={`aha-dot aha-dot-${s.status}`} style={{ width: 6, height: 6 }} />
                    <span>{v.short}</span>
                    <span style={{ maxWidth: 110, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {s.title}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {activeSession ? (
            <ChatView
              session={activeSession}
              agent={activeAgent}
              events={eventsBySession[activeSession.id] ?? []}
              modelPrefs={modelPrefs}
              draft={draftsByKey[activeSession.id] ?? ''}
              onDraftChange={(val) => onDraftChange(activeSession.id, val)}
              onToggleFavorite={onToggleFavorite}
              onProbeAgent={onProbeAgent}
              onSessionPatched={onSessionPatched}
              compact
              canUpdateContext={canUpdateContext}
              onSendContextBack={onSendContextBack}
              onToast={onToast}
            />
          ) : (
            <div style={{ padding: 20, textAlign: 'center', color: 'var(--aha-fg-3)' }}>
              暂无活动会话。请切换到「接力」标签发起新会话。
            </div>
          )}
        </div>
      )}
    </div>
  );
};
