import fs from 'node:fs';
import path from 'node:path';
import { runGit } from './git-tools';

export const PARK_PREFIX = 'revyme:park:';
const FALLBACK_AUTHOR_NAME = 'Revyme';
const FALLBACK_AUTHOR_EMAIL = 'revyme@local';
const FIELD_SEP = '\x1f';

export interface ParkBranchResult {
  parked: boolean;
  stashRef: string | null;
}

export interface UnparkBranchResult {
  restored: boolean;
  hadConflicts: boolean;
}

export interface ParkedBranchEntry {
  branch: string;
  stashRef: string;
  summary: string;
}

/**
 * Validate a Git branch name against flag injection and invalid Git ref characters.
 */
export function validateBranchRef(branch: string): string {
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
    branch.includes('//') ||
    /[\x00-\x20\x7f~^:?*\[\\]/.test(branch)
  ) {
    throw new Error(`Invalid branch reference "${String(branch)}".`);
  }
  return branch;
}

/**
 * Return fallback Git author/committer config entries only for missing user.name / user.email.
 */
export async function getCommitIdentityConfig(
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

function parseParkedBranchFromSummary(summary: string): string | null {
  if (summary.startsWith(PARK_PREFIX)) {
    const branch = summary.slice(PARK_PREFIX.length).trim();
    return branch || null;
  }
  const match = summary.match(/^On [^:]+:\srevyme:park:(.+)$/);
  if (match && match[1]) {
    const branch = match[1].trim();
    return branch || null;
  }
  return null;
}

async function listAllParkedStashes(projectDir: string): Promise<ParkedBranchEntry[]> {
  const res = await runGit(projectDir, ['stash', 'list', '--format=%gd%x1f%gs'], {
    allowNonZero: true,
  });
  if (res.exitCode !== 0 || !res.stdout.trim()) {
    return [];
  }

  const entries: ParkedBranchEntry[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const sepIdx = line.indexOf(FIELD_SEP);
    if (sepIdx === -1) continue;
    const stashRef = line.slice(0, sepIdx).trim();
    const summary = line.slice(sepIdx + 1).trim();
    if (!stashRef || !summary) continue;

    const branch = parseParkedBranchFromSummary(summary);
    if (!branch) continue;
    entries.push({ branch, stashRef, summary });
  }
  return entries;
}

/**
 * List parked branches (`revyme:park:<branch>`) ordered from newest to oldest, keeping the latest stash per branch.
 */
export async function listParkedBranches(projectDir: string): Promise<ParkedBranchEntry[]> {
  const all = await listAllParkedStashes(projectDir);
  const seen = new Set<string>();
  const unique: ParkedBranchEntry[] = [];
  for (const entry of all) {
    if (seen.has(entry.branch)) continue;
    seen.add(entry.branch);
    unique.push(entry);
  }
  return unique;
}

/**
 * Save uncommitted changes (including untracked non-ignored files) into a branch-scoped Git stash.
 */
export async function parkBranchChanges(
  projectDir: string,
  branch: string,
): Promise<ParkBranchResult> {
  const validBranch = validateBranchRef(branch);

  const statusRes = await runGit(projectDir, ['status', '--porcelain']);
  if (!statusRes.stdout.trim()) {
    return { parked: false, stashRef: null };
  }

  const headCheck = await runGit(projectDir, ['rev-parse', '--verify', '--quiet', 'HEAD'], {
    allowNonZero: true,
  });
  if (headCheck.exitCode !== 0) {
    throw new Error('Cannot park branch changes before an initial commit exists.');
  }

  const extraConfig = await getCommitIdentityConfig(projectDir);
  const message = `${PARK_PREFIX}${validBranch}`;
  const pushRes = await runGit(
    projectDir,
    ['stash', 'push', '--include-untracked', '-m', message],
    { extraConfig },
  );

  if (/no local changes to save/i.test(pushRes.stdout)) {
    return { parked: false, stashRef: null };
  }

  const parked = await listAllParkedStashes(projectDir);
  const latest = parked.find((entry) => entry.branch === validBranch);
  return {
    parked: true,
    stashRef: latest?.stashRef ?? 'stash@{0}',
  };
}

async function listUntrackedFiles(projectDir: string): Promise<string[]> {
  const res = await runGit(
    projectDir,
    ['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z'],
    { allowNonZero: true },
  );
  if (res.exitCode !== 0 || !res.stdout) return [];
  return res.stdout.split('\0').filter(Boolean);
}

/**
 * Restore the latest parked stash matching `revyme:park:<branch>`, preserving unrelated stashes and avoiding conflict markers on failure.
 */
export async function unparkBranchChanges(
  projectDir: string,
  branch: string,
): Promise<UnparkBranchResult> {
  const validBranch = validateBranchRef(branch);
  const parked = await listAllParkedStashes(projectDir);
  const target = parked.find((entry) => entry.branch === validBranch);
  if (!target) {
    return { restored: false, hadConflicts: false };
  }

  const preStatus = (await runGit(projectDir, ['status', '--porcelain'])).stdout.trim();
  const preUntracked = new Set(await listUntrackedFiles(projectDir));

  const popRes = await runGit(projectDir, ['stash', 'pop', target.stashRef], {
    allowNonZero: true,
  });
  if (popRes.exitCode === 0) {
    return { restored: true, hadConflicts: false };
  }

  // `git stash pop` retains the stash entry on non-zero exit. Clear any partial
  // conflicted merge index/markers and revert partial tracked/untracked changes
  // if the working tree was clean prior to unparking.
  await runGit(projectDir, ['reset', '--merge'], { allowNonZero: true });
  if (!preStatus) {
    await runGit(projectDir, ['reset', '--hard', 'HEAD'], { allowNonZero: true });
    const postUntracked = await listUntrackedFiles(projectDir);
    for (const relPath of postUntracked) {
      if (preUntracked.has(relPath)) continue;
      if (relPath.startsWith('.revyme/') || relPath.startsWith('public/uploads/')) continue;
      const absPath = path.join(projectDir, relPath);
      try {
        if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
      } catch {
        // ignore cleanup failure
      }
    }
  }

  return { restored: false, hadConflicts: true };
}

/**
 * Drop all parked stash entries belonging strictly to `branch` (used when deleting a branch).
 */
export async function dropParkedStashesForBranch(
  projectDir: string,
  branch: string,
): Promise<number> {
  const validBranch = validateBranchRef(branch);
  const parked = await listAllParkedStashes(projectDir);
  const matching = parked.filter((entry) => entry.branch === validBranch);

  // Drop from highest index to lowest so stash indices do not shift
  let dropped = 0;
  for (let i = matching.length - 1; i >= 0; i--) {
    const res = await runGit(projectDir, ['stash', 'drop', matching[i].stashRef], {
      allowNonZero: true,
    });
    if (res.exitCode === 0) {
      dropped++;
    }
  }
  return dropped;
}
