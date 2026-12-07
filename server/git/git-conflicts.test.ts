import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureProjectScaffold } from '../folder-storage';
import { runGit } from './git-tools';
import {
  applyConflictResolutions,
  tryMergeOrCollectConflicts,
} from './git-conflicts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createRepoWithFiles(files: Record<string, string>): Promise<string> {
  const dir = makeTempDir('revyme-git-conflicts-');
  ensureProjectScaffold(dir);
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', '--local', 'user.name', 'Test User']);
  await runGit(dir, ['config', '--local', 'user.email', 'test@example.com']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  await runGit(dir, ['add', '-A']);
  await runGit(dir, ['commit', '-m', 'Base commit']);
  return dir;
}

function assertNoConflictMarkers(dir: string): void {
  expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(false);
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === '.revyme') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const text = fs.readFileSync(full, 'utf8');
        expect(text).not.toContain('<<<<<<<');
        expect(text).not.toContain('>>>>>>>');
      }
    }
  };
  walk(dir);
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

describe('git-conflicts', () => {
  it('fast-forwards or merges cleanly when there are no conflicts', async () => {
    const dir = await createRepoWithFiles({ 'a.txt': 'base\n', 'b.txt': 'keep\n' });
    await runGit(dir, ['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'feature\n', 'utf8');
    await runGit(dir, ['add', 'a.txt']);
    await runGit(dir, ['commit', '-m', 'Feature edit']);

    await runGit(dir, ['checkout', 'main']);
    const ffRes = await tryMergeOrCollectConflicts(dir, 'feature');
    expect(ffRes.merged).toBe(true);
    if (ffRes.merged) {
      expect(ffRes.fastForward).toBe(true);
      expect(ffRes.commitSha).toMatch(/^[0-9a-f]{40}$/);
    }
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('feature\n');
    assertNoConflictMarkers(dir);
  });

  it('creates a merge commit when branches diverge without conflict', async () => {
    const dir = await createRepoWithFiles({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    await runGit(dir, ['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b-feature\n', 'utf8');
    await runGit(dir, ['add', 'b.txt']);
    await runGit(dir, ['commit', '-m', 'Feature b']);

    await runGit(dir, ['checkout', 'main']);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a-main\n', 'utf8');
    await runGit(dir, ['add', 'a.txt']);
    await runGit(dir, ['commit', '-m', 'Main a']);

    const mergeRes = await tryMergeOrCollectConflicts(dir, 'feature');
    expect(mergeRes.merged).toBe(true);
    if (mergeRes.merged) {
      expect(mergeRes.fastForward).toBe(false);
      expect(mergeRes.commitSha).toMatch(/^[0-9a-f]{40}$/);
    }
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('a-main\n');
    expect(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8')).toBe('b-feature\n');
    assertNoConflictMarkers(dir);
  });

  it('collects 3-way conflict details for all conflict statuses and immediately aborts so zero conflict markers remain on disk', async () => {
    const dir = await createRepoWithFiles({
      'both-mod.tsx': 'base-mod\n',
      'del-us.tsx': 'base-del-us\n',
      'del-them.tsx': 'base-del-them\n',
    });

    await runGit(dir, ['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(dir, 'both-mod.tsx'), 'theirs-mod\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'del-us.tsx'), 'theirs-kept-modified\n', 'utf8');
    fs.unlinkSync(path.join(dir, 'del-them.tsx'));
    fs.writeFileSync(path.join(dir, 'both-added.tsx'), 'theirs-added\n', 'utf8');
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'Feature changes']);

    await runGit(dir, ['checkout', 'main']);
    fs.writeFileSync(path.join(dir, 'both-mod.tsx'), 'ours-mod\n', 'utf8');
    fs.unlinkSync(path.join(dir, 'del-us.tsx'));
    fs.writeFileSync(path.join(dir, 'del-them.tsx'), 'ours-kept-modified\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'both-added.tsx'), 'ours-added\n', 'utf8');
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'Main changes']);

    const result = await tryMergeOrCollectConflicts(dir, 'feature');
    expect(result.merged).toBe(false);
    if (!result.merged) {
      const byPath = new Map(result.conflicts.map((c) => [c.path, c]));
      expect(byPath.get('both-mod.tsx')).toEqual({
        path: 'both-mod.tsx',
        base: 'base-mod\n',
        ours: 'ours-mod\n',
        theirs: 'theirs-mod\n',
        status: 'both-modified',
      });
      expect(byPath.get('del-us.tsx')).toEqual({
        path: 'del-us.tsx',
        base: 'base-del-us\n',
        ours: null,
        theirs: 'theirs-kept-modified\n',
        status: 'deleted-by-us',
      });
      expect(byPath.get('del-them.tsx')).toEqual({
        path: 'del-them.tsx',
        base: 'base-del-them\n',
        ours: 'ours-kept-modified\n',
        theirs: null,
        status: 'deleted-by-them',
      });
      expect(byPath.get('both-added.tsx')).toEqual({
        path: 'both-added.tsx',
        base: null,
        ours: 'ours-added\n',
        theirs: 'theirs-added\n',
        status: 'both-added',
      });
    }

    // Critical invariant: disk has ZERO conflict markers and no MERGE_HEAD
    assertNoConflictMarkers(dir);
    expect(fs.readFileSync(path.join(dir, 'both-mod.tsx'), 'utf8')).toBe('ours-mod\n');
    expect(fs.existsSync(path.join(dir, 'del-us.tsx'))).toBe(false);
  });

  it('applies ours, theirs, and manual UTF-8 resolutions and commits cleanly', async () => {
    const dir = await createRepoWithFiles({
      'both-mod.tsx': 'base\n',
      'del-us.tsx': 'base-us\n',
      'del-them.tsx': 'base-them\n',
    });

    await runGit(dir, ['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(dir, 'both-mod.tsx'), 'theirs\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'del-us.tsx'), 'theirs-modified\n', 'utf8');
    fs.unlinkSync(path.join(dir, 'del-them.tsx'));
    fs.writeFileSync(path.join(dir, 'both-added.tsx'), 'theirs-added\n', 'utf8');
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'Feature']);

    await runGit(dir, ['checkout', 'main']);
    fs.writeFileSync(path.join(dir, 'both-mod.tsx'), 'ours\n', 'utf8');
    fs.unlinkSync(path.join(dir, 'del-us.tsx'));
    fs.writeFileSync(path.join(dir, 'del-them.tsx'), 'ours-modified\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'both-added.tsx'), 'ours-added\n', 'utf8');
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'Main']);

    const resolved = await applyConflictResolutions(dir, 'feature', [
      { path: 'both-mod.tsx', strategy: 'manual', content: 'Привіт manual merged\n' },
      { path: 'del-us.tsx', strategy: 'ours' },
      { path: 'del-them.tsx', strategy: 'theirs' },
      { path: 'both-added.tsx', strategy: 'theirs' },
    ]);

    expect(resolved.merged).toBe(true);
    expect(resolved.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(fs.readFileSync(path.join(dir, 'both-mod.tsx'), 'utf8')).toBe('Привіт manual merged\n');
    expect(fs.existsSync(path.join(dir, 'del-us.tsx'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'del-them.tsx'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'both-added.tsx'), 'utf8')).toBe('theirs-added\n');
    assertNoConflictMarkers(dir);
  });

  it('aborts cleanly if resolutions leave unmerged files or contain invalid path', async () => {
    const dir = await createRepoWithFiles({ 'a.txt': 'base\n', 'b.txt': 'base\n' });
    await runGit(dir, ['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'theirs-a\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'theirs-b\n', 'utf8');
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'Feature']);

    await runGit(dir, ['checkout', 'main']);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'ours-a\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'ours-b\n', 'utf8');
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'Main']);

    // Missing resolution for b.txt must fail and abort merge cleanly
    await expect(
      applyConflictResolutions(dir, 'feature', [{ path: 'a.txt', strategy: 'ours' }]),
    ).rejects.toThrow();
    assertNoConflictMarkers(dir);

    // Path traversal must be rejected
    await expect(
      applyConflictResolutions(dir, 'feature', [{ path: '../evil.txt', strategy: 'ours' }]),
    ).rejects.toThrow();
    assertNoConflictMarkers(dir);
  });
});
