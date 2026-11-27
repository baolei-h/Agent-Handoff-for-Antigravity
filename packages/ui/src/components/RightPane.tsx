import React, { useCallback, useEffect, useState } from 'react';
import type { FileNode, GitChange } from '../../../shared/types.ts';
import { formatBytes, joinWinOrPosixPath } from '../lib/agents.ts';
import { ahaClient, type FileContent } from '../lib/client.ts';
import { highlightCode, renderDiffHtml, renderMarkdown } from '../lib/markdown.ts';

interface RightPaneProps {
  cwd: string;
  onToast: (msg: string) => void;
}

type RightTab = 'files' | 'changes' | 'preview';

interface PreviewState {
  rel: string;
  mode: 'file' | 'diff';
  mdRendered: boolean;
  file?: FileContent;
  diff?: string;
  loading: boolean;
  error?: string;
}

function gitBadgeClass(status: string): string {
  const s = status.trim().toUpperCase();
  if (s.includes('D')) return 'aha-git-badge aha-git-D';
  if (s.includes('A')) return 'aha-git-badge aha-git-A';
  if (s.includes('M') || s.includes('R')) return 'aha-git-badge aha-git-M';
  return 'aha-git-badge aha-git-Q';
}

export const RightPane: React.FC<RightPaneProps> = ({ cwd, onToast }) => {
  const [tab, setTab] = useState<RightTab>('files');
  const [dirMap, setDirMap] = useState<Record<string, FileNode[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [loadingDir, setLoadingDir] = useState<Record<string, boolean>>({});
  const [fsError, setFsError] = useState<string | null>(null);

  const [gitLoading, setGitLoading] = useState(false);
  const [isGitRepo, setIsGitRepo] = useState(true);
  const [changes, setChanges] = useState<GitChange[]>([]);

  const [preview, setPreview] = useState<PreviewState | null>(null);

  const loadDir = useCallback(
    async (rel: string) => {
      if (!cwd) return;
      setLoadingDir((prev) => ({ ...prev, [rel]: true }));
      try {
        const nodes = await ahaClient.listDir(cwd, rel);
        setDirMap((prev) => ({ ...prev, [rel]: nodes }));
        setFsError(null);
      } catch (err) {
        if (rel === '') {
          setFsError(err instanceof Error ? err.message : String(err));
        } else {
          onToast(`读取目录失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      } finally {
        setLoadingDir((prev) => ({ ...prev, [rel]: false }));
      }
    },
    [cwd, onToast],
  );

  const loadGit = useCallback(async () => {
    if (!cwd) return;
    setGitLoading(true);
    try {
      const res = await ahaClient.gitStatus(cwd);
      setIsGitRepo(res.isRepo);
      setChanges(res.changes);
    } catch {
      setIsGitRepo(false);
      setChanges([]);
    } finally {
      setGitLoading(false);
    }
  }, [cwd]);

  useEffect(() => {
    setDirMap({});
    setExpanded({});
    setPreview(null);
    if (!cwd) return;
    void loadDir('');
    void loadGit();
  }, [cwd, loadDir, loadGit]);

  const toggleFolder = (rel: string) => {
    const next = !expanded[rel];
    setExpanded((prev) => ({ ...prev, [rel]: next }));
    if (next && !dirMap[rel]) {
      void loadDir(rel);
    }
  };

  const openFilePreview = async (rel: string) => {
    setTab('preview');
    setPreview({ rel, mode: 'file', mdRendered: true, loading: true });
    try {
      const file = await ahaClient.readFile(cwd, rel);
      setPreview({ rel, mode: 'file', mdRendered: true, file, loading: false });
    } catch (err) {
      setPreview({
        rel,
        mode: 'file',
        mdRendered: true,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const openDiffPreview = async (rel: string) => {
    setTab('preview');
    setPreview({ rel, mode: 'diff', mdRendered: true, loading: true });
    try {
      const diff = await ahaClient.gitDiff(cwd, rel);
      setPreview({ rel, mode: 'diff', mdRendered: true, diff, loading: false });
    } catch (err) {
      setPreview({
        rel,
        mode: 'diff',
        mdRendered: true,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleOpenInAntigravity = async (rel: string) => {
    const absPath = joinWinOrPosixPath(cwd, rel);
    const res = await ahaClient.openInAntigravity(absPath);
    if (res.ok) {
      onToast(`已在 Antigravity 中打开 ${rel}`);
    } else {
      onToast(res.reason || `无法打开 ${rel}`);
    }
  };

  const renderTree = (rel: string, depth: number): React.ReactNode => {
    const nodes = dirMap[rel] ?? [];
    return nodes.map((node) => {
      const isOpen = !!expanded[node.path];
      const isSelected = preview?.rel === node.path;
      return (
        <React.Fragment key={node.path}>
          <button
            type="button"
            className={`aha-tree-row ${isSelected ? 'active' : ''}`}
            style={{ paddingLeft: 8 + depth * 14 }}
            onClick={() => (node.dir ? toggleFolder(node.path) : void openFilePreview(node.path))}
          >
            <span style={{ width: 14, textAlign: 'center', flexShrink: 0, color: 'var(--aha-fg-3)' }}>
              {node.dir ? (isOpen ? '▾' : '▸') : '·'}
            </span>
            <span>{node.dir ? '📁' : '📄'}</span>
            <span
              style={{
                flex: 1,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={node.path}
            >
              {node.name}
            </span>
            {!node.dir && node.size !== undefined && (
              <span style={{ fontSize: 10.5, color: 'var(--aha-fg-3)', flexShrink: 0 }}>
                {formatBytes(node.size)}
              </span>
            )}
          </button>
          {node.dir && isOpen && (
            loadingDir[node.path] ? (
              <div style={{ paddingLeft: 26 + depth * 14, fontSize: 11, color: 'var(--aha-fg-3)' }}>
                加载中…
              </div>
            ) : (
              renderTree(node.path, depth + 1)
            )
          )}
        </React.Fragment>
      );
    });
  };

  const isMarkdown = preview?.file?.ext === '.md' || preview?.file?.ext === '.markdown';

  return (
    <aside className="aha-right">
      <div className="aha-right-head">
        <div className="aha-tabs">
          <button
            type="button"
            className={`aha-tab ${tab === 'files' ? 'active' : ''}`}
            onClick={() => setTab('files')}
          >
            Files
          </button>
          <button
            type="button"
            className={`aha-tab ${tab === 'changes' ? 'active' : ''}`}
            onClick={() => setTab('changes')}
          >
            Changes {changes.length > 0 ? `(${changes.length})` : ''}
          </button>
          <button
            type="button"
            className={`aha-tab ${tab === 'preview' ? 'active' : ''}`}
            onClick={() => setTab('preview')}
          >
            Preview
          </button>
        </div>
        <button
          type="button"
          className="aha-btn aha-btn-ghost aha-btn-xs"
          onClick={() => {
            void loadDir('');
            void loadGit();
          }}
          title="刷新文件和 Git 状态"
        >
          ↻
        </button>
      </div>

      {tab === 'files' && (
        <div className="aha-right-body">
          {!cwd ? (
            <div style={{ color: 'var(--aha-fg-3)', padding: 12 }}>未选择工作区目录</div>
          ) : fsError ? (
            <div className="aha-notice error">{fsError}</div>
          ) : loadingDir[''] && !dirMap[''] ? (
            <div style={{ color: 'var(--aha-fg-3)', padding: 12 }}>加载目录中…</div>
          ) : (dirMap[''] ?? []).length === 0 ? (
            <div style={{ color: 'var(--aha-fg-3)', padding: 12 }}>目录为空</div>
          ) : (
            renderTree('', 0)
          )}
        </div>
      )}

      {tab === 'changes' && (
        <div className="aha-right-body">
          {gitLoading ? (
            <div style={{ color: 'var(--aha-fg-3)', padding: 12 }}>检查 Git 变更中…</div>
          ) : !isGitRepo ? (
            <div style={{ color: 'var(--aha-fg-3)', padding: 12 }}>当前目录不是 Git 仓库。</div>
          ) : changes.length === 0 ? (
            <div style={{ color: 'var(--aha-fg-3)', padding: 12 }}>工作区干净，暂无未提交改动。</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
              {changes.map((c) => (
                <div
                  key={`${c.status}-${c.path}`}
                  style={{ display: 'flex', alignItems: 'center', gap: 4 }}
                >
                  <button
                    type="button"
                    className={`aha-tree-row ${preview?.rel === c.path && preview.mode === 'diff' ? 'active' : ''}`}
                    onClick={() => void openDiffPreview(c.path)}
                    title={`查看 Diff: ${c.path}`}
                  >
                    <span className={gitBadgeClass(c.status)}>{c.status}</span>
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {c.path}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="aha-btn aha-btn-ghost aha-btn-xs"
                    onClick={() => void handleOpenInAntigravity(c.path)}
                    title="在 Antigravity 打开"
                  >
                    ↗
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'preview' && (
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          {!preview ? (
            <div style={{ color: 'var(--aha-fg-3)', padding: 16 }}>
              从 Files 或 Changes 中选择一个文件以预览内容或查看 Git Diff。
            </div>
          ) : (
            <>
              <div className="aha-preview-bar">
                <span
                  style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}
                  title={preview.rel}
                >
                  {preview.rel}
                </span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                  {preview.mode === 'diff' ? (
                    <button
                      type="button"
                      className="aha-btn aha-btn-xs"
                      onClick={() => void openFilePreview(preview.rel)}
                    >
                      全文
                    </button>
                  ) : (
                    <>
                      {isMarkdown && (
                        <button
                          type="button"
                          className="aha-btn aha-btn-xs"
                          onClick={() =>
                            setPreview((p) => (p ? { ...p, mdRendered: !p.mdRendered } : p))
                          }
                        >
                          {preview.mdRendered ? 'Raw' : 'Preview'}
                        </button>
                      )}
                      {isGitRepo && (
                        <button
                          type="button"
                          className="aha-btn aha-btn-xs"
                          onClick={() => void openDiffPreview(preview.rel)}
                        >
                          Diff
                        </button>
                      )}
                    </>
                  )}
                  <button
                    type="button"
                    className="aha-btn aha-btn-primary aha-btn-xs"
                    onClick={() => void handleOpenInAntigravity(preview.rel)}
                  >
                    在 Antigravity 打开
                  </button>
                </div>
              </div>

              <div className="aha-right-body" style={{ padding: 0 }}>
                {preview.loading ? (
                  <div style={{ padding: 14, color: 'var(--aha-fg-3)' }}>加载中…</div>
                ) : preview.error ? (
                  <div style={{ padding: 10 }}>
                    <div className="aha-notice error">{preview.error}</div>
                  </div>
                ) : preview.mode === 'diff' ? (
                  <div
                    className="aha-diff"
                    dangerouslySetInnerHTML={{ __html: renderDiffHtml(preview.diff ?? '') }}
                  />
                ) : preview.file?.kind === 'image' && preview.file.dataUrl ? (
                  <div style={{ padding: 14, textAlign: 'center' }}>
                    <img
                      src={preview.file.dataUrl}
                      alt={preview.rel}
                      style={{ maxWidth: '100%', borderRadius: 6, border: '1px solid var(--aha-border)' }}
                    />
                  </div>
                ) : preview.file?.kind === 'binary' ? (
                  <div style={{ padding: 14, color: 'var(--aha-fg-3)' }}>
                    二进制文件（{formatBytes(preview.file.size)}），无法以文本预览。
                  </div>
                ) : preview.file?.kind === 'toolarge' ? (
                  <div style={{ padding: 14, color: 'var(--aha-fg-3)' }}>
                    文件过大（{formatBytes(preview.file.size)}），超出在线预览限制。
                  </div>
                ) : isMarkdown && preview.mdRendered ? (
                  <div
                    className="aha-md"
                    style={{ padding: 14 }}
                    dangerouslySetInnerHTML={{ __html: renderMarkdown(preview.file?.text ?? '') }}
                  />
                ) : (
                  <pre className="aha-preview-code">
                    <code
                      className="hljs"
                      dangerouslySetInnerHTML={{
                        __html: highlightCode(preview.file?.text ?? '', preview.file?.ext),
                      }}
                    />
                  </pre>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </aside>
  );
};
