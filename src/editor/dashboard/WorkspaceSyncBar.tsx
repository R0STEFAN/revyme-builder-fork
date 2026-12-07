// WorkspaceSyncBar.tsx — Multi-PC GitHub workspace registry sync bar, Connect Workspace modal,
// and Clone from GitHub modal for the SelfHostDashboard.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { t } from '@revyme/editor-i18n';
import Modal from '@/design-system/Modal';
import Button from '@/design-system/Button';
import MergeConflictModal from '@/editor/git/MergeConflictModal';
import {
  cancelGitHubAuth,
  cloneGitHubRepo,
  connectWorkspaceSync,
  getGitEnvironment,
  getGitHubAuthStatus,
  getProjectGitStatus,
  getWorkspaceSyncStatus,
  listGitHubAccounts,
  listGitHubOwners,
  listGitHubRepos,
  runWorkspaceSync,
  setGitIdentity,
  startGitHubAuth,
  type ConflictFileEntry,
  type GitEnvironmentStatus,
  type GitHubAccountInfo,
  type GitHubAuthSession,
  type GitHubOwnerInfo,
  type GitHubRepositorySummary,
  type ProjectSyncOutcome,
  type SyncAllProjectsResult,
  type WorkspaceSyncStatus,
} from '@/backend/git-client';
import { trace } from '@/shared/debug-trace';

export interface WorkspaceSyncBarProps {
  onSynced?: () => void | Promise<void>;
  onCloned?: (projectId: string) => void | Promise<void>;
  folders?: Array<{ id: string; name: string }>;
}

const POLL_INTERVAL_MS = 1500;
const DEFAULT_WORKSPACE_REPO = 'revyme-workspace';

function formatRepoLabel(repoUrl: string | null): string {
  if (!repoUrl) return '';
  return repoUrl
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '');
}

function getActionBadgeClasses(action: ProjectSyncOutcome['action']): string {
  switch (action) {
    case 'cloned':
    case 'pulled':
    case 'pushed':
      return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
    case 'conflict':
      return 'bg-amber-500/15 text-amber-300 border-amber-500/30';
    case 'error':
      return 'bg-red-500/15 text-red-300 border-red-500/30';
    default:
      return 'bg-white/5 text-[var(--text-secondary)] border-[var(--border-subtle,rgba(255,255,255,0.1))]';
  }
}

function getActionLabel(action: ProjectSyncOutcome['action']): string {
  switch (action) {
    case 'cloned':
      return t('git.workspace.actionCloned');
    case 'pulled':
      return t('git.workspace.actionPulled');
    case 'pushed':
      return t('git.workspace.actionPushed');
    case 'up-to-date':
      return t('git.workspace.actionUpToDate');
    case 'conflict':
      return t('git.workspace.actionConflict');
    case 'skipped':
      return t('git.workspace.actionSkipped');
    case 'error':
      return t('git.workspace.actionError');
  }
}

export default function WorkspaceSyncBar({
  onSynced,
  onCloned,
  folders = [],
}: WorkspaceSyncBarProps) {
  const [status, setStatus] = useState<WorkspaceSyncStatus | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<SyncAllProjectsResult | null>(null);

  // Modals
  const [connectOpen, setConnectOpen] = useState(false);
  const [cloneOpen, setCloneOpen] = useState(false);
  const [conflictModalState, setConflictModalState] = useState<{
    projectId: string;
    sourceRef: string;
    conflicts: ConflictFileEntry[];
  } | null>(null);
  const [resolvingProjectId, setResolvingProjectId] = useState<string | null>(null);

  // Shared GitHub / Env state for modals
  const [env, setEnv] = useState<GitEnvironmentStatus | null>(null);
  const [loadingEnv, setLoadingEnv] = useState(false);
  const [identityName, setIdentityName] = useState('');
  const [identityEmail, setIdentityEmail] = useState('');
  const [savingIdentity, setSavingIdentity] = useState(false);

  const [accounts, setAccounts] = useState<GitHubAccountInfo[]>([]);
  const [selectedAccount, setSelectedAccount] = useState('');
  const [owners, setOwners] = useState<GitHubOwnerInfo[]>([]);
  const [repos, setRepos] = useState<GitHubRepositorySummary[]>([]);
  const [authSession, setAuthSession] = useState<GitHubAuthSession | null>(null);
  const [startingAuth, setStartingAuth] = useState(false);

  // Connect modal state
  const [connectTab, setConnectTab] = useState<'create' | 'existing'>('create');
  const [createOwner, setCreateOwner] = useState('');
  const [createRepoName, setCreateRepoName] = useState(DEFAULT_WORKSPACE_REPO);
  const [createVisibility, setCreateVisibility] = useState<'private' | 'public'>('private');
  const [existingRepo, setExistingRepo] = useState('');
  const [connectRepoFilter, setConnectRepoFilter] = useState('');
  const [connectSubmitting, setConnectSubmitting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);

  // Clone modal state
  const [cloneRepo, setCloneRepo] = useState('');
  const [cloneProjectName, setCloneProjectName] = useState('');
  const [cloneFolderId, setCloneFolderId] = useState<string>('');
  const [cloneRepoFilter, setCloneRepoFilter] = useState('');
  const [cloneSubmitting, setCloneSubmitting] = useState(false);
  const [cloneError, setCloneError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const connectOpenRef = useRef(connectOpen);
  connectOpenRef.current = connectOpen;
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pendingSessionIdRef = useRef<string | null>(null);
  const authAttemptIdRef = useRef(0);

  const stopPolling = useCallback((cancelPending: boolean) => {
    authAttemptIdRef.current += 1;
    if (pollTimerRef.current !== null) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (cancelPending && pendingSessionIdRef.current) {
      const sid = pendingSessionIdRef.current;
      pendingSessionIdRef.current = null;
      void cancelGitHubAuth(sid).catch(() => {});
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const next = await getWorkspaceSyncStatus();
      if (!mountedRef.current) return;
      setStatus(next);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      trace.action('workspace-sync:status-unavailable', { error: msg });
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refreshStatus();
    return () => {
      mountedRef.current = false;
      stopPolling(true);
    };
  }, [refreshStatus, stopPolling]);

  const loadGitHubData = useCallback(async (accountOverride?: string) => {
    try {
      const accList = (await listGitHubAccounts().catch(() => [])) ?? [];
      if (!mountedRef.current) return;
      setAccounts(accList);
      const activeAcc =
        accountOverride ||
        accList.find((a) => a.active)?.login ||
        accList[0]?.login ||
        '';
      setSelectedAccount(activeAcc);
      if (accList.length > 0) {
        const [ownerList, repoList] = await Promise.all([
          listGitHubOwners(activeAcc || undefined).catch(() => [] as GitHubOwnerInfo[]),
          listGitHubRepos({ account: activeAcc || undefined, limit: 30 }).catch(
            () => [] as GitHubRepositorySummary[],
          ),
        ]);
        if (!mountedRef.current) return;
        const safeOwners = ownerList ?? [];
        const safeRepos = repoList ?? [];
        setOwners(safeOwners);
        setCreateOwner((prev) => prev || safeOwners[0]?.login || activeAcc || '');
        setRepos(safeRepos);
      } else {
        setOwners([]);
        setRepos([]);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      trace.error('workspace-sync:github-load-error', { error: msg });
    }
  }, []);

  const checkEnvironment = useCallback(async () => {
    setLoadingEnv(true);
    setConnectError(null);
    try {
      const nextEnv = await getGitEnvironment();
      if (!mountedRef.current) return;
      setEnv(nextEnv);
      setIdentityName(nextEnv.gitUserName ?? '');
      setIdentityEmail(nextEnv.gitUserEmail ?? '');
      if (nextEnv.gitInstalled && nextEnv.ghInstalled && nextEnv.ghSupported) {
        await loadGitHubData();
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setConnectError(err instanceof Error ? err.message : 'Failed to inspect Git environment');
    } finally {
      if (mountedRef.current) setLoadingEnv(false);
    }
  }, [loadGitHubData]);

  // Connect modal lifecycle + cleanup
  useEffect(() => {
    if (!connectOpen) {
      stopPolling(true);
      setStartingAuth(false);
      setAuthSession(null);
      return;
    }
    setCreateRepoName(DEFAULT_WORKSPACE_REPO);
    setExistingRepo('');
    setConnectRepoFilter('');
    setConnectError(null);
    void checkEnvironment();
  }, [connectOpen, checkEnvironment, stopPolling]);

  // Clone modal lifecycle
  useEffect(() => {
    if (!cloneOpen) return;
    setCloneRepo('');
    setCloneProjectName('');
    setCloneFolderId('');
    setCloneRepoFilter('');
    setCloneError(null);
    void loadGitHubData();
  }, [cloneOpen, loadGitHubData]);

  const handleSaveIdentity = async () => {
    if (!identityName.trim() || !identityEmail.trim() || savingIdentity) return;
    setSavingIdentity(true);
    setConnectError(null);
    try {
      await setGitIdentity(identityName.trim(), identityEmail.trim());
      if (!mountedRef.current) return;
      toast.success(t('git.github.identitySaved'));
      await checkEnvironment();
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setConnectError(err instanceof Error ? err.message : 'Failed to save Git identity');
    } finally {
      if (mountedRef.current) setSavingIdentity(false);
    }
  };

  const handleStartAuth = async () => {
    if (startingAuth) return;
    stopPolling(true);
    const attemptId = authAttemptIdRef.current;
    setStartingAuth(true);
    setConnectError(null);
    trace.action('workspace-sync:github-auth-start');
    try {
      const session = await startGitHubAuth();
      if (!mountedRef.current || !connectOpenRef.current || attemptId !== authAttemptIdRef.current) {
        void cancelGitHubAuth(session.id).catch(() => {});
        return;
      }
      setAuthSession(session);
      if (session.status === 'pending') {
        pendingSessionIdRef.current = session.id;
        pollTimerRef.current = setInterval(() => {
          void (async () => {
            try {
              const latest = await getGitHubAuthStatus(session.id);
              if (
                !mountedRef.current ||
                !connectOpenRef.current ||
                pendingSessionIdRef.current !== session.id
              ) {
                return;
              }
              setAuthSession(latest);
              if (latest.status !== 'pending') {
                pendingSessionIdRef.current = null;
                stopPolling(false);
                if (latest.status === 'authenticated') {
                  await loadGitHubData(latest.account ?? undefined);
                } else if (latest.status === 'failed') {
                  setConnectError(latest.error || t('git.github.authFailed'));
                }
              }
            } catch (pollErr: unknown) {
              if (
                !mountedRef.current ||
                !connectOpenRef.current ||
                pendingSessionIdRef.current !== session.id
              ) {
                return;
              }
              const msg = pollErr instanceof Error ? pollErr.message : String(pollErr);
              trace.error('workspace-sync:github-auth-poll-error', { error: msg });
            }
          })();
        }, POLL_INTERVAL_MS);
      } else if (session.status === 'authenticated') {
        await loadGitHubData(session.account ?? undefined);
      }
    } catch (err: unknown) {
      if (!mountedRef.current || !connectOpenRef.current || attemptId !== authAttemptIdRef.current) {
        return;
      }
      setConnectError(err instanceof Error ? err.message : t('git.github.authFailed'));
    } finally {
      if (mountedRef.current && attemptId === authAttemptIdRef.current) {
        setStartingAuth(false);
      }
    }
  };

  const handleCancelAuth = () => {
    stopPolling(true);
    setAuthSession(null);
  };

  const handleCopyCode = async () => {
    if (!authSession?.deviceCode) return;
    try {
      await navigator.clipboard?.writeText(authSession.deviceCode);
      toast.success(t('git.github.codeCopied'));
    } catch {
      // Clipboard may be unavailable in headless environments
    }
  };

  const handleAccountChange = async (nextAccount: string) => {
    setSelectedAccount(nextAccount);
    try {
      const [ownerList, repoList] = await Promise.all([
        listGitHubOwners(nextAccount || undefined).catch(() => [] as GitHubOwnerInfo[]),
        listGitHubRepos({ account: nextAccount || undefined, limit: 30 }).catch(
          () => [] as GitHubRepositorySummary[],
        ),
      ]);
      if (!mountedRef.current) return;
      const safeOwners = ownerList ?? [];
      setOwners(safeOwners);
      setCreateOwner(safeOwners[0]?.login || nextAccount || '');
      setRepos(repoList ?? []);
    } catch {
      // ignore
    }
  };

  const filteredConnectRepos = useMemo(() => {
    const q = connectRepoFilter.trim().toLowerCase();
    if (!q) return repos;
    return repos.filter(
      (r) => r.nameWithOwner.toLowerCase().includes(q) || r.name.toLowerCase().includes(q),
    );
  }, [repos, connectRepoFilter]);

  const filteredCloneRepos = useMemo(() => {
    const q = cloneRepoFilter.trim().toLowerCase();
    if (!q) return repos;
    return repos.filter(
      (r) => r.nameWithOwner.toLowerCase().includes(q) || r.name.toLowerCase().includes(q),
    );
  }, [repos, cloneRepoFilter]);

  const handleConnectCreate = async () => {
    if (!createRepoName.trim() || connectSubmitting) return;
    setConnectSubmitting(true);
    setConnectError(null);
    trace.action('workspace-sync:connect-create', {
      createName: createRepoName.trim(),
      owner: createOwner,
      visibility: createVisibility,
    });
    try {
      const res = await connectWorkspaceSync({
        createName: createRepoName.trim(),
        owner: createOwner || undefined,
        visibility: createVisibility,
        account: selectedAccount || undefined,
      });
      if (!mountedRef.current) return;
      toast.success(t('git.workspace.connectedToast', { repoUrl: res.repoUrl || createRepoName.trim() }));
      setConnectOpen(false);
      await refreshStatus();
      await onSynced?.();
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setConnectError(err instanceof Error ? err.message : 'Failed to connect workspace');
    } finally {
      if (mountedRef.current) setConnectSubmitting(false);
    }
  };

  const handleConnectExisting = async () => {
    if (!existingRepo.trim() || connectSubmitting) return;
    setConnectSubmitting(true);
    setConnectError(null);
    trace.action('workspace-sync:connect-existing', { repo: existingRepo.trim() });
    try {
      const res = await connectWorkspaceSync({
        repo: existingRepo.trim(),
        account: selectedAccount || undefined,
      });
      if (!mountedRef.current) return;
      toast.success(t('git.workspace.connectedToast', { repoUrl: res.repoUrl || existingRepo.trim() }));
      setConnectOpen(false);
      await refreshStatus();
      await onSynced?.();
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setConnectError(err instanceof Error ? err.message : 'Failed to connect workspace');
    } finally {
      if (mountedRef.current) setConnectSubmitting(false);
    }
  };

  const handleRunSync = async () => {
    if (syncing) return;
    setSyncing(true);
    trace.action('workspace-sync:run-all');
    try {
      const result = await runWorkspaceSync();
      if (!mountedRef.current) return;
      setSyncResult(result);
      await refreshStatus();
      await onSynced?.();
      const conflictCount = result.results.filter((r) => r.action === 'conflict').length;
      if (conflictCount > 0) {
        toast.info(t('git.workspace.syncConflictsToast', { count: conflictCount }));
      } else {
        toast.success(t('git.workspace.syncCompletedToast'));
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : 'Workspace sync failed';
      trace.error('workspace-sync:run-error', { error: msg });
      toast.error(msg);
    } finally {
      if (mountedRef.current) setSyncing(false);
    }
  };

  const handleOpenConflictResolver = async (item: ProjectSyncOutcome) => {
    if (!item.conflicts || item.conflicts.length === 0 || resolvingProjectId) return;
    setResolvingProjectId(item.projectId);
    try {
      const projectStatus = await getProjectGitStatus(item.projectId);
      if (!mountedRef.current) return;
      const sourceRef =
        projectStatus.upstream || `origin/${projectStatus.branch || 'main'}`;
      setConflictModalState({
        projectId: item.projectId,
        sourceRef,
        conflicts: item.conflicts,
      });
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : 'Failed to inspect project Git status';
      trace.error('workspace-sync:conflict-status-error', {
        projectId: item.projectId,
        error: msg,
      });
      toast.error(msg);
    } finally {
      if (mountedRef.current) setResolvingProjectId(null);
    }
  };

  const handleCloneSubmit = async () => {
    if (!cloneRepo.trim() || cloneSubmitting) return;
    setCloneSubmitting(true);
    setCloneError(null);
    trace.action('workspace-sync:clone-github', {
      repo: cloneRepo.trim(),
      folderId: cloneFolderId || null,
    });
    try {
      const res = await cloneGitHubRepo({
        repo: cloneRepo.trim(),
        projectName: cloneProjectName.trim() || undefined,
        folderId: cloneFolderId || null,
        account: selectedAccount || undefined,
      });
      if (!mountedRef.current) return;
      toast.success(t('git.workspace.clonedToast', { repo: cloneRepo.trim() }));
      setCloneOpen(false);
      const clonedId =
        res.projectId ||
        ((res.project as { id?: string } | null | undefined)?.id ?? '');
      if (clonedId) {
        await onCloned?.(clonedId);
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setCloneError(err instanceof Error ? err.message : 'Failed to clone repository');
    } finally {
      if (mountedRef.current) setCloneSubmitting(false);
    }
  };

  const envReady = Boolean(env?.gitInstalled && env?.ghInstalled && env?.ghSupported);
  const canConfigureWorkspace = envReady && Boolean(env?.identityConfigured) && accounts.length > 0;
  const isConnected = Boolean(status?.connected);

  return (
    <section
      data-testid="workspace-sync-bar"
      className="border-b border-[var(--border-subtle,rgba(255,255,255,0.08))] bg-[var(--bg-secondary,#18181b)]/70 px-6 py-2.5 flex flex-col gap-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        {!isConnected ? (
          <>
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="w-2 h-2 rounded-full bg-zinc-500 shrink-0" />
              <span className="text-xs font-medium text-[var(--text-primary)]">
                {t('git.workspace.notConnected')}
              </span>
              <span className="hidden md:inline text-[11px] text-[var(--text-secondary,#a1a1aa)] truncate">
                {t('git.workspace.notConnectedHint')}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setCloneOpen(true)}
              >
                {t('git.workspace.cloneButton')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => setConnectOpen(true)}
              >
                {t('git.workspace.connectButton')}
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center gap-2.5 flex-wrap min-w-0">
              <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0" />
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary,#a1a1aa)]">
                {t('git.workspace.connectedLabel')}
              </span>
              {status?.repoUrl && (
                <a
                  href={status.repoUrl}
                  target="_blank"
                  rel="noreferrer"
                  title={status.repoUrl}
                  className="text-xs font-mono text-[var(--text-primary)] hover:text-[var(--accent)] truncate max-w-[260px]"
                >
                  {formatRepoLabel(status.repoUrl)}
                </a>
              )}
              {status?.githubAccount && (
                <span className="text-[11px] text-[var(--text-secondary,#a1a1aa)]">
                  @{status.githubAccount}
                </span>
              )}
              <span className="text-[11px] px-2 py-0.5 rounded bg-white/5 border border-[var(--border-subtle,rgba(255,255,255,0.08))] text-[var(--text-secondary,#a1a1aa)]">
                {t('git.workspace.trackedCounts', {
                  projects: status?.projectsCount ?? 0,
                  folders: status?.foldersCount ?? 0,
                })}
              </span>
              {((status?.ahead ?? 0) > 0 || (status?.behind ?? 0) > 0) && (
                <span
                  data-testid="workspace-sync-ahead-behind"
                  className="text-[11px] font-mono px-2 py-0.5 rounded bg-[var(--accent)]/15 text-[var(--accent)] border border-[var(--accent)]/30"
                >
                  {(status?.ahead ?? 0) > 0 ? `↑${status?.ahead}` : ''}
                  {(status?.ahead ?? 0) > 0 && (status?.behind ?? 0) > 0 ? ' ' : ''}
                  {(status?.behind ?? 0) > 0 ? `↓${status?.behind}` : ''}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                data-testid="workspace-sync-configure-btn"
                title={t('git.workspace.connectModalTitle')}
                onClick={() => setConnectOpen(true)}
              >
                <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <circle cx="12" cy="12" r="3" />
                  <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
                </svg>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setCloneOpen(true)}
              >
                {t('git.workspace.cloneButton')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                loading={syncing}
                disabled={syncing}
                onClick={() => void handleRunSync()}
              >
                {syncing ? t('git.workspace.syncing') : t('git.workspace.syncAllButton')}
              </Button>
            </div>
          </>
        )}
      </div>

      {/* Per-project sync results banner */}
      {syncResult && (
        <div
          data-testid="workspace-sync-summary"
          className="rounded-lg border border-[var(--border-subtle,rgba(255,255,255,0.1))] bg-[var(--bg-primary,#121214)]/70 p-2.5 flex flex-col gap-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-[var(--text-primary)]">
              {t('git.workspace.syncSummaryTitle')}
            </span>
            <button
              type="button"
              onClick={() => setSyncResult(null)}
              className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              {t('git.workspace.dismissSummary')}
            </button>
          </div>

          {syncResult.registry.conflicts && syncResult.registry.conflicts.length > 0 && (
            <div className="text-[11px] px-2 py-1 rounded bg-amber-500/10 border border-amber-500/30 text-amber-300">
              {t('git.workspace.registryConflictWarning', {
                count: syncResult.registry.conflicts.length,
              })}
            </div>
          )}

          {syncResult.results.length === 0 ? (
            <div className="text-[11px] text-[var(--text-secondary)]">
              {t('git.workspace.syncNoProjects')}
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              {syncResult.results.map((item) => (
                <div
                  key={item.projectId}
                  className="flex items-center gap-2 px-2.5 py-1 rounded border border-[var(--border-subtle,rgba(255,255,255,0.08))] bg-[var(--bg-secondary,#18181b)] text-[11px]"
                >
                  <span className="font-medium text-[var(--text-primary)]">
                    {item.name || item.projectId}
                  </span>
                  <span
                    className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold uppercase ${getActionBadgeClasses(item.action)}`}
                  >
                    {getActionLabel(item.action)}
                  </span>
                  {item.action === 'conflict' && item.conflicts && item.conflicts.length > 0 && (
                    <button
                      type="button"
                      disabled={resolvingProjectId === item.projectId}
                      onClick={() => void handleOpenConflictResolver(item)}
                      className="text-[10px] font-semibold text-amber-300 hover:underline cursor-pointer disabled:opacity-50"
                    >
                      {t('git.workspace.resolveConflict')}
                    </button>
                  )}
                  {item.action === 'conflict' && (!item.conflicts || item.conflicts.length === 0) && onCloned && (
                    <button
                      type="button"
                      onClick={() => void onCloned(item.projectId)}
                      className="text-[10px] font-semibold text-[var(--accent)] hover:underline cursor-pointer"
                    >
                      {t('git.workspace.openProject')}
                    </button>
                  )}
                  {item.action === 'error' && item.error && (
                    <span className="text-[10px] text-red-400 max-w-[200px] truncate" title={item.error}>
                      {item.error}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Connect GitHub Workspace Modal */}
      <Modal
        isOpen={connectOpen}
        onClose={() => setConnectOpen(false)}
        title={t('git.workspace.connectModalTitle')}
        width={520}
      >
        <div className="p-4 flex flex-col gap-3.5 text-xs">
          {loadingEnv && !env ? (
            <div className="py-6 text-center text-[var(--text-tertiary)]">
              {t('git.github.checkingEnv')}
            </div>
          ) : (
            <>
              {/* Step 1: Environment check */}
              {env && !envReady && (
                <div className="p-3 border border-amber-500/40 bg-amber-500/10 cut-corners flex flex-col gap-2">
                  {!env.gitInstalled && (
                    <div className="text-amber-300 font-medium">{t('git.github.gitMissing')}</div>
                  )}
                  {(!env.ghInstalled || !env.ghSupported) && (
                    <div className="text-amber-300 font-medium">
                      {t('git.github.ghMissing', { minVersion: env.minGhVersion })}
                    </div>
                  )}
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    {t('git.github.installGuidance', { minVersion: env.minGhVersion })}
                  </p>
                  <div className="flex justify-end">
                    <Button size="sm" variant="secondary" onClick={() => void checkEnvironment()}>
                      {t('git.github.recheck')}
                    </Button>
                  </div>
                </div>
              )}

              {/* Step 1b: Git Identity */}
              {env?.gitInstalled && !env.identityConfigured && (
                <div className="p-3 border border-[var(--border-light)] bg-[var(--bg-input,rgba(0,0,0,0.18))] cut-corners flex flex-col gap-2">
                  <div className="font-semibold text-[var(--text-primary)]">
                    {t('git.github.identityTitle')}
                  </div>
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    {t('git.github.identityMissing')}
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={identityName}
                      onChange={(e) => setIdentityName(e.target.value)}
                      placeholder={t('git.github.identityName')}
                      className="px-2 py-1.5 text-xs bg-[var(--bg-surface)] border border-[var(--border-light)] cut-corners text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent)]"
                    />
                    <input
                      type="email"
                      value={identityEmail}
                      onChange={(e) => setIdentityEmail(e.target.value)}
                      placeholder={t('git.github.identityEmail')}
                      className="px-2 py-1.5 text-xs bg-[var(--bg-surface)] border border-[var(--border-light)] cut-corners text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                  <div className="flex justify-end">
                    <Button
                      size="sm"
                      variant="primary"
                      loading={savingIdentity}
                      disabled={!identityName.trim() || !identityEmail.trim() || savingIdentity}
                      onClick={() => void handleSaveIdentity()}
                    >
                      {t('git.github.saveIdentity')}
                    </Button>
                  </div>
                </div>
              )}

              {/* Step 2: Account & Device-code Auth */}
              {envReady && (
                <div className="p-3 border border-[var(--border-light)] bg-[var(--bg-input,rgba(0,0,0,0.18))] cut-corners flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-[var(--text-primary)]">
                      {t('git.github.accountsTitle')}
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={startingAuth}
                      disabled={startingAuth || authSession?.status === 'pending'}
                      onClick={() => void handleStartAuth()}
                    >
                      {t('git.github.addAccount')}
                    </Button>
                  </div>

                  {accounts.length > 0 ? (
                    <div className="flex items-center gap-2 flex-wrap">
                      {accounts.map((acc) => (
                        <button
                          key={acc.login}
                          type="button"
                          onClick={() => void handleAccountChange(acc.login)}
                          className={`px-2.5 py-1 text-[11px] cut-corners border cursor-pointer transition-colors ${
                            selectedAccount === acc.login
                              ? 'bg-[var(--accent)] text-[var(--accent-fg)] border-transparent font-semibold'
                              : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] border-[var(--border-light)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          @{acc.login}
                          {acc.active ? ` (${t('git.github.activeAccount')})` : ''}
                        </button>
                      ))}
                    </div>
                  ) : (
                    !authSession && (
                      <div className="text-[11px] text-[var(--text-tertiary)]">
                        {t('git.github.noAccount')}
                      </div>
                    )
                  )}

                  {authSession && authSession.status === 'pending' && (
                    <div className="mt-1 p-2.5 border border-[var(--accent)]/40 bg-[var(--accent)]/10 cut-corners flex flex-col gap-2">
                      <div className="text-[11px] text-[var(--text-primary)]">
                        {t('git.github.deviceCodePrompt')}
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <code className="px-3 py-1.5 text-sm font-mono font-bold tracking-widest bg-[var(--bg-surface)] border border-[var(--border-light)] cut-corners text-[var(--text-primary)]">
                          {authSession.deviceCode || '----'}
                        </code>
                        <div className="flex items-center gap-1.5">
                          <Button size="sm" variant="secondary" onClick={() => void handleCopyCode()}>
                            {t('git.github.copyCode')}
                          </Button>
                          <a
                            href={authSession.verificationUrl || 'https://github.com/login/device'}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center h-[30px] px-2.5 text-xs font-medium cut-corners bg-[var(--accent)] text-[var(--accent-fg)] hover:brightness-110"
                          >
                            {t('git.github.openDevicePage')}
                          </a>
                        </div>
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                        <span>{t('git.github.waitingForAuth')}</span>
                        <button
                          type="button"
                          onClick={handleCancelAuth}
                          className="text-red-400 hover:underline cursor-pointer"
                        >
                          {t('git.github.cancelAuth')}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Step 3: Create New Registry Repo vs Connect Existing Repo */}
              {canConfigureWorkspace && (
                <div className="flex flex-col gap-3">
                  <div className="flex items-center gap-1 border-b border-[var(--border-light)] pb-2">
                    <button
                      type="button"
                      onClick={() => setConnectTab('create')}
                      className={`px-3 py-1.5 text-xs font-medium cut-corners cursor-pointer transition-colors ${
                        connectTab === 'create'
                          ? 'bg-[var(--accent)] text-[var(--accent-fg)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      {t('git.workspace.tabCreateRegistry')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConnectTab('existing')}
                      className={`px-3 py-1.5 text-xs font-medium cut-corners cursor-pointer transition-colors ${
                        connectTab === 'existing'
                          ? 'bg-[var(--accent)] text-[var(--accent-fg)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      {t('git.workspace.tabExistingRegistry')}
                    </button>
                  </div>

                  {connectTab === 'create' ? (
                    <div className="flex flex-col gap-2.5">
                      <div className="grid grid-cols-2 gap-2">
                        <label className="flex flex-col gap-1">
                          <span className="text-[11px] text-[var(--text-secondary)]">
                            {t('git.github.owner')}
                          </span>
                          <select
                            value={createOwner}
                            onChange={(e) => setCreateOwner(e.target.value)}
                            className="px-2 py-1.5 text-xs bg-[var(--bg-surface)] border border-[var(--border-light)] cut-corners text-[var(--text-primary)]"
                          >
                            {owners.length === 0 ? (
                              <option value={selectedAccount}>{selectedAccount}</option>
                            ) : (
                              owners.map((o) => (
                                <option key={o.login} value={o.login}>
                                  {o.login} ({o.type})
                                </option>
                              ))
                            )}
                          </select>
                        </label>
                        <label className="flex flex-col gap-1">
                          <span className="text-[11px] text-[var(--text-secondary)]">
                            {t('git.workspace.registryRepoName')}
                          </span>
                          <input
                            type="text"
                            value={createRepoName}
                            onChange={(e) => setCreateRepoName(e.target.value)}
                            className="px-2 py-1.5 text-xs bg-[var(--bg-input,rgba(0,0,0,0.22))] border border-[var(--border-light)] cut-corners text-[var(--text-primary)]"
                          />
                        </label>
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] text-[var(--text-secondary)]">
                          {t('git.github.visibility')}
                        </span>
                        <div className="flex items-center gap-1">
                          <Button
                            size="sm"
                            variant={createVisibility === 'private' ? 'primary' : 'secondary'}
                            onClick={() => setCreateVisibility('private')}
                          >
                            {t('git.github.private')}
                          </Button>
                          <Button
                            size="sm"
                            variant={createVisibility === 'public' ? 'primary' : 'secondary'}
                            onClick={() => setCreateVisibility('public')}
                          >
                            {t('git.github.public')}
                          </Button>
                        </div>
                      </div>

                      <div className="flex justify-end gap-2 pt-1">
                        <Button
                          variant="ghost"
                          size="md"
                          onClick={() => setConnectOpen(false)}
                          disabled={connectSubmitting}
                        >
                          {t('common.cancel')}
                        </Button>
                        <Button
                          variant="primary"
                          size="md"
                          loading={connectSubmitting}
                          disabled={connectSubmitting || !createRepoName.trim()}
                          onClick={() => void handleConnectCreate()}
                        >
                          {t('git.workspace.connectSubmitCreate')}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2.5">
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-[var(--text-secondary)]">
                          {t('git.github.existingRepo')}
                        </span>
                        <input
                          type="text"
                          value={existingRepo}
                          onChange={(e) => setExistingRepo(e.target.value)}
                          placeholder={t('git.github.existingRepoPlaceholder')}
                          className="px-2.5 py-1.5 text-xs bg-[var(--bg-input,rgba(0,0,0,0.22))] border border-[var(--border-light)] cut-corners text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)]"
                        />
                      </label>

                      {repos.length > 0 && (
                        <div className="flex flex-col gap-1.5">
                          <input
                            type="text"
                            value={connectRepoFilter}
                            onChange={(e) => setConnectRepoFilter(e.target.value)}
                            placeholder={t('git.github.searchRepos')}
                            className="px-2 py-1 text-[11px] bg-[var(--bg-surface)] border border-[var(--border-light)] cut-corners text-[var(--text-primary)]"
                          />
                          <div className="max-h-36 overflow-y-auto border border-[var(--border-light)] cut-corners divide-y divide-[var(--border-light)]">
                            {filteredConnectRepos.map((repo) => (
                              <button
                                key={repo.nameWithOwner}
                                type="button"
                                onClick={() => setExistingRepo(repo.nameWithOwner)}
                                className={`w-full text-left px-2.5 py-1.5 flex items-center justify-between text-[11px] cursor-pointer hover:bg-[var(--bg-hover)] ${
                                  existingRepo === repo.nameWithOwner
                                    ? 'bg-[var(--accent)]/15 text-[var(--text-primary)]'
                                    : 'text-[var(--text-secondary)]'
                                }`}
                              >
                                <span className="font-mono truncate">{repo.nameWithOwner}</span>
                                <span className="text-[10px] text-[var(--text-tertiary)] shrink-0 ml-2">
                                  {repo.isPrivate ? t('git.github.private') : t('git.github.public')}
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      <div className="flex justify-end gap-2 pt-1">
                        <Button
                          variant="ghost"
                          size="md"
                          onClick={() => setConnectOpen(false)}
                          disabled={connectSubmitting}
                        >
                          {t('common.cancel')}
                        </Button>
                        <Button
                          variant="primary"
                          size="md"
                          loading={connectSubmitting}
                          disabled={connectSubmitting || !existingRepo.trim()}
                          onClick={() => void handleConnectExisting()}
                        >
                          {t('git.workspace.connectSubmitExisting')}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {connectError && (
            <div className="px-2.5 py-1.5 text-[11px] text-red-400 bg-red-500/10 border border-red-500/30 cut-corners">
              {connectError}
            </div>
          )}
        </div>
      </Modal>

      {/* Clone from GitHub Modal */}
      <Modal
        isOpen={cloneOpen}
        onClose={() => setCloneOpen(false)}
        title={t('git.workspace.cloneModalTitle')}
        width={520}
      >
        <div className="p-4 flex flex-col gap-3 text-xs">
          {accounts.length > 0 && (
            <div className="flex items-center gap-2 flex-wrap">
              {accounts.map((acc) => (
                <button
                  key={acc.login}
                  type="button"
                  onClick={() => void handleAccountChange(acc.login)}
                  className={`px-2.5 py-1 text-[11px] cut-corners border cursor-pointer transition-colors ${
                    selectedAccount === acc.login
                      ? 'bg-[var(--accent)] text-[var(--accent-fg)] border-transparent font-semibold'
                      : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] border-[var(--border-light)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  @{acc.login}
                </button>
              ))}
            </div>
          )}

          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-[var(--text-secondary)]">
              {t('git.workspace.cloneRepoLabel')}
            </span>
            <input
              type="text"
              value={cloneRepo}
              onChange={(e) => setCloneRepo(e.target.value)}
              placeholder={t('git.workspace.cloneRepoPlaceholder')}
              className="px-2.5 py-1.5 text-xs bg-[var(--bg-input,rgba(0,0,0,0.22))] border border-[var(--border-light)] cut-corners text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)]"
            />
          </label>

          {repos.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <input
                type="text"
                value={cloneRepoFilter}
                onChange={(e) => setCloneRepoFilter(e.target.value)}
                placeholder={t('git.github.searchRepos')}
                className="px-2 py-1 text-[11px] bg-[var(--bg-surface)] border border-[var(--border-light)] cut-corners text-[var(--text-primary)]"
              />
              <div className="max-h-36 overflow-y-auto border border-[var(--border-light)] cut-corners divide-y divide-[var(--border-light)]">
                {filteredCloneRepos.map((repo) => (
                  <button
                    key={repo.nameWithOwner}
                    type="button"
                    onClick={() => setCloneRepo(repo.nameWithOwner)}
                    className={`w-full text-left px-2.5 py-1.5 flex items-center justify-between text-[11px] cursor-pointer hover:bg-[var(--bg-hover)] ${
                      cloneRepo === repo.nameWithOwner
                        ? 'bg-[var(--accent)]/15 text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    <span className="font-mono truncate">{repo.nameWithOwner}</span>
                    <span className="text-[10px] text-[var(--text-tertiary)] shrink-0 ml-2">
                      {repo.isPrivate ? t('git.github.private') : t('git.github.public')}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">
                {t('git.workspace.cloneProjectNameLabel')}
              </span>
              <input
                type="text"
                value={cloneProjectName}
                onChange={(e) => setCloneProjectName(e.target.value)}
                placeholder={t('git.workspace.cloneProjectNamePlaceholder')}
                className="px-2 py-1.5 text-xs bg-[var(--bg-input,rgba(0,0,0,0.22))] border border-[var(--border-light)] cut-corners text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)]"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">
                {t('git.workspace.cloneFolderLabel')}
              </span>
              <select
                value={cloneFolderId}
                onChange={(e) => setCloneFolderId(e.target.value)}
                className="px-2 py-1.5 text-xs bg-[var(--bg-surface)] border border-[var(--border-light)] cut-corners text-[var(--text-primary)]"
              >
                <option value="">{t('git.workspace.cloneFolderNone')}</option>
                {folders.map((folder) => (
                  <option key={folder.id} value={folder.id}>
                    {folder.name}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {cloneError && (
            <div className="px-2.5 py-1.5 text-[11px] text-red-400 bg-red-500/10 border border-red-500/30 cut-corners">
              {cloneError}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button
              variant="ghost"
              size="md"
              onClick={() => setCloneOpen(false)}
              disabled={cloneSubmitting}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              size="md"
              loading={cloneSubmitting}
              disabled={cloneSubmitting || !cloneRepo.trim()}
              onClick={() => void handleCloneSubmit()}
            >
              {t('git.workspace.cloneSubmit')}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Merge Conflict Modal for conflicted projects during Workspace Sync */}
      {conflictModalState && (
        <MergeConflictModal
          isOpen
          skipEditorSync
          onClose={() => setConflictModalState(null)}
          projectId={conflictModalState.projectId}
          sourceRef={conflictModalState.sourceRef}
          conflicts={conflictModalState.conflicts}
          onResolved={() => {
            const resolvedId = conflictModalState.projectId;
            setSyncResult((prev) =>
              prev
                ? {
                    ...prev,
                    results: prev.results.map((r) =>
                      r.projectId === resolvedId ? { ...r, action: 'pulled', conflicts: undefined } : r,
                    ),
                  }
                : prev,
            );
            void refreshStatus();
            void onSynced?.();
          }}
        />
      )}
    </section>
  );
}
