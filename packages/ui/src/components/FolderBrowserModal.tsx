import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BrowseResult } from '../../../shared/types.ts';
import { sameWorkspacePath } from '../lib/agents.ts';
import { ahaClient } from '../lib/client.ts';

interface FolderBrowserModalProps {
  open: boolean;
  initialPath?: string;
  onSelect: (path: string) => void;
  onClose: () => void;
  onToast: (msg: string) => void;
}

export const FolderBrowserModal: React.FC<FolderBrowserModalProps> = ({
  open,
  initialPath,
  onSelect,
  onClose,
  onToast,
}) => {
  const [result, setResult] = useState<BrowseResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pathInput, setPathInput] = useState('');
  const [filter, setFilter] = useState('');

  // New folder inline state
  const [creatingDir, setCreatingDir] = useState(false);
  const [newDirName, setNewDirName] = useState('');
  const [mkdirBusy, setMkdirBusy] = useState(false);
  const composingRef = useRef(false);
  const newDirInputRef = useRef<HTMLInputElement | null>(null);

  const loadPath = useCallback(async (target?: string) => {
    setLoading(true);
    setError(null);
    setFilter('');
    try {
      const data = await ahaClient.browseDir(target || undefined);
      setResult(data);
      setPathInput(data.currentPath || '');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      // If initialPath failed (e.g. non-existent), fall back to root/default once
      if (target) {
        try {
          const fallback = await ahaClient.browseDir(undefined);
          setResult(fallback);
          setPathInput(fallback.currentPath || '');
        } catch {
          // keep error
        }
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setCreatingDir(false);
    setNewDirName('');
    void loadPath(initialPath);
  }, [open, initialPath, loadPath]);

  useEffect(() => {
    if (!open) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        if (creatingDir) {
          setCreatingDir(false);
          setNewDirName('');
        } else {
          onClose();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, creatingDir, onClose]);

  useEffect(() => {
    if (creatingDir) {
      window.setTimeout(() => newDirInputRef.current?.focus(), 20);
    }
  }, [creatingDir]);

  const filteredDirs = useMemo(() => {
    const dirs = result?.dirs ?? [];
    const q = filter.trim().toLowerCase();
    if (!q) return dirs;
    return dirs.filter((d) => d.name.toLowerCase().includes(q));
  }, [result?.dirs, filter]);

  if (!open) return null;

  const handleJumpPath = (e: React.FormEvent) => {
    e.preventDefault();
    const target = pathInput.trim();
    if (!target) {
      void loadPath(undefined);
      return;
    }
    void loadPath(target);
  };

  const handleCreateDir = async () => {
    const name = newDirName.trim();
    if (!name || !result?.currentPath || mkdirBusy) return;
    setMkdirBusy(true);
    try {
      const created = await ahaClient.makeDir(result.currentPath, name);
      setCreatingDir(false);
      setNewDirName('');
      onToast(`已创建文件夹: ${name}`);
      await loadPath(created);
    } catch (err) {
      onToast(`新建文件夹失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setMkdirBusy(false);
    }
  };

  const handleConfirm = () => {
    const chosen = result?.currentPath || pathInput.trim();
    if (!chosen) return;
    onSelect(chosen);
    onClose();
  };

  return (
    <div
      className="aha-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="aha-modal aha-modal-lg" role="dialog" aria-modal="true" aria-label="选择工作区目录">
        <div className="aha-modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 15 }}>📁</span>
            <span style={{ fontWeight: 650, fontSize: 14 }}>浏览并选择工作区目录</span>
          </div>
          <button type="button" className="aha-btn aha-btn-ghost aha-btn-xs" onClick={onClose}>
            ✕
          </button>
        </div>

        {/* Navigation bar */}
        <div className="aha-fb-nav">
          <button
            type="button"
            className="aha-btn aha-btn-sm"
            disabled={loading || !result?.parentPath}
            onClick={() => result?.parentPath && void loadPath(result.parentPath)}
            title="返回上级目录"
          >
            ↑ 上级目录
          </button>
          <form onSubmit={handleJumpPath} style={{ display: 'flex', gap: 6, flex: 1 }}>
            <input
              type="text"
              className="aha-input"
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              placeholder="输入目录路径后按 Enter 跳转…"
              style={{ fontFamily: 'var(--aha-mono)', fontSize: 12, padding: '4px 8px' }}
            />
            <button type="submit" className="aha-btn aha-btn-sm" disabled={loading}>
              前往
            </button>
          </form>
        </div>

        {/* Breadcrumbs */}
        {result && result.breadcrumbs.length > 0 && (
          <div className="aha-fb-breadcrumbs">
            {result.breadcrumbs.map((crumb, idx) => (
              <React.Fragment key={crumb.path}>
                {idx > 0 && <span className="aha-fb-crumb-sep">/</span>}
                <button
                  type="button"
                  className={`aha-fb-crumb ${idx === result.breadcrumbs.length - 1 ? 'current' : ''}`}
                  onClick={() => void loadPath(crumb.path)}
                  title={crumb.path}
                >
                  {crumb.label}
                </button>
              </React.Fragment>
            ))}
          </div>
        )}

        {/* Main body: left quick links + right folder list */}
        <div className="aha-fb-body">
          <aside className="aha-fb-sidebar">
            {result && result.drives.length > 0 && (
              <div className="aha-fb-section">
                <div className="aha-label" style={{ padding: '0 6px 4px' }}>
                  磁盘驱动器
                </div>
                <div className="aha-fb-drives">
                  {result.drives.map((drv) => (
                    <button
                      key={drv}
                      type="button"
                      className={`aha-btn aha-btn-xs ${
                        sameWorkspacePath(result.currentPath, drv) ? 'aha-btn-primary' : ''
                      }`}
                      onClick={() => void loadPath(drv)}
                    >
                      💽 {drv}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {result && result.quickLinks.length > 0 && (
              <div className="aha-fb-section">
                <div className="aha-label" style={{ padding: '0 6px 4px' }}>
                  快速访问
                </div>
                {result.quickLinks.map((ql) => (
                  <button
                    key={ql.path}
                    type="button"
                    className={`aha-tree-row ${
                      sameWorkspacePath(result.currentPath, ql.path) ? 'active' : ''
                    }`}
                    onClick={() => void loadPath(ql.path)}
                    title={ql.path}
                  >
                    <span>📌</span>
                    <span
                      style={{
                        flex: 1,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {ql.label}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </aside>

          <div className="aha-fb-main">
            <div className="aha-fb-toolbar">
              <input
                type="text"
                className="aha-input"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="筛选当前目录下的文件夹…"
                style={{ fontSize: 12, padding: '4px 8px', flex: 1 }}
              />
              <button
                type="button"
                className="aha-btn aha-btn-sm"
                disabled={!result?.currentPath || loading}
                onClick={() => setCreatingDir((v) => !v)}
              >
                + 新建文件夹
              </button>
            </div>

            {creatingDir && (
              <div className="aha-fb-mkdir">
                <input
                  ref={newDirInputRef}
                  type="text"
                  className="aha-input"
                  value={newDirName}
                  onChange={(e) => setNewDirName(e.target.value)}
                  onCompositionStart={() => {
                    composingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    composingRef.current = false;
                  }}
                  onKeyDown={(e) => {
                    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                      return;
                    }
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleCreateDir();
                    }
                  }}
                  placeholder="输入新文件夹名称…"
                  style={{ fontSize: 12, padding: '4px 8px', flex: 1 }}
                />
                <button
                  type="button"
                  className="aha-btn aha-btn-primary aha-btn-sm"
                  disabled={!newDirName.trim() || mkdirBusy}
                  onClick={() => void handleCreateDir()}
                >
                  {mkdirBusy ? '创建中…' : '创建'}
                </button>
                <button
                  type="button"
                  className="aha-btn aha-btn-ghost aha-btn-sm"
                  onClick={() => {
                    setCreatingDir(false);
                    setNewDirName('');
                  }}
                >
                  取消
                </button>
              </div>
            )}

            {error && (
              <div className="aha-notice error" style={{ margin: '6px 10px 0' }}>
                {error}
              </div>
            )}

            <div className="aha-fb-list">
              {loading ? (
                <div style={{ padding: 18, color: 'var(--aha-fg-3)', textAlign: 'center' }}>
                  正在读取目录…
                </div>
              ) : filteredDirs.length === 0 ? (
                <div style={{ padding: 18, color: 'var(--aha-fg-3)', textAlign: 'center', fontSize: 12 }}>
                  {filter.trim() ? '无匹配的子文件夹' : '当前目录下无子文件夹，可直接点击右下角选择此目录'}
                </div>
              ) : (
                filteredDirs.map((dir) => (
                  <button
                    key={dir.path}
                    type="button"
                    className="aha-fb-dir-row"
                    onClick={() => void loadPath(dir.path)}
                    title={dir.path}
                  >
                    <span>📁</span>
                    <span className="aha-fb-dir-name">{dir.name}</span>
                    <span className="aha-fb-dir-enter">进入 ›</span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>

        <div className="aha-modal-foot">
          <div
            className="aha-mono"
            style={{
              flex: 1,
              fontSize: 11.5,
              color: 'var(--aha-fg-2)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
            title={result?.currentPath || pathInput}
          >
            当前：{result?.currentPath || pathInput || '未选择'}
          </div>
          <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
            <button type="button" className="aha-btn aha-btn-sm" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="aha-btn aha-btn-primary aha-btn-sm"
              disabled={!result?.currentPath && !pathInput.trim()}
              onClick={handleConfirm}
            >
              选择此目录
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
