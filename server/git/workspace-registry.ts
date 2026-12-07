import fs from 'node:fs';
import path from 'node:path';
import {
  getProjectDir,
  isFolderProject,
  listWorkspaceFolders,
  sanitizeId,
} from '../folder-storage';
import { writeFileAtomicSync, writeJsonAtomicSync } from '../fs-atomic';
import { getDataDirs } from '../storage';
import {
  tryMergeOrCollectConflicts,
  type ConflictFileEntry,
} from './git-conflicts';
import { getCommitIdentityConfig } from './git-parking';
import {
  pullProjectBranch,
  pushProjectBranch,
} from './git-operations';
import { GitCommandError, runGh, runGit, withProjectGitLock } from './git-tools';
import { buildGitHubChildEnv } from './github-auth';
import {
  cloneGitHubRepoAsProject,
  listGitHubOwners,
  parseGitHubRepoSlug,
} from './github-repos';

const WORKSPACE_LOCK_ID = '__revyme_workspace__';
const WORKSPACE_DIR_NAME = '.revyme-workspace';
const LOCAL_REGISTRY_META_FILE = '.revyme-registry.local.json';
const DEFAULT_ALLOWED_PROTOCOLS = 'https:ssh';

const DEFAULT_WORKSPACE_GITIGNORE = [
  '.revyme-registry.local.json',
  '*.tmp.*',
  '**/*.tmp.*',
  '.lock-*',
  '**/.lock-*',
  '.DS_Store',
  'Thumbs.db',
  '',
].join('\n');

const DEFAULT_WORKSPACE_GITATTRIBUTES = '* text=auto eol=lf\n';

export interface WorkspaceProjectEntry {
  id: string;
  name: string;
  folderId: string | null;
  repoUrl?: string;
  defaultBranch?: string;
  githubAccount?: string;
}

interface LocalRegistryMeta {
  repoUrl?: string;
  githubAccount?: string;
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

export interface ConnectWorkspaceRegistryParams {
  repo?: string;
  createName?: string;
  owner?: string;
  visibility?: 'private' | 'public';
  account?: string;
  dataRoot?: string;
  remoteUrlOverride?: string;
  ghRunner?: typeof runGh;
  ghPath?: string | null;
  token?: string | null;
  gitRunner?: typeof runGit;
}

export interface ConnectWorkspaceRegistryResult extends WorkspaceSyncStatus {
  pulled: boolean;
  pushed: boolean;
  conflicts?: ConflictFileEntry[];
}

export interface SyncWorkspaceRegistryOptions {
  account?: string;
  dataRoot?: string;
  allowedProtocols?: string;
  ghRunner?: typeof runGh;
  ghPath?: string | null;
  token?: string | null;
  gitRunner?: typeof runGit;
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

export interface SyncAllProjectsOptions extends SyncWorkspaceRegistryOptions {
  pushLocal?: boolean;
  projectRemoteOverrides?: Record<string, string>;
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

function getWorkspaceRoot(dataRoot?: string): string {
  const { projectsDir } = getDataDirs(dataRoot);
  return path.join(projectsDir, WORKSPACE_DIR_NAME);
}

function readJsonSafe<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function isEntityJsonFile(name: string): boolean {
  return name.endsWith('.json') && !name.includes('.tmp.') && !name.startsWith('.lock-');
}

function ensureWorkspaceScaffold(workspaceDir: string): void {
  fs.mkdirSync(path.join(workspaceDir, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'folders'), { recursive: true });

  const gitignorePath = path.join(workspaceDir, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    writeFileAtomicSync(gitignorePath, DEFAULT_WORKSPACE_GITIGNORE, 'utf8');
  } else {
    const existing = fs.readFileSync(gitignorePath, 'utf8');
    if (!existing.includes(LOCAL_REGISTRY_META_FILE)) {
      const suffix = existing.endsWith('\n') ? '' : '\n';
      writeFileAtomicSync(gitignorePath, `${existing}${suffix}${LOCAL_REGISTRY_META_FILE}\n`, 'utf8');
    }
  }

  const gitattributesPath = path.join(workspaceDir, '.gitattributes');
  if (!fs.existsSync(gitattributesPath)) {
    writeFileAtomicSync(gitattributesPath, DEFAULT_WORKSPACE_GITATTRIBUTES, 'utf8');
  }
}

function readLocalRegistryMeta(workspaceDir: string): LocalRegistryMeta {
  return readJsonSafe<LocalRegistryMeta>(path.join(workspaceDir, LOCAL_REGISTRY_META_FILE)) ?? {};
}

function writeLocalRegistryMeta(workspaceDir: string, updates: LocalRegistryMeta): void {
  const metaPath = path.join(workspaceDir, LOCAL_REGISTRY_META_FILE);
  const existing = readLocalRegistryMeta(workspaceDir);
  const next: LocalRegistryMeta = { ...existing };
  if (updates.repoUrl !== undefined) {
    next.repoUrl = updates.repoUrl;
  }
  if (updates.githubAccount !== undefined) {
    next.githubAccount = updates.githubAccount;
  }
  writeJsonAtomicSync(metaPath, next);
}

function readWorkspaceProjectEntries(workspaceDir: string): WorkspaceProjectEntry[] {
  const projectsDir = path.join(workspaceDir, 'projects');
  if (!fs.existsSync(projectsDir)) return [];

  const entries: WorkspaceProjectEntry[] = [];
  for (const file of fs.readdirSync(projectsDir).sort()) {
    if (!isEntityJsonFile(file)) continue;
    const parsed = readJsonSafe<Record<string, unknown>>(path.join(projectsDir, file));
    if (!parsed || typeof parsed.id !== 'string' || !parsed.id.trim()) continue;
    entries.push({
      id: parsed.id.trim(),
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : parsed.id.trim(),
      folderId: typeof parsed.folderId === 'string' && parsed.folderId.trim() ? parsed.folderId.trim() : null,
      ...(typeof parsed.repoUrl === 'string' && parsed.repoUrl.trim() ? { repoUrl: parsed.repoUrl.trim() } : {}),
      ...(typeof parsed.defaultBranch === 'string' && parsed.defaultBranch.trim()
        ? { defaultBranch: parsed.defaultBranch.trim() }
        : {}),
      ...(typeof parsed.githubAccount === 'string' && parsed.githubAccount.trim()
        ? { githubAccount: parsed.githubAccount.trim() }
        : {}),
    });
  }
  return entries;
}

function backfillLocalProjectEntries(workspaceDir: string, dataRoot?: string): void {
  const { projectsDir } = getDataDirs(dataRoot);
  if (!fs.existsSync(projectsDir)) return;

  for (const dirEntry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
    if (!dirEntry.isDirectory() || dirEntry.name.startsWith('.')) continue;
    if (!isFolderProject(dirEntry.name, dataRoot)) continue;

    const safeId = sanitizeId(dirEntry.name);
    if (!safeId) continue;

    const projectJsonPath = path.join(projectsDir, dirEntry.name, '.revyme', 'project.json');
    const meta = readJsonSafe<Record<string, unknown>>(projectJsonPath);
    if (!meta) continue;

    const wsEntryPath = path.join(workspaceDir, 'projects', `${safeId}.json`);
    const existingWs = readJsonSafe<Record<string, unknown>>(wsEntryPath);
    if (existingWs) {
      let changed = false;
      const updated = { ...existingWs };
      if (!updated.repoUrl && typeof meta.repoUrl === 'string' && meta.repoUrl.trim()) {
        updated.repoUrl = meta.repoUrl.trim();
        changed = true;
      }
      if (!updated.defaultBranch && typeof meta.defaultBranch === 'string' && meta.defaultBranch.trim()) {
        updated.defaultBranch = meta.defaultBranch.trim();
        changed = true;
      }
      if (!updated.githubAccount && typeof meta.githubAccount === 'string' && meta.githubAccount.trim()) {
        updated.githubAccount = meta.githubAccount.trim();
        changed = true;
      }
      if (changed) {
        writeJsonAtomicSync(wsEntryPath, updated);
      }
      continue;
    }

    const payload: Record<string, unknown> = {
      id: typeof meta.id === 'string' && meta.id ? meta.id : safeId,
      name: typeof meta.name === 'string' && meta.name ? meta.name : 'Untitled Website',
      folderId: typeof meta.folderId === 'string' ? meta.folderId : null,
    };
    if (typeof meta.repoUrl === 'string' && meta.repoUrl.trim()) {
      payload.repoUrl = meta.repoUrl.trim();
    }
    if (typeof meta.defaultBranch === 'string' && meta.defaultBranch.trim()) {
      payload.defaultBranch = meta.defaultBranch.trim();
    }
    if (typeof meta.githubAccount === 'string' && meta.githubAccount.trim()) {
      payload.githubAccount = meta.githubAccount.trim();
    }
    writeJsonAtomicSync(wsEntryPath, payload);
  }
}

async function hasHeadCommit(repoDir: string, gitRunner: typeof runGit): Promise<boolean> {
  const res = await gitRunner(repoDir, ['rev-parse', '--verify', '--quiet', 'HEAD'], {
    allowNonZero: true,
  });
  return res.exitCode === 0 && Boolean(res.stdout.trim());
}

async function getCurrentBranch(repoDir: string, gitRunner: typeof runGit): Promise<string> {
  const sym = await gitRunner(repoDir, ['symbolic-ref', '--short', 'HEAD'], { allowNonZero: true });
  if (sym.exitCode === 0 && sym.stdout.trim()) {
    return sym.stdout.trim();
  }
  const abbrev = await gitRunner(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowNonZero: true });
  const trimmed = abbrev.stdout.trim();
  if (abbrev.exitCode === 0 && trimmed && trimmed !== 'HEAD') {
    return trimmed;
  }
  return 'main';
}

async function getOriginUrl(repoDir: string, gitRunner: typeof runGit): Promise<string | null> {
  const res = await gitRunner(repoDir, ['remote', 'get-url', 'origin'], { allowNonZero: true });
  if (res.exitCode === 0 && res.stdout.trim()) {
    return res.stdout.trim();
  }
  return null;
}

async function upsertOriginRemote(
  repoDir: string,
  remoteUrl: string,
  gitRunner: typeof runGit,
): Promise<void> {
  const existing = await gitRunner(repoDir, ['remote', 'get-url', 'origin'], { allowNonZero: true });
  if (existing.exitCode === 0) {
    await gitRunner(repoDir, ['remote', 'set-url', 'origin', remoteUrl]);
  } else {
    await gitRunner(repoDir, ['remote', 'add', 'origin', remoteUrl]);
  }
}

async function resolveUpstreamRef(
  repoDir: string,
  branch: string,
  gitRunner: typeof runGit,
): Promise<{ ref: string; displayName: string } | null> {
  const upRes = await gitRunner(
    repoDir,
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
    { allowNonZero: true },
  );
  if (upRes.exitCode === 0 && upRes.stdout.trim()) {
    const name = upRes.stdout.trim();
    return { ref: '@{upstream}', displayName: name };
  }

  const originCandidate = `refs/remotes/origin/${branch}`;
  const originCheck = await gitRunner(repoDir, ['show-ref', '--verify', '--quiet', originCandidate], {
    allowNonZero: true,
  });
  if (originCheck.exitCode === 0) {
    return { ref: `origin/${branch}`, displayName: `origin/${branch}` };
  }
  return null;
}

async function getAheadBehindCounts(
  repoDir: string,
  upstreamRef: string | null,
  gitRunner: typeof runGit,
): Promise<{ ahead: number; behind: number }> {
  if (!upstreamRef || !(await hasHeadCommit(repoDir, gitRunner))) {
    return { ahead: 0, behind: 0 };
  }
  const countsRes = await gitRunner(
    repoDir,
    ['rev-list', '--left-right', '--count', `HEAD...${upstreamRef}`],
    { allowNonZero: true },
  );
  if (countsRes.exitCode !== 0) {
    return { ahead: 0, behind: 0 };
  }
  const [aheadRaw = '0', behindRaw = '0'] = countsRes.stdout.trim().split(/\s+/);
  return {
    ahead: Number.parseInt(aheadRaw, 10) || 0,
    behind: Number.parseInt(behindRaw, 10) || 0,
  };
}

async function resolveWorkspaceAccount(
  workspaceDir: string,
  explicitAccount: string | undefined,
  gitRunner: typeof runGit,
): Promise<string | undefined> {
  if (explicitAccount && explicitAccount.trim()) {
    return explicitAccount.trim();
  }
  const localMeta = readLocalRegistryMeta(workspaceDir);
  if (localMeta.githubAccount && localMeta.githubAccount.trim()) {
    return localMeta.githubAccount.trim();
  }
  if (fs.existsSync(path.join(workspaceDir, '.git'))) {
    const cfgRes = await gitRunner(workspaceDir, ['config', '--local', '--get', 'revyme.account'], {
      allowNonZero: true,
    });
    if (cfgRes.exitCode === 0 && cfgRes.stdout.trim()) {
      return cfgRes.stdout.trim();
    }
  }
  return undefined;
}

async function resolveAuthEnv(
  account: string | undefined,
  deps?: { ghRunner?: typeof runGh; ghPath?: string | null; token?: string | null },
): Promise<NodeJS.ProcessEnv> {
  return buildGitHubChildEnv(account, undefined, {
    ...(deps?.ghRunner ? { runGhFn: deps.ghRunner } : {}),
    ...(deps && deps.ghPath !== undefined ? { ghPath: deps.ghPath } : {}),
    ...(deps && deps.token !== undefined ? { token: deps.token } : {}),
  });
}

async function commitWorkspaceChangesIfAny(
  workspaceDir: string,
  message: string,
  gitRunner: typeof runGit,
): Promise<boolean> {
  await gitRunner(workspaceDir, ['add', '-A']);
  const headExists = await hasHeadCommit(workspaceDir, gitRunner);

  if (headExists) {
    const diffCheck = await gitRunner(workspaceDir, ['diff', '--cached', '--quiet'], {
      allowNonZero: true,
    });
    if (diffCheck.exitCode === 0) {
      return false;
    }
  }

  const extraConfig = await getCommitIdentityConfig(workspaceDir);
  await gitRunner(
    workspaceDir,
    ['commit', ...(headExists ? [] : ['--allow-empty']), '-m', message],
    { extraConfig },
  );
  return true;
}

async function hasMergeBase(
  repoDir: string,
  refA: string,
  refB: string,
  gitRunner: typeof runGit,
): Promise<boolean> {
  const res = await gitRunner(repoDir, ['merge-base', refA, refB], { allowNonZero: true });
  return res.exitCode === 0 && Boolean(res.stdout.trim());
}

async function mergeWithUnrelatedSupport(
  workspaceDir: string,
  upstreamRef: string,
  branch: string,
  gitRunner: typeof runGit,
): Promise<{ merged: boolean; fastForward?: boolean; commitSha?: string; conflicts?: ConflictFileEntry[] }> {
  if (await hasMergeBase(workspaceDir, 'HEAD', upstreamRef, gitRunner)) {
    return tryMergeOrCollectConflicts(workspaceDir, upstreamRef, {
      commitMessage: `Sync workspace registry from ${upstreamRef}`,
    });
  }

  const mergeArgs = [
    '-c',
    'merge.conflictStyle=diff3',
    'merge',
    '--no-commit',
    '--allow-unrelated-histories',
    upstreamRef,
  ];
  const mergeRes = await gitRunner(workspaceDir, mergeArgs, { allowNonZero: true });
  try {
    if (mergeRes.exitCode === 0) {
      const mergeHeadRes = await gitRunner(workspaceDir, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], {
        allowNonZero: true,
      });
      if (mergeHeadRes.exitCode === 0 && mergeHeadRes.stdout.trim()) {
        const extraConfig = await getCommitIdentityConfig(workspaceDir);
        await gitRunner(workspaceDir, ['commit', '-m', `Merge workspace registry from ${upstreamRef}`], {
          extraConfig,
        });
      }
      const sha = (await gitRunner(workspaceDir, ['rev-parse', 'HEAD'])).stdout.trim();
      return { merged: true, fastForward: false, commitSha: sha };
    }

    const lsUnmerged = await gitRunner(workspaceDir, ['--literal-pathspecs', 'ls-files', '-u', '-z'], {
      allowNonZero: true,
    });
    if (!lsUnmerged.stdout) {
      throw new GitCommandError({
        command: 'git',
        args: mergeArgs,
        cwd: workspaceDir,
        exitCode: mergeRes.exitCode,
        stdout: mergeRes.stdout,
        stderr: mergeRes.stderr,
      });
    }

    const conflicts: ConflictFileEntry[] = [];
    const byPath = new Map<string, { stage1?: string; stage2?: string; stage3?: string }>();
    for (const entry of lsUnmerged.stdout.split('\0')) {
      if (!entry) continue;
      const tabIdx = entry.indexOf('\t');
      if (tabIdx === -1) continue;
      const metaParts = entry.slice(0, tabIdx).trim().split(/\s+/);
      const sha = metaParts[1];
      const stage = metaParts[2];
      const filePath = entry.slice(tabIdx + 1);
      if (!filePath || !sha) continue;
      const rec = byPath.get(filePath) ?? {};
      if (stage === '1') rec.stage1 = sha;
      else if (stage === '2') rec.stage2 = sha;
      else if (stage === '3') rec.stage3 = sha;
      byPath.set(filePath, rec);
    }

    for (const [filePath, rec] of byPath.entries()) {
      const readBlob = async (sha?: string) =>
        sha ? (await gitRunner(workspaceDir, ['cat-file', '-p', sha])).stdout : null;
      const [base, ours, theirs] = await Promise.all([
        readBlob(rec.stage1),
        readBlob(rec.stage2),
        readBlob(rec.stage3),
      ]);
      const status: ConflictFileEntry['status'] =
        ours === null && theirs !== null
          ? 'deleted-by-us'
          : ours !== null && theirs === null
            ? 'deleted-by-them'
            : base === null && ours !== null && theirs !== null
              ? 'both-added'
              : 'both-modified';
      conflicts.push({ path: filePath, base, ours, theirs, status });
    }

    return { merged: false, conflicts };
  } finally {
    const mergeHeadCheck = await gitRunner(workspaceDir, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], {
      allowNonZero: true,
    });
    if (mergeHeadCheck.exitCode === 0 && mergeHeadCheck.stdout.trim()) {
      await gitRunner(workspaceDir, ['merge', '--abort'], { allowNonZero: true });
    }
  }
}

async function readStatusUnlocked(
  workspaceDir: string,
  dataRoot: string | undefined,
  gitRunner: typeof runGit,
): Promise<WorkspaceSyncStatus> {
  const folders = listWorkspaceFolders(dataRoot);
  const projectEntries = readWorkspaceProjectEntries(workspaceDir);
  const hasGit = fs.existsSync(path.join(workspaceDir, '.git'));

  if (!hasGit) {
    const localMeta = readLocalRegistryMeta(workspaceDir);
    return {
      initialized: false,
      connected: false,
      repoUrl: localMeta.repoUrl ?? null,
      githubAccount: localMeta.githubAccount ?? null,
      branch: 'main',
      ahead: 0,
      behind: 0,
      projectsCount: projectEntries.length,
      foldersCount: folders.length,
      dirty: false,
    };
  }

  const originUrl = await getOriginUrl(workspaceDir, gitRunner);
  const localMeta = readLocalRegistryMeta(workspaceDir);
  const githubAccount = (await resolveWorkspaceAccount(workspaceDir, undefined, gitRunner)) ?? null;
  const branch = await getCurrentBranch(workspaceDir, gitRunner);
  const upstreamInfo = await resolveUpstreamRef(workspaceDir, branch, gitRunner);
  const { ahead, behind } = await getAheadBehindCounts(workspaceDir, upstreamInfo?.ref ?? null, gitRunner);
  const statusRes = await gitRunner(workspaceDir, ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '-uall']);
  const dirty = Boolean(statusRes.stdout && statusRes.stdout.replace(/\0/g, '').length > 0);

  return {
    initialized: true,
    connected: Boolean(originUrl),
    repoUrl: originUrl ? (localMeta.repoUrl ?? originUrl) : null,
    githubAccount,
    branch,
    ahead,
    behind,
    projectsCount: projectEntries.length,
    foldersCount: folders.length,
    dirty,
  };
}

function validateRepoNameSegment(rawName: string): string {
  const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
  const clean = trimmed.endsWith('.git') ? trimmed.slice(0, -4) : trimmed;
  if (!clean || clean === '.' || clean === '..' || clean.includes('..') || !/^(?!-)[A-Za-z0-9._-]+$/.test(clean)) {
    throw new Error(`Invalid repository name: "${String(rawName)}"`);
  }
  return clean;
}

function validateOwnerSegment(rawOwner: string): string {
  const trimmed = typeof rawOwner === 'string' ? rawOwner.trim() : '';
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    !/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(trimmed)
  ) {
    throw new Error(`Invalid GitHub owner: "${String(rawOwner)}"`);
  }
  return trimmed;
}

function validateWorkspaceCloneRepoUrl(
  rawUrl: string,
  allowedProtocols?: string,
): { protocol: string; useOverride: boolean } {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed || /[\s\0]/.test(trimmed)) {
    throw new Error(`Invalid repository URL: "${String(rawUrl)}"`);
  }

  const allowedSet = new Set(
    (allowedProtocols ?? DEFAULT_ALLOWED_PROTOCOLS)
      .toLowerCase()
      .split(':')
      .map((p) => p.trim())
      .filter(Boolean),
  );

  if (/^git@github\.com:/i.test(trimmed)) {
    if (!allowedSet.has('ssh')) {
      throw new Error(`Protocol "ssh" is not allowed for cloning repository "${trimmed}".`);
    }
    parseGitHubRepoSlug(trimmed);
    return { protocol: 'ssh', useOverride: false };
  }

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Invalid repository URL: "${trimmed}"`);
    }
    const proto = parsed.protocol.replace(/:$/, '').toLowerCase();
    if (!allowedSet.has(proto)) {
      throw new Error(
        `Protocol "${proto}" is not allowed for cloning repository "${trimmed}" (allowed: ${Array.from(allowedSet).join(':')}).`,
      );
    }
    if (proto === 'file') {
      return { protocol: 'file', useOverride: true };
    }
    parseGitHubRepoSlug(trimmed);
    return { protocol: proto, useOverride: false };
  }

  if (trimmed.includes(':') || trimmed.includes('@')) {
    throw new Error(`Unsupported repository URL format: "${trimmed}"`);
  }

  if (!allowedSet.has('https') && !allowedSet.has('ssh')) {
    throw new Error(`No permitted protocol for GitHub slug "${trimmed}".`);
  }
  parseGitHubRepoSlug(trimmed);
  return { protocol: 'https', useOverride: false };
}

/**
 * Inspect the local `.revyme-workspace` registry Git state and entity counts.
 */
export async function getWorkspaceSyncStatus(dataRoot?: string): Promise<WorkspaceSyncStatus> {
  return withProjectGitLock(WORKSPACE_LOCK_ID, async () => {
    const workspaceDir = getWorkspaceRoot(dataRoot);
    return readStatusUnlocked(workspaceDir, dataRoot, runGit);
  });
}

/**
 * Initialize `.revyme-workspace` as a Git repository, connect or create its GitHub remote,
 * and perform an initial sync (pulling existing remote entities or pushing local ones).
 */
export async function connectWorkspaceRegistry(
  params: ConnectWorkspaceRegistryParams,
): Promise<ConnectWorkspaceRegistryResult> {
  const hasCreate = Boolean(params.createName && params.createName.trim());
  const hasRepo = Boolean(params.repo && params.repo.trim());
  const hasOverride = Boolean(params.remoteUrlOverride && params.remoteUrlOverride.trim());

  if (!hasCreate && !hasRepo && !hasOverride) {
    throw new Error('Either "repo", "createName", or "remoteUrlOverride" is required to connect workspace sync.');
  }

  let validatedRepoName: string | undefined;
  let validatedOwner: string | undefined;
  const visibility = params.visibility ?? 'private';
  if (visibility !== 'private' && visibility !== 'public') {
    throw new Error(`Invalid visibility "${String(visibility)}": expected "private" or "public".`);
  }

  if (hasCreate) {
    validatedRepoName = validateRepoNameSegment(params.createName!);
    if (params.owner && params.owner.trim()) {
      validatedOwner = validateOwnerSegment(params.owner);
    }
  }

  const parsedRepoSlug = hasRepo && !hasOverride
    ? parseGitHubRepoSlug(params.repo!)
    : hasRepo
      ? (() => {
          try {
            return parseGitHubRepoSlug(params.repo!);
          } catch {
            return null;
          }
        })()
      : null;

  const ghRunner = params.ghRunner ?? runGh;
  const gitRunner = params.gitRunner ?? runGit;
  const account = params.account?.trim() || undefined;

  return withProjectGitLock(WORKSPACE_LOCK_ID, async () => {
    const workspaceDir = getWorkspaceRoot(params.dataRoot);
    ensureWorkspaceScaffold(workspaceDir);
    listWorkspaceFolders(params.dataRoot);
    backfillLocalProjectEntries(workspaceDir, params.dataRoot);

    const gitDirExists = fs.existsSync(path.join(workspaceDir, '.git'));
    if (!gitDirExists) {
      await gitRunner(workspaceDir, ['init', '-b', 'main']);
    }

    const authEnv = await resolveAuthEnv(account, {
      ghRunner,
      ghPath: params.ghPath,
      token: params.token,
    });

    let repoUrl: string;
    let remoteTarget: string;

    if (hasCreate) {
      if (!hasOverride) {
        const targetSlug = validatedOwner ? `${validatedOwner}/${validatedRepoName}` : validatedRepoName!;
        const createArgs = ['repo', 'create', targetSlug, visibility === 'private' ? '--private' : '--public'];
        const createRes = await ghRunner(createArgs, {
          cwd: workspaceDir,
          env: authEnv,
          replaceEnv: true,
          ...(params && 'ghPath' in params ? { ghPath: params.ghPath } : {}),
        });
        const urlMatch = createRes.stdout.match(/https:\/\/github\.com\/[^\s]+/i);
        if (urlMatch) {
          try {
            validatedOwner = validatedOwner ?? parseGitHubRepoSlug(urlMatch[0]).owner;
          } catch {
            // fallback below
          }
        }
        if (!validatedOwner && account) {
          validatedOwner = validateOwnerSegment(account);
        }
        if (!validatedOwner) {
          const owners = await listGitHubOwners({
            account,
            ghRunner,
            ...(params.ghPath !== undefined ? { ghPath: params.ghPath } : {}),
            ...(params.token !== undefined ? { token: params.token } : {}),
          });
          validatedOwner = owners[0]?.login;
        }
        if (!validatedOwner) {
          throw new Error('Could not determine GitHub repository owner after gh repo create.');
        }
        repoUrl = `https://github.com/${validatedOwner}/${validatedRepoName}.git`;
        remoteTarget = repoUrl;
      } else {
        const ownerLabel = validatedOwner ?? (account ? validateOwnerSegment(account) : 'local');
        repoUrl = `https://github.com/${ownerLabel}/${validatedRepoName}.git`;
        remoteTarget = params.remoteUrlOverride!.trim();
      }
    } else {
      repoUrl = parsedRepoSlug?.httpsUrl ?? params.remoteUrlOverride!.trim();
      remoteTarget = params.remoteUrlOverride?.trim() || parsedRepoSlug!.httpsUrl;
    }

    await upsertOriginRemote(workspaceDir, remoteTarget, gitRunner);
    writeLocalRegistryMeta(workspaceDir, {
      repoUrl,
      ...(account ? { githubAccount: account } : {}),
    });
    if (account) {
      await gitRunner(workspaceDir, ['config', '--local', 'revyme.account', account]);
    }

    const hadHeadBefore = await hasHeadCommit(workspaceDir, gitRunner);
    const branch = await getCurrentBranch(workspaceDir, gitRunner);

    await gitRunner(workspaceDir, ['fetch', 'origin', '--prune'], {
      env: authEnv,
      replaceEnv: true,
    });

    const remoteBranchRef = `refs/remotes/origin/${branch}`;
    const remoteExistsRes = await gitRunner(workspaceDir, ['show-ref', '--verify', '--quiet', remoteBranchRef], {
      allowNonZero: true,
    });
    const remoteBranchExists = remoteExistsRes.exitCode === 0;

    let pulled = false;
    let pushed = false;

    const existingProjects = readWorkspaceProjectEntries(workspaceDir);
    const existingFolders = listWorkspaceFolders(params.dataRoot);

    if (!hadHeadBefore && remoteBranchExists && existingProjects.length === 0 && existingFolders.length === 0) {
      // Fresh empty workspace connecting to an existing remote registry: adopt remote history directly
      const gitignorePath = path.join(workspaceDir, '.gitignore');
      const gitattributesPath = path.join(workspaceDir, '.gitattributes');
      if (fs.existsSync(gitignorePath)) fs.unlinkSync(gitignorePath);
      if (fs.existsSync(gitattributesPath)) fs.unlinkSync(gitattributesPath);

      await gitRunner(workspaceDir, ['checkout', '-B', branch, `origin/${branch}`]);
      ensureWorkspaceScaffold(workspaceDir);
      pulled = true;
    } else {
      await commitWorkspaceChangesIfAny(
        workspaceDir,
        hadHeadBefore ? 'Update workspace registry' : 'Initialize workspace registry',
        gitRunner,
      );

      if (remoteBranchExists) {
        const mergeRes = await mergeWithUnrelatedSupport(workspaceDir, `origin/${branch}`, branch, gitRunner);
        if (!mergeRes.merged) {
          const status = await readStatusUnlocked(workspaceDir, params.dataRoot, gitRunner);
          return {
            ...status,
            pulled: false,
            pushed: false,
            conflicts: mergeRes.conflicts,
          };
        }
        pulled = true;
      }

      const counts = remoteBranchExists
        ? await getAheadBehindCounts(workspaceDir, `origin/${branch}`, gitRunner)
        : { ahead: 1, behind: 0 };

      if (!remoteBranchExists || counts.ahead > 0) {
        await gitRunner(workspaceDir, ['push', '-u', 'origin', branch], {
          env: authEnv,
          replaceEnv: true,
        });
        pushed = true;
      }
    }

    const status = await readStatusUnlocked(workspaceDir, params.dataRoot, gitRunner);
    return {
      ...status,
      pulled,
      pushed,
    };
  });
}

/**
 * Commit local workspace folder/project metadata changes, pull remote registry updates, and push back to `origin`.
 */
export async function syncWorkspaceRegistry(
  options?: SyncWorkspaceRegistryOptions,
): Promise<SyncWorkspaceRegistryResult> {
  const gitRunner = options?.gitRunner ?? runGit;
  const ghRunner = options?.ghRunner ?? runGh;

  return withProjectGitLock(WORKSPACE_LOCK_ID, async () => {
    const workspaceDir = getWorkspaceRoot(options?.dataRoot);
    if (!fs.existsSync(path.join(workspaceDir, '.git'))) {
      throw new Error('Workspace sync is not initialized. Connect a workspace repository first.');
    }

    const originUrl = await getOriginUrl(workspaceDir, gitRunner);
    if (!originUrl) {
      throw new Error('Workspace sync remote "origin" is not configured.');
    }

    ensureWorkspaceScaffold(workspaceDir);
    listWorkspaceFolders(options?.dataRoot);
    backfillLocalProjectEntries(workspaceDir, options?.dataRoot);

    const branch = await getCurrentBranch(workspaceDir, gitRunner);
    await commitWorkspaceChangesIfAny(workspaceDir, 'Sync workspace registry', gitRunner);

    const account = await resolveWorkspaceAccount(workspaceDir, options?.account, gitRunner);
    const authEnv = await resolveAuthEnv(account, {
      ghRunner,
      ghPath: options?.ghPath,
      token: options?.token,
    });

    await gitRunner(workspaceDir, ['fetch', 'origin', '--prune'], {
      env: authEnv,
      replaceEnv: true,
    });

    const remoteBranchRef = `refs/remotes/origin/${branch}`;
    const remoteExistsRes = await gitRunner(workspaceDir, ['show-ref', '--verify', '--quiet', remoteBranchRef], {
      allowNonZero: true,
    });
    const remoteBranchExists = remoteExistsRes.exitCode === 0;

    let pulled = false;
    let pushed = false;

    if (remoteBranchExists) {
      const beforeSha = (await gitRunner(workspaceDir, ['rev-parse', 'HEAD'])).stdout.trim();
      const mergeRes = await mergeWithUnrelatedSupport(workspaceDir, `origin/${branch}`, branch, gitRunner);
      if (!mergeRes.merged) {
        const status = await readStatusUnlocked(workspaceDir, options?.dataRoot, gitRunner);
        return {
          synced: false,
          branch: status.branch,
          projectsCount: status.projectsCount,
          foldersCount: status.foldersCount,
          ahead: status.ahead,
          behind: status.behind,
          pulled: false,
          pushed: false,
          conflicts: mergeRes.conflicts,
        };
      }
      pulled = Boolean(mergeRes.commitSha && mergeRes.commitSha !== beforeSha);
    }

    const counts = remoteBranchExists
      ? await getAheadBehindCounts(workspaceDir, `origin/${branch}`, gitRunner)
      : { ahead: 1, behind: 0 };

    if (!remoteBranchExists || counts.ahead > 0) {
      await gitRunner(workspaceDir, ['push', '-u', 'origin', branch], {
        env: authEnv,
        replaceEnv: true,
      });
      pushed = true;
    }

    const status = await readStatusUnlocked(workspaceDir, options?.dataRoot, gitRunner);
    return {
      synced: true,
      branch: status.branch,
      projectsCount: status.projectsCount,
      foldersCount: status.foldersCount,
      ahead: status.ahead,
      behind: status.behind,
      pulled,
      pushed,
    };
  });
}

/**
 * Sync the `.revyme-workspace` registry, clone any remote-registered projects missing locally,
 * and pull/push all existing Git-connected projects.
 */
export async function syncAllProjects(
  options?: SyncAllProjectsOptions,
): Promise<SyncAllProjectsResult> {
  const registry = await syncWorkspaceRegistry(options);
  if (!registry.synced) {
    return { registry, results: [] };
  }

  const workspaceDir = getWorkspaceRoot(options?.dataRoot);
  const entries = await withProjectGitLock(WORKSPACE_LOCK_ID, async () =>
    readWorkspaceProjectEntries(workspaceDir),
  );

  const results: ProjectSyncOutcome[] = [];
  const clonedIds: string[] = [];

  for (const entry of entries) {
    const safeId = sanitizeId(entry.id);
    if (!safeId) continue;

    const projectDir = getProjectDir(safeId, options?.dataRoot);
    const existsLocally = isFolderProject(safeId, options?.dataRoot) || fs.existsSync(projectDir);

    if (!existsLocally) {
      const overrideUrl = options?.projectRemoteOverrides?.[safeId];
      const rawRepo = overrideUrl ?? entry.repoUrl;
      if (!rawRepo) {
        results.push({
          projectId: safeId,
          name: entry.name,
          action: 'skipped',
        });
        continue;
      }

      try {
        const validated = overrideUrl
          ? { useOverride: true }
          : validateWorkspaceCloneRepoUrl(rawRepo, options?.allowedProtocols);

        await cloneGitHubRepoAsProject({
          repo: rawRepo,
          projectId: safeId,
          projectName: entry.name,
          folderId: entry.folderId ?? null,
          account: options?.account ?? entry.githubAccount,
          dataRoot: options?.dataRoot,
          allowedProtocols: options?.allowedProtocols ?? DEFAULT_ALLOWED_PROTOCOLS,
          ...(validated.useOverride ? { remoteUrlOverride: rawRepo } : {}),
          ...(options?.ghRunner ? { ghRunner: options.ghRunner } : {}),
          ...(options && options.ghPath !== undefined ? { ghPath: options.ghPath } : {}),
          ...(options && options.token !== undefined ? { token: options.token } : {}),
          ...(options?.gitRunner ? { gitRunner: options.gitRunner } : {}),
        });
        clonedIds.push(safeId);
        results.push({
          projectId: safeId,
          name: entry.name,
          action: 'cloned',
        });
      } catch (err: any) {
        results.push({
          projectId: safeId,
          name: entry.name,
          action: 'error',
          error: err?.message || String(err),
        });
      }
      continue;
    }

    if (!fs.existsSync(path.join(projectDir, '.git'))) {
      results.push({
        projectId: safeId,
        name: entry.name,
        action: 'skipped',
      });
      continue;
    }

    const originCheck = await runGit(projectDir, ['remote', 'get-url', 'origin'], { allowNonZero: true });
    if (originCheck.exitCode !== 0 || !originCheck.stdout.trim()) {
      results.push({
        projectId: safeId,
        name: entry.name,
        action: 'skipped',
      });
      continue;
    }

    try {
      const branchRes = await runGit(projectDir, ['symbolic-ref', '--short', 'HEAD'], { allowNonZero: true });
      const branch = branchRes.exitCode === 0 && branchRes.stdout.trim() ? branchRes.stdout.trim() : 'main';
      const upstreamRes = await runGit(
        projectDir,
        ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
        { allowNonZero: true },
      );
      const originBranchRes = await runGit(
        projectDir,
        ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`],
        { allowNonZero: true },
      );

      let pulled = false;
      if (upstreamRes.exitCode === 0 || originBranchRes.exitCode === 0) {
        const pullRes = await pullProjectBranch(safeId, undefined, options?.dataRoot);
        if (!pullRes.merged) {
          results.push({
            projectId: safeId,
            name: entry.name,
            action: 'conflict',
            conflicts: pullRes.conflicts,
          });
          continue;
        }
        pulled = pullRes.updated;
      }

      let pushed = false;
      if (options?.pushLocal !== false) {
        const refAfter = upstreamRes.exitCode === 0 ? '@{upstream}' : `origin/${branch}`;
        const hasRemoteAfter = await runGit(
          projectDir,
          ['rev-parse', '--verify', '--quiet', refAfter],
          { allowNonZero: true },
        );
        if (hasRemoteAfter.exitCode !== 0) {
          await pushProjectBranch(safeId, undefined, options?.dataRoot);
          pushed = true;
        } else {
          const countRes = await runGit(
            projectDir,
            ['rev-list', '--left-right', '--count', `HEAD...${refAfter}`],
            { allowNonZero: true },
          );
          const ahead = Number.parseInt((countRes.stdout.trim().split(/\s+/)[0] ?? '0'), 10) || 0;
          if (ahead > 0) {
            await pushProjectBranch(safeId, undefined, options?.dataRoot);
            pushed = true;
          }
        }
      }

      results.push({
        projectId: safeId,
        name: entry.name,
        action: pushed ? 'pushed' : pulled ? 'pulled' : 'up-to-date',
      });
    } catch (err: any) {
      results.push({
        projectId: safeId,
        name: entry.name,
        action: 'error',
        error: err?.message || String(err),
      });
    }
  }

  if (clonedIds.length > 0) {
    registry.clonedRemoteProjects = clonedIds;
  }

  return { registry, results };
}
