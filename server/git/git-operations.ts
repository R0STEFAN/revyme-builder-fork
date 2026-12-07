import fs from 'node:fs';
import path from 'node:path';
import {
  ensureProjectScaffold,
  getProjectDir,
  isFolderProject,
  sanitizeId,
  sanitizeRelativeProjectPath,
} from '../folder-storage';
import { type GitCommitEntry } from './git-history';
import {
  tryMergeOrCollectConflicts,
  type ConflictFileEntry,
} from './git-conflicts';
import {
  dropParkedStashesForBranch,
  getCommitIdentityConfig,
  listParkedBranches,
  parkBranchChanges,
  unparkBranchChanges,
  validateBranchRef,
} from './git-parking';
import { runGit, withProjectGitLock } from './git-tools';
import { buildGitHubChildEnv } from './github-auth';

const RECORD_SEP = '\x1e';
const FIELD_SEP = '\x1f';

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

export interface ProjectBranchInfo {
  name: string;
  current: boolean;
  upstream: string | null;
  parked: boolean;
  ahead: number;
  behind: number;
}

export interface CommitChangesOptions {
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

export interface PushBranchOptions {
  branch?: string;
  forceWithLease?: boolean;
}

export interface PullBranchOptions {
  noFastForward?: boolean;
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

function requireFolderProjectDir(projectId: string, dataRoot?: string): { safeId: string; projectDir: string } {
  const safeId = sanitizeId(String(projectId ?? '').trim());
  if (!safeId || !isFolderProject(safeId, dataRoot)) {
    throw new Error(`Project "${projectId}" not found as a folder project.`);
  }
  return { safeId, projectDir: getProjectDir(safeId, dataRoot) };
}

function requireInitializedGitRepo(projectId: string, dataRoot?: string): string {
  const { projectDir } = requireFolderProjectDir(projectId, dataRoot);
  if (!fs.existsSync(path.join(projectDir, '.git'))) {
    throw new Error(`Project "${projectId}" does not have an initialized Git repository.`);
  }
  return projectDir;
}

function readProjectMetaJson(projectDir: string): Record<string, any> {
  const metaPath = path.join(projectDir, '.revyme', 'project.json');
  if (!fs.existsSync(metaPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, any>;
  } catch {
    return {};
  }
}

async function assertValidBranchName(projectDir: string, branch: string): Promise<string> {
  const valid = validateBranchRef(branch);
  const res = await runGit(projectDir, ['check-ref-format', '--branch', valid], {
    allowNonZero: true,
  });
  if (res.exitCode !== 0) {
    throw new Error(`Invalid branch name "${branch}".`);
  }
  return valid;
}

async function getCurrentBranchName(projectDir: string): Promise<string> {
  const sym = await runGit(projectDir, ['symbolic-ref', '--short', 'HEAD'], { allowNonZero: true });
  if (sym.exitCode === 0 && sym.stdout.trim()) {
    return sym.stdout.trim();
  }
  const abbrev = await runGit(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowNonZero: true });
  const trimmed = abbrev.stdout.trim();
  if (abbrev.exitCode === 0 && trimmed && trimmed !== 'HEAD') {
    return trimmed;
  }
  return 'main';
}

async function hasHeadCommit(projectDir: string): Promise<boolean> {
  const res = await runGit(projectDir, ['rev-parse', '--verify', '--quiet', 'HEAD'], {
    allowNonZero: true,
  });
  return res.exitCode === 0 && Boolean(res.stdout.trim());
}

function mapPorcelainStatus(xy: string): string {
  if (xy === '??') return 'untracked';
  if (xy.includes('U') || xy === 'AA' || xy === 'DD') return 'unmerged';
  const code = xy[1] !== ' ' ? xy[1] : xy[0];
  switch (code) {
    case 'M':
      return 'modified';
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    default:
      return code || 'modified';
  }
}

function parsePorcelainStatusZ(stdout: string): GitWorkingTreeChange[] {
  if (!stdout) return [];
  const tokens = stdout.split('\0');
  const changes: GitWorkingTreeChange[] = [];
  let i = 0;

  while (i < tokens.length) {
    const entry = tokens[i];
    if (!entry) {
      i++;
      continue;
    }
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    const x = xy[0] ?? ' ';
    const y = xy[1] ?? ' ';

    const isRenameOrCopy = x === 'R' || x === 'C' || y === 'R' || y === 'C';
    if (isRenameOrCopy) {
      i += 2;
    } else {
      i += 1;
    }

    if (!filePath) continue;
    changes.push({
      path: filePath,
      status: mapPorcelainStatus(xy),
      staged: x !== ' ' && x !== '?',
      unstaged: y !== ' ',
    });
  }

  return changes;
}

function parseAheadBehindTrack(track: string): { ahead: number; behind: number } {
  const aheadMatch = track.match(/ahead\s+(\d+)/i);
  const behindMatch = track.match(/behind\s+(\d+)/i);
  return {
    ahead: aheadMatch ? Number.parseInt(aheadMatch[1], 10) : 0,
    behind: behindMatch ? Number.parseInt(behindMatch[1], 10) : 0,
  };
}

async function resolveUpstreamRef(
  projectDir: string,
  branch: string,
): Promise<{ ref: string; displayName: string } | null> {
  const upRes = await runGit(
    projectDir,
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
    { allowNonZero: true },
  );
  if (upRes.exitCode === 0 && upRes.stdout.trim()) {
    const name = upRes.stdout.trim();
    return { ref: '@{upstream}', displayName: name };
  }

  const originCandidate = `refs/remotes/origin/${branch}`;
  const originCheck = await runGit(projectDir, ['show-ref', '--verify', '--quiet', originCandidate], {
    allowNonZero: true,
  });
  if (originCheck.exitCode === 0) {
    return { ref: `origin/${branch}`, displayName: `origin/${branch}` };
  }
  return null;
}

async function getAheadBehindCounts(
  projectDir: string,
  upstreamRef: string | null,
): Promise<{ ahead: number; behind: number }> {
  if (!upstreamRef || !(await hasHeadCommit(projectDir))) {
    return { ahead: 0, behind: 0 };
  }
  const countsRes = await runGit(
    projectDir,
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

function parseLogRecords(stdout: string): GitCommitEntry[] {
  if (!stdout) return [];
  const entries: GitCommitEntry[] = [];
  for (const rawRecord of stdout.split(RECORD_SEP)) {
    const record = rawRecord.replace(/\r?\n$/, '');
    if (!record) continue;
    const [
      sha = '',
      shortSha = '',
      message = '',
      authorName = '',
      authorEmail = '',
      authoredAt = '',
      parentsRaw = '',
    ] = record.split(FIELD_SEP);
    if (!sha) continue;
    entries.push({
      sha,
      shortSha,
      message,
      authorName,
      authorEmail,
      authoredAt,
      parents: parentsRaw ? parentsRaw.split(' ').filter(Boolean) : [],
    });
  }
  return entries;
}

/**
 * Inspect Git status, upstream tracking counts, working tree changes, and parked branches for a project.
 */
export async function getProjectGitStatus(
  projectId: string,
  dataRoot?: string,
): Promise<ProjectGitStatus> {
  return withProjectGitLock(projectId, async () => {
    const { projectDir } = requireFolderProjectDir(projectId, dataRoot);
    const meta = readProjectMetaJson(projectDir);
    const githubAccount = typeof meta.githubAccount === 'string' ? meta.githubAccount : null;
    let repoUrl: string | null = typeof meta.repoUrl === 'string' ? meta.repoUrl : null;

    if (!fs.existsSync(path.join(projectDir, '.git'))) {
      return {
        initialized: false,
        branch: typeof meta.mainBranchId === 'string' && meta.mainBranchId ? meta.mainBranchId : 'main',
        upstream: null,
        ahead: 0,
        behind: 0,
        clean: true,
        changes: [],
        parkedBranches: [],
        repoUrl,
        githubAccount,
      };
    }

    if (!repoUrl) {
      const originRes = await runGit(projectDir, ['remote', 'get-url', 'origin'], { allowNonZero: true });
      if (originRes.exitCode === 0 && originRes.stdout.trim()) {
        repoUrl = originRes.stdout.trim();
      }
    }

    const branch = await getCurrentBranchName(projectDir);
    const upstreamInfo = await resolveUpstreamRef(projectDir, branch);
    const { ahead, behind } = await getAheadBehindCounts(projectDir, upstreamInfo?.ref ?? null);

    const statusRes = await runGit(projectDir, ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '-uall']);
    const changes = parsePorcelainStatusZ(statusRes.stdout);
    const parked = await listParkedBranches(projectDir);

    return {
      initialized: true,
      branch,
      upstream: upstreamInfo?.displayName ?? null,
      ahead,
      behind,
      clean: changes.length === 0,
      changes,
      parkedBranches: parked.map((p) => p.branch),
      repoUrl,
      githubAccount,
    };
  });
}

/**
 * Initialize a `.git` repository on `main`, ensure scaffold files, and create an initial commit if unborn.
 */
export async function initProjectGit(
  projectId: string,
  dataRoot?: string,
): Promise<{ initialized: true; branch: string; sha: string }> {
  return withProjectGitLock(projectId, async () => {
    const { projectDir } = requireFolderProjectDir(projectId, dataRoot);
    ensureProjectScaffold(projectDir);
    fs.mkdirSync(path.join(projectDir, '.revyme', 'local'), { recursive: true });

    if (!fs.existsSync(path.join(projectDir, '.git'))) {
      await runGit(projectDir, ['init', '-b', 'main']);
    }

    if (!(await hasHeadCommit(projectDir))) {
      await runGit(projectDir, ['add', '-A']);
      const extraConfig = await getCommitIdentityConfig(projectDir);
      await runGit(projectDir, ['commit', '--allow-empty', '-m', 'Initial commit'], {
        extraConfig,
      });
    }

    const branch = await getCurrentBranchName(projectDir);
    const sha = (await runGit(projectDir, ['rev-parse', 'HEAD'])).stdout.trim();
    return { initialized: true, branch, sha };
  });
}

/**
 * List local Git branches along with current indicator, upstream, parked status, and ahead/behind counts.
 */
export async function listProjectBranches(
  projectId: string,
  dataRoot?: string,
): Promise<ProjectBranchInfo[]> {
  return withProjectGitLock(projectId, async () => {
    const projectDir = requireInitializedGitRepo(projectId, dataRoot);
    const parked = await listParkedBranches(projectDir);
    const parkedSet = new Set(parked.map((p) => p.branch));

    const res = await runGit(projectDir, [
      'for-each-ref',
      '--format=%(refname:short)%1f%(HEAD)%1f%(upstream:short)%1f%(upstream:track)',
      'refs/heads',
    ]);

    const branches: ProjectBranchInfo[] = [];
    for (const line of res.stdout.split(/\r?\n/)) {
      if (!line) continue;
      const [name = '', headFlag = '', upstream = '', track = ''] = line.split(FIELD_SEP);
      if (!name) continue;
      const { ahead, behind } = parseAheadBehindTrack(track);
      branches.push({
        name,
        current: headFlag.trim() === '*',
        upstream: upstream.trim() || null,
        parked: parkedSet.has(name),
        ahead,
        behind,
      });
    }

    if (branches.length === 0) {
      const current = await getCurrentBranchName(projectDir);
      branches.push({
        name: current,
        current: true,
        upstream: null,
        parked: parkedSet.has(current),
        ahead: 0,
        behind: 0,
      });
    }

    return branches;
  });
}

/**
 * Auto-park uncommitted work on the active branch if dirty, then create and check out `name`.
 */
export async function createProjectBranch(
  projectId: string,
  name: string,
  fromBranch?: string,
  dataRoot?: string,
): Promise<{ branch: string; fromBranch: string; parkedPrevious: boolean }> {
  validateBranchRef(name);
  if (fromBranch !== undefined) {
    validateBranchRef(fromBranch);
  }

  return withProjectGitLock(projectId, async () => {
    const projectDir = requireInitializedGitRepo(projectId, dataRoot);
    const validName = await assertValidBranchName(projectDir, name);

    if (!(await hasHeadCommit(projectDir))) {
      throw new Error('Cannot create a branch before an initial commit exists.');
    }

    const existsRes = await runGit(
      projectDir,
      ['show-ref', '--verify', '--quiet', `refs/heads/${validName}`],
      { allowNonZero: true },
    );
    if (existsRes.exitCode === 0) {
      throw new Error(`Branch "${validName}" already exists.`);
    }

    let validFrom: string | undefined;
    if (fromBranch !== undefined) {
      validFrom = await assertValidBranchName(projectDir, fromBranch);
      const fromRes = await runGit(
        projectDir,
        ['show-ref', '--verify', '--quiet', `refs/heads/${validFrom}`],
        { allowNonZero: true },
      );
      if (fromRes.exitCode !== 0) {
        throw new Error(`Source branch "${validFrom}" does not exist.`);
      }
    }

    const currentBranch = await getCurrentBranchName(projectDir);
    const parkRes = await parkBranchChanges(projectDir, currentBranch);

    const args = ['checkout', '-b', validName];
    if (validFrom) {
      args.push(validFrom);
    }
    try {
      await runGit(projectDir, args);
    } catch (err) {
      if (parkRes.parked) {
        await unparkBranchChanges(projectDir, currentBranch).catch(() => {});
      }
      throw err;
    }

    return {
      branch: validName,
      fromBranch: validFrom ?? currentBranch,
      parkedPrevious: parkRes.parked,
    };
  });
}

/**
 * Switch to `targetBranch`, auto-parking uncommitted work on the current branch and unparking `targetBranch`.
 */
export async function switchProjectBranch(
  projectId: string,
  targetBranch: string,
  dataRoot?: string,
): Promise<{ branch: string; parkedPrevious: boolean; unparkedTarget: boolean; hadConflicts?: boolean }> {
  validateBranchRef(targetBranch);

  return withProjectGitLock(projectId, async () => {
    const projectDir = requireInitializedGitRepo(projectId, dataRoot);
    const validTarget = await assertValidBranchName(projectDir, targetBranch);

    const targetExists = await runGit(
      projectDir,
      ['show-ref', '--verify', '--quiet', `refs/heads/${validTarget}`],
      { allowNonZero: true },
    );
    if (targetExists.exitCode !== 0) {
      throw new Error(`Branch "${validTarget}" does not exist.`);
    }

    const currentBranch = await getCurrentBranchName(projectDir);
    if (currentBranch === validTarget) {
      return { branch: validTarget, parkedPrevious: false, unparkedTarget: false };
    }

    const parkRes = await parkBranchChanges(projectDir, currentBranch);
    try {
      await runGit(projectDir, ['checkout', validTarget]);
    } catch (err) {
      if (parkRes.parked) {
        await unparkBranchChanges(projectDir, currentBranch).catch(() => {});
      }
      throw err;
    }

    const unparkRes = await unparkBranchChanges(projectDir, validTarget);
    return {
      branch: validTarget,
      parkedPrevious: parkRes.parked,
      unparkedTarget: unparkRes.restored,
      ...(unparkRes.hadConflicts ? { hadConflicts: true } : {}),
    };
  });
}

/**
 * Delete a non-main, non-active local branch and drop any parked stash associated with it.
 */
export async function deleteProjectBranch(
  projectId: string,
  branchName: string,
  force = false,
  dataRoot?: string,
): Promise<{ deleted: true; branch: string }> {
  validateBranchRef(branchName);

  return withProjectGitLock(projectId, async () => {
    const projectDir = requireInitializedGitRepo(projectId, dataRoot);
    const validBranch = await assertValidBranchName(projectDir, branchName);
    const meta = readProjectMetaJson(projectDir);
    const mainBranchId =
      typeof meta.mainBranchId === 'string' && meta.mainBranchId ? meta.mainBranchId : 'main';

    if (validBranch === 'main' || validBranch === mainBranchId) {
      throw new Error(`Cannot delete protected branch "${validBranch}".`);
    }

    const currentBranch = await getCurrentBranchName(projectDir);
    if (validBranch === currentBranch) {
      throw new Error(`Cannot delete currently checked-out branch "${validBranch}".`);
    }

    const existsRes = await runGit(
      projectDir,
      ['show-ref', '--verify', '--quiet', `refs/heads/${validBranch}`],
      { allowNonZero: true },
    );
    if (existsRes.exitCode !== 0) {
      throw new Error(`Branch "${validBranch}" does not exist.`);
    }

    await runGit(projectDir, ['branch', force ? '-D' : '-d', validBranch]);
    await dropParkedStashesForBranch(projectDir, validBranch);

    return { deleted: true, branch: validBranch };
  });
}

/**
 * Stage selected paths (or all changes) safely with `--literal-pathspecs` and create a commit.
 */
export async function commitProjectChanges(
  projectId: string,
  opts: CommitChangesOptions,
  dataRoot?: string,
): Promise<CommitChangesResult> {
  const trimmedMessage = typeof opts?.message === 'string' ? opts.message.trim() : '';
  if (!trimmedMessage) {
    throw new Error('Commit message must be a non-empty string.');
  }

  let sanitizedPaths: string[] | undefined;
  if (opts?.paths !== undefined) {
    if (!Array.isArray(opts.paths) || opts.paths.length === 0) {
      throw new Error('paths must be a non-empty array when provided.');
    }
    sanitizedPaths = opts.paths.map((p) => sanitizeRelativeProjectPath(p));
  }

  return withProjectGitLock(projectId, async () => {
    const projectDir = requireInitializedGitRepo(projectId, dataRoot);
    const branch = await getCurrentBranchName(projectDir);

    if (sanitizedPaths) {
      await runGit(
        projectDir,
        ['--literal-pathspecs', 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'],
        { stdin: sanitizedPaths.join('\0') },
      );
    } else if (opts.all !== false) {
      await runGit(projectDir, ['add', '-A']);
    }

    const hadHead = await hasHeadCommit(projectDir);
    if (hadHead) {
      const diffCheck = await runGit(projectDir, ['diff', '--cached', '--quiet'], {
        allowNonZero: true,
      });
      if (diffCheck.exitCode === 0) {
        throw new Error('Nothing to commit: no staged changes.');
      }
    } else {
      const stagedFiles = await runGit(projectDir, ['ls-files', '-z']);
      if (!stagedFiles.stdout) {
        throw new Error('Nothing to commit: no staged changes.');
      }
    }

    const extraConfig = await getCommitIdentityConfig(projectDir);
    await runGit(projectDir, ['commit', '-m', trimmedMessage], { extraConfig });

    const sha = (await runGit(projectDir, ['rev-parse', 'HEAD'])).stdout.trim();
    const shortSha = (await runGit(projectDir, ['rev-parse', '--short', sha])).stdout.trim() || sha.slice(0, 7);
    const committedTreeRes = await runGit(projectDir, [
      '--literal-pathspecs',
      'diff-tree',
      '--root',
      '--no-commit-id',
      '--name-only',
      '-r',
      '-z',
      sha,
    ]);
    const filesCommitted = committedTreeRes.stdout.split('\0').filter(Boolean);

    return {
      sha,
      shortSha,
      message: trimmedMessage,
      branch,
      filesCommitted,
    };
  });
}

/**
 * Fetch `origin` with `--prune` using transient GitHub credentials for the project's linked account.
 */
export async function fetchProjectRemote(
  projectId: string,
  dataRoot?: string,
): Promise<{ fetched: true; remote: string }> {
  return withProjectGitLock(projectId, async () => {
    const projectDir = requireInitializedGitRepo(projectId, dataRoot);
    const meta = readProjectMetaJson(projectDir);
    const githubAccount = typeof meta.githubAccount === 'string' ? meta.githubAccount : undefined;

    const remoteCheck = await runGit(projectDir, ['remote', 'get-url', 'origin'], {
      allowNonZero: true,
    });
    if (remoteCheck.exitCode !== 0) {
      throw new Error('Remote "origin" is not configured for this project.');
    }

    const authEnv = await buildGitHubChildEnv(githubAccount);
    await runGit(projectDir, ['fetch', 'origin', '--prune'], {
      env: authEnv,
      replaceEnv: true,
    });

    return { fetched: true, remote: 'origin' };
  });
}

/**
 * List incoming commits from upstream (`HEAD..@{upstream}` or `HEAD..origin/<branch>`) and ahead/behind counts.
 */
export async function getIncomingCommits(
  projectId: string,
  dataRoot?: string,
): Promise<{
  branch: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  commits: GitCommitEntry[];
}> {
  return withProjectGitLock(projectId, async () => {
    const projectDir = requireInitializedGitRepo(projectId, dataRoot);
    const branch = await getCurrentBranchName(projectDir);
    const upstreamInfo = await resolveUpstreamRef(projectDir, branch);

    if (!upstreamInfo || !(await hasHeadCommit(projectDir))) {
      return {
        branch,
        upstream: upstreamInfo?.displayName ?? null,
        ahead: 0,
        behind: 0,
        commits: [],
      };
    }

    const { ahead, behind } = await getAheadBehindCounts(projectDir, upstreamInfo.ref);
    const logRes = await runGit(projectDir, [
      'log',
      '--format=%x1e%H%x1f%h%x1f%s%x1f%an%x1f%ae%x1f%aI%x1f%P',
      `HEAD..${upstreamInfo.ref}`,
    ]);

    return {
      branch,
      upstream: upstreamInfo.displayName,
      ahead,
      behind,
      commits: parseLogRecords(logRes.stdout),
    };
  });
}

/**
 * Push the active (or specified) branch to `origin` with `-u` using transient GitHub credentials.
 */
export async function pushProjectBranch(
  projectId: string,
  opts?: PushBranchOptions,
  dataRoot?: string,
): Promise<{ pushed: true; branch: string; remote: string }> {
  if (opts?.branch !== undefined) {
    validateBranchRef(opts.branch);
  }

  return withProjectGitLock(projectId, async () => {
    const projectDir = requireInitializedGitRepo(projectId, dataRoot);
    const branch = opts?.branch
      ? await assertValidBranchName(projectDir, opts.branch)
      : await getCurrentBranchName(projectDir);
    const meta = readProjectMetaJson(projectDir);
    const githubAccount = typeof meta.githubAccount === 'string' ? meta.githubAccount : undefined;

    const authEnv = await buildGitHubChildEnv(githubAccount);
    const args = ['push', '-u', 'origin', branch];
    if (opts?.forceWithLease) {
      args.splice(1, 0, '--force-with-lease');
    }

    await runGit(projectDir, args, {
      env: authEnv,
      replaceEnv: true,
    });

    return { pushed: true, branch, remote: 'origin' };
  });
}

/**
 * Fetch `origin` and merge upstream changes into the active branch, aborting immediately on conflicts
 * so zero conflict markers are ever left on disk.
 */
export async function pullProjectBranch(
  projectId: string,
  opts?: PullBranchOptions,
  dataRoot?: string,
): Promise<PullBranchResult> {
  return withProjectGitLock(projectId, async () => {
    const projectDir = requireInitializedGitRepo(projectId, dataRoot);
    const meta = readProjectMetaJson(projectDir);
    const githubAccount = typeof meta.githubAccount === 'string' ? meta.githubAccount : undefined;
    const branch = await getCurrentBranchName(projectDir);

    const authEnv = await buildGitHubChildEnv(githubAccount);
    await runGit(projectDir, ['fetch', 'origin', '--prune'], {
      env: authEnv,
      replaceEnv: true,
    });

    const upstreamInfo = await resolveUpstreamRef(projectDir, branch);
    if (!upstreamInfo) {
      throw new Error(`No upstream tracking branch found for "${branch}".`);
    }

    const beforeHeadRes = await runGit(projectDir, ['rev-parse', '--verify', '--quiet', 'HEAD'], {
      allowNonZero: true,
    });
    const beforeHead = beforeHeadRes.exitCode === 0 ? beforeHeadRes.stdout.trim() : null;

    const parkRes = beforeHead ? await parkBranchChanges(projectDir, branch) : { parked: false, stashRef: null };
    try {
      const mergeRes = await tryMergeOrCollectConflicts(projectDir, upstreamInfo.ref, {
        noFastForward: opts?.noFastForward,
        commitMessage: `Merge ${upstreamInfo.displayName} into ${branch}`,
      });

      if (!mergeRes.merged) {
        let unparkHadConflicts = false;
        if (parkRes.parked) {
          const unparkRes = await unparkBranchChanges(projectDir, branch);
          unparkHadConflicts = unparkRes.hadConflicts;
        }
        return {
          updated: false,
          merged: false,
          conflicts: mergeRes.conflicts,
          ...(unparkHadConflicts ? { unparkHadConflicts: true } : {}),
        };
      }

      let unparkHadConflicts = false;
      if (parkRes.parked) {
        const unparkRes = await unparkBranchChanges(projectDir, branch);
        unparkHadConflicts = unparkRes.hadConflicts;
      }

      return {
        updated: Boolean(mergeRes.commitSha && mergeRes.commitSha !== beforeHead),
        merged: true,
        commitSha: mergeRes.commitSha,
        ...(unparkHadConflicts ? { unparkHadConflicts: true } : {}),
      };
    } catch (err) {
      if (parkRes.parked) {
        await unparkBranchChanges(projectDir, branch).catch(() => {});
      }
      throw err;
    }
  });
}

/**
 * Merge `sourceBranch` into the active branch, aborting immediately on conflicts so zero conflict markers stay on disk.
 */
export async function mergeProjectBranch(
  projectId: string,
  sourceBranch: string,
  dataRoot?: string,
): Promise<MergeBranchResult> {
  validateBranchRef(sourceBranch);

  return withProjectGitLock(projectId, async () => {
    const projectDir = requireInitializedGitRepo(projectId, dataRoot);
    const validSource = await assertValidBranchName(projectDir, sourceBranch);

    const existsRes = await runGit(
      projectDir,
      ['show-ref', '--verify', '--quiet', `refs/heads/${validSource}`],
      { allowNonZero: true },
    );
    if (existsRes.exitCode !== 0) {
      throw new Error(`Branch "${validSource}" does not exist.`);
    }

    const currentBranch = await getCurrentBranchName(projectDir);
    const parkRes = await parkBranchChanges(projectDir, currentBranch);
    try {
      const mergeRes = await tryMergeOrCollectConflicts(projectDir, validSource, {
        commitMessage: `Merge ${validSource} into ${currentBranch}`,
      });
      let unparkHadConflicts = false;
      if (parkRes.parked) {
        const unparkRes = await unparkBranchChanges(projectDir, currentBranch);
        unparkHadConflicts = unparkRes.hadConflicts;
      }
      return {
        ...mergeRes,
        ...(unparkHadConflicts ? { unparkHadConflicts: true } : {}),
      };
    } catch (err) {
      if (parkRes.parked) {
        await unparkBranchChanges(projectDir, currentBranch).catch(() => {});
      }
      throw err;
    }
  });
}
