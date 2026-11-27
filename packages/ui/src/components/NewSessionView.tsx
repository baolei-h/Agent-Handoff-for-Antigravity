import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentDescriptor,
  AgentId,
  HandoffBrief,
  ModelPrefs,
  NativeSessionInfo,
  PermissionMode,
} from '../../../shared/types.ts';
import { agentVisual, PERMISSION_MODES } from '../lib/agents.ts';
import { ahaClient, type CreateSessionInput } from '../lib/client.ts';
import { composeHandoffPrompt, HandoffPanel } from './HandoffPanel.tsx';
import { ModelPicker } from './ModelPicker.tsx';

interface NewSessionViewProps {
  mode: 'new' | 'handoff';
  onModeChange: (m: 'new' | 'handoff') => void;
  agents: AgentDescriptor[];
  modelPrefs: ModelPrefs;
  workspaces: string[];
  selectedCwd: string;
  onCwdChange: (cwd: string) => void;
  onOpenFolderBrowser: () => void;
  nativeSessions: NativeSessionInfo[];
  newPromptDraft: string;
  onNewPromptDraftChange: (text: string) => void;
  handoffNextDraft: string;
  onHandoffNextDraftChange: (text: string) => void;
  onRefreshNative: () => Promise<void>;
  onProbeAgent: (id: string) => Promise<void>;
  onToggleFavorite: (agentId: string, modelId: string, favorite: boolean) => Promise<void>;
  onCreateSession: (input: CreateSessionInput) => Promise<void>;
  onToast: (msg: string) => void;
}

export const NewSessionView: React.FC<NewSessionViewProps> = ({
  mode,
  onModeChange,
  agents,
  modelPrefs,
  workspaces,
  selectedCwd,
  onCwdChange,
  onOpenFolderBrowser,
  nativeSessions,
  newPromptDraft,
  onNewPromptDraftChange,
  handoffNextDraft,
  onHandoffNextDraftChange,
  onRefreshNative,
  onProbeAgent,
  onToggleFavorite,
  onCreateSession,
  onToast,
}) => {
  const firstInstalled = useMemo(
    () => agents.find((a) => a.installed)?.id ?? agents[0]?.id ?? 'claude',
    [agents],
  );

  const [agentId, setAgentId] = useState<AgentId>(firstInstalled);
  const [modelId, setModelId] = useState<string>('default');
  const [effort, setEffort] = useState<string | undefined>(undefined);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('ask');
  const [title, setTitle] = useState('');
  const [creating, setCreating] = useState(false);

  // Handoff state
  const [selectedNativeId, setSelectedNativeId] = useState<string | null>(null);
  const [briefLoading, setBriefLoading] = useState(false);
  const [briefData, setBriefData] = useState<HandoffBrief | null>(null);
  const [contextText, setContextText] = useState('');

  const promptComposingRef = useRef(false);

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

  const handleSelectNative = async (item: NativeSessionInfo) => {
    setSelectedNativeId(item.conversationId);
    setBriefLoading(true);
    try {
      const brief = await ahaClient.buildNativeBrief({
        conversationId: item.conversationId,
        cwd: item.cwd || selectedCwd || undefined,
      });
      setBriefData(brief);
      setContextText(brief.contextText || brief.brief || '');
      if (brief.cwd) onCwdChange(brief.cwd);
      setTitle(`接力: ${brief.title}`);
    } catch (err) {
      onToast(`生成接力摘要失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBriefLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cwd = selectedCwd.trim();
    if (!cwd) {
      onToast('请先指定有效的工作区路径');
      return;
    }
    if (!currentAgent?.installed) {
      onToast(`所选 Agent (${agentId}) 未安装在 PATH 中`);
      return;
    }

    const initialPrompt =
      mode === 'handoff'
        ? composeHandoffPrompt(contextText, handoffNextDraft)
        : newPromptDraft.trim();

    if (mode === 'handoff' && !initialPrompt) {
      onToast('请先选择一个 Antigravity 对话或填写接力内容');
      return;
    }

    setCreating(true);
    try {
      await onCreateSession({
        cwd,
        agentId,
        modelId,
        effort,
        permissionMode,
        title: title.trim() || undefined,
        initialPrompt: initialPrompt || undefined,
        sourceNativeConversationId: mode === 'handoff' ? selectedNativeId ?? undefined : undefined,
      });
      if (mode === 'handoff') {
        onHandoffNextDraftChange('');
      } else {
        onNewPromptDraftChange('');
      }
      setTitle('');
    } finally {
      setCreating(false);
    }
  };

  const visibleNativeCount = useMemo(
    () => nativeSessions.filter((n) => (n.turns ?? 0) > 0).length,
    [nativeSessions],
  );

  return (
    <form className="aha-launcher" onSubmit={(e) => void handleSubmit(e)}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 17, fontWeight: 650 }}>
            {mode === 'handoff' ? '从 Antigravity 原生对话接力' : '启动新的多 Agent 会话'}
          </h2>
          <div style={{ fontSize: 12, color: 'var(--aha-fg-3)', marginTop: 2 }}>
            单会话固定绑定一个 CLI Agent，零干扰 Magpie / 本地 CLI 配置
          </div>
        </div>

        <div className="aha-tabs">
          <button
            type="button"
            className={`aha-tab ${mode === 'new' ? 'active' : ''}`}
            onClick={() => onModeChange('new')}
          >
            新建对话
          </button>
          <button
            type="button"
            className={`aha-tab ${mode === 'handoff' ? 'active' : ''}`}
            onClick={() => onModeChange('handoff')}
          >
            从 Antigravity 接力 ({visibleNativeCount})
          </button>
        </div>
      </div>

      {/* Handoff native conversation picker & collapsible context */}
      {mode === 'handoff' && (
        <HandoffPanel
          nativeSessions={nativeSessions}
          selectedCwd={selectedCwd}
          selectedNativeId={selectedNativeId}
          briefLoading={briefLoading}
          briefData={briefData}
          contextText={contextText}
          onContextTextChange={setContextText}
          nextStep={handoffNextDraft}
          onNextStepChange={onHandoffNextDraftChange}
          onSelectNative={(ns) => void handleSelectNative(ns)}
          onRefreshNative={onRefreshNative}
        />
      )}

      {/* Workspace selector */}
      <div className="aha-field">
        <label className="aha-label">工作区目录 (Working Directory)</label>
        <div style={{ display: 'flex', gap: 6 }}>
          <input
            className="aha-input"
            value={selectedCwd}
            onChange={(e) => onCwdChange(e.target.value)}
            placeholder="例如 C:\Users\...\my-project"
            list="aha-recent-workspaces"
            style={{ flex: 1 }}
          />
          <button
            type="button"
            className="aha-btn aha-btn-sm"
            onClick={onOpenFolderBrowser}
            title="打开内置目录浏览器选择工作区"
          >
            📁 浏览
          </button>
          <datalist id="aha-recent-workspaces">
            {workspaces.map((w) => (
              <option key={w} value={w} />
            ))}
          </datalist>
        </div>
      </div>

      {/* CLI Agent Picker */}
      <div className="aha-field">
        <span className="aha-label">选择 CLI Agent（会话创建后固定绑定）</span>
        <div className="aha-agent-grid">
          {agents.map((a) => {
            const v = agentVisual(a.id, a.name);
            const selected = a.id === agentId;
            return (
              <button
                key={a.id}
                type="button"
                disabled={!a.installed}
                className={`aha-agent-card ${selected ? 'selected' : ''}`}
                onClick={() => setAgentId(a.id)}
                title={a.probeError || a.launch || a.name}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600, minWidth: 0 }}>
                    <span className="aha-dot" style={{ background: a.installed ? v.color : 'var(--aha-fg-3)' }} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {a.name}
                    </span>
                  </span>
                  <span
                    className={a.installed ? 'aha-pill aha-pill-success' : 'aha-pill'}
                    style={{ fontSize: 10, padding: '0 5px' }}
                  >
                    {a.installed ? (a.probing ? '探测中' : a.isCustom ? '自定义' : '就绪') : '未安装'}
                  </span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--aha-fg-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {a.version || (a.installed ? a.protocol : a.probeError || 'Not on PATH')}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Model & Permission Mode */}
      <div className="aha-form-row">
        <div className="aha-field">
          <label className="aha-label">模型与思考强度 (Model & Effort)</label>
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
            placement="down"
            align="left"
            inlineEffort
          />
          {currentAgent?.defaultModelId && modelId === 'default' && (
            <div style={{ fontSize: 11, color: 'var(--aha-fg-3)' }}>
              当前 Agent 默认：{currentAgent.defaultModelId}
            </div>
          )}
        </div>

        <div className="aha-field">
          <label className="aha-label">权限模式 (Permission Mode)</label>
          <select
            className="aha-select"
            value={permissionMode}
            onChange={(e) => setPermissionMode(e.target.value as PermissionMode)}
          >
            {PERMISSION_MODES.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label} — {p.desc}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Initial Prompt (new session mode only; handoff mode uses HandoffPanel above) */}
      {mode === 'new' && (
        <div className="aha-field">
          <label className="aha-label">初始提示词 (可选，草稿自动保存，留空仅创建空会话)</label>
          <textarea
            className="aha-textarea"
            rows={4}
            value={newPromptDraft}
            onChange={(e) => onNewPromptDraftChange(e.target.value)}
            onCompositionStart={() => {
              promptComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              promptComposingRef.current = false;
            }}
            onKeyDown={(e) => {
              if (promptComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                return;
              }
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                void handleSubmit(e as unknown as React.FormEvent);
              }
            }}
            placeholder="例如：帮我检查当前仓库的测试状态并定位失败原因…"
          />
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <input
          className="aha-input"
          style={{ maxWidth: 300 }}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="自定义会话标题（可选）"
        />
        <button
          type="submit"
          className="aha-btn aha-btn-primary"
          disabled={creating || briefLoading || !currentAgent?.installed}
        >
          {creating
            ? '正在创建会话…'
            : mode === 'handoff'
              ? '新建接力会话并开始 →'
              : '创建会话并进入 →'}
        </button>
      </div>
    </form>
  );
};
