// HistoryDropdown.tsx — Dropdown list of up to 100 disk-saved versions and (in standalone mode) Git commits.
// Shows timestamps, save type badge, branch, change summaries, expandable Git diffs, and Restore actions.

import React, { useEffect, useState, useCallback, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { toast } from 'sonner';
import { t } from '@revyme/editor-i18n';
import { CLOUD_ENABLED } from '@/shared/cloud-flag';
import { trace } from '@/shared/debug-trace';
import { projectFS } from '@/code/project/project-fs';
import { getProjectId } from '@/backend/project-id';
import {
  fetchProjectVersions,
  versionHistorySignalAtom,
  type ProjectVersionSummary,
} from '@/backend/version-history';
import {
  flushBeforeGitChange,
  getProjectGitCommitDiff,
  getProjectGitHistory,
  reloadLocalProjectAfterGitChange,
  restoreProjectGitCommit,
  restoreProjectGitFile,
  type GitCommitDiff,
  type GitCommitEntry,
} from '@/backend/git-client';

function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.floor((Date.now() - timestamp) / 1000);
  if (diffSec < 45) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  const d = new Date(timestamp);
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export interface HistoryDropdownProps {
  isOpen: boolean;
  onClose: () => void;
  onOpenReview: (versionId: string) => void;
  onRestore: (versionId: string) => Promise<void>;
}

export default function HistoryDropdown({
  isOpen,
  onClose,
  onOpenReview,
  onRestore,
}: HistoryDropdownProps) {
  const [activeTab, setActiveTab] = useState<'versions' | 'git'>('versions');
  const [versions, setVersions] = useState<ProjectVersionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [filterBranch, setFilterBranch] = useState<string>('current');

  // Git commit history state
  const [commits, setCommits] = useState<GitCommitEntry[]>([]);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);
  const [expandedSha, setExpandedSha] = useState<string | null>(null);
  const [commitDiffs, setCommitDiffs] = useState<Record<string, GitCommitDiff>>({});
  const [loadingDiffSha, setLoadingDiffSha] = useState<string | null>(null);
  const [restoringGitTarget, setRestoringGitTarget] = useState<string | null>(null);

  const historySignal = useAtomValue(versionHistorySignalAtom);
  const activeBranchId = projectFS.getActiveBranchId();
  const allBranches = useMemo(() => projectFS.listBranches(), [historySignal]);
  const projectId = getProjectId();

  const loadVersions = useCallback(async () => {
    if (!isOpen) return;
    setLoading(true);
    try {
      const branchParam = filterBranch === 'current' ? activeBranchId : undefined;
      const list = await fetchProjectVersions(branchParam);
      setVersions(list);
    } finally {
      setLoading(false);
    }
  }, [isOpen, filterBranch, activeBranchId]);

  const loadGitCommits = useCallback(async () => {
    if (!isOpen || CLOUD_ENABLED) return;
    if (!projectId || projectId === 'local') {
      setCommits([]);
      setGitError(t('git.history.notInitialized'));
      return;
    }
    setGitLoading(true);
    setGitError(null);
    try {
      const list = await getProjectGitHistory(projectId, { limit: 50 });
      setCommits(list);
    } catch (err: unknown) {
      const errObj = err as { code?: string; message?: string };
      const msg = errObj?.code === 'GIT_NOT_INITIALIZED'
        ? t('git.history.notInitialized')
        : (errObj?.message || t('git.history.notInitialized'));
      setGitError(msg);
      setCommits([]);
      trace.error('history-dropdown:git-history-error', { projectId, error: errObj?.message });
    } finally {
      setGitLoading(false);
    }
  }, [isOpen, projectId]);

  useEffect(() => {
    loadVersions();
  }, [loadVersions, historySignal]);

  useEffect(() => {
    if (isOpen && activeTab === 'git' && !CLOUD_ENABLED) {
      void loadGitCommits();
    }
  }, [isOpen, activeTab, loadGitCommits]);

  const handleRestoreClick = async (versionId: string) => {
    if (restoringId) return;
    setRestoringId(versionId);
    try {
      await onRestore(versionId);
      onClose();
    } finally {
      setRestoringId(null);
    }
  };

  const handleToggleCommitDiff = async (sha: string) => {
    if (expandedSha === sha) {
      setExpandedSha(null);
      return;
    }
    setExpandedSha(sha);
    if (commitDiffs[sha] || !projectId) return;
    setLoadingDiffSha(sha);
    try {
      const diff = await getProjectGitCommitDiff(projectId, sha);
      setCommitDiffs((prev) => ({ ...prev, [sha]: diff }));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to load commit diff';
      toast.error(msg);
      trace.error('history-dropdown:git-diff-error', { projectId, sha, error: msg });
    } finally {
      setLoadingDiffSha(null);
    }
  };

  const handleRestoreCommit = async (commit: GitCommitEntry) => {
    if (!projectId || restoringGitTarget) return;
    setRestoringGitTarget(commit.sha);
    trace.action('history-dropdown:restore-git-commit', { projectId, sha: commit.sha });
    try {
      await flushBeforeGitChange();
      await restoreProjectGitCommit(projectId, commit.sha);
      await reloadLocalProjectAfterGitChange(projectId);
      toast.success(t('git.history.restoredSnapshotToast', { sha: commit.shortSha }));
      onClose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to restore commit snapshot';
      toast.error(msg);
      trace.error('history-dropdown:restore-git-commit-error', { projectId, sha: commit.sha, error: msg });
    } finally {
      setRestoringGitTarget(null);
    }
  };

  const handleRestoreFile = async (commit: GitCommitEntry, filePath: string) => {
    const key = `${commit.sha}:${filePath}`;
    if (!projectId || restoringGitTarget) return;
    setRestoringGitTarget(key);
    trace.action('history-dropdown:restore-git-file', { projectId, sha: commit.sha, filePath });
    try {
      await flushBeforeGitChange();
      await restoreProjectGitFile(projectId, commit.sha, filePath);
      await reloadLocalProjectAfterGitChange(projectId);
      toast.success(t('git.history.restoredFileToast', { path: filePath, sha: commit.shortSha }));
      void loadGitCommits();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to restore file';
      toast.error(msg);
      trace.error('history-dropdown:restore-git-file-error', { projectId, sha: commit.sha, filePath, error: msg });
    } finally {
      setRestoringGitTarget(null);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="absolute bottom-full mb-2 right-0 w-[380px] max-h-[500px] bg-[var(--bg-surface)] border border-[var(--border-light)] cut-corners cut-lg cut-border [--cut-border-color:var(--border-light)] shadow-2xl p-3 z-[110] flex flex-col text-xs select-none"
      style={{
        backdropFilter: 'blur(20px)',
        WebkitBackdropFilter: 'blur(20px)',
        fontFamily: 'Inter, system-ui, sans-serif',
      }}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Header */}
      <div className="flex items-center justify-between pb-2 mb-2 border-b border-[var(--border-light)]">
        <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
          <svg className="w-3.5 h-3.5 text-[var(--accent)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="10" />
            <polyline points="12 6 12 12 16 14" />
          </svg>
          <span>Version History</span>
        </div>
        <div className="flex items-center gap-1.5">
          {activeTab === 'versions' ? (
            <span className="text-[10px] text-[var(--text-tertiary)]">
              {versions.length} / 100 on disk
            </span>
          ) : (
            <span className="text-[10px] text-[var(--text-tertiary)]">
              {commits.length} commits
            </span>
          )}
          <button
            onClick={() => (activeTab === 'versions' ? loadVersions() : loadGitCommits())}
            title="Refresh history"
            className="p-1 rounded text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
          >
            <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67" />
            </svg>
          </button>
        </div>
      </div>

      {/* Standalone mode toggle: Local Versions | Git Commits */}
      {!CLOUD_ENABLED && (
        <div className="flex items-center gap-1 pb-2 mb-1.5 border-b border-[var(--border-light)]">
          <button
            type="button"
            onClick={() => setActiveTab('versions')}
            className={`flex-1 py-1 px-2 text-[11px] font-medium cut-corners cursor-pointer transition-colors ${
              activeTab === 'versions'
                ? 'bg-[var(--accent)] text-[var(--accent-fg,#ffffff)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
            }`}
          >
            {t('git.history.tabVersions')}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('git')}
            className={`flex-1 py-1 px-2 text-[11px] font-medium cut-corners cursor-pointer transition-colors ${
              activeTab === 'git'
                ? 'bg-[var(--accent)] text-[var(--accent-fg,#ffffff)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
            }`}
          >
            {t('git.history.tabCommits')}
          </button>
        </div>
      )}

      {activeTab === 'versions' ? (
        <>
          {/* Branch selector chip if multiple branches exist */}
          {allBranches.length > 1 && (
            <div className="flex items-center gap-1 pb-2 mb-1.5 text-[11px]">
              <span className="text-[var(--text-tertiary)]">Branch:</span>
              <button
                onClick={() => setFilterBranch('current')}
                className={`px-1.5 py-0.5 rounded transition-colors ${
                  filterBranch === 'current'
                    ? 'bg-[var(--accent)] text-[var(--accent-fg,#ffffff)] font-medium'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                {activeBranchId} (active)
              </button>
              <button
                onClick={() => setFilterBranch('all')}
                className={`px-1.5 py-0.5 rounded transition-colors ${
                  filterBranch === 'all'
                    ? 'bg-[var(--accent)] text-[var(--accent-fg,#ffffff)] font-medium'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                All branches
              </button>
            </div>
          )}

          {/* List */}
          <div className="flex-1 overflow-y-auto max-h-[340px] pr-1 space-y-1">
            {loading && versions.length === 0 ? (
              <div className="py-8 text-center text-[var(--text-tertiary)] flex items-center justify-center gap-2">
                <svg className="animate-spin w-3.5 h-3.5 text-[var(--accent)]" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                  <circle cx="12" cy="12" r="10" strokeOpacity="0.25" strokeWidth="2.5" />
                  <path d="M12 2a10 10 0 0 1 10 10" strokeWidth="2.5" />
                </svg>
                <span>Loading versions…</span>
              </div>
            ) : versions.length === 0 ? (
              <div className="py-8 px-3 text-center text-[var(--text-tertiary)]">
                No versions saved yet. Saves and autosaves will be permanently recorded here on disk.
              </div>
            ) : (
              versions.map((v, index) => {
                const isManual = v.source === 'manual';
                const isRestore = v.source === 'restore';
                const isRestoringThis = restoringId === v.id;
                const fullDate = new Date(v.timestamp).toLocaleString();

                let badgeStyle = {
                  bg: 'rgba(59, 130, 246, 0.12)',
                  color: '#60a5fa',
                  border: 'rgba(59, 130, 246, 0.3)',
                  label: 'Autosave',
                };
                if (isManual) {
                  badgeStyle = {
                    bg: 'rgba(34, 197, 94, 0.12)',
                    color: '#4ade80',
                    border: 'rgba(34, 197, 94, 0.3)',
                    label: 'Save',
                  };
                } else if (isRestore) {
                  badgeStyle = {
                    bg: 'rgba(245, 158, 11, 0.12)',
                    color: '#fbbf24',
                    border: 'rgba(245, 158, 11, 0.3)',
                    label: 'Checkpoint',
                  };
                }

                return (
                  <div
                    key={v.id}
                    className="group flex items-center justify-between gap-2 p-2 rounded hover:bg-[var(--bg-hover)] border border-transparent hover:border-[var(--border-light)] transition-all"
                    title={`${v.label || badgeStyle.label} · ${fullDate}`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 mb-0.5">
                        <span
                          className="px-1 py-0.2 rounded text-[9px] font-bold uppercase tracking-wider border shrink-0"
                          style={{
                            backgroundColor: badgeStyle.bg,
                            color: badgeStyle.color,
                            borderColor: badgeStyle.border,
                          }}
                        >
                          {badgeStyle.label}
                        </span>
                        <span className="font-medium text-[var(--text-primary)] truncate">
                          {formatRelativeTime(v.timestamp)}
                        </span>
                        {filterBranch === 'all' && (
                          <span className="text-[10px] text-[var(--text-tertiary)] truncate">
                            [{v.branchId}]
                          </span>
                        )}
                      </div>

                      <div className="text-[10px] text-[var(--text-secondary)] truncate">
                        {v.changesSummary ? (
                          <span className="text-[var(--text-secondary)]">{v.changesSummary}</span>
                        ) : (
                          <span>{v.label || (index === 0 ? 'Latest state' : 'Snapshot')}</span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0 opacity-80 group-hover:opacity-100 transition-opacity">
                      {/* Review Changes Button */}
                      <button
                        onClick={() => onOpenReview(v.id)}
                        title="Review changes in this version"
                        className="p-1 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--btn-secondary-bg,#333)] transition-colors cursor-pointer"
                      >
                        <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                          <circle cx="12" cy="12" r="3" />
                        </svg>
                      </button>

                      {/* Restore Button */}
                      <button
                        onClick={() => handleRestoreClick(v.id)}
                        disabled={isRestoringThis}
                        title="Restore this version (Ctrl+Z to this state)"
                        className="px-2 py-1 cut-corners text-[11px] font-semibold bg-[var(--accent)] text-[var(--accent-fg,#ffffff)] hover:brightness-110 disabled:opacity-50 transition-all cursor-pointer flex items-center gap-1"
                      >
                        {isRestoringThis ? (
                          <svg className="animate-spin w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                            <circle cx="12" cy="12" r="10" strokeOpacity="0.25" strokeWidth="2.5" />
                            <path d="M12 2a10 10 0 0 1 10 10" strokeWidth="2.5" />
                          </svg>
                        ) : (
                          'Restore'
                        )}
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </>
      ) : (
        <div className="flex-1 overflow-y-auto max-h-[340px] pr-1 space-y-1.5" data-testid="git-history-list">
          {gitLoading && commits.length === 0 ? (
            <div className="py-8 text-center text-[var(--text-tertiary)]">
              {t('git.history.loadingCommits')}
            </div>
          ) : gitError ? (
            <div className="py-8 px-3 text-center text-[var(--text-tertiary)]">
              {gitError}
            </div>
          ) : commits.length === 0 ? (
            <div className="py-8 px-3 text-center text-[var(--text-tertiary)]">
              {t('git.history.noCommits')}
            </div>
          ) : (
            commits.map((commit) => {
              const isExpanded = expandedSha === commit.sha;
              const diffData = commitDiffs[commit.sha];
              const isRestoringCommit = restoringGitTarget === commit.sha;
              const parsedTime = Date.parse(commit.authoredAt);
              const timeLabel = Number.isFinite(parsedTime)
                ? formatRelativeTime(parsedTime)
                : commit.authoredAt;

              return (
                <div
                  key={commit.sha}
                  className="border border-[var(--border-light)] rounded p-2 flex flex-col gap-1.5 bg-[var(--bg-input,rgba(0,0,0,0.12))]"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 mb-0.5">
                        <span className="px-1 py-0.2 rounded text-[9px] font-mono font-semibold bg-[var(--bg-hover)] text-[var(--accent)] border border-[var(--border-light)] shrink-0">
                          {commit.shortSha}
                        </span>
                        <span className="text-[10px] text-[var(--text-tertiary)] truncate">
                          {timeLabel} · {commit.authorName}
                        </span>
                      </div>
                      <div className="text-[11px] font-medium text-[var(--text-primary)] truncate">
                        {commit.message}
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleToggleCommitDiff(commit.sha)}
                        title={t('git.history.viewDiff')}
                        className="p-1 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                      >
                        <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                          <circle cx="12" cy="12" r="3" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(restoringGitTarget)}
                        onClick={() => void handleRestoreCommit(commit)}
                        className="px-2 py-1 cut-corners text-[10px] font-semibold bg-[var(--accent)] text-[var(--accent-fg,#ffffff)] hover:brightness-110 disabled:opacity-50 transition-all cursor-pointer"
                      >
                        {isRestoringCommit ? '…' : t('git.history.restoreSnapshot')}
                      </button>
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="pt-1.5 border-t border-[var(--border-light)] flex flex-col gap-1.5">
                      {loadingDiffSha === commit.sha ? (
                        <div className="text-[10px] text-[var(--text-tertiary)]">
                          {t('git.history.loadingDiff')}
                        </div>
                      ) : diffData ? (
                        <>
                          {diffData.files.length === 0 ? (
                            <div className="text-[10px] text-[var(--text-tertiary)]">
                              {t('git.history.noDiffFiles')}
                            </div>
                          ) : (
                            <div className="flex flex-col gap-1">
                              {diffData.files.map((f) => (
                                <div
                                  key={f.path}
                                  className="flex items-center justify-between gap-2 text-[10px] px-1.5 py-1 rounded bg-[var(--bg-surface)]"
                                >
                                  <span className="font-mono truncate text-[var(--text-secondary)]">
                                    <span className="font-bold text-[var(--accent)] mr-1">{f.status}</span>
                                    {f.path}
                                  </span>
                                  <button
                                    type="button"
                                    disabled={Boolean(restoringGitTarget)}
                                    onClick={() => void handleRestoreFile(commit, f.path)}
                                    className="px-1.5 py-0.5 cut-corners text-[10px] bg-[var(--bg-hover)] text-[var(--text-primary)] hover:brightness-125 disabled:opacity-50 cursor-pointer shrink-0"
                                  >
                                    {t('git.history.restoreFile')}
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}
                          {diffData.diff && (
                            <pre className="max-h-32 overflow-auto p-1.5 text-[10px] font-mono bg-black/30 rounded text-[var(--text-secondary)] whitespace-pre-wrap break-all">
                              {diffData.diff.slice(0, 3000)}
                            </pre>
                          )}
                        </>
                      ) : null}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {/* Footer */}
      <div className="pt-2 mt-2 border-t border-[var(--border-light)] text-[10px] text-[var(--text-tertiary)] flex items-center justify-between">
        <span>Persistent across restarts</span>
        <button
          onClick={onClose}
          className="hover:text-[var(--text-primary)] cursor-pointer"
        >
          Close
        </button>
      </div>
    </div>
  );
}
