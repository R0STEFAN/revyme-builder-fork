// git-client.ts — Typed frontend client for per-project Git, GitHub, and Workspace Sync APIs.

import { trace } from '@/shared/debug-trace';
import { flushNow } from '@/code/mutation/mutation-queue';
import { flushSaveNow, invokeRegisteredSnapshotReinitializer } from './autosave';
import {
  clearPendingRecoverySnapshot,
  invalidateLocalProjectSyncCache,
  markLocalProjectSynced,
} from './local-backend';
import { setLoadedRevision } from './save-revision';
import type { ProjectData } from './types';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface GitEnvironmentStatus {
  gitInstalled: boolean;
  gitVersion: string | null;
  gitPath: string | null;
  ghInstalled: boolean;
  ghVersion: string | null;
  ghPath: string | null;
  ghSupported: boolean;
  minGhVersion: string;
  gitUserName: string | null;
  gitUserEmail: string | null;
  identityConfigured: boolean;
  issues: string[];
}

export interface SetGitIdentityResult {
  name: string;
  email: string;
  scope: 'local' | 'global';
}

export interface GitHubAccountInfo {
  login: string;
  active: boolean;
  host: string;
  scopes?: string[];
}

export type GitHubAuthSessionStatus = 'pending' | 'authenticated' | 'failed' | 'cancelled';

export interface GitHubAuthSession {
  id: string;
  status: GitHubAuthSessionStatus;
  deviceCode: string | null;
  verificationUrl: string | null;
  account: string | null;
  error: string | null;
  createdAt: number;
}

export interface GitHubRepositorySummary {
  name: string;
  nameWithOwner: string;
  owner: string;
  url: string;
  isPrivate: boolean;
  defaultBranch: string | null;
  updatedAt: string | null;
}

export interface GitHubOwnerInfo {
  login: string;
  type: 'user' | 'org';
}

export interface ListGitHubReposParams {
  account?: string;
  query?: string;
  limit?: number;
}

export interface CloneGitHubRepoParams {
  repo: string;
  projectName?: string;
  folderId?: string | null;
  account?: string;
}

export interface CloneGitHubRepoResult {
  projectId: string;
  projectDir: string;
  repoUrl: string;
  branch: string;
  project: unknown;
}

export interface GitWorkingTreeChange {
  path: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
}

export interface ProjectGitStatus {
  initialized: boolean;
  branch: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  clean: boolean;
  changes: GitWorkingTreeChange[];
  parkedBranches: string[];
  repoUrl: string | null;
  githubAccount: string | null;
}

export interface InitProjectGitResult {
  initialized: true;
  branch: string;
  sha: string;
}

export interface ProjectBranchInfo {
  name: string;
  current: boolean;
  upstream: string | null;
  parked: boolean;
  ahead: number;
  behind: number;
}

export interface CreateProjectBranchResult {
  branch: string;
  fromBranch: string;
  parkedPrevious: boolean;
}

export interface CheckoutProjectBranchResult {
  branch: string;
  parkedPrevious: boolean;
  unparkedTarget: boolean;
  hadConflicts?: boolean;
}

export interface DeleteProjectBranchResult {
  deleted: true;
  branch: string;
}

export interface CommitProjectChangesParams {
  message: string;
  paths?: string[];
  all?: boolean;
}

export interface CommitChangesResult {
  sha: string;
  shortSha: string;
  message: string;
  branch: string;
  filesCommitted: string[];
}

export interface FetchProjectRemoteResult {
  fetched: true;
  remote: string;
}

export interface GitCommitEntry {
  sha: string;
  shortSha: string;
  message: string;
  authorName: string;
  authorEmail: string;
  authoredAt: string;
  parents: string[];
}

export interface IncomingCommitsResult {
  branch: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  commits: GitCommitEntry[];
}

export interface PushBranchOptions {
  branch?: string;
  forceWithLease?: boolean;
}

export interface PushBranchResult {
  pushed: true;
  branch: string;
  remote: string;
}

export interface PullBranchOptions {
  noFastForward?: boolean;
}

export interface ConflictFileEntry {
  path: string;
  base: string | null;
  ours: string | null;
  theirs: string | null;
  status: 'both-modified' | 'deleted-by-us' | 'deleted-by-them' | 'both-added';
}

export interface ConflictResolution {
  path: string;
  strategy: 'ours' | 'theirs' | 'manual';
  content?: string;
}

export interface PullBranchResult {
  updated: boolean;
  merged: boolean;
  conflicts?: ConflictFileEntry[];
  commitSha?: string;
  unparkHadConflicts?: boolean;
}

export interface MergeBranchResult {
  merged: boolean;
  fastForward?: boolean;
  commitSha?: string;
  conflicts?: ConflictFileEntry[];
  unparkHadConflicts?: boolean;
}

export interface ResolveConflictsResult {
  merged: true;
  commitSha: string;
}

export interface PublishGitHubRepoParams {
  name: string;
  owner?: string;
  visibility?: 'private' | 'public';
  description?: string;
  account?: string;
}

export interface PublishGitHubRepoResult {
  projectId: string;
  owner: string;
  name: string;
  repoUrl: string;
  branch: string;
  pushed: true;
}

export interface ConnectGitHubRepoParams {
  repo: string;
  account?: string;
  fetchAfterConnect?: boolean;
}

export interface ConnectGitHubRepoResult {
  projectId: string;
  owner: string | null;
  name: string | null;
  repoUrl: string;
  remoteUrl: string;
  branch: string;
  fetched: boolean;
}

export interface GitHistoryOptions {
  limit?: number;
  branch?: string;
  filePath?: string;
}

export interface GitCommitDiffFile {
  status: string;
  path: string;
  oldPath?: string;
}

export interface GitCommitDiff {
  sha: string;
  shortSha: string;
  message: string;
  authorName: string;
  authorEmail: string;
  authoredAt: string;
  files: GitCommitDiffFile[];
  diff: string;
}

export interface RestoreFileResult {
  sha: string;
  restoredFromSha: string;
  shortSha: string;
  path: string;
  committed: boolean;
  commitSha: string | null;
}

export interface RestoreProjectResult {
  sha: string;
  restoredFromSha: string;
  shortSha: string;
  committed: boolean;
  commitSha: string | null;
  branch: string;
}

export interface WorkspaceSyncStatus {
  initialized: boolean;
  connected: boolean;
  repoUrl: string | null;
  githubAccount: string | null;
  branch: string;
  ahead: number;
  behind: number;
  projectsCount: number;
  foldersCount: number;
  dirty: boolean;
}

export interface ConnectWorkspaceSyncParams {
  repo?: string;
  createName?: string;
  owner?: string;
  visibility?: 'private' | 'public';
  account?: string;
  remoteUrlOverride?: string;
}

export interface ConnectWorkspaceSyncResult extends WorkspaceSyncStatus {
  pulled: boolean;
  pushed: boolean;
  conflicts?: ConflictFileEntry[];
}

export interface RunWorkspaceSyncParams {
  account?: string;
  pushLocal?: boolean;
}

export interface SyncWorkspaceRegistryResult {
  synced: boolean;
  branch: string;
  projectsCount: number;
  foldersCount: number;
  ahead: number;
  behind: number;
  pulled: boolean;
  pushed: boolean;
  clonedRemoteProjects?: string[];
  conflicts?: ConflictFileEntry[];
}

export interface ProjectSyncOutcome {
  projectId: string;
  name: string;
  action: 'cloned' | 'pulled' | 'pushed' | 'up-to-date' | 'conflict' | 'skipped' | 'error';
  conflicts?: ConflictFileEntry[];
  error?: string;
}

export interface SyncAllProjectsResult {
  registry: SyncWorkspaceRegistryResult;
  results: ProjectSyncOutcome[];
}

// ─── Error & Request Helpers ─────────────────────────────────────────────────

export const PROJECT_GIT_STATUS_CHANGED_EVENT = 'project-git-status-changed';

export class GitApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly conflicts?: ConflictFileEntry[];
  readonly details?: unknown;

  constructor(
    message: string,
    opts: {
      code?: string;
      status?: number;
      conflicts?: ConflictFileEntry[];
      details?: unknown;
    } = {},
  ) {
    super(message);
    this.name = 'GitApiError';
    this.code = opts.code || 'GIT_API_ERROR';
    this.status = opts.status ?? 500;
    if (opts.conflicts !== undefined) this.conflicts = opts.conflicts;
    if (opts.details !== undefined) this.details = opts.details;
  }
}

export function notifyProjectGitStatusChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(PROJECT_GIT_STATUS_CHANGED_EVENT));
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new GitApiError(message || 'Network request failed', {
      code: 'NETWORK_ERROR',
      status: 0,
      details: err,
    });
  }

  let json: Record<string, unknown> | null;
  try {
    json = (await res.json()) as Record<string, unknown> | null;
  } catch {
    json = null;
  }

  if (!res.ok || json?.ok === false) {
    const message =
      (typeof json?.error === 'string' && json.error) ||
      (typeof json?.message === 'string' && json.message) ||
      `Git request failed (${res.status})`;
    const code = typeof json?.code === 'string' ? json.code : `HTTP_${res.status}`;
    const conflicts = Array.isArray(json?.conflicts) ? (json.conflicts as ConflictFileEntry[]) : undefined;
    throw new GitApiError(message, {
      code,
      status: res.status,
      conflicts,
      details: json?.details ?? json,
    });
  }

  return json as T;
}

function postJson<T>(url: string, body?: unknown): Promise<T> {
  return requestJson<T>(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
}

function projectGitUrl(projectId: string, subPath: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/git/${subPath}`;
}

function stripOk<T extends { ok?: boolean }>(payload: T): Omit<T, 'ok'> {
  const { ok: _ok, ...rest } = payload;
  return rest;
}

// ─── Environment & Identity ──────────────────────────────────────────────────

export async function getGitEnvironment(): Promise<GitEnvironmentStatus> {
  const res = await requestJson<GitEnvironmentStatus & { ok?: boolean }>('/api/git/environment');
  return stripOk(res);
}

export async function setGitIdentity(
  name: string,
  email: string,
  projectId?: string,
): Promise<SetGitIdentityResult> {
  const res = await postJson<SetGitIdentityResult & { ok?: boolean }>('/api/git/identity', {
    name,
    email,
    ...(projectId ? { projectId } : {}),
  });
  return stripOk(res);
}

// ─── GitHub Accounts, Auth & Repos ───────────────────────────────────────────

export async function listGitHubAccounts(): Promise<GitHubAccountInfo[]> {
  const res = await requestJson<{ ok?: boolean; accounts: GitHubAccountInfo[] }>('/api/github/accounts');
  return res.accounts ?? [];
}

export async function startGitHubAuth(scopes?: string[]): Promise<GitHubAuthSession> {
  const res = await postJson<{ ok?: boolean; session: GitHubAuthSession }>(
    '/api/github/auth/start',
    scopes ? { scopes } : {},
  );
  return res.session;
}

export async function getGitHubAuthStatus(sessionId: string): Promise<GitHubAuthSession> {
  const res = await requestJson<{ ok?: boolean; session: GitHubAuthSession }>(
    `/api/github/auth/status/${encodeURIComponent(sessionId)}`,
  );
  return res.session;
}

export async function cancelGitHubAuth(sessionId: string): Promise<GitHubAuthSession> {
  const res = await postJson<{ ok?: boolean; session: GitHubAuthSession }>(
    `/api/github/auth/cancel/${encodeURIComponent(sessionId)}`,
    {},
  );
  return res.session;
}

export async function listGitHubRepos(params?: ListGitHubReposParams): Promise<GitHubRepositorySummary[]> {
  const search = new URLSearchParams();
  if (params?.account) search.set('account', params.account);
  if (params?.query) search.set('query', params.query);
  if (typeof params?.limit === 'number') search.set('limit', String(params.limit));
  const qs = search.toString();
  const res = await requestJson<{ ok?: boolean; repos: GitHubRepositorySummary[] }>(
    `/api/github/repos${qs ? `?${qs}` : ''}`,
  );
  return res.repos ?? [];
}

export async function listGitHubOwners(account?: string): Promise<GitHubOwnerInfo[]> {
  const qs = account ? `?account=${encodeURIComponent(account)}` : '';
  const res = await requestJson<{ ok?: boolean; owners: GitHubOwnerInfo[] }>(`/api/github/owners${qs}`);
  return res.owners ?? [];
}

export async function cloneGitHubRepo(params: CloneGitHubRepoParams): Promise<CloneGitHubRepoResult> {
  const res = await postJson<CloneGitHubRepoResult & { ok?: boolean }>('/api/projects/clone-github', params);
  return stripOk(res);
}

// ─── Per-Project Git Operations ──────────────────────────────────────────────

export async function getProjectGitStatus(projectId: string): Promise<ProjectGitStatus> {
  const res = await requestJson<ProjectGitStatus & { ok?: boolean }>(projectGitUrl(projectId, 'status'));
  return stripOk(res);
}

export async function initProjectGit(projectId: string): Promise<InitProjectGitResult> {
  const res = await postJson<InitProjectGitResult & { ok?: boolean }>(projectGitUrl(projectId, 'init'));
  trace.action('git-client:init', { projectId, branch: res.branch });
  return stripOk(res);
}

export async function listProjectGitBranches(projectId: string): Promise<ProjectBranchInfo[]> {
  const res = await requestJson<{ ok?: boolean; branches: ProjectBranchInfo[] }>(
    projectGitUrl(projectId, 'branches'),
  );
  return res.branches ?? [];
}

export async function createProjectGitBranch(
  projectId: string,
  name: string,
  fromBranch?: string,
): Promise<CreateProjectBranchResult> {
  const res = await postJson<CreateProjectBranchResult & { ok?: boolean }>(
    projectGitUrl(projectId, 'branches'),
    { name, ...(fromBranch ? { fromBranch } : {}) },
  );
  trace.action('git-client:create-branch', { projectId, name, fromBranch });
  return stripOk(res);
}

export async function checkoutProjectGitBranch(
  projectId: string,
  branch: string,
): Promise<CheckoutProjectBranchResult> {
  const res = await postJson<CheckoutProjectBranchResult & { ok?: boolean }>(
    projectGitUrl(projectId, 'checkout'),
    { branch },
  );
  trace.action('git-client:checkout', { projectId, branch });
  return stripOk(res);
}

export async function deleteProjectGitBranch(
  projectId: string,
  branch: string,
  force = false,
): Promise<DeleteProjectBranchResult> {
  const qs = force ? '?force=true' : '';
  const res = await requestJson<DeleteProjectBranchResult & { ok?: boolean }>(
    `${projectGitUrl(projectId, `branches/${encodeURIComponent(branch)}`)}${qs}`,
    { method: 'DELETE' },
  );
  trace.action('git-client:delete-branch', { projectId, branch, force });
  return stripOk(res);
}

export async function commitProjectGitChanges(
  projectId: string,
  params: CommitProjectChangesParams,
): Promise<CommitChangesResult> {
  const res = await postJson<CommitChangesResult & { ok?: boolean }>(
    projectGitUrl(projectId, 'commit'),
    params,
  );
  trace.action('git-client:commit', { projectId, shortSha: res.shortSha });
  return stripOk(res);
}

export async function fetchProjectGitRemote(projectId: string): Promise<FetchProjectRemoteResult> {
  const res = await postJson<FetchProjectRemoteResult & { ok?: boolean }>(
    projectGitUrl(projectId, 'fetch'),
  );
  return stripOk(res);
}

export async function getIncomingProjectCommits(projectId: string): Promise<IncomingCommitsResult> {
  const res = await requestJson<IncomingCommitsResult & { ok?: boolean }>(
    projectGitUrl(projectId, 'incoming'),
  );
  return stripOk(res);
}

export async function pushProjectGitBranch(
  projectId: string,
  opts?: PushBranchOptions,
): Promise<PushBranchResult> {
  const res = await postJson<PushBranchResult & { ok?: boolean }>(
    projectGitUrl(projectId, 'push'),
    opts ?? {},
  );
  trace.action('git-client:push', { projectId, branch: res.branch });
  return stripOk(res);
}

export async function pullProjectGitBranch(
  projectId: string,
  opts?: PullBranchOptions,
): Promise<PullBranchResult> {
  const res = await postJson<PullBranchResult & { ok?: boolean }>(
    projectGitUrl(projectId, 'pull'),
    opts ?? {},
  );
  trace.action('git-client:pull', { projectId, updated: res.updated, merged: res.merged });
  return stripOk(res);
}

export async function mergeProjectGitBranch(
  projectId: string,
  sourceBranch: string,
): Promise<MergeBranchResult> {
  const res = await postJson<MergeBranchResult & { ok?: boolean }>(
    projectGitUrl(projectId, 'merge'),
    { sourceBranch },
  );
  trace.action('git-client:merge', { projectId, sourceBranch, merged: res.merged });
  return stripOk(res);
}

export async function resolveProjectGitConflicts(
  projectId: string,
  sourceRef: string,
  resolutions: ConflictResolution[],
  commitMessage?: string,
): Promise<ResolveConflictsResult> {
  const res = await postJson<ResolveConflictsResult & { ok?: boolean }>(
    projectGitUrl(projectId, 'resolve-conflicts'),
    {
      sourceRef,
      resolutions,
      ...(commitMessage ? { commitMessage } : {}),
    },
  );
  trace.action('git-client:resolve-conflicts', { projectId, sourceRef, commitSha: res.commitSha });
  return stripOk(res);
}

export async function publishProjectGitHubRepo(
  projectId: string,
  params: PublishGitHubRepoParams,
): Promise<PublishGitHubRepoResult> {
  const res = await postJson<PublishGitHubRepoResult & { ok?: boolean }>(
    projectGitUrl(projectId, 'publish-github'),
    params,
  );
  trace.action('git-client:publish-github', { projectId, repoUrl: res.repoUrl });
  return stripOk(res);
}

export async function connectProjectGitHubRepo(
  projectId: string,
  params: ConnectGitHubRepoParams,
): Promise<ConnectGitHubRepoResult> {
  const res = await postJson<ConnectGitHubRepoResult & { ok?: boolean }>(
    projectGitUrl(projectId, 'connect-github'),
    params,
  );
  trace.action('git-client:connect-github', { projectId, repoUrl: res.repoUrl });
  return stripOk(res);
}

// ─── Git History & Restore ───────────────────────────────────────────────────

export async function getProjectGitHistory(
  projectId: string,
  opts?: GitHistoryOptions,
): Promise<GitCommitEntry[]> {
  const search = new URLSearchParams();
  if (typeof opts?.limit === 'number') search.set('limit', String(opts.limit));
  if (opts?.branch) search.set('branch', opts.branch);
  if (opts?.filePath) search.set('filePath', opts.filePath);
  const qs = search.toString();
  const res = await requestJson<{ ok?: boolean; commits: GitCommitEntry[] }>(
    `${projectGitUrl(projectId, 'history')}${qs ? `?${qs}` : ''}`,
  );
  return res.commits ?? [];
}

export async function getProjectGitCommitDiff(projectId: string, sha: string): Promise<GitCommitDiff> {
  const res = await requestJson<GitCommitDiff & { ok?: boolean }>(
    projectGitUrl(projectId, `commits/${encodeURIComponent(sha)}`),
  );
  return stripOk(res);
}

export async function restoreProjectGitFile(
  projectId: string,
  sha: string,
  filePath: string,
): Promise<RestoreFileResult> {
  const res = await postJson<RestoreFileResult & { ok?: boolean }>(
    projectGitUrl(projectId, 'restore-file'),
    { sha, filePath },
  );
  trace.action('git-client:restore-file', { projectId, sha, filePath });
  return stripOk(res);
}

export async function restoreProjectGitCommit(projectId: string, sha: string): Promise<RestoreProjectResult> {
  const res = await postJson<RestoreProjectResult & { ok?: boolean }>(
    projectGitUrl(projectId, 'restore-commit'),
    { sha },
  );
  trace.action('git-client:restore-commit', { projectId, sha });
  return stripOk(res);
}

// ─── Workspace Sync ──────────────────────────────────────────────────────────

export async function getWorkspaceSyncStatus(): Promise<WorkspaceSyncStatus> {
  const res = await requestJson<WorkspaceSyncStatus & { ok?: boolean }>('/api/workspace/sync/status');
  return stripOk(res);
}

export async function connectWorkspaceSync(
  params: ConnectWorkspaceSyncParams,
): Promise<ConnectWorkspaceSyncResult> {
  const res = await postJson<ConnectWorkspaceSyncResult & { ok?: boolean }>(
    '/api/workspace/sync/connect',
    params,
  );
  return stripOk(res);
}

export async function runWorkspaceSync(params?: RunWorkspaceSyncParams): Promise<SyncAllProjectsResult> {
  const res = await postJson<SyncAllProjectsResult & { ok?: boolean }>(
    '/api/workspace/sync/run',
    params ?? {},
  );
  return stripOk(res);
}

// ─── Editor Synchronization Helpers ──────────────────────────────────────────

/** Flush queued AST mutations and pending autosave to disk before a Git operation. */
export async function flushBeforeGitChange(): Promise<void> {
  trace.action('git-client:flush-before-change');
  flushNow();
  await flushSaveNow();
}

/**
 * Reload the live project snapshot from disk after a Git branch switch, pull, merge,
 * conflict resolution, or commit restore, keeping sync caches and autosave revision aligned.
 */
export async function reloadLocalProjectAfterGitChange(
  projectId: string,
): Promise<{ data: ProjectData; revision: number | null }> {
  trace.action('git-client:reload-after-change', { projectId });
  invalidateLocalProjectSyncCache(projectId);
  clearPendingRecoverySnapshot(projectId);

  const json = await requestJson<{ id?: string; revision?: number | null; data?: ProjectData }>(
    `/api/projects/${encodeURIComponent(projectId)}`,
  );
  if (
    !json?.data?.files ||
    typeof json.data.files !== 'object' ||
    Array.isArray(json.data.files) ||
    Object.keys(json.data.files).length === 0
  ) {
    throw new GitApiError('Reloaded project snapshot is empty', {
      code: 'INVALID_PROJECT_SNAPSHOT',
      status: 500,
    });
  }

  const revision = typeof json.revision === 'number' ? json.revision : null;
  setLoadedRevision(revision);
  markLocalProjectSynced(projectId, json.data, revision);
  invokeRegisteredSnapshotReinitializer(projectId, json.data, revision, {
    clearPendingAutosave: true,
  });
  notifyProjectGitStatusChanged();

  return { data: json.data, revision };
}
