// GitChip.tsx — Top-bar Git status pill + quick actions popover for standalone folder projects.

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { t } from '@revyme/editor-i18n';
import { BranchIcon } from '@/shared/icons';
import { trace } from '@/shared/debug-trace';
import { getProjectId } from '@/backend/project-id';
import {
  fetchProjectGitRemote,
  flushBeforeGitChange,
  getIncomingProjectCommits,
  getProjectGitStatus,
  initProjectGit,
  notifyProjectGitStatusChanged,
  PROJECT_GIT_STATUS_CHANGED_EVENT,
  pullProjectGitBranch,
  pushProjectGitBranch,
  reloadLocalProjectAfterGitChange,
  type ConflictFileEntry,
  type IncomingCommitsResult,
  type ProjectGitStatus,
} from '@/backend/git-client';
import { useClickOutside } from '../hooks/useClickOutside';
import CommitModal from './CommitModal';
import GitHubConnectModal from './GitHubConnectModal';
import MergeConflictModal from './MergeConflictModal';

export interface GitChipProps {
  className?: string;
}

export default function GitChip({ className = '' }: GitChipProps) {
  const [status, setStatus] = useState<ProjectGitStatus | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [incoming, setIncoming] = useState<IncomingCommitsResult | null>(null);

  const [commitModalOpen, setCommitModalOpen] = useState(false);
  const [githubModalOpen, setGithubModalOpen] = useState(false);
  const [conflictState, setConflictState] = useState<{
    sourceRef: string;
    conflicts: ConflictFileEntry[];
  } | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const refreshPromiseRef = useRef<Promise<void> | null>(null);
  useClickOutside(containerRef, popoverOpen, () => setPopoverOpen(false));

  const projectId = getProjectId();

  const refreshStatus = useCallback(() => {
    if (refreshPromiseRef.current) return refreshPromiseRef.current;
    const p = (async () => {
      if (!projectId || projectId === 'local') {
        setStatus(null);
        setUnavailable(true);
        return;
      }
      try {
        const next = await getProjectGitStatus(projectId);
        setStatus(next);
        setUnavailable(false);
      } catch (err: unknown) {
        // Gracefully degrade when running without a disk server (e.g. unit tests)
        const msg = err instanceof Error ? err.message : String(err);
        trace.error('git-chip:status-unavailable', { projectId, error: msg });
        setUnavailable(true);
      }
    })().finally(() => {
      if (refreshPromiseRef.current === p) {
        refreshPromiseRef.current = null;
      }
    });
    refreshPromiseRef.current = p;
    return p;
  }, [projectId]);

  useEffect(() => {
    let active = true;
    const load = async () => {
      if (!active) return;
      await refreshStatus();
    };
    void load();

    const onStatusChanged = () => {
      if (active) void refreshStatus();
    };
    window.addEventListener(PROJECT_GIT_STATUS_CHANGED_EVENT, onStatusChanged);
    return () => {
      active = false;
      window.removeEventListener(PROJECT_GIT_STATUS_CHANGED_EVENT, onStatusChanged);
    };
  }, [refreshStatus]);

  const handleInitGit = async () => {
    if (!projectId || projectId === 'local' || busyAction) return;
    setBusyAction('init');
    trace.action('git-chip:init', { projectId });
    try {
      const res = await initProjectGit(projectId);
      toast.success(t('git.chip.initializedToast', { branch: res.branch }));
      notifyProjectGitStatusChanged();
      await refreshStatus();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to initialize Git';
      toast.error(msg);
      trace.error('git-chip:init-error', { projectId, error: msg });
    } finally {
      setBusyAction(null);
    }
  };

  const handleFetch = async () => {
    if (!projectId || busyAction) return;
    setBusyAction('fetch');
    trace.action('git-chip:fetch', { projectId });
    try {
      await fetchProjectGitRemote(projectId);
      const inc = await getIncomingProjectCommits(projectId);
      setIncoming(inc);
      await refreshStatus();
      toast.success(
        inc.behind > 0
          ? t('git.chip.incomingCount', { count: inc.behind })
          : t('git.chip.fetchedToast'),
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Fetch failed';
      toast.error(msg);
      trace.error('git-chip:fetch-error', { projectId, error: msg });
    } finally {
      setBusyAction(null);
    }
  };

  const handlePush = async () => {
    if (!projectId || busyAction) return;
    setBusyAction('push');
    trace.action('git-chip:push', { projectId });
    try {
      await flushBeforeGitChange();
      const res = await pushProjectGitBranch(projectId);
      toast.success(t('git.chip.pushedToast', { branch: res.branch }));
      notifyProjectGitStatusChanged();
      await refreshStatus();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Push failed';
      toast.error(msg);
      trace.error('git-chip:push-error', { projectId, error: msg });
    } finally {
      setBusyAction(null);
    }
  };

  const handlePull = async () => {
    if (!projectId || busyAction) return;
    setBusyAction('pull');
    trace.action('git-chip:pull', { projectId });
    try {
      await flushBeforeGitChange();
      const res = await pullProjectGitBranch(projectId);
      if (!res.merged && res.conflicts && res.conflicts.length > 0) {
        const sourceRef = status?.upstream || `origin/${status?.branch || 'main'}`;
        setConflictState({ sourceRef, conflicts: res.conflicts });
        setPopoverOpen(false);
        return;
      }
      if (res.updated) {
        await reloadLocalProjectAfterGitChange(projectId);
        toast.success(t('git.chip.pulledToast'));
      } else {
        toast.success(t('git.chip.alreadyUpToDateToast'));
      }
      setIncoming(null);
      notifyProjectGitStatusChanged();
      await refreshStatus();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Pull failed';
      toast.error(msg);
      trace.error('git-chip:pull-error', { projectId, error: msg });
    } finally {
      setBusyAction(null);
    }
  };

  // Subtle inactive pill when offline / no folder project
  if (unavailable || !status) {
    return (
      <div
        ref={containerRef}
        className={`relative inline-flex items-center ${className}`}
        data-testid="git-chip"
      >
        <button
          type="button"
          onClick={() => void refreshStatus()}
          title={t('git.chip.label')}
          className="flex items-center gap-1.5 h-[30px] px-2.5 cut-corners cut-border text-xs font-medium text-[var(--text-tertiary)] hover:text-[var(--text-secondary)] bg-[var(--bg-surface)]/80 border border-[var(--border-light)] cursor-pointer transition-colors"
        >
          <BranchIcon size={13} />
          <span>{t('git.chip.label')}</span>
        </button>
      </div>
    );
  }

  // Uninitialized repository state
  if (!status.initialized) {
    return (
      <div
        ref={containerRef}
        className={`relative inline-flex items-center ${className}`}
        data-testid="git-chip"
      >
        <button
          type="button"
          disabled={busyAction === 'init'}
          onClick={() => void handleInitGit()}
          data-testid="git-chip-init-button"
          className="flex items-center gap-1.5 h-[30px] px-2.5 cut-corners cut-border text-xs font-medium text-[var(--text-primary)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] border border-[var(--border-light)] cursor-pointer transition-colors disabled:opacity-50"
        >
          <BranchIcon size={13} />
          <span>{busyAction === 'init' ? t('git.chip.initializing') : t('git.chip.initGit')}</span>
        </button>
      </div>
    );
  }

  const dirtyCount = status.changes.length;
  const isParked = status.parkedBranches.includes(status.branch);
  const hasRemote = Boolean(status.repoUrl || status.upstream);

  return (
    <div
      ref={containerRef}
      className={`relative inline-flex items-center ${className}`}
      data-testid="git-chip"
    >
      <button
        type="button"
        onClick={() => setPopoverOpen((v) => !v)}
        data-testid="git-chip-trigger"
        className="flex items-center gap-1.5 h-[30px] px-2.5 cut-corners cut-border text-xs font-medium text-[var(--text-primary)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] border border-[var(--border-light)] cursor-pointer transition-colors"
      >
        <BranchIcon size={13} className="text-[var(--accent)] shrink-0" />
        <span className="max-w-[110px] truncate">{status.branch}</span>

        {dirtyCount > 0 && (
          <span
            data-testid="git-chip-dirty-count"
            className="px-1.5 py-0.2 text-[10px] font-semibold rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 tabular-nums"
          >
            {dirtyCount}
          </span>
        )}

        {(status.ahead > 0 || status.behind > 0) && (
          <span
            data-testid="git-chip-ahead-behind"
            className="text-[10px] font-mono text-[var(--text-secondary)] tabular-nums flex items-center gap-0.5"
          >
            {status.ahead > 0 && <span>↑{status.ahead}</span>}
            {status.behind > 0 && <span>↓{status.behind}</span>}
          </span>
        )}

        {isParked && (
          <span
            data-testid="git-chip-parked-badge"
            className="px-1 py-0.2 text-[9px] uppercase tracking-wider rounded bg-sky-500/15 text-sky-300 border border-sky-500/30"
          >
            {t('git.chip.parked')}
          </span>
        )}

        {!hasRemote && (
          <span className="text-[10px] text-[var(--text-tertiary)] hidden sm:inline">
            · {t('git.chip.connectGitHub')}
          </span>
        )}
      </button>

      {popoverOpen && (
        <div
          data-testid="git-chip-popover"
          className="absolute right-0 top-full mt-2 w-64 bg-[var(--bg-surface)] border border-[var(--border-light)] cut-corners cut-lg cut-border [--cut-border-color:var(--border-light)] shadow-2xl p-2 z-[10002] flex flex-col gap-1 text-xs"
          style={{
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
          }}
        >
          {/* Branch & remote header */}
          <div className="px-2 py-1.5 border-b border-[var(--border-light)] flex flex-col gap-0.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-[var(--text-primary)] truncate">
                {status.branch}
              </span>
              {status.githubAccount && (
                <span className="text-[10px] text-[var(--text-tertiary)]">
                  @{status.githubAccount}
                </span>
              )}
            </div>
            <div className="text-[10px] text-[var(--text-tertiary)] truncate">
              {status.upstream || status.repoUrl || t('git.chip.noRemote')}
            </div>
          </div>

          {incoming && (
            <div className="px-2 py-1 text-[10px] text-[var(--text-secondary)] bg-[var(--bg-hover)] cut-corners">
              {incoming.behind > 0
                ? t('git.chip.incomingCount', { count: incoming.behind })
                : t('git.chip.upToDate')}
            </div>
          )}

          {/* Actions */}
          <button
            type="button"
            onClick={() => {
              setPopoverOpen(false);
              setCommitModalOpen(true);
            }}
            className="w-full text-left px-2 py-1.5 cut-corners hover:bg-[var(--bg-hover)] text-[var(--text-primary)] flex items-center justify-between cursor-pointer"
          >
            <span>{t('git.chip.commit')}</span>
            {dirtyCount > 0 && (
              <span className="text-[10px] text-amber-300 tabular-nums">{dirtyCount}</span>
            )}
          </button>

          {hasRemote && (
            <>
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handlePush()}
                className="w-full text-left px-2 py-1.5 cut-corners hover:bg-[var(--bg-hover)] text-[var(--text-primary)] flex items-center justify-between cursor-pointer disabled:opacity-50"
              >
                <span>{t('git.chip.push')}</span>
                {status.ahead > 0 && (
                  <span className="text-[10px] text-[var(--text-secondary)] tabular-nums">
                    ↑{status.ahead}
                  </span>
                )}
              </button>

              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handlePull()}
                className="w-full text-left px-2 py-1.5 cut-corners hover:bg-[var(--bg-hover)] text-[var(--text-primary)] flex items-center justify-between cursor-pointer disabled:opacity-50"
              >
                <span>{t('git.chip.pull')}</span>
                {status.behind > 0 && (
                  <span className="text-[10px] text-[var(--text-secondary)] tabular-nums">
                    ↓{status.behind}
                  </span>
                )}
              </button>

              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleFetch()}
                className="w-full text-left px-2 py-1.5 cut-corners hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-50"
              >
                {t('git.chip.fetch')}
              </button>
            </>
          )}

          <div className="h-px bg-[var(--border-light)] my-0.5" />

          <button
            type="button"
            onClick={() => {
              setPopoverOpen(false);
              setGithubModalOpen(true);
            }}
            className="w-full text-left px-2 py-1.5 cut-corners hover:bg-[var(--bg-hover)] text-[var(--accent)] font-medium cursor-pointer"
          >
            {hasRemote ? t('git.chip.switchAccount') : t('git.chip.publishOrConnect')}
          </button>
        </div>
      )}

      <CommitModal
        isOpen={commitModalOpen}
        onClose={() => setCommitModalOpen(false)}
        projectId={projectId}
        changes={status.changes}
        branch={status.branch}
        hasRemote={hasRemote}
        onCommitted={() => {
          void refreshStatus();
        }}
      />

      <GitHubConnectModal
        isOpen={githubModalOpen}
        onClose={() => setGithubModalOpen(false)}
        projectId={projectId}
        onConnected={() => {
          void refreshStatus();
        }}
      />

      {conflictState && (
        <MergeConflictModal
          isOpen
          onClose={() => setConflictState(null)}
          projectId={projectId}
          sourceRef={conflictState.sourceRef}
          conflicts={conflictState.conflicts}
          onResolved={() => {
            setConflictState(null);
            void refreshStatus();
          }}
        />
      )}
    </div>
  );
}
