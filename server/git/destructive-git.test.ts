import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertSafeGitArgs } from './destructive-git';
import {
  ensureGuardedGitShimDir,
  ensureProjectWorktree,
  resolveWorktreesRoot,
  sanitizePathSegment,
} from './worktree-manager';

describe('assertSafeGitArgs', () => {
  it('blocks destructive git commands and any cwd outside allowedRoot', () => {
    const root = '/tmp/revyme/worktrees';
    expect(assertSafeGitArgs(['reset', '--hard'], `${root}/p1/main`, root).ok).toBe(false);
    expect(assertSafeGitArgs(['clean', '-fd'], `${root}/p1/main`, root).ok).toBe(false);
    expect(assertSafeGitArgs(['checkout', '--', '.'], `${root}/p1/main`, root).ok).toBe(false);
    expect(assertSafeGitArgs(['push', '--force'], `${root}/p1/main`, root).ok).toBe(false);
    expect(assertSafeGitArgs(['branch', '-D', 'main'], `${root}/p1/main`, root).ok).toBe(false);
    expect(assertSafeGitArgs(['status'], '/mnt/Data/revyme/revyme-builder-fork', root).ok).toBe(false);
    expect(assertSafeGitArgs(['status'], `${root}/p1/main`, root).ok).toBe(true);
  });

  it('normalizes global git flags, enforces -C/--git-dir/--work-tree boundaries, and blocks additional destructive forms', () => {
    const root = '/tmp/revyme/worktrees';
    const worktree = `${root}/proj-1/main`;

    // Safe read-only and non-destructive commands
    for (const safeArgs of [
      ['status'],
      ['diff', '--stat'],
      ['log', '-n', '5'],
      ['show', 'HEAD'],
      ['branch'],
      ['branch', '-a'],
      ['branch', '-d', 'merged-feat'],
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      ['ls-files'],
      ['add', '-A'],
      ['commit', '-m', 'feat: update'],
      ['clean', '-n'],
      ['clean', '-nd'],
      ['restore', '--staged', 'app/page.client.tsx'],
      ['checkout', '-b', 'feat/header'],
      ['-C', '.', 'status'],
      ['-c', 'user.name=Revyme', 'commit', '-m', 'ok'],
      ['--no-pager', 'log', '--oneline'],
    ]) {
      expect(assertSafeGitArgs(safeArgs, worktree, root)).toEqual({ ok: true });
    }

    // Destructive variants
    for (const blockedArgs of [
      ['reset', '--merge'],
      ['clean', '-f'],
      ['clean', '-fx'],
      ['clean', '-fdx'],
      ['clean', '--force'],
      ['checkout', '-f'],
      ['checkout', '.'],
      ['checkout', 'HEAD', '--', 'app/page.client.tsx'],
      ['checkout', 'HEAD', 'app/page.client.tsx'],
      ['restore', '.'],
      ['restore', '--worktree', 'app/page.client.tsx'],
      ['restore', '--staged', '--worktree', 'app/page.client.tsx'],
      ['push', '-f'],
      ['push', '--force-with-lease'],
      ['push', '--force-if-includes'],
      ['push', 'origin', '+main'],
      ['push', 'origin', ':old-branch'],
      ['branch', '--delete', '--force', 'main'],
      ['branch', '-df', 'main'],
      ['rebase', 'main'],
      ['filter-branch', '--tree-filter', 'rm -f secret'],
      ['filter-repo', '--force'],
      ['gc', '--prune=now'],
      ['reflog', 'expire', '--expire=now', '--all'],
      ['update-ref', '-d', 'refs/heads/main'],
      ['config', '--global', 'user.email', 'evil@example.com'],
      ['-C', '/outside/path', 'status'],
      ['-C', '../..', 'status'],
      ['--git-dir=/outside/.git', 'status'],
      ['--work-tree=/outside', 'status'],
      ['-c', 'alias.pwn=!echo evil', 'pwn'],
      ['-c', 'clean.requireForce=false', 'clean'],
    ]) {
      const res = assertSafeGitArgs(blockedArgs, worktree, root);
      expect(res.ok, `Expected blocked for: ${blockedArgs.join(' ')}`).toBe(false);
    }

    // Exact allowedRoot itself is rejected (must be inside a worktree subdir)
    expect(assertSafeGitArgs(['status'], root, root).ok).toBe(false);
  });

  it('rejects symlink escapes and existing files targeted by checkout on real filesystem', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revyme-git-symlink-'));
    try {
      const root = path.join(tempDir, 'worktrees');
      const outside = path.join(tempDir, 'outside');
      const worktree = path.join(root, 'p1', 'main');
      fs.mkdirSync(worktree, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(worktree, 'README.md'), 'hello', 'utf8');

      const escapeLink = path.join(root, 'escape');
      fs.symlinkSync(outside, escapeLink, 'dir');

      expect(assertSafeGitArgs(['status'], escapeLink, root).ok).toBe(false);
      expect(assertSafeGitArgs(['status'], path.join(escapeLink, 'sub'), root).ok).toBe(false);
      expect(assertSafeGitArgs(['checkout', 'README.md'], worktree, root).ok).toBe(false);
      expect(assertSafeGitArgs(['checkout', 'nonexistent-branch'], worktree, root).ok).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('worktree-manager & guarded git shim', () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempRoot(prefix = 'revyme-wt-test-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  it('sanitizes path segments and resolves REVYME_DATA_DIR worktree root', () => {
    expect(sanitizePathSegment('../../etc/passwd', 'project')).not.toContain('..');
    expect(sanitizePathSegment('../../etc/passwd', 'project')).not.toContain('/');
    expect(sanitizePathSegment('..', 'main')).toBe('main');
    expect(sanitizePathSegment('.', 'main')).toBe('main');
    expect(sanitizePathSegment('///..//', 'fallback')).toBe('fallback');
    expect(sanitizePathSegment('feat/new-hero', 'main')).toBe('feat_new-hero');

    const prev = process.env.REVYME_DATA_DIR;
    try {
      process.env.REVYME_DATA_DIR = '/tmp/custom-revyme-data';
      expect(resolveWorktreesRoot()).toBe(path.resolve('/tmp/custom-revyme-data', 'worktrees'));
      expect(resolveWorktreesRoot('/tmp/explicit-root')).toBe(path.resolve('/tmp/explicit-root'));
    } finally {
      if (prev === undefined) delete process.env.REVYME_DATA_DIR;
      else process.env.REVYME_DATA_DIR = prev;
    }
  });

  it('materializes project files safely, skips traversal keys, prunes stale files, and initializes git repo', () => {
    const baseRoot = makeTempRoot();
    const worktreeDir = ensureProjectWorktree(
      '../../proj-evil',
      '../feat-1',
      {
        'app/page.client.tsx': 'export default function Page() { return <div>v1</div>; }',
        'components/Card.tsx': 'export const Card = () => null;',
        '../outside.txt': 'should never be written',
        '/etc/passwd': 'should never be written',
        '.git/config': 'should never overwrite git internals',
      },
      baseRoot,
    );

    const rel = path.relative(baseRoot, worktreeDir);
    expect(rel.startsWith('..')).toBe(false);
    expect(path.isAbsolute(rel)).toBe(false);
    expect(fs.existsSync(path.join(worktreeDir, 'app/page.client.tsx'))).toBe(true);
    expect(fs.existsSync(path.join(worktreeDir, 'components/Card.tsx'))).toBe(true);
    expect(fs.existsSync(path.join(worktreeDir, '.git'))).toBe(true);
    expect(fs.existsSync(path.resolve(worktreeDir, '../outside.txt'))).toBe(false);
    expect(fs.existsSync(path.resolve(baseRoot, 'outside.txt'))).toBe(false);

    // Re-materializing removes stale files without touching .git
    ensureProjectWorktree(
      '../../proj-evil',
      '../feat-1',
      {
        'app/page.client.tsx': 'export default function Page() { return <div>v2</div>; }',
      },
      baseRoot,
    );

    expect(fs.readFileSync(path.join(worktreeDir, 'app/page.client.tsx'), 'utf8')).toContain('v2');
    expect(fs.existsSync(path.join(worktreeDir, 'components/Card.tsx'))).toBe(false);
    expect(fs.existsSync(path.join(worktreeDir, '.git'))).toBe(true);
  });

  it('executes the real guarded git shim on PATH: allows safe commands inside worktree and blocks destructive or outside commands', () => {
    const tempDir = makeTempRoot('revyme-shim-exec-');
    const worktreesRoot = path.join(tempDir, 'worktrees');
    const emptyHome = path.join(tempDir, 'empty-home');
    const outsideDir = path.join(tempDir, 'outside');
    fs.mkdirSync(emptyHome, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const worktreeDir = ensureProjectWorktree(
      'proj-shim',
      'main',
      { 'app/page.client.tsx': 'export default function Page() { return <h1>Hi</h1>; }\n' },
      worktreesRoot,
    );

    const { shimDir, realGitPath } = ensureGuardedGitShimDir(worktreesRoot);
    expect(fs.existsSync(realGitPath)).toBe(true);
    expect(path.resolve(path.dirname(realGitPath))).not.toBe(path.resolve(shimDir));

    const guardedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: emptyHome,
      GIT_CONFIG_NOSYSTEM: '1',
      PATH: `${shimDir}${path.delimiter}${process.env.PATH || ''}`,
    };
    delete guardedEnv.GIT_DIR;
    delete guardedEnv.GIT_WORK_TREE;

    // Safe commands succeed inside worktreeDir even with empty HOME
    const statusOk = spawnSync('git', ['status', '--short'], {
      cwd: worktreeDir,
      env: guardedEnv,
      encoding: 'utf8',
    });
    expect(statusOk.status).toBe(0);

    const logOk = spawnSync('git', ['log', '-1', '--oneline'], {
      cwd: worktreeDir,
      env: guardedEnv,
      encoding: 'utf8',
    });
    expect(logOk.status).toBe(0);
    expect(logOk.stdout).toContain('initialize revyme worktree');

    const commitOk = spawnSync('git', ['commit', '--allow-empty', '-m', 'safe agent commit'], {
      cwd: worktreeDir,
      env: guardedEnv,
      encoding: 'utf8',
    });
    expect(commitOk.status).toBe(0);

    // Destructive commands fail with non-zero exit and clear guard message
    const resetBlocked = spawnSync('git', ['reset', '--hard'], {
      cwd: worktreeDir,
      env: guardedEnv,
      encoding: 'utf8',
    });
    expect(resetBlocked.status).not.toBe(0);
    expect(resetBlocked.stderr).toContain('Blocked destructive git command');

    const cleanBlocked = spawnSync('git', ['clean', '-fd'], {
      cwd: worktreeDir,
      env: guardedEnv,
      encoding: 'utf8',
    });
    expect(cleanBlocked.status).not.toBe(0);
    expect(cleanBlocked.stderr).toContain('Blocked destructive git command');

    // Running git from outside allowedRoot fails
    const outsideBlocked = spawnSync('git', ['status'], {
      cwd: outsideDir,
      env: guardedEnv,
      encoding: 'utf8',
    });
    expect(outsideBlocked.status).not.toBe(0);
    expect(outsideBlocked.stderr).toContain('Blocked destructive git command');

    // Escaping via -C fails
    const dashCBlocked = spawnSync('git', ['-C', outsideDir, 'status'], {
      cwd: worktreeDir,
      env: guardedEnv,
      encoding: 'utf8',
    });
    expect(dashCBlocked.status).not.toBe(0);
    expect(dashCBlocked.stderr).toContain('Blocked destructive git command');
  });
});
