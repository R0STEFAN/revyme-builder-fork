import fs from 'node:fs';
import path from 'node:path';
import { sanitizeRelativeProjectPath } from '../folder-storage';
import { writeFileAtomicSync } from '../fs-atomic';
import { getCommitIdentityConfig } from './git-parking';
import { GitCommandError, runGit } from './git-tools';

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

export interface TryMergeOptions {
  noFastForward?: boolean;
  commitMessage?: string;
}

export type TryMergeResult =
  | { merged: true; fastForward?: boolean; commitSha?: string }
  | { merged: false; conflicts: ConflictFileEntry[] };

export interface ApplyResolutionsOptions {
  commitMessage?: string;
}

interface UnmergedStageRecord {
  path: string;
  stage1Sha: string | null;
  stage2Sha: string | null;
  stage3Sha: string | null;
}

function validateRefArg(ref: string): string {
  if (
    typeof ref !== 'string' ||
    ref.trim().length === 0 ||
    ref !== ref.trim() ||
    ref.startsWith('-') ||
    /[\x00-\x20\x7f\\]/.test(ref)
  ) {
    throw new Error(`Invalid Git ref "${String(ref)}".`);
  }
  return ref;
}

async function hasMergeHead(projectDir: string): Promise<boolean> {
  const res = await runGit(projectDir, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], {
    allowNonZero: true,
  });
  return res.exitCode === 0 && Boolean(res.stdout.trim());
}

async function abortMergeQuietly(projectDir: string): Promise<void> {
  if (await hasMergeHead(projectDir)) {
    await runGit(projectDir, ['merge', '--abort'], { allowNonZero: true });
  }
}

async function readUnmergedStages(projectDir: string): Promise<UnmergedStageRecord[]> {
  const res = await runGit(projectDir, ['--literal-pathspecs', 'ls-files', '-u', '-z'], {
    allowNonZero: true,
  });
  if (!res.stdout) return [];

  const byPath = new Map<string, UnmergedStageRecord>();
  for (const entry of res.stdout.split('\0')) {
    if (!entry) continue;
    const tabIdx = entry.indexOf('\t');
    if (tabIdx === -1) continue;
    const metaParts = entry.slice(0, tabIdx).trim().split(/\s+/);
    const sha = metaParts[1];
    const stage = metaParts[2];
    const filePath = entry.slice(tabIdx + 1);
    if (!filePath || !sha) continue;

    let record = byPath.get(filePath);
    if (!record) {
      record = { path: filePath, stage1Sha: null, stage2Sha: null, stage3Sha: null };
      byPath.set(filePath, record);
    }
    if (stage === '1') record.stage1Sha = sha;
    else if (stage === '2') record.stage2Sha = sha;
    else if (stage === '3') record.stage3Sha = sha;
  }

  return Array.from(byPath.values());
}

async function readBlobOrNull(projectDir: string, sha: string | null): Promise<string | null> {
  if (!sha) return null;
  const res = await runGit(projectDir, ['cat-file', '-p', sha]);
  return res.stdout;
}

function classifyConflictStatus(
  base: string | null,
  ours: string | null,
  theirs: string | null,
): ConflictFileEntry['status'] {
  if (ours === null && theirs !== null) return 'deleted-by-us';
  if (ours !== null && theirs === null) return 'deleted-by-them';
  if (base === null && ours !== null && theirs !== null) return 'both-added';
  return 'both-modified';
}

/**
 * Attempt to merge `sourceRef` into HEAD. On conflicts, extracts 3-way stages and immediately runs `git merge --abort`
 * so zero conflict markers or MERGE_HEAD ever remain on disk.
 */
export async function tryMergeOrCollectConflicts(
  projectDir: string,
  sourceRef: string,
  opts?: TryMergeOptions,
): Promise<TryMergeResult> {
  const validRef = validateRefArg(sourceRef);
  const beforeRes = await runGit(projectDir, ['rev-parse', '--verify', '--quiet', 'HEAD'], {
    allowNonZero: true,
  });
  const beforeHead = beforeRes.exitCode === 0 ? beforeRes.stdout.trim() : null;

  const mergeArgs = [
    '-c',
    'merge.conflictStyle=diff3',
    'merge',
    '--no-commit',
    opts?.noFastForward ? '--no-ff' : '--ff',
    validRef,
  ];
  const mergeRes = await runGit(projectDir, mergeArgs, { allowNonZero: true });

  try {
    if (mergeRes.exitCode === 0) {
      if (await hasMergeHead(projectDir)) {
        const extraConfig = await getCommitIdentityConfig(projectDir);
        const commitMsg = opts?.commitMessage || `Merge ${validRef}`;
        await runGit(projectDir, ['commit', '-m', commitMsg], { extraConfig });
        const headSha = (await runGit(projectDir, ['rev-parse', 'HEAD'])).stdout.trim();
        return { merged: true, fastForward: false, commitSha: headSha };
      }

      const afterSha = (await runGit(projectDir, ['rev-parse', 'HEAD'])).stdout.trim();
      return {
        merged: true,
        fastForward: Boolean(beforeHead && afterSha !== beforeHead),
        commitSha: afterSha,
      };
    }

    const stages = await readUnmergedStages(projectDir);
    if (stages.length === 0 && !(await hasMergeHead(projectDir))) {
      throw new GitCommandError({
        command: 'git',
        args: mergeArgs,
        cwd: projectDir,
        exitCode: mergeRes.exitCode,
        stdout: mergeRes.stdout,
        stderr: mergeRes.stderr,
      });
    }

    const conflicts: ConflictFileEntry[] = [];
    for (const record of stages) {
      const [base, ours, theirs] = await Promise.all([
        readBlobOrNull(projectDir, record.stage1Sha),
        readBlobOrNull(projectDir, record.stage2Sha),
        readBlobOrNull(projectDir, record.stage3Sha),
      ]);
      conflicts.push({
        path: record.path,
        base,
        ours,
        theirs,
        status: classifyConflictStatus(base, ours, theirs),
      });
    }

    return { merged: false, conflicts };
  } finally {
    await abortMergeQuietly(projectDir);
  }
}

/**
 * Re-run merge of `sourceRef`, apply per-file `ours`/`theirs`/`manual` resolutions, verify zero unmerged files remain,
 * and commit. Automatically aborts on any error so conflict markers never remain on disk.
 */
export async function applyConflictResolutions(
  projectDir: string,
  sourceRef: string,
  resolutions: ConflictResolution[],
  opts?: ApplyResolutionsOptions,
): Promise<{ merged: true; commitSha: string }> {
  const validRef = validateRefArg(sourceRef);
  const validatedResolutions = resolutions.map((res) => {
    const safePath = sanitizeRelativeProjectPath(res.path);
    if (res.strategy !== 'ours' && res.strategy !== 'theirs' && res.strategy !== 'manual') {
      throw new Error(`Invalid conflict resolution strategy "${String(res.strategy)}" for "${safePath}".`);
    }
    if (res.strategy === 'manual' && typeof res.content !== 'string') {
      throw new Error(`Manual resolution for "${safePath}" requires UTF-8 string content.`);
    }
    return { ...res, path: safePath };
  });

  const mergeArgs = [
    '-c',
    'merge.conflictStyle=diff3',
    'merge',
    '--no-commit',
    '--no-ff',
    validRef,
  ];
  const mergeRes = await runGit(projectDir, mergeArgs, { allowNonZero: true });

  try {
    const stages = await readUnmergedStages(projectDir);
    if (mergeRes.exitCode !== 0 && stages.length === 0 && !(await hasMergeHead(projectDir))) {
      throw new GitCommandError({
        command: 'git',
        args: mergeArgs,
        cwd: projectDir,
        exitCode: mergeRes.exitCode,
        stdout: mergeRes.stdout,
        stderr: mergeRes.stderr,
      });
    }

    const stageMap = new Map(stages.map((s) => [s.path, s]));

    for (const res of validatedResolutions) {
      const stage = stageMap.get(res.path);
      const absPath = path.join(projectDir, res.path);

      if (res.strategy === 'ours') {
        if (!stage || stage.stage2Sha !== null) {
          if (stage) {
            await runGit(projectDir, ['--literal-pathspecs', 'checkout', '--ours', '--', res.path]);
          }
          await runGit(projectDir, ['--literal-pathspecs', 'add', '--', res.path]);
        } else {
          await runGit(projectDir, ['--literal-pathspecs', 'rm', '-f', '--ignore-unmatch', '--', res.path]);
          if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
        }
      } else if (res.strategy === 'theirs') {
        if (!stage || stage.stage3Sha !== null) {
          if (stage) {
            await runGit(projectDir, ['--literal-pathspecs', 'checkout', '--theirs', '--', res.path]);
          }
          await runGit(projectDir, ['--literal-pathspecs', 'add', '--', res.path]);
        } else {
          await runGit(projectDir, ['--literal-pathspecs', 'rm', '-f', '--ignore-unmatch', '--', res.path]);
          if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
        }
      } else {
        writeFileAtomicSync(absPath, res.content!, 'utf8');
        await runGit(projectDir, ['--literal-pathspecs', 'add', '--', res.path]);
      }
    }

    const remaining = await readUnmergedStages(projectDir);
    if (remaining.length > 0) {
      throw new Error(
        `Unresolved merge conflicts remain for: ${remaining.map((r) => r.path).join(', ')}`,
      );
    }

    if (await hasMergeHead(projectDir)) {
      const extraConfig = await getCommitIdentityConfig(projectDir);
      await runGit(
        projectDir,
        ['commit', '-m', opts?.commitMessage || `Merge ${validRef}`],
        { extraConfig },
      );
    }

    const commitSha = (await runGit(projectDir, ['rev-parse', 'HEAD'])).stdout.trim();
    return { merged: true, commitSha };
  } catch (err) {
    await abortMergeQuietly(projectDir);
    throw err;
  }
}
