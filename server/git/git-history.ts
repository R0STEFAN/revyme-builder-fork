import fs from 'node:fs';
import path from 'node:path';
import {
  getProjectDir,
  isFolderProject,
  sanitizeRelativeProjectPath,
} from '../folder-storage';
import { GitCommandError, runGit, withProjectGitLock } from './git-tools';

const COMMIT_SHA_RE = /^[0-9a-fA-F]{4,64}$/;
const RECORD_SEP = '\x1e';
const FIELD_SEP = '\x1f';
const DEFAULT_HISTORY_LIMIT = 50;
const MIN_HISTORY_LIMIT = 1;
const MAX_HISTORY_LIMIT = 500;
const FALLBACK_AUTHOR_NAME = 'Revyme';
const FALLBACK_AUTHOR_EMAIL = 'revyme@local';

export interface GitCommitEntry {
  sha: string;
  shortSha: string;
  message: string;
  authorName: string;
  authorEmail: string;
  authoredAt: string;
  parents: string[];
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

export class GitHistoryError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(`${code}: ${message}`);
    this.name = 'GitHistoryError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Validate a commit SHA reference (4..64 hex characters) to prevent flag or ref injection.
 */
export function validateCommitRef(sha: string): string {
  if (typeof sha !== 'string' || !COMMIT_SHA_RE.test(sha)) {
    throw new GitHistoryError(
      'INVALID_SHA',
      `Invalid commit SHA "${String(sha)}": expected 4 to 64 hexadecimal characters.`,
      400,
    );
  }
  return sha;
}

function validateBranchRef(branch: string): string {
  if (
    typeof branch !== 'string' ||
    branch.length === 0 ||
    branch.startsWith('-') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.endsWith('.') ||
    branch.endsWith('.lock') ||
    branch.includes('..') ||
    branch.includes('@{') ||
    /[\x00-\x20\x7f~^:?*\[\\]/.test(branch)
  ) {
    throw new GitHistoryError('INVALID_BRANCH', `Invalid branch reference "${String(branch)}".`, 400);
  }
  return branch;
}

function requireProjectGitRepo(projectId: string, dataRoot?: string): string {
  if (!isFolderProject(projectId, dataRoot)) {
    throw new GitHistoryError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
  }
  const projectDir = getProjectDir(projectId, dataRoot);
  if (!fs.existsSync(path.join(projectDir, '.git'))) {
    throw new GitHistoryError(
      'GIT_NOT_INITIALIZED',
      `Project "${projectId}" does not have a Git repository.`,
      400,
    );
  }
  return projectDir;
}

async function resolveCommitObject(
  projectDir: string,
  sha: string,
): Promise<{ resolvedSha: string; shortSha: string }> {
  const validSha = validateCommitRef(sha);
  const res = await runGit(projectDir, ['rev-parse', '--verify', '--quiet', `${validSha}^{commit}`], {
    allowNonZero: true,
  });
  const resolvedSha = res.stdout.trim();
  if (res.exitCode !== 0 || !resolvedSha) {
    throw new GitHistoryError('COMMIT_NOT_FOUND', `Commit "${validSha}" was not found.`, 404);
  }
  const shortRes = await runGit(projectDir, ['rev-parse', '--short', resolvedSha]);
  const shortSha = shortRes.stdout.trim() || resolvedSha.slice(0, 7);
  return { resolvedSha, shortSha };
}

async function getCommitIdentityConfig(
  projectDir: string,
): Promise<Array<readonly [string, string]>> {
  const extraConfig: Array<readonly [string, string]> = [];
  const nameRes = await runGit(projectDir, ['config', '--get', 'user.name'], {
    allowNonZero: true,
  });
  if (nameRes.exitCode !== 0 || !nameRes.stdout.trim()) {
    extraConfig.push(['user.name', FALLBACK_AUTHOR_NAME]);
  }
  const emailRes = await runGit(projectDir, ['config', '--get', 'user.email'], {
    allowNonZero: true,
  });
  if (emailRes.exitCode !== 0 || !emailRes.stdout.trim()) {
    extraConfig.push(['user.email', FALLBACK_AUTHOR_EMAIL]);
  }
  return extraConfig;
}

async function getCurrentBranchName(projectDir: string): Promise<string> {
  const symRes = await runGit(projectDir, ['symbolic-ref', '--short', 'HEAD'], {
    allowNonZero: true,
  });
  const symBranch = symRes.stdout.trim();
  if (symRes.exitCode === 0 && symBranch) {
    return symBranch;
  }
  const abbrevRes = await runGit(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD'], {
    allowNonZero: true,
  });
  const abbrev = abbrevRes.stdout.trim();
  return abbrev || 'HEAD';
}

function isProtectedRestorePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  return (
    normalized === '.revyme/local' ||
    normalized.startsWith('.revyme/local/') ||
    normalized === 'public/uploads' ||
    normalized.startsWith('public/uploads/')
  );
}

function clampHistoryLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return DEFAULT_HISTORY_LIMIT;
  }
  return Math.min(MAX_HISTORY_LIMIT, Math.max(MIN_HISTORY_LIMIT, Math.floor(limit)));
}

function parseGitLogRecords(stdout: string): GitCommitEntry[] {
  if (!stdout) return [];
  const entries: GitCommitEntry[] = [];
  const rawRecords = stdout.split(RECORD_SEP);

  for (const rawRecord of rawRecords) {
    const record = rawRecord.replace(/\r?\n$/, '');
    if (!record) continue;

    const fields = record.split(FIELD_SEP);
    if (fields.length < 7) continue;

    const [
      sha = '',
      shortSha = '',
      message = '',
      authorName = '',
      authorEmail = '',
      authoredAt = '',
      parentsRaw = '',
    ] = fields;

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

function parseNameStatusZ(tokens: string[]): GitCommitDiffFile[] {
  const files: GitCommitDiffFile[] = [];
  let i = 0;

  while (i < tokens.length) {
    const rawStatus = (tokens[i] ?? '').replace(/^[\r\n]+/, '').trim();
    if (!rawStatus) {
      i++;
      continue;
    }

    const code = rawStatus[0] ?? '';
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      if (oldPath !== undefined && newPath !== undefined) {
        files.push({ status: code, oldPath, path: newPath });
      }
      i += 3;
    } else {
      const filePath = tokens[i + 1];
      if (filePath !== undefined) {
        files.push({ status: code, path: filePath });
      }
      i += 2;
    }
  }

  return files;
}

/**
 * List commit history for a folder-backed project using `git log`, handling unborn repos cleanly.
 */
export async function getProjectGitHistory(
  projectId: string,
  opts?: GitHistoryOptions,
  dataRoot?: string,
): Promise<GitCommitEntry[]> {
  const branch = opts?.branch !== undefined ? validateBranchRef(opts.branch) : undefined;
  const normFilePath =
    opts?.filePath !== undefined ? sanitizeRelativeProjectPath(opts.filePath) : undefined;
  const limit = clampHistoryLimit(opts?.limit);

  return withProjectGitLock(projectId, async () => {
    const projectDir = requireProjectGitRepo(projectId, dataRoot);

    if (branch) {
      const refCheck = await runGit(
        projectDir,
        ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`],
        { allowNonZero: true },
      );
      if (refCheck.exitCode !== 0) {
        const headsRes = await runGit(projectDir, ['show-ref', '--heads'], {
          allowNonZero: true,
        });
        if (!headsRes.stdout.trim()) {
          return [];
        }
        throw new GitHistoryError('BRANCH_NOT_FOUND', `Branch "${branch}" was not found.`, 404);
      }
    } else {
      const headCheck = await runGit(projectDir, ['rev-parse', '--verify', '--quiet', 'HEAD'], {
        allowNonZero: true,
      });
      if (headCheck.exitCode !== 0) {
        return [];
      }
    }

    const args = [
      '--literal-pathspecs',
      'log',
      `--format=%x1e%H%x1f%h%x1f%s%x1f%an%x1f%ae%x1f%aI%x1f%P`,
      `--max-count=${limit}`,
    ];
    if (branch) {
      args.push(branch);
    }
    if (branch || normFilePath) {
      args.push('--');
    }
    if (normFilePath) {
      args.push(normFilePath);
    }

    const logRes = await runGit(projectDir, args, { allowNonZero: true });
    if (logRes.exitCode !== 0) {
      const errText = `${logRes.stderr}\n${logRes.stdout}`;
      if (/does not have any commits yet|bad default revision/i.test(errText)) {
        return [];
      }
      throw new GitCommandError({
        command: 'git',
        args,
        cwd: projectDir,
        exitCode: logRes.exitCode,
        stdout: logRes.stdout,
        stderr: logRes.stderr,
      });
    }

    return parseGitLogRecords(logRes.stdout);
  });
}

/**
 * Inspect metadata, changed file statuses, and unified diff patch for a specific commit SHA.
 */
export async function getCommitDiff(
  projectId: string,
  sha: string,
  dataRoot?: string,
): Promise<GitCommitDiff> {
  validateCommitRef(sha);

  return withProjectGitLock(projectId, async () => {
    const projectDir = requireProjectGitRepo(projectId, dataRoot);
    const { resolvedSha } = await resolveCommitObject(projectDir, sha);

    const statusRes = await runGit(projectDir, [
      '--literal-pathspecs',
      'show',
      '--root',
      '-m',
      '--first-parent',
      '-M',
      '--no-ext-diff',
      '--format=%x1e%H%x1f%h%x1f%s%x1f%an%x1f%ae%x1f%aI%x1e',
      '--name-status',
      '-z',
      resolvedSha,
    ]);

    const firstSep = statusRes.stdout.indexOf(RECORD_SEP);
    const secondSep =
      firstSep === -1 ? -1 : statusRes.stdout.indexOf(RECORD_SEP, firstSep + 1);
    if (firstSep === -1 || secondSep === -1) {
      throw new GitHistoryError('COMMIT_PARSE_ERROR', `Failed to parse commit "${resolvedSha}".`, 500);
    }

    const headerRaw = statusRes.stdout.slice(firstSep + 1, secondSep);
    const [
      fullSha = resolvedSha,
      shortSha = resolvedSha.slice(0, 7),
      message = '',
      authorName = '',
      authorEmail = '',
      authoredAt = '',
    ] = headerRaw.split(FIELD_SEP);

    const filesRaw = statusRes.stdout.slice(secondSep + 1);
    const files = parseNameStatusZ(filesRaw.split('\0'));

    const patchRes = await runGit(projectDir, [
      '--literal-pathspecs',
      'show',
      '--root',
      '-m',
      '--first-parent',
      '-M',
      '--no-ext-diff',
      '--format=',
      '--patch',
      resolvedSha,
    ]);

    return {
      sha: fullSha,
      shortSha,
      message,
      authorName,
      authorEmail,
      authoredAt,
      files,
      diff: patchRes.stdout,
    };
  });
}

/**
 * Non-destructively restore a single file from a historical commit into a new forward commit.
 */
export async function restoreFileFromCommit(
  projectId: string,
  sha: string,
  filePath: string,
  dataRoot?: string,
): Promise<RestoreFileResult> {
  validateCommitRef(sha);
  const normPath = sanitizeRelativeProjectPath(filePath);

  return withProjectGitLock(projectId, async () => {
    const projectDir = requireProjectGitRepo(projectId, dataRoot);
    const { resolvedSha, shortSha } = await resolveCommitObject(projectDir, sha);

    // Verify exact blob path exists in target commit tree
    const treeRes = await runGit(projectDir, [
      '--literal-pathspecs',
      'ls-tree',
      '-z',
      '--full-tree',
      resolvedSha,
      '--',
      normPath,
    ]);

    const hasBlob = treeRes.stdout
      .split('\0')
      .filter(Boolean)
      .some((entry) => {
        const tabIdx = entry.indexOf('\t');
        if (tabIdx === -1) return false;
        const meta = entry.slice(0, tabIdx).split(/\s+/);
        const entryType = meta[1];
        const entryPath = entry.slice(tabIdx + 1);
        return entryType === 'blob' && entryPath === normPath;
      });

    if (!hasBlob) {
      throw new GitHistoryError(
        'FILE_NOT_IN_COMMIT',
        `File "${normPath}" does not exist in commit ${shortSha}.`,
        404,
      );
    }

    await runGit(projectDir, ['--literal-pathspecs', 'checkout', resolvedSha, '--', normPath]);
    await runGit(projectDir, ['--literal-pathspecs', 'add', '--', normPath]);

    const diffCheck = await runGit(
      projectDir,
      ['--literal-pathspecs', 'diff', '--cached', '--quiet', '--', normPath],
      { allowNonZero: true },
    );

    if (diffCheck.exitCode === 0) {
      return {
        sha: resolvedSha,
        restoredFromSha: resolvedSha,
        shortSha,
        path: normPath,
        committed: false,
        commitSha: null,
      };
    }

    const extraConfig = await getCommitIdentityConfig(projectDir);
    await runGit(
      projectDir,
      ['--literal-pathspecs', 'commit', '-m', `Restore ${normPath} from ${shortSha}`, '--', normPath],
      { extraConfig },
    );
    const commitSha = (await runGit(projectDir, ['rev-parse', 'HEAD'])).stdout.trim();

    return {
      sha: resolvedSha,
      restoredFromSha: resolvedSha,
      shortSha,
      path: normPath,
      committed: true,
      commitSha,
    };
  });
}

/**
 * Non-destructively restore the entire tracked project tree to a historical commit via a forward commit,
 * preserving `.revyme/local/`, untracked `public/uploads/`, and the active branch HEAD.
 */
export async function restoreProjectFromCommit(
  projectId: string,
  sha: string,
  dataRoot?: string,
): Promise<RestoreProjectResult> {
  validateCommitRef(sha);

  return withProjectGitLock(projectId, async () => {
    const projectDir = requireProjectGitRepo(projectId, dataRoot);
    const { resolvedSha, shortSha } = await resolveCommitObject(projectDir, sha);
    const branch = await getCurrentBranchName(projectDir);

    const treeRes = await runGit(projectDir, [
      '--literal-pathspecs',
      'ls-tree',
      '-r',
      '-z',
      '--name-only',
      resolvedSha,
    ]);
    const targetFilesList = treeRes.stdout.split('\0').filter(Boolean);
    const targetFiles = new Set(targetFilesList);
    const filesToCheckout = targetFilesList.filter((relPath) => !isProtectedRestorePath(relPath));

    const trackedRes = await runGit(projectDir, ['--literal-pathspecs', 'ls-files', '-z']);
    const trackedFiles = trackedRes.stdout.split('\0').filter(Boolean);

    const filesToRemove = trackedFiles.filter(
      (relPath) => !targetFiles.has(relPath) && !isProtectedRestorePath(relPath),
    );

    if (filesToRemove.length > 0) {
      await runGit(
        projectDir,
        [
          '--literal-pathspecs',
          'rm',
          '-f',
          '--ignore-unmatch',
          '--pathspec-from-file=-',
          '--pathspec-file-nul',
        ],
        { stdin: filesToRemove.join('\0') },
      );
    }

    if (filesToCheckout.length > 0) {
      await runGit(
        projectDir,
        [
          '--literal-pathspecs',
          'checkout',
          resolvedSha,
          '--pathspec-from-file=-',
          '--pathspec-file-nul',
        ],
        { stdin: filesToCheckout.join('\0') },
      );
    }

    const diffCheck = await runGit(projectDir, ['diff', '--cached', '--quiet'], {
      allowNonZero: true,
    });

    if (diffCheck.exitCode === 0) {
      return {
        sha: resolvedSha,
        restoredFromSha: resolvedSha,
        shortSha,
        committed: false,
        commitSha: null,
        branch,
      };
    }

    const extraConfig = await getCommitIdentityConfig(projectDir);
    await runGit(
      projectDir,
      ['commit', '-m', `Restore project state from ${shortSha}`],
      { extraConfig },
    );
    const commitSha = (await runGit(projectDir, ['rev-parse', 'HEAD'])).stdout.trim();

    return {
      sha: resolvedSha,
      restoredFromSha: resolvedSha,
      shortSha,
      committed: true,
      commitSha,
      branch,
    };
  });
}
