import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensureProjectScaffold,
  getProjectDir,
  isFolderProject,
  readFolderProject,
  sanitizeId,
} from '../folder-storage';
import { writeJsonAtomicSync } from '../fs-atomic';
import { getDataDirs, type ProjectRecord } from '../storage';
import { runGh, runGit, withProjectGitLock } from './git-tools';
import { buildGitHubChildEnv } from './github-auth';

const GITHUB_HOST = 'github.com';
const OWNER_SEGMENT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const REPO_SEGMENT_RE = /^(?!-)[A-Za-z0-9._-]+$/;
const DEFAULT_CLONE_PROTOCOLS = 'https:ssh';
const DEFAULT_REPO_LIST_FIELDS = 'name,nameWithOwner,url,isPrivate,defaultBranchRef,updatedAt,owner';

export interface ParsedGitHubRepoSlug {
  owner: string;
  name: string;
  fullName: string;
  httpsUrl: string;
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

export interface GitHubCommandDeps {
  ghRunner?: typeof runGh;
  ghPath?: string | null;
  token?: string | null;
}

export interface ListGitHubRepositoriesOptions extends GitHubCommandDeps {
  account?: string;
  owner?: string;
  limit?: number;
  query?: string;
}

export interface ListGitHubOwnersOptions extends GitHubCommandDeps {
  account?: string;
}

export interface CreateAndPublishGitHubRepoParams extends GitHubCommandDeps {
  projectId: string;
  name: string;
  owner?: string;
  visibility: 'private' | 'public';
  description?: string;
  account?: string;
  dataRoot?: string;
  gitRunner?: typeof runGit;
  remoteUrlOverride?: string;
}

export interface CreateAndPublishGitHubRepoResult {
  projectId: string;
  owner: string;
  name: string;
  repoUrl: string;
  branch: string;
  pushed: true;
}

export interface ConnectExistingGitHubRepoParams extends GitHubCommandDeps {
  projectId: string;
  repo: string;
  account?: string;
  dataRoot?: string;
  fetchAfterConnect?: boolean;
  gitRunner?: typeof runGit;
  remoteUrlOverride?: string;
}

export interface ConnectExistingGitHubRepoResult {
  projectId: string;
  owner: string | null;
  name: string | null;
  repoUrl: string;
  remoteUrl: string;
  branch: string;
  fetched: boolean;
}

export interface CloneGitHubRepoAsProjectParams extends GitHubCommandDeps {
  repo: string;
  projectId?: string;
  projectName?: string;
  folderId?: string | null;
  account?: string;
  dataRoot?: string;
  allowedProtocols?: string;
  gitRunner?: typeof runGit;
  remoteUrlOverride?: string;
}

export interface CloneGitHubRepoAsProjectResult {
  projectId: string;
  projectDir: string;
  repoUrl: string;
  branch: string;
  project: ProjectRecord;
}

function validateOwnerSegment(owner: string): string {
  const trimmed = typeof owner === 'string' ? owner.trim() : '';
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    !OWNER_SEGMENT_RE.test(trimmed)
  ) {
    throw new Error(`Invalid GitHub owner: "${String(owner)}"`);
  }
  return trimmed;
}

function validateRepoSegment(rawRepo: string): string {
  const trimmed = typeof rawRepo === 'string' ? rawRepo.trim() : '';
  const name = trimmed.endsWith('.git') ? trimmed.slice(0, -4) : trimmed;
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name.includes('..') ||
    !REPO_SEGMENT_RE.test(name)
  ) {
    throw new Error(`Invalid GitHub repository name: "${String(rawRepo)}"`);
  }
  return name;
}

function makeSlugResult(rawOwner: string, rawRepo: string): ParsedGitHubRepoSlug {
  const owner = validateOwnerSegment(rawOwner);
  const name = validateRepoSegment(rawRepo);
  return {
    owner,
    name,
    fullName: `${owner}/${name}`,
    httpsUrl: `https://${GITHUB_HOST}/${owner}/${name}.git`,
  };
}

/**
 * Parse and validate a GitHub repository slug (`owner/repo`, HTTPS, `git@github.com:`, or `ssh://git@github.com/`).
 */
export function parseGitHubRepoSlug(input: string): ParsedGitHubRepoSlug {
  if (typeof input !== 'string') {
    throw new Error('GitHub repository slug must be a string.');
  }
  const trimmed = input.trim();
  if (!trimmed || /[\s\0\\?#]/.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`Invalid GitHub repository slug: "${input}"`);
  }

  if (/^https?:\/\//i.test(trimmed) || /^ssh:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error(`Invalid GitHub repository URL: "${input}"`);
    }

    const protocol = url.protocol.toLowerCase();
    if (protocol === 'http:' || protocol === 'https:') {
      if (url.username !== '' || url.password !== '') {
        throw new Error('Embedded credentials are not allowed in GitHub repository URLs.');
      }
    } else if (protocol === 'ssh:') {
      if (url.username !== 'git' || url.password !== '') {
        throw new Error('SSH GitHub URLs must use the "git" user without embedded passwords.');
      }
    } else {
      throw new Error(`Unsupported GitHub repository protocol: "${url.protocol}"`);
    }

    if (url.hostname.toLowerCase() !== GITHUB_HOST || url.port !== '' || url.search !== '' || url.hash !== '') {
      throw new Error(`Invalid GitHub repository URL host or query: "${input}"`);
    }

    const pathname = url.pathname.startsWith('/') ? url.pathname.slice(1) : url.pathname;
    const segments = pathname.split('/');
    if (segments.length !== 2) {
      throw new Error(`Invalid GitHub repository path segments: "${input}"`);
    }
    return makeSlugResult(segments[0], segments[1]);
  }

  const scpMatch = trimmed.match(/^git@github\.com:([^/]+)\/([^/]+)$/i);
  if (scpMatch) {
    return makeSlugResult(scpMatch[1], scpMatch[2]);
  }

  if (trimmed.includes('://') || trimmed.includes('@') || trimmed.includes(':')) {
    throw new Error(`Unsupported GitHub repository format: "${input}"`);
  }

  const segments = trimmed.split('/');
  if (segments.length !== 2) {
    throw new Error(`Invalid GitHub repository slug: "${input}"`);
  }
  return makeSlugResult(segments[0], segments[1]);
}

function tryParseGitHubRepoSlug(input: string): ParsedGitHubRepoSlug | null {
  try {
    return parseGitHubRepoSlug(input);
  } catch {
    return null;
  }
}

async function resolveGitHubEnv(
  account?: string,
  deps?: GitHubCommandDeps,
): Promise<NodeJS.ProcessEnv> {
  return buildGitHubChildEnv(account, undefined, {
    ...(deps?.ghRunner ? { runGhFn: deps.ghRunner } : {}),
    ...(deps && 'ghPath' in deps ? { ghPath: deps.ghPath } : {}),
    ...(deps && 'token' in deps ? { token: deps.token } : {}),
  });
}

function readJsonSafe<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function ensureLocalStateJson(projectDir: string): void {
  const statePath = path.join(projectDir, '.revyme', 'local', 'state.json');
  if (!fs.existsSync(statePath)) {
    writeJsonAtomicSync(statePath, {
      revision: 1,
      updatedAt: Date.now(),
    });
  }
}

function recordProjectGitHubMetadata(
  projectId: string,
  updates: {
    name?: string;
    folderId?: string | null;
    repoUrl?: string;
    defaultBranch?: string;
    githubAccount?: string;
  },
  dataRoot?: string,
): void {
  const safeId = sanitizeId(projectId);
  const projectDir = getProjectDir(safeId, dataRoot);
  const projectJsonPath = path.join(projectDir, '.revyme', 'project.json');
  const existingMeta = readJsonSafe<Record<string, unknown>>(projectJsonPath) ?? { id: safeId };

  const nextMeta: Record<string, unknown> = { ...existingMeta };
  if (updates.repoUrl !== undefined) nextMeta.repoUrl = updates.repoUrl;
  if (updates.defaultBranch !== undefined) nextMeta.defaultBranch = updates.defaultBranch;
  if (updates.githubAccount !== undefined) nextMeta.githubAccount = updates.githubAccount;
  writeJsonAtomicSync(projectJsonPath, nextMeta);

  const { projectsDir } = getDataDirs(dataRoot);
  const workspaceEntryPath = path.join(projectsDir, '.revyme-workspace', 'projects', `${safeId}.json`);
  const existingWorkspace = readJsonSafe<Record<string, unknown>>(workspaceEntryPath) ?? {};

  const nextWorkspace: Record<string, unknown> = {
    ...existingWorkspace,
    id: safeId,
    name: updates.name ?? (typeof nextMeta.name === 'string' ? nextMeta.name : 'Untitled Website'),
    folderId: updates.folderId !== undefined ? updates.folderId : (nextMeta.folderId ?? null),
  };
  if (updates.repoUrl !== undefined) nextWorkspace.repoUrl = updates.repoUrl;
  if (updates.defaultBranch !== undefined) nextWorkspace.defaultBranch = updates.defaultBranch;
  if (updates.githubAccount !== undefined) nextWorkspace.githubAccount = updates.githubAccount;

  writeJsonAtomicSync(workspaceEntryPath, nextWorkspace);
}

async function getCurrentBranch(projectDir: string, gitRunner: typeof runGit): Promise<string> {
  const sym = await gitRunner(projectDir, ['symbolic-ref', '--short', 'HEAD'], { allowNonZero: true });
  if (sym.exitCode === 0 && sym.stdout.trim()) {
    return sym.stdout.trim();
  }
  const abbrev = await gitRunner(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowNonZero: true });
  const trimmed = abbrev.stdout.trim();
  if (abbrev.exitCode === 0 && trimmed && trimmed !== 'HEAD') {
    return trimmed;
  }
  return 'main';
}

async function upsertOriginRemote(
  projectDir: string,
  remoteUrl: string,
  gitRunner: typeof runGit,
): Promise<void> {
  const existing = await gitRunner(projectDir, ['remote', 'get-url', 'origin'], { allowNonZero: true });
  if (existing.exitCode === 0) {
    await gitRunner(projectDir, ['remote', 'set-url', 'origin', remoteUrl]);
  } else {
    await gitRunner(projectDir, ['remote', 'add', 'origin', remoteUrl]);
  }
}

async function ensureGitInitializedAndCommitted(
  projectDir: string,
  gitRunner: typeof runGit,
): Promise<string> {
  ensureProjectScaffold(projectDir);
  ensureLocalStateJson(projectDir);

  if (!fs.existsSync(path.join(projectDir, '.git'))) {
    await gitRunner(projectDir, ['init', '-b', 'main']);
  }

  const headRes = await gitRunner(projectDir, ['rev-parse', '--verify', 'HEAD'], { allowNonZero: true });
  if (headRes.exitCode !== 0) {
    await gitRunner(projectDir, ['add', '-A']);

    const nameRes = await gitRunner(projectDir, ['config', '--get', 'user.name'], { allowNonZero: true });
    const emailRes = await gitRunner(projectDir, ['config', '--get', 'user.email'], { allowNonZero: true });
    const config: Record<string, string> = {};
    if (nameRes.exitCode !== 0 || !nameRes.stdout.trim()) {
      config['user.name'] = 'Revyme';
    }
    if (emailRes.exitCode !== 0 || !emailRes.stdout.trim()) {
      config['user.email'] = 'noreply@revyme.local';
    }

    await gitRunner(projectDir, ['commit', '--allow-empty', '-m', 'Initial commit'], {
      ...(Object.keys(config).length > 0 ? { config } : {}),
    });
  }

  return getCurrentBranch(projectDir, gitRunner);
}

/**
 * List GitHub repositories accessible to the authenticated account via `gh repo list`.
 */
export async function listGitHubRepositories(
  opts?: ListGitHubRepositoriesOptions,
): Promise<GitHubRepositorySummary[]> {
  const ghRunner = opts?.ghRunner ?? runGh;
  const env = await resolveGitHubEnv(opts?.account, opts);

  const args = ['repo', 'list'];
  if (opts?.owner && opts.owner.trim()) {
    args.push(validateOwnerSegment(opts.owner));
  }
  const limit = opts?.limit ?? (opts?.query ? 100 : 30);
  args.push('--limit', String(limit), '--json', DEFAULT_REPO_LIST_FIELDS);

  const res = await ghRunner(args, {
    env,
    replaceEnv: true,
    ...(opts && 'ghPath' in opts ? { ghPath: opts.ghPath } : {}),
  });

  const rawText = res.stdout.trim();
  const parsed = rawText ? (JSON.parse(rawText) as Array<Record<string, any>>) : [];
  if (!Array.isArray(parsed)) {
    return [];
  }

  const normalized: GitHubRepositorySummary[] = parsed.map((item) => {
    const nameWithOwner = String(item.nameWithOwner ?? '');
    const [fallbackOwner = '', fallbackName = ''] = nameWithOwner.split('/');
    const ownerLogin =
      typeof item.owner === 'string'
        ? item.owner
        : typeof item.owner?.login === 'string'
          ? item.owner.login
          : fallbackOwner;
    const name = typeof item.name === 'string' && item.name ? item.name : fallbackName;
    const fullName = nameWithOwner || (ownerLogin && name ? `${ownerLogin}/${name}` : name);
    const defaultBranch =
      typeof item.defaultBranchRef === 'string'
        ? item.defaultBranchRef
        : typeof item.defaultBranchRef?.name === 'string'
          ? item.defaultBranchRef.name
          : null;

    return {
      name,
      nameWithOwner: fullName,
      owner: ownerLogin,
      url: typeof item.url === 'string' && item.url ? item.url : `https://${GITHUB_HOST}/${fullName}`,
      isPrivate: Boolean(item.isPrivate),
      defaultBranch,
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : null,
    };
  });

  const query = opts?.query?.trim().toLowerCase();
  if (!query) {
    return normalized;
  }
  return normalized.filter(
    (repo) =>
      repo.name.toLowerCase().includes(query) ||
      repo.nameWithOwner.toLowerCase().includes(query),
  );
}

function parseLoginsOutput(stdout: string): string[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => (typeof item === 'string' ? item : item?.login))
          .filter((val): val is string => typeof val === 'string' && val.trim().length > 0)
          .map((val) => val.trim());
      }
      if (parsed && typeof parsed === 'object' && typeof parsed.login === 'string') {
        return [parsed.login.trim()];
      }
    } catch {
      // fall through to line parsing
    }
  }

  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * List the authenticated GitHub user login and accessible organization logins.
 */
export async function listGitHubOwners(opts?: ListGitHubOwnersOptions): Promise<GitHubOwnerInfo[]> {
  const ghRunner = opts?.ghRunner ?? runGh;
  const env = await resolveGitHubEnv(opts?.account, opts);
  const ghOpts = {
    env,
    replaceEnv: true,
    ...(opts && 'ghPath' in opts ? { ghPath: opts.ghPath } : {}),
  };

  const userRes = await ghRunner(['api', 'user', '--jq', '.login'], ghOpts);
  const orgsRes = await ghRunner(['api', 'user/orgs', '--jq', '.[].login'], ghOpts);

  const seen = new Set<string>();
  const owners: GitHubOwnerInfo[] = [];

  for (const login of parseLoginsOutput(userRes.stdout)) {
    if (!seen.has(login)) {
      seen.add(login);
      owners.push({ login, type: 'user' });
    }
  }
  for (const login of parseLoginsOutput(orgsRes.stdout)) {
    if (!seen.has(login)) {
      seen.add(login);
      owners.push({ login, type: 'org' });
    }
  }

  return owners;
}

/**
 * Initialize Git if needed, create a GitHub repository via `gh`, configure `origin`, and push the current branch.
 */
export async function createAndPublishGitHubRepo(
  params: CreateAndPublishGitHubRepoParams,
): Promise<CreateAndPublishGitHubRepoResult> {
  const safeId = sanitizeId(params.projectId);
  if (!safeId || !isFolderProject(safeId, params.dataRoot)) {
    throw new Error(`Project "${params.projectId}" was not found as a folder project.`);
  }

  const repoName = validateRepoSegment(params.name);
  const validatedOwner = params.owner ? validateOwnerSegment(params.owner) : undefined;
  if (params.visibility !== 'private' && params.visibility !== 'public') {
    throw new Error(`Invalid repository visibility: "${String(params.visibility)}"`);
  }

  const ghRunner = params.ghRunner ?? runGh;
  const gitRunner = params.gitRunner ?? runGit;
  const account = params.account?.trim() || undefined;

  return withProjectGitLock(safeId, async () => {
    const projectDir = getProjectDir(safeId, params.dataRoot);
    const branch = await ensureGitInitializedAndCommitted(projectDir, gitRunner);
    const authEnv = await resolveGitHubEnv(account, params);

    let resolvedOwner = validatedOwner;
    if (!params.remoteUrlOverride) {
      const targetSlug = validatedOwner ? `${validatedOwner}/${repoName}` : repoName;
      const createArgs = [
        'repo',
        'create',
        targetSlug,
        params.visibility === 'private' ? '--private' : '--public',
      ];
      if (params.description && params.description.trim()) {
        createArgs.push('--description', params.description.trim());
      }

      const createRes = await ghRunner(createArgs, {
        cwd: projectDir,
        env: authEnv,
        replaceEnv: true,
        ...(params && 'ghPath' in params ? { ghPath: params.ghPath } : {}),
      });

      const urlMatch = createRes.stdout.match(/https:\/\/github\.com\/[^\s]+/i);
      if (urlMatch) {
        const parsedCreated = tryParseGitHubRepoSlug(urlMatch[0]);
        if (parsedCreated) {
          resolvedOwner = resolvedOwner ?? parsedCreated.owner;
        }
      }
      if (!resolvedOwner && account) {
        resolvedOwner = validateOwnerSegment(account);
      }
      if (!resolvedOwner) {
        const owners = await listGitHubOwners({
          account,
          ghRunner,
          ghPath: params.ghPath,
          token: params.token,
        });
        resolvedOwner = owners[0]?.login;
      }
      if (!resolvedOwner) {
        throw new Error('Could not determine GitHub repository owner after gh repo create.');
      }
    } else {
      resolvedOwner = resolvedOwner ?? (account ? validateOwnerSegment(account) : 'local');
    }

    const repoUrl = `https://${GITHUB_HOST}/${resolvedOwner}/${repoName}.git`;
    const remoteTarget = params.remoteUrlOverride ?? repoUrl;

    await upsertOriginRemote(projectDir, remoteTarget, gitRunner);

    recordProjectGitHubMetadata(
      safeId,
      {
        repoUrl,
        defaultBranch: branch,
        ...(account ? { githubAccount: account } : {}),
      },
      params.dataRoot,
    );

    await gitRunner(projectDir, ['push', '-u', 'origin', branch], {
      env: authEnv,
      replaceEnv: true,
    });

    return {
      projectId: safeId,
      owner: resolvedOwner,
      name: repoName,
      repoUrl,
      branch,
      pushed: true,
    };
  });
}

/**
 * Connect an existing folder project to an existing GitHub repository and optionally fetch `origin`.
 */
export async function connectExistingGitHubRepo(
  params: ConnectExistingGitHubRepoParams,
): Promise<ConnectExistingGitHubRepoResult> {
  const safeId = sanitizeId(params.projectId);
  if (!safeId || !isFolderProject(safeId, params.dataRoot)) {
    throw new Error(`Project "${params.projectId}" was not found as a folder project.`);
  }

  const parsedSlug = params.remoteUrlOverride
    ? tryParseGitHubRepoSlug(params.repo)
    : parseGitHubRepoSlug(params.repo);

  const repoUrl = parsedSlug?.httpsUrl ?? params.remoteUrlOverride!;
  const remoteTarget = params.remoteUrlOverride ?? parsedSlug!.httpsUrl;
  const gitRunner = params.gitRunner ?? runGit;
  const account = params.account?.trim() || undefined;

  return withProjectGitLock(safeId, async () => {
    const projectDir = getProjectDir(safeId, params.dataRoot);
    ensureProjectScaffold(projectDir);
    ensureLocalStateJson(projectDir);

    if (!fs.existsSync(path.join(projectDir, '.git'))) {
      await gitRunner(projectDir, ['init', '-b', 'main']);
    }

    await upsertOriginRemote(projectDir, remoteTarget, gitRunner);

    const shouldFetch = params.fetchAfterConnect !== false;
    if (shouldFetch) {
      const authEnv = await resolveGitHubEnv(account, params);
      await gitRunner(projectDir, ['fetch', 'origin'], {
        env: authEnv,
        replaceEnv: true,
      });
    }

    const branch = await getCurrentBranch(projectDir, gitRunner);

    recordProjectGitHubMetadata(
      safeId,
      {
        repoUrl,
        defaultBranch: branch,
        ...(account ? { githubAccount: account } : {}),
      },
      params.dataRoot,
    );

    return {
      projectId: safeId,
      owner: parsedSlug?.owner ?? null,
      name: parsedSlug?.name ?? null,
      repoUrl,
      remoteUrl: remoteTarget,
      branch,
      fetched: shouldFetch,
    };
  });
}

function generateUniqueProjectId(dataRoot?: string): string {
  for (let i = 0; i < 8; i++) {
    const candidate = `proj-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const candidateDir = getProjectDir(candidate, dataRoot);
    if (!fs.existsSync(candidateDir)) {
      return candidate;
    }
  }
  throw new Error('Failed to generate a unique project ID.');
}

/**
 * Hardened-clone a GitHub repository into `<projectsDir>/<projectId>` and initialize Revyme folder metadata.
 */
export async function cloneGitHubRepoAsProject(
  params: CloneGitHubRepoAsProjectParams,
): Promise<CloneGitHubRepoAsProjectResult> {
  const parsedSlug = params.remoteUrlOverride
    ? tryParseGitHubRepoSlug(params.repo)
    : parseGitHubRepoSlug(params.repo);

  const repoUrl = parsedSlug?.httpsUrl ?? params.remoteUrlOverride!;
  const cloneUrl = params.remoteUrlOverride ?? parsedSlug!.httpsUrl;

  let safeId: string;
  if (params.projectId !== undefined) {
    safeId = sanitizeId(params.projectId);
    if (!safeId) {
      throw new Error(`Invalid projectId: "${params.projectId}"`);
    }
  } else {
    safeId = generateUniqueProjectId(params.dataRoot);
  }

  const gitRunner = params.gitRunner ?? runGit;
  const account = params.account?.trim() || undefined;
  const destDir = getProjectDir(safeId, params.dataRoot);
  const projectsParentDir = path.dirname(destDir);
  fs.mkdirSync(projectsParentDir, { recursive: true });

  return withProjectGitLock(safeId, async () => {
    if (fs.existsSync(destDir)) {
      throw new Error(`Project directory already exists for "${safeId}".`);
    }

    const authEnv = await resolveGitHubEnv(account, params);
    const { projectsDir } = getDataDirs(params.dataRoot);
    const workspaceEntryPath = path.join(projectsDir, '.revyme-workspace', 'projects', `${safeId}.json`);
    let wroteWorkspaceEntry = false;

    try {
      await gitRunner(
        projectsParentDir,
        ['clone', '--no-recurse-submodules', '-c', 'core.fsmonitor=false', '--', cloneUrl, destDir],
        {
          env: {
            ...authEnv,
            GIT_ALLOW_PROTOCOL: params.allowedProtocols ?? DEFAULT_CLONE_PROTOCOLS,
          },
          replaceEnv: true,
        },
      );

      const branch = await getCurrentBranch(destDir, gitRunner);
      const projectJsonPath = path.join(destDir, '.revyme', 'project.json');
      const hasProjectJson = fs.existsSync(projectJsonPath);
      const existingMeta = hasProjectJson ? readJsonSafe<Record<string, unknown>>(projectJsonPath) : null;

      ensureLocalStateJson(destDir);

      if (!hasProjectJson) {
        ensureProjectScaffold(destDir);
        const derivedName =
          params.projectName?.trim() ||
          parsedSlug?.name ||
          'Imported Project';
        const minimalMeta: Record<string, unknown> = {
          id: safeId,
          name: derivedName,
          folderId: params.folderId ?? null,
          format: 'revyme-v1',
          settings: {},
          createdAt: Date.now(),
          mainBranchId: branch,
          repoUrl,
          defaultBranch: branch,
        };
        if (account) {
          minimalMeta.githubAccount = account;
        }
        writeJsonAtomicSync(projectJsonPath, minimalMeta);
      }

      const project = readFolderProject(safeId, params.dataRoot);
      if (!project) {
        throw new Error(`Cloned repository at "${destDir}" could not be loaded as a folder project.`);
      }

      const workspaceMetaName =
        params.projectName?.trim() ||
        (typeof existingMeta?.name === 'string' && existingMeta.name.trim()
          ? existingMeta.name.trim()
          : parsedSlug?.name || 'Imported Project');

      const workspacePayload: Record<string, unknown> = {
        id: safeId,
        name: workspaceMetaName,
        folderId:
          params.folderId !== undefined
            ? params.folderId
            : (existingMeta?.folderId ?? null),
        repoUrl,
        defaultBranch: branch,
      };
      if (account) {
        workspacePayload.githubAccount = account;
      } else if (typeof existingMeta?.githubAccount === 'string') {
        workspacePayload.githubAccount = existingMeta.githubAccount;
      }
      writeJsonAtomicSync(workspaceEntryPath, workspacePayload);
      wroteWorkspaceEntry = true;

      return {
        projectId: safeId,
        projectDir: destDir,
        repoUrl,
        branch,
        project,
      };
    } catch (error) {
      if (wroteWorkspaceEntry && fs.existsSync(workspaceEntryPath)) {
        try {
          fs.unlinkSync(workspaceEntryPath);
        } catch {
          // ignore cleanup failure
        }
      }
      if (fs.existsSync(destDir)) {
        fs.rmSync(destDir, { recursive: true, force: true });
      }
      throw error;
    }
  });
}
