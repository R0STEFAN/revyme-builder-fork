// GitHubConnectModal.tsx — Environment check, Git identity setup, GitHub device-code auth,
// and Create-or-Connect repository flow.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { t } from '@revyme/editor-i18n';
import Modal from '@/design-system/Modal';
import Button from '@/design-system/Button';
import {
  cancelGitHubAuth,
  connectProjectGitHubRepo,
  getGitEnvironment,
  getGitHubAuthStatus,
  listGitHubAccounts,
  listGitHubOwners,
  listGitHubRepos,
  notifyProjectGitStatusChanged,
  publishProjectGitHubRepo,
  setGitIdentity,
  startGitHubAuth,
  type GitEnvironmentStatus,
  type GitHubAccountInfo,
  type GitHubAuthSession,
  type GitHubOwnerInfo,
  type GitHubRepositorySummary,
} from '@/backend/git-client';
import { trace } from '@/shared/debug-trace';

export interface GitHubConnectModalProps {
  isOpen: boolean;
  onClose: () => void;
  projectId: string;
  defaultRepoName?: string;
  onConnected?: (repoUrl: string) => void;
}

const POLL_INTERVAL_MS = 1500;

export default function GitHubConnectModal({
  isOpen,
  onClose,
  projectId,
  defaultRepoName,
  onConnected,
}: GitHubConnectModalProps) {
  const [env, setEnv] = useState<GitEnvironmentStatus | null>(null);
  const [loadingEnv, setLoadingEnv] = useState(false);

  const [identityName, setIdentityName] = useState('');
  const [identityEmail, setIdentityEmail] = useState('');
  const [savingIdentity, setSavingIdentity] = useState(false);

  const [accounts, setAccounts] = useState<GitHubAccountInfo[]>([]);
  const [selectedAccount, setSelectedAccount] = useState<string>('');
  const [authSession, setAuthSession] = useState<GitHubAuthSession | null>(null);
  const [startingAuth, setStartingAuth] = useState(false);

  const [tab, setTab] = useState<'create' | 'connect'>('create');
  const [owners, setOwners] = useState<GitHubOwnerInfo[]>([]);
  const [owner, setOwner] = useState('');
  const [repoName, setRepoName] = useState(defaultRepoName || projectId);
  const [visibility, setVisibility] = useState<'private' | 'public'>('private');
  const [description, setDescription] = useState('');

  const [repos, setRepos] = useState<GitHubRepositorySummary[]>([]);
  const [repoFilter, setRepoFilter] = useState('');
  const [existingRepo, setExistingRepo] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pendingSessionIdRef = useRef<string | null>(null);
  const authAttemptIdRef = useRef(0);
  const mountedRef = useRef(true);
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;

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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopPolling(true);
    };
  }, [stopPolling]);

  const loadGitHubData = useCallback(async (accountOverride?: string) => {
    try {
      const accList = await listGitHubAccounts();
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
        setOwners(ownerList);
        setOwner((prev) => prev || ownerList[0]?.login || activeAcc || '');
        setRepos(repoList);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      trace.error('git:github-load-accounts-error', { error: msg });
    }
  }, []);

  const checkEnvironment = useCallback(async () => {
    setLoadingEnv(true);
    setError(null);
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
      setError(err instanceof Error ? err.message : 'Failed to inspect Git environment');
    } finally {
      if (mountedRef.current) setLoadingEnv(false);
    }
  }, [loadGitHubData]);

  useEffect(() => {
    if (!isOpen) {
      stopPolling(true);
      setAuthSession(null);
      return;
    }
    setRepoName(defaultRepoName || projectId);
    setError(null);
    void checkEnvironment();
  }, [isOpen, projectId, defaultRepoName, checkEnvironment, stopPolling]);

  const handleSaveIdentity = async () => {
    if (!identityName.trim() || !identityEmail.trim() || savingIdentity) return;
    setSavingIdentity(true);
    setError(null);
    try {
      await setGitIdentity(identityName.trim(), identityEmail.trim());
      toast.success(t('git.github.identitySaved'));
      await checkEnvironment();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save Git identity');
    } finally {
      setSavingIdentity(false);
    }
  };

  const handleStartAuth = async () => {
    if (startingAuth) return;
    stopPolling(true);
    const attemptId = authAttemptIdRef.current;
    setStartingAuth(true);
    setError(null);
    trace.action('git:github-auth-start');
    try {
      const session = await startGitHubAuth();
      if (!mountedRef.current || !isOpenRef.current || attemptId !== authAttemptIdRef.current) {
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
                !isOpenRef.current ||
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
                  setError(latest.error || t('git.github.authFailed'));
                }
              }
            } catch (pollErr: unknown) {
              if (
                !mountedRef.current ||
                !isOpenRef.current ||
                pendingSessionIdRef.current !== session.id
              ) {
                return;
              }
              const msg = pollErr instanceof Error ? pollErr.message : String(pollErr);
              trace.error('git:github-auth-poll-error', { error: msg });
            }
          })();
        }, POLL_INTERVAL_MS);
      } else if (session.status === 'authenticated') {
        await loadGitHubData(session.account ?? undefined);
      }
    } catch (err: unknown) {
      if (!mountedRef.current || !isOpenRef.current || attemptId !== authAttemptIdRef.current) {
        return;
      }
      setError(err instanceof Error ? err.message : t('git.github.authFailed'));
    } finally {
      if (mountedRef.current && isOpenRef.current) setStartingAuth(false);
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
      setOwners(ownerList);
      setOwner(ownerList[0]?.login || nextAccount || '');
      setRepos(repoList);
    } catch {
      // ignore
    }
  };

  const filteredRepos = useMemo(() => {
    const q = repoFilter.trim().toLowerCase();
    if (!q) return repos;
    return repos.filter(
      (r) =>
        r.nameWithOwner.toLowerCase().includes(q) || r.name.toLowerCase().includes(q),
    );
  }, [repos, repoFilter]);

  const handlePublishNew = async () => {
    if (!repoName.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    trace.action('git:github-publish-new', { projectId, repoName, owner, visibility });
    try {
      const res = await publishProjectGitHubRepo(projectId, {
        name: repoName.trim(),
        owner: owner || undefined,
        visibility,
        description: description.trim() || undefined,
        account: selectedAccount || undefined,
      });
      notifyProjectGitStatusChanged();
      toast.success(t('git.github.publishedToast', { repoUrl: res.repoUrl }));
      onConnected?.(res.repoUrl);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to publish repository');
    } finally {
      setSubmitting(false);
    }
  };

  const handleConnectExisting = async () => {
    if (!existingRepo.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    trace.action('git:github-connect-existing', { projectId, repo: existingRepo });
    try {
      const res = await connectProjectGitHubRepo(projectId, {
        repo: existingRepo.trim(),
        account: selectedAccount || undefined,
        fetchAfterConnect: true,
      });
      notifyProjectGitStatusChanged();
      toast.success(t('git.github.connectedToast', { repoUrl: res.repoUrl }));
      onConnected?.(res.repoUrl);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to connect repository');
    } finally {
      setSubmitting(false);
    }
  };

  const envReady = Boolean(env?.gitInstalled && env?.ghInstalled && env?.ghSupported);
  const canConnectRepo = envReady && Boolean(env?.identityConfigured) && accounts.length > 0;

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={t('git.github.title')} width={520}>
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

            {/* Step 3: Repository Create or Connect */}
            {canConnectRepo && (
              <div className="flex flex-col gap-3">
                <div className="flex items-center gap-1 border-b border-[var(--border-light)] pb-2">
                  <button
                    type="button"
                    onClick={() => setTab('create')}
                    className={`px-3 py-1.5 text-xs font-medium cut-corners cursor-pointer transition-colors ${
                      tab === 'create'
                        ? 'bg-[var(--accent)] text-[var(--accent-fg)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    {t('git.github.tabCreate')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab('connect')}
                    className={`px-3 py-1.5 text-xs font-medium cut-corners cursor-pointer transition-colors ${
                      tab === 'connect'
                        ? 'bg-[var(--accent)] text-[var(--accent-fg)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    {t('git.github.tabConnect')}
                  </button>
                </div>

                {tab === 'create' ? (
                  <div className="flex flex-col gap-2.5">
                    <div className="grid grid-cols-2 gap-2">
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-[var(--text-secondary)]">
                          {t('git.github.owner')}
                        </span>
                        <select
                          value={owner}
                          onChange={(e) => setOwner(e.target.value)}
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
                          {t('git.github.repoName')}
                        </span>
                        <input
                          type="text"
                          value={repoName}
                          onChange={(e) => setRepoName(e.target.value)}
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
                          variant={visibility === 'private' ? 'primary' : 'secondary'}
                          onClick={() => setVisibility('private')}
                        >
                          {t('git.github.private')}
                        </Button>
                        <Button
                          size="sm"
                          variant={visibility === 'public' ? 'primary' : 'secondary'}
                          onClick={() => setVisibility('public')}
                        >
                          {t('git.github.public')}
                        </Button>
                      </div>
                    </div>

                    <input
                      type="text"
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder={t('git.github.description')}
                      className="px-2.5 py-1.5 text-xs bg-[var(--bg-input,rgba(0,0,0,0.22))] border border-[var(--border-light)] cut-corners text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)]"
                    />

                    <div className="flex justify-end gap-2 pt-1">
                      <Button variant="ghost" size="md" onClick={onClose} disabled={submitting}>
                        {t('common.cancel')}
                      </Button>
                      <Button
                        variant="primary"
                        size="md"
                        loading={submitting}
                        disabled={submitting || !repoName.trim()}
                        onClick={() => void handlePublishNew()}
                      >
                        {t('git.github.publishButton')}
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
                          value={repoFilter}
                          onChange={(e) => setRepoFilter(e.target.value)}
                          placeholder={t('git.github.searchRepos')}
                          className="px-2 py-1 text-[11px] bg-[var(--bg-surface)] border border-[var(--border-light)] cut-corners text-[var(--text-primary)]"
                        />
                        <div className="max-h-36 overflow-y-auto border border-[var(--border-light)] cut-corners divide-y divide-[var(--border-light)]">
                          {filteredRepos.map((repo) => (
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
                      <Button variant="ghost" size="md" onClick={onClose} disabled={submitting}>
                        {t('common.cancel')}
                      </Button>
                      <Button
                        variant="primary"
                        size="md"
                        loading={submitting}
                        disabled={submitting || !existingRepo.trim()}
                        onClick={() => void handleConnectExisting()}
                      >
                        {t('git.github.connectButton')}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {error && (
          <div className="px-2.5 py-1.5 text-[11px] text-red-400 bg-red-500/10 border border-red-500/30 cut-corners">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}
