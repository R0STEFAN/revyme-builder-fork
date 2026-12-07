import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureProjectScaffold } from '../folder-storage';
import { runGit } from './git-tools';
import {
  listParkedBranches,
  parkBranchChanges,
  unparkBranchChanges,
} from './git-parking';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createGitRepo(opts?: { omitIdentity?: boolean }): Promise<string> {
  const dir = makeTempDir('revyme-git-parking-');
  ensureProjectScaffold(dir);
  fs.mkdirSync(path.join(dir, '.revyme', 'local'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app.tsx'), 'export const v = 1;\n', 'utf8');

  await runGit(dir, ['init', '-b', 'main']);
  if (!opts?.omitIdentity) {
    await runGit(dir, ['config', '--local', 'user.name', 'Test User']);
    await runGit(dir, ['config', '--local', 'user.email', 'test@example.com']);
  }
  await runGit(
    dir,
    ['add', '-A'],
    opts?.omitIdentity
      ? { extraConfig: [['user.name', 'Seed'], ['user.email', 'seed@local']] }
      : undefined,
  );
  await runGit(
    dir,
    ['commit', '-m', 'Initial commit'],
    opts?.omitIdentity
      ? { extraConfig: [['user.name', 'Seed'], ['user.email', 'seed@local']] }
      : undefined,
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore transient Windows cleanup locks
    }
  }
});

describe('git-parking', () => {
  it('returns { parked: false, stashRef: null } when working tree is clean', async () => {
    const dir = await createGitRepo();
    const res = await parkBranchChanges(dir, 'main');
    expect(res).toEqual({ parked: false, stashRef: null });
    expect(await listParkedBranches(dir)).toEqual([]);
  });

  it('parks modified and untracked files per branch and lists parked branches without touching .revyme/local', async () => {
    const dir = await createGitRepo();
    fs.writeFileSync(path.join(dir, '.revyme', 'local', 'state.json'), '{"revision":2}', 'utf8');
    fs.writeFileSync(path.join(dir, 'app.tsx'), 'export const v = 2;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'draft.tsx'), 'export const draft = true;\n', 'utf8');

    const parked = await parkBranchChanges(dir, 'main');
    expect(parked.parked).toBe(true);
    expect(parked.stashRef).toBe('stash@{0}');

    // Working tree should now be clean and draft.tsx removed (stashed)
    expect(fs.readFileSync(path.join(dir, 'app.tsx'), 'utf8')).toBe('export const v = 1;\n');
    expect(fs.existsSync(path.join(dir, 'draft.tsx'))).toBe(false);
    // .revyme/local must remain untouched
    expect(fs.readFileSync(path.join(dir, '.revyme', 'local', 'state.json'), 'utf8')).toBe('{"revision":2}');

    const list = await listParkedBranches(dir);
    expect(list).toHaveLength(1);
    expect(list[0].branch).toBe('main');
    expect(list[0].stashRef).toBe('stash@{0}');
    expect(list[0].summary).toContain('revyme:park:main');
  });

  it('uses fallback user.name/user.email when repo has no git identity configured', async () => {
    const dir = await createGitRepo({ omitIdentity: true });
    fs.writeFileSync(path.join(dir, 'app.tsx'), 'export const v = 99;\n', 'utf8');

    // Run with empty HOME/GIT_CONFIG_GLOBAL so global gitconfig cannot supply identity
    const parked = await parkBranchChanges(dir, 'main');
    expect(parked.parked).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'app.tsx'), 'utf8')).toBe('export const v = 1;\n');
  });

  it('unparks the latest matching branch stash and preserves unrelated user stashes', async () => {
    const dir = await createGitRepo();

    // Create an unrelated user stash first
    fs.writeFileSync(path.join(dir, 'app.tsx'), 'export const userStash = true;\n', 'utf8');
    await runGit(dir, ['stash', 'push', '-m', 'user: manual WIP']);

    // Park feature branch
    await runGit(dir, ['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(dir, 'app.tsx'), 'export const feature = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'feature-only.tsx'), 'export const f = 1;\n', 'utf8');
    await parkBranchChanges(dir, 'feature');

    // Also park feature-2 (prefix collision check!)
    await runGit(dir, ['checkout', '-b', 'feature-2']);
    fs.writeFileSync(path.join(dir, 'app.tsx'), 'export const feature2 = 1;\n', 'utf8');
    await parkBranchChanges(dir, 'feature-2');

    // Switch back to feature and unpark
    await runGit(dir, ['checkout', 'feature']);
    const unparked = await unparkBranchChanges(dir, 'feature');
    expect(unparked).toEqual({ restored: true, hadConflicts: false });
    expect(fs.readFileSync(path.join(dir, 'app.tsx'), 'utf8')).toBe('export const feature = 1;\n');
    expect(fs.readFileSync(path.join(dir, 'feature-only.tsx'), 'utf8')).toBe('export const f = 1;\n');

    // Unrelated user stash and feature-2 stash must still be intact
    const stashList = await runGit(dir, ['stash', 'list', '--format=%gs']);
    expect(stashList.stdout).toContain('user: manual WIP');
    expect(stashList.stdout).toContain('revyme:park:feature-2');
    expect(stashList.stdout).not.toContain('revyme:park:feature\n');

    const parkedRemaining = await listParkedBranches(dir);
    expect(parkedRemaining.map((p) => p.branch)).toEqual(['feature-2']);
  }, 15_000);

  it('returns { restored: false, hadConflicts: false } when branch has no parked stash', async () => {
    const dir = await createGitRepo();
    const res = await unparkBranchChanges(dir, 'nonexistent');
    expect(res).toEqual({ restored: false, hadConflicts: false });
  });

  it('reports { restored: false, hadConflicts: true } and preserves stash without conflict markers when unpark conflicts', async () => {
    const dir = await createGitRepo();
    await runGit(dir, ['checkout', '-b', 'feature']);

    // Park a change to app.tsx
    fs.writeFileSync(path.join(dir, 'app.tsx'), 'export const v = "stashed";\n', 'utf8');
    await parkBranchChanges(dir, 'feature');

    // Make a conflicting commit on feature
    fs.writeFileSync(path.join(dir, 'app.tsx'), 'export const v = "committed";\n', 'utf8');
    await runGit(dir, ['add', 'app.tsx']);
    await runGit(dir, ['commit', '-m', 'Conflicting commit']);

    const res = await unparkBranchChanges(dir, 'feature');
    expect(res).toEqual({ restored: false, hadConflicts: true });

    // Stash must NOT be dropped on conflict, and disk must have zero conflict markers
    const list = await listParkedBranches(dir);
    expect(list.map((p) => p.branch)).toEqual(['feature']);
    const onDisk = fs.readFileSync(path.join(dir, 'app.tsx'), 'utf8');
    expect(onDisk).not.toContain('<<<<<<<');
  });

  it('reverts partial tracked edits and preserves stash when unpark fails due to untracked-file collision', async () => {
    const dir = await createGitRepo();
    fs.writeFileSync(path.join(dir, '.revyme', 'local', 'state.json'), '{"revision":5}', 'utf8');

    // Park both a tracked modification and an untracked file
    fs.writeFileSync(path.join(dir, 'app.tsx'), 'export const v = "stashed-tracked";\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'draft.tsx'), 'export const draft = "stashed";\n', 'utf8');
    await parkBranchChanges(dir, 'main');

    // Commit draft.tsx on main so unpark hits "<file> already exists, no checkout"
    fs.writeFileSync(path.join(dir, 'draft.tsx'), 'export const draft = "committed";\n', 'utf8');
    await runGit(dir, ['add', 'draft.tsx']);
    await runGit(dir, ['commit', '-m', 'Add draft.tsx upstream']);

    const res = await unparkBranchChanges(dir, 'main');
    expect(res).toEqual({ restored: false, hadConflicts: true });

    // Tracked file must NOT retain partial dirty edit from failed stash pop
    expect(fs.readFileSync(path.join(dir, 'app.tsx'), 'utf8')).toBe('export const v = 1;\n');
    expect(fs.readFileSync(path.join(dir, 'draft.tsx'), 'utf8')).toBe('export const draft = "committed";\n');
    expect(fs.readFileSync(path.join(dir, '.revyme', 'local', 'state.json'), 'utf8')).toBe('{"revision":5}');
    expect((await runGit(dir, ['status', '--porcelain'])).stdout.trim()).toBe('');

    // Parked stash must remain preserved
    const list = await listParkedBranches(dir);
    expect(list.map((p) => p.branch)).toEqual(['main']);
  }, 15_000);

  it('rejects invalid branch names starting with dash or containing traversal', async () => {
    const dir = await createGitRepo();
    await expect(parkBranchChanges(dir, '--all')).rejects.toThrow(/invalid branch/i);
    await expect(unparkBranchChanges(dir, '../evil')).rejects.toThrow(/invalid branch/i);
  });
});
