import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { HandoffBrief, NativeSessionInfo } from '../../../shared/types.ts';
import { basenameOf, formatRelativeTime, sameWorkspacePath } from '../lib/agents.ts';

export function composeHandoffPrompt(contextText: string, nextStep: string): string {
  const ctx = contextText.trim();
  const next = nextStep.trim();
  if (!ctx) return next;
  return next ? `${ctx}\n\n## 接下来请执行\n${next}` : ctx;
}

interface HandoffPanelProps {
  nativeSessions: NativeSessionInfo[];
  selectedCwd: string;
  selectedNativeId: string | null;
  briefLoading: boolean;
  briefData: HandoffBrief | null;
  contextText: string;
  onContextTextChange: (text: string) => void;
  nextStep: string;
  onNextStepChange: (text: string) => void;
  onSelectNative: (item: NativeSessionInfo) => void;
  onRefreshNative: () => Promise<void>;
  compact?: boolean;
}

export const HandoffPanel: React.FC<HandoffPanelProps> = ({
  nativeSessions,
  selectedCwd,
  selectedNativeId,
  briefLoading,
  briefData,
  contextText,
  onContextTextChange,
  nextStep,
  onNextStepChange,
  onSelectNative,
  onRefreshNative,
  compact = false,
}) => {
  const [projectFilter, setProjectFilter] = useState<'all' | 'current'>('all');
  const [showEmpty, setShowEmpty] = useState(false);
  const [search, setSearch] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [contextExpanded, setContextExpanded] = useState(false);

  const nextComposingRef = useRef(false);

  // Collapse context preview by default whenever user picks a different source
  useEffect(() => {
    setContextExpanded(false);
  }, [selectedNativeId]);

  const emptyCount = useMemo(
    () => nativeSessions.filter((n) => (n.turns ?? 0) === 0).length,
    [nativeSessions],
  );

  const currentProjectCount = useMemo(
    () =>
      nativeSessions.filter(
        (n) => (showEmpty || (n.turns ?? 0) > 0) && sameWorkspacePath(n.cwd, selectedCwd),
      ).length,
    [nativeSessions, selectedCwd, showEmpty],
  );

  const filteredNative = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = nativeSessions.filter((ns) => {
      if (!showEmpty && (ns.turns ?? 0) === 0) return false;
      if (projectFilter === 'current' && !sameWorkspacePath(ns.cwd, selectedCwd)) return false;
      if (q) {
        const hay = [
          ns.title,
          ns.projectName,
          ns.cwd,
          ns.conversationId,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    // Pin conversations matching current workspace to top, then sort by updatedAt desc
    return [...list].sort((a, b) => {
      const aCur = sameWorkspacePath(a.cwd, selectedCwd) ? 1 : 0;
      const bCur = sameWorkspacePath(b.cwd, selectedCwd) ? 1 : 0;
      if (aCur !== bCur) return bCur - aCur;
      return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
    });
  }, [nativeSessions, showEmpty, projectFilter, selectedCwd, search]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshNative();
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: compact ? 10 : 12 }}>
      {/* Source list header + controls */}
      <div className="aha-field">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 6,
            flexWrap: 'wrap',
          }}
        >
          <span className="aha-label">选择 Antigravity 原生对话</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 11,
                color: 'var(--aha-fg-2)',
                cursor: 'pointer',
                userSelect: 'none',
              }}
              title="默认隐藏 0 轮空对话"
            >
              <input
                type="checkbox"
                checked={showEmpty}
                onChange={(e) => setShowEmpty(e.target.checked)}
                style={{ margin: 0 }}
              />
              <span>显示空对话{emptyCount > 0 ? ` (${emptyCount})` : ''}</span>
            </label>
            <button
              type="button"
              className="aha-btn aha-btn-ghost aha-btn-xs"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              {refreshing ? '刷新中…' : '↻ 刷新'}
            </button>
          </div>
        </div>

        {/* Filter pills + search */}
        <div className="aha-handoff-toolbar">
          <div className="aha-tabs" style={{ flexShrink: 0 }}>
            <button
              type="button"
              className={`aha-tab ${projectFilter === 'current' ? 'active' : ''}`}
              style={{ padding: '3px 8px', fontSize: 11 }}
              onClick={() => setProjectFilter('current')}
            >
              当前项目 ({currentProjectCount})
            </button>
            <button
              type="button"
              className={`aha-tab ${projectFilter === 'all' ? 'active' : ''}`}
              style={{ padding: '3px 8px', fontSize: 11 }}
              onClick={() => setProjectFilter('all')}
            >
              全部项目
            </button>
          </div>
          <input
            type="text"
            className="aha-input"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索标题、项目名或路径…"
            style={{ fontSize: 11.5, padding: '4px 8px', flex: 1, minWidth: 110 }}
          />
        </div>

        {filteredNative.length === 0 ? (
          <div className="aha-notice" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span>
              {nativeSessions.length === 0
                ? '未检测到本地 Antigravity 对话记录。'
                : projectFilter === 'current'
                  ? '当前工作区暂无匹配的原生对话。'
                  : '无符合筛选条件的原生对话。'}
            </span>
            {projectFilter === 'current' && nativeSessions.length > 0 && (
              <button
                type="button"
                className="aha-btn aha-btn-xs"
                onClick={() => setProjectFilter('all')}
              >
                查看全部项目
              </button>
            )}
          </div>
        ) : (
          <div
            className="aha-native-list"
            style={{ maxHeight: compact ? 185 : 210, overflowY: 'auto' }}
          >
            {filteredNative.map((ns) => {
              const isCurrentProject = sameWorkspacePath(ns.cwd, selectedCwd);
              const projectLabel = ns.projectName || (ns.cwd ? basenameOf(ns.cwd) : '');
              return (
                <button
                  key={ns.conversationId}
                  type="button"
                  className={`aha-native-card ${selectedNativeId === ns.conversationId ? 'selected' : ''}`}
                  onClick={() => onSelectNative(ns)}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <span
                      style={{
                        fontWeight: 600,
                        fontSize: compact ? 12 : 12.5,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                      title={ns.title || ns.conversationId}
                    >
                      {ns.title || ns.conversationId}
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                      {isCurrentProject && (
                        <span className="aha-pill aha-pill-info" style={{ fontSize: 10, padding: '0 5px' }}>
                          当前项目
                        </span>
                      )}
                      {ns.quotaExhausted && (
                        <span className="aha-pill aha-pill-danger" style={{ fontSize: 10, padding: '0 5px' }}>
                          Quota Exhausted
                        </span>
                      )}
                    </div>
                  </div>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      fontSize: 11,
                      color: 'var(--aha-fg-3)',
                      minWidth: 0,
                    }}
                  >
                    {projectLabel && (
                      <>
                        <span
                          title={ns.cwd || projectLabel}
                          style={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            maxWidth: compact ? 110 : 180,
                            color: 'var(--aha-fg-2)',
                          }}
                        >
                          📁 {projectLabel}
                        </span>
                        <span>·</span>
                      </>
                    )}
                    <span style={{ flexShrink: 0 }}>{ns.turns} 轮</span>
                    <span>·</span>
                    <span style={{ flexShrink: 0 }}>{formatRelativeTime(ns.updatedAt)}</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Compact Collapsible Context Preview Card */}
      <div className="aha-field">
        {briefLoading ? (
          <div className="aha-notice">正在提取对话上下文、涉及文件与 Git 状态…</div>
        ) : briefData || contextText.trim() ? (
          <div className="aha-ctx-preview">
            <div className="aha-ctx-preview-head">
              <div style={{ minWidth: 0, flex: 1 }}>
                <div
                  style={{
                    fontWeight: 600,
                    fontSize: 12.5,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={briefData?.title}
                >
                  📋 {briefData?.title || '已就绪接力上下文'}
                </div>
                <div className="aha-ctx-preview-meta">
                  {briefData?.projectName && (
                    <span className="aha-pill" style={{ fontSize: 10 }}>
                      {briefData.projectName}
                    </span>
                  )}
                  {briefData && (
                    <span className="aha-pill" style={{ fontSize: 10 }}>
                      {briefData.turnsIncluded} 条对话
                    </span>
                  )}
                  {briefData && (
                    <span className="aha-pill" style={{ fontSize: 10 }}>
                      {briefData.touchedFiles.length} 个文件
                    </span>
                  )}
                  {briefData && (
                    <span
                      className={`aha-pill ${briefData.gitStatus ? 'aha-pill-warning' : 'aha-pill-success'}`}
                      style={{ fontSize: 10 }}
                    >
                      {briefData.gitStatus ? 'Git 有改动' : 'Git 干净'}
                    </span>
                  )}
                </div>
              </div>
              <button
                type="button"
                className="aha-btn aha-btn-xs"
                onClick={() => setContextExpanded((v) => !v)}
              >
                {contextExpanded ? '收起完整上下文 ▲' : '查看 / 编辑完整上下文 ▼'}
              </button>
            </div>

            {!contextExpanded && briefData?.goalSummary && (
              <div className="aha-ctx-goal" title={briefData.goalSummary}>
                {briefData.goalSummary}
              </div>
            )}

            {briefData && briefData.touchedFiles.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {briefData.touchedFiles.slice(0, compact ? 4 : 7).map((f) => (
                  <span
                    key={f}
                    className="aha-pill aha-mono"
                    style={{ fontSize: 10 }}
                    title={f}
                  >
                    {f.split(/[/\\]/).pop()}
                  </span>
                ))}
                {briefData.touchedFiles.length > (compact ? 4 : 7) && (
                  <span className="aha-pill" style={{ fontSize: 10 }}>
                    +{briefData.touchedFiles.length - (compact ? 4 : 7)}
                  </span>
                )}
              </div>
            )}

            {contextExpanded && (
              <textarea
                className="aha-textarea aha-mono"
                rows={compact ? 7 : 9}
                value={contextText}
                onChange={(e) => onContextTextChange(e.target.value)}
                placeholder="接力上下文内容…"
                style={{ fontSize: 11.5, marginTop: 4 }}
              />
            )}
          </div>
        ) : (
          <div className="aha-notice" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span>点击上方任一 Antigravity 对话以自动提取接力上下文。</span>
            <button
              type="button"
              className="aha-btn aha-btn-ghost aha-btn-xs"
              onClick={() => {
                onContextTextChange('## 上下文\n');
                setContextExpanded(true);
              }}
            >
              手动粘贴上下文
            </button>
          </div>
        )}
      </div>

      {/* Prominent "Next Step (optional)" textarea */}
      <div className="aha-field">
        <label className="aha-label">接下来做什么（选填）</label>
        <textarea
          className="aha-textarea"
          rows={compact ? 3 : 3}
          value={nextStep}
          onChange={(e) => onNextStepChange(e.target.value)}
          onCompositionStart={() => {
            nextComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            nextComposingRef.current = false;
          }}
          placeholder="例如：接着完成第 3 步并运行测试，或留空直接按上下文继续…"
        />
      </div>
    </div>
  );
};
