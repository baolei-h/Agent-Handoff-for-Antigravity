import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentDescriptor,
  EffortOption,
  ModelOption,
  ModelPrefs,
} from '../../../shared/types.ts';
import { formatEffortLabel } from '../lib/agents.ts';
import { canonicalModel, modelMatches } from '../../../shared/model-search.ts';
import { Icon } from './Icon.tsx';

interface ModelPickerProps {
  agent?: AgentDescriptor;
  modelId: string;
  effort?: string;
  effectiveModel?: string;
  effectiveEffort?: string;
  modelPrefs: ModelPrefs;
  onChange: (modelId: string, effort?: string) => void | Promise<void>;
  onToggleFavorite: (agentId: string, modelId: string, favorite: boolean) => void | Promise<void>;
  onProbeAgent?: (agentId: string) => void | Promise<void>;
  disabled?: boolean;
  busy?: boolean;
  compact?: boolean;
  placement?: 'down' | 'up';
  align?: 'left' | 'right';
  inlineEffort?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

const DEFAULT_OPTION: ModelOption = {
  id: 'default',
  name: '跟随 Agent / Magpie 默认',
};

export const ModelPicker: React.FC<ModelPickerProps> = ({
  agent,
  modelId,
  effort,
  effectiveModel,
  effectiveEffort,
  modelPrefs,
  onChange,
  onToggleFavorite,
  onProbeAgent,
  disabled = false,
  busy = false,
  compact = false,
  placement = 'down',
  align = 'left',
  inlineEffort = true,
  open: controlledOpen,
  onOpenChange,
}) => {
  const [internalOpen, setInternalOpen] = useState(false);
  const [search, setSearch] = useState('');
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const isOpen = controlledOpen !== undefined ? controlledOpen : internalOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };

  useEffect(() => {
    if (!isOpen) {
      setSearch('');
      return;
    }
    const timer = window.setTimeout(() => searchRef.current?.focus(), 20);
    const onDocMouseDown = (ev: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  const agentId = agent?.id ?? '';

  // Deduplicated non-default models from agent
  const allModels = useMemo<ModelOption[]>(() => {
    const raw = agent?.models ?? [];
    const seen = new Set<string>();
    const list: ModelOption[] = [];
    for (const m of raw) {
      if (!m || !m.id || m.id === 'default' || seen.has(m.id)) continue;
      seen.add(m.id);
      list.push(m);
    }
    return list;
  }, [agent?.models]);

  const modelById = useMemo(() => {
    const map = new Map<string, ModelOption>();
    map.set('default', DEFAULT_OPTION);
    for (const m of allModels) map.set(m.id, m);
    return map;
  }, [allModels]);

  // Resolve active model option (falling back to effectiveModel if modelId === 'default')
  const selectedModel = useMemo<ModelOption | undefined>(() => {
    if (modelId && modelId !== 'default') {
      return modelById.get(modelId);
    }
    if (effectiveModel) {
      return modelById.get(effectiveModel);
    }
    return undefined;
  }, [modelById, modelId, effectiveModel]);

  const activeEfforts: EffortOption[] = useMemo(() => {
    return selectedModel?.efforts && selectedModel.efforts.length > 1 ? selectedModel.efforts : [];
  }, [selectedModel]);

  const activeEffortValue = useMemo(() => {
    if (activeEfforts.length === 0) return undefined;
    const candidate = effectiveEffort ?? effort;
    if (candidate && activeEfforts.some((e) => e.value === candidate)) return candidate;
    if (selectedModel?.defaultEffort && activeEfforts.some((e) => e.value === selectedModel.defaultEffort)) {
      return selectedModel.defaultEffort;
    }
    return activeEfforts[0]?.value;
  }, [activeEfforts, effectiveEffort, effort, selectedModel?.defaultEffort]);

  const favoriteSet = useMemo(() => {
    const ids = agentId ? modelPrefs.favorites?.[agentId] ?? [] : [];
    return new Set(ids);
  }, [agentId, modelPrefs.favorites]);

  const q = search.trim().toLowerCase();

  const matchesSearch = (m: ModelOption): boolean => {
    if (!q) return true;
    return (
      modelMatches(m, q) ||
      (m.description ? m.description.toLowerCase().includes(q) : false)
    );
  };

  const showDefaultOption =
    !q ||
    'default'.includes(q) ||
    '默认'.includes(q) ||
    'magpie'.includes(q) ||
    '跟随'.includes(q) ||
    (agent?.defaultModelId?.toLowerCase().includes(q) ?? false);

  const favoriteModels = useMemo(() => {
    const ids = agentId ? modelPrefs.favorites?.[agentId] ?? [] : [];
    const list: ModelOption[] = [];
    for (const id of ids) {
      const m = modelById.get(id);
      if (m && m.id !== 'default' && matchesSearch(m)) list.push(m);
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, modelPrefs.favorites, modelById, q]);

  const recentModels = useMemo(() => {
    const ids = agentId ? modelPrefs.recents?.[agentId] ?? [] : [];
    const list: ModelOption[] = [];
    for (const id of ids) {
      const m = modelById.get(id);
      if (m && m.id !== 'default' && matchesSearch(m)) list.push(m);
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, modelPrefs.recents, modelById, q]);

  const filteredAllModels = useMemo(
    () => allModels.filter(matchesSearch),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allModels, q],
  );

  const handleSelectModel = (nextModelId: string) => {
    if (disabled || busy) return;
    if (nextModelId === 'default') {
      setOpen(false);
      void onChange('default', undefined);
      return;
    }
    const target = modelById.get(nextModelId);
    let nextEffort: string | undefined;
    if (target?.efforts && target.efforts.length > 0) {
      const curr = effectiveEffort ?? effort;
      if (curr && target.efforts.some((e) => e.value === curr)) {
        nextEffort = curr;
      } else {
        nextEffort = target.defaultEffort || target.efforts[0].value;
      }
    }
    setOpen(false);
    void onChange(nextModelId, nextEffort);
  };

  const handleSelectEffort = (nextEffort: string) => {
    if (disabled || busy) return;
    const targetModelId =
      modelId && modelId !== 'default' ? modelId : selectedModel?.id || 'default';
    void onChange(targetModelId, nextEffort);
  };

  const displayLabel = useMemo(() => {
    if (busy) return '切换中…';
    if (modelId === 'default') {
      if (effectiveModel) {
        const matched = modelById.get(effectiveModel);
        return matched ? matched.name : effectiveModel;
      }
      return '跟随 Agent / Magpie 默认';
    }
    return modelById.get(modelId)?.name || effectiveModel || modelId;
  }, [busy, modelId, effectiveModel, modelById]);

  const renderModelRow = (m: ModelOption, sectionKey: string) => {
    const isSelected =
      modelId === m.id || (modelId === 'default' && effectiveModel === m.id);
    const isFav = favoriteSet.has(m.id);
    const effortCount = m.efforts && m.efforts.length > 1 ? m.efforts.length : 0;

    return (
      <div
        key={`${sectionKey}-${m.id}`}
        role="option"
        aria-selected={isSelected}
        tabIndex={0}
        className={`aha-mp-item ${isSelected ? 'selected' : ''}`}
        onClick={() => handleSelectModel(m.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleSelectModel(m.id);
          }
        }}
        title={m.description ? `${m.id} — ${m.description}` : m.id}
      >
        <div className="aha-mp-item-main">
          <div className="aha-mp-item-top">
            <span className="aha-mp-item-name">{m.name}</span>
            {effortCount > 0 && (
              <span className="aha-pill aha-pill-info" style={{ fontSize: 10, padding: '0 5px' }}>
                {effortCount} 档思考
              </span>
            )}
          </div>
          {(m.name !== m.id || m.description) && (
            <div className="aha-mp-item-sub">
              {m.name !== m.id && <span className="aha-mono">{m.id}</span>}
              {m.name !== m.id && m.description && <span> · </span>}
              {m.description && <span>{m.description}</span>}
            </div>
          )}
        </div>
        {agentId && (
          <button
            type="button"
            className={`aha-mp-star ${isFav ? 'active' : ''}`}
            title={isFav ? '取消收藏' : '收藏此模型'}
            aria-label={isFav ? '取消收藏' : '收藏此模型'}
            aria-pressed={isFav}
            onClick={(e) => {
              e.stopPropagation();
              void onToggleFavorite(agentId, m.id, !isFav);
            }}
          >
            <Icon name="star" size={14} />
          </button>
        )}
      </div>
    );
  };

  return (
    <div ref={wrapRef} className={`aha-mp-wrap ${compact ? 'compact' : ''}`}>
      <div className="aha-mp-trigger-row">
        <button
          type="button"
          className={`aha-mp-trigger ${compact ? 'compact' : ''} ${isOpen ? 'open' : ''}`}
          aria-expanded={isOpen}
          disabled={disabled || busy}
          onClick={() => setOpen(!isOpen)}
          title={
            effectiveModel
              ? `当前模型: ${effectiveModel}${activeEffortValue ? ` (${formatEffortLabel(activeEffortValue)})` : ''}`
              : displayLabel
          }
        >
          {busy && <span className="aha-spinner" aria-hidden="true" />}
          <span className="aha-mp-trigger-label">{displayLabel}</span>
          {!inlineEffort && activeEffortValue && (
            <span className="aha-pill aha-pill-info" style={{ fontSize: 10, padding: '0 5px' }}>
              {formatEffortLabel(activeEffortValue)}
            </span>
          )}
          <Icon name="down" size={12} />
        </button>

        {inlineEffort && activeEfforts.length > 1 && (
          <div
            className={`aha-effort-seg ${compact ? 'compact' : ''} ${activeEfforts.length >= 5 ? 'multi' : ''}`}
            role="group"
            aria-label="思考强度"
            title="思考强度 (Thinking Effort)"
          >
            {activeEfforts.map((opt) => {
              const active = opt.value === activeEffortValue;
              const label = formatEffortLabel(opt.label || opt.value);
              return (
                <button
                  key={opt.value}
                  type="button"
                  disabled={disabled || busy}
                  className={`aha-effort-btn ${active ? 'active' : ''}`}
                  onClick={() => handleSelectEffort(opt.value)}
                  title={`思考强度: ${label}`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {isOpen && (
        <div
          className={`aha-mp-popover placement-${placement} align-${align}`}
          role="listbox"
        >
          <div className="aha-mp-search-bar">
            <input
              ref={searchRef}
              type="text"
              className="aha-input aha-mp-search-input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || !search.trim() || event.nativeEvent.isComposing) return;
                event.preventDefault();
                const match = canonicalModel(allModels, search.trim());
                if (!modelById.has(match.modelId)) return;
                if (match.effort && modelById.get(match.modelId)?.efforts?.some((level) => level.value === match.effort)) {
                  setOpen(false);
                  void onChange(match.modelId, match.effort);
                } else handleSelectModel(match.modelId);
              }}
              placeholder="搜索模型名称、ID 或描述…"
            />
            {agent?.installed && onProbeAgent && (
              <button
                type="button"
                className="aha-btn aha-btn-ghost aha-btn-xs"
                disabled={agent.probing}
                onClick={() => void onProbeAgent(agent.id)}
                title="重新探测该 CLI 的可用模型列表"
                aria-label="重新探测模型"
              >
                {agent.probing ? '…' : <Icon name="refresh" size={14} />}
              </button>
            )}
          </div>

          <div className="aha-mp-list">
            {showDefaultOption && (
              <div
                role="option"
                aria-selected={modelId === 'default'}
                tabIndex={0}
                className={`aha-mp-item ${modelId === 'default' ? 'selected' : ''}`}
                onClick={() => handleSelectModel('default')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    handleSelectModel('default');
                  }
                }}
              >
                <div className="aha-mp-item-main">
                  <div className="aha-mp-item-top">
                    <span className="aha-mp-item-name">跟随 Agent / Magpie 默认</span>
                    <span className="aha-pill" style={{ fontSize: 10, padding: '0 5px' }}>
                      default
                    </span>
                  </div>
                  {(agent?.defaultModelId || effectiveModel) && (
                    <div className="aha-mp-item-sub">
                      当前默认：{agent?.defaultModelId || effectiveModel}
                    </div>
                  )}
                </div>
              </div>
            )}

            {favoriteModels.length > 0 && (
              <>
                <div className="aha-mp-section">⭐ 收藏</div>
                {favoriteModels.map((m) => renderModelRow(m, 'fav'))}
              </>
            )}

            {recentModels.length > 0 && (
              <>
                <div className="aha-mp-section">🕒 最近使用</div>
                {recentModels.map((m) => renderModelRow(m, 'rec'))}
              </>
            )}

            <div className="aha-mp-section">
              全部模型 ({filteredAllModels.length})
              {agent?.probing && <span style={{ marginLeft: 6, color: 'var(--aha-info)' }}>探测中…</span>}
            </div>
            {filteredAllModels.length === 0 ? (
              <div className="aha-mp-empty">
                {q ? '未找到匹配的模型' : '暂无可用模型，可点击右上角 ↻ 刷新探测'}
              </div>
            ) : (
              filteredAllModels.map((m) => renderModelRow(m, 'all'))
            )}
          </div>

          {activeEfforts.length > 1 && (
            <div className="aha-mp-footer">
              <span className="aha-label" style={{ fontSize: 10.5 }}>
                思考强度
              </span>
              <div
                className={`aha-effort-seg compact ${activeEfforts.length >= 5 ? 'multi' : ''}`}
                role="group"
                aria-label="思考强度"
              >
                {activeEfforts.map((opt) => {
                  const active = opt.value === activeEffortValue;
                  const label = formatEffortLabel(opt.label || opt.value);
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={disabled || busy}
                      className={`aha-effort-btn ${active ? 'active' : ''}`}
                      onClick={() => handleSelectEffort(opt.value)}
                      title={`思考强度: ${label}`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
