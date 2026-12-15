import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkGitEnvironment,
  clearGhPathCache,
  compareSemver,
  GitCommandError,
  MIN_GH_VERSION,
  parseGhVersion,
  resolveGhBinaryPath,
  runGh,
  runGit,
  setGitIdentity,
  withProjectGitLock,
} from './git-tools';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearGhPathCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('git-tools version helpers', () => {
  it('exports MIN_GH_VERSION as 2.40.0', () => {
    expect(MIN_GH_VERSION).toBe('2.40.0');
  });

  it('compares semver strings accurately', () => {
    expect(compareSemver('2.40.0', '2.40.0')).toBe(0);
    expect(compareSemver('v2.40.0', '2.40.0')).toBe(0);
    expect(compareSemver('2.39.9', '2.40.0')).toBe(-1);
    expect(compareSemver('2.40.1', '2.40.0')).toBe(1);
    expect(compareSemver('2.100.0', '2.40.0')).toBe(1);
    expect(compareSemver('3.0.0', '2.99.99')).toBe(1);
    expect(compareSemver('1.9.0', '2.0.0')).toBe(-1);
  });

  it('parses gh --version output', () => {
    expect(
      parseGhVersion('gh version 2.40.0 (2024-01-01)\nhttps://github.com/cli/cli/releases/tag/v2.40.0\n'),
    ).toBe('2.40.0');
    expect(
      parseGhVersion('gh version 2.100.0 (2026-09-03)\nhttps://github.com/cli/cli/releases/tag/v2.100.0\n'),
    ).toBe('2.100.0');
    expect(parseGhVersion('not a version')).toBeNull();
    expect(parseGhVersion('')).toBeNull();
  });
});

describe('resolveGhBinaryPath', () => {
  it('resolves gh executable from PATH and supports cache reset', () => {
    const binDir = makeTempDir('revyme-gh-bin-');
    const exeName = process.platform === 'win32' ? 'gh.exe' : 'gh';
    const fakeGh = path.join(binDir, exeName);
    fs.writeFileSync(fakeGh, 'stub', 'utf8');
    if (process.platform !== 'win32') {
      fs.chmodSync(fakeGh, 0o755);
    }

    const resolved = resolveGhBinaryPath({
      env: { PATH: binDir },
      fallbackPaths: [],
      useWhere: false,
    });
    expect(resolved).toBe(fakeGh);
  });

  it('re-resolves gh on forceRefresh after PATH changes (Re-check after install)', () => {
    const makeFakeGh = (prefix: string) => {
      const binDir = makeTempDir(prefix);
      const exeName = process.platform === 'win32' ? 'gh.exe' : 'gh';
      const fakeGh = path.join(binDir, exeName);
      fs.writeFileSync(fakeGh, 'stub', 'utf8');
      if (process.platform !== 'win32') {
        fs.chmodSync(fakeGh, 0o755);
      }
      return { binDir, fakeGh };
    };
    const first = makeFakeGh('revyme-gh-first-');
    const second = makeFakeGh('revyme-gh-second-');
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = first.binDir;
      clearGhPathCache();
      expect(resolveGhBinaryPath()).toBe(first.fakeGh);

      // Cached: a plain lookup keeps returning the first hit...
      process.env.PATH = second.binDir;
      expect(resolveGhBinaryPath()).toBe(first.fakeGh);

      // ...while forceRefresh (the environment Re-check) picks up the change.
      expect(resolveGhBinaryPath({ forceRefresh: true })).toBe(second.fakeGh);
      expect(resolveGhBinaryPath()).toBe(second.fakeGh);
    } finally {
      process.env.PATH = originalPath;
      clearGhPathCache();
    }
  });

  it('returns null when gh is absent from PATH, fallback paths, and where lookup', () => {
    const emptyDir = makeTempDir('revyme-gh-empty-');
    const resolved = resolveGhBinaryPath({
      env: { PATH: emptyDir },
      fallbackPaths: [path.join(emptyDir, 'missing', 'gh.exe')],
      useWhere: false,
      forceRefresh: true,
    });
    expect(resolved).toBeNull();
  });
});

describe('runGit', () => {
  it('executes git with -c core.longpaths=true, GIT_TERMINAL_PROMPT=0, LC_ALL=C, and stdin', async () => {
    const repoDir = makeTempDir('revyme-git-repo-');
    await runGit(repoDir, ['init']);

    const hashRes = await runGit(repoDir, ['hash-object', '--stdin'], {
      stdin: 'hello revyme\n',
    });
    expect(hashRes.exitCode).toBe(0);
    expect(hashRes.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
  });

  it('forwards core.longpaths=true, extra -c flags, and isolated env to execFileFn', async () => {
    const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const mockExecFile = ((file: string, args: readonly string[], options: any, cb: any) => {
      calls.push({ file, args: [...args], env: options.env });
      cb(null, 'ok\n', '');
      return {} as any;
    }) as any;

    const res = await runGit(process.cwd(), ['status', '--short'], {
      gitPath: '/usr/bin/git',
      extraConfig: [['user.name', 'Tester']],
      env: { CUSTOM_FLAG: '1' },
      execFileFn: mockExecFile,
    });

    expect(res).toEqual({ stdout: 'ok\n', stderr: '', exitCode: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe('/usr/bin/git');
    expect(calls[0].args).toEqual([
      '-c',
      'core.longpaths=true',
      '-c',
      'user.name=Tester',
      'status',
      '--short',
    ]);
    expect(calls[0].env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(calls[0].env.LC_ALL).toBe('C');
    expect(calls[0].env.CUSTOM_FLAG).toBe('1');
  });

  it('throws GitCommandError on non-zero exit unless allowNonZero is true', async () => {
    const repoDir = makeTempDir('revyme-git-err-');
    await runGit(repoDir, ['init']);

    await expect(runGit(repoDir, ['rev-parse', '--verify', 'nonexistent-ref'])).rejects.toThrowError(
      GitCommandError,
    );

    const allowed = await runGit(repoDir, ['rev-parse', '--verify', 'nonexistent-ref'], {
      allowNonZero: true,
    });
    expect(allowed.exitCode).not.toBe(0);
  });

  it('merges partial env including PATH with process.env unless replaceEnv is true', async () => {
    const originalProbe = process.env.REVYME_MERGE_PROBE;
    process.env.REVYME_MERGE_PROBE = 'inherited-ok';
    try {
      const capturedEnvs: NodeJS.ProcessEnv[] = [];
      const mockExecFile = ((_file: string, _args: readonly string[], options: any, cb: any) => {
        capturedEnvs.push(options.env);
        cb(null, '', '');
        return {} as any;
      }) as any;

      await runGit(process.cwd(), ['status'], {
        gitPath: 'git.exe',
        env: { PATH: '/custom/bin' },
        execFileFn: mockExecFile,
      });
      expect(capturedEnvs[0].PATH).toBe('/custom/bin');
      expect(capturedEnvs[0].REVYME_MERGE_PROBE).toBe('inherited-ok');

      await runGit(process.cwd(), ['status'], {
        gitPath: 'git.exe',
        env: { PATH: '/only/bin' },
        replaceEnv: true,
        execFileFn: mockExecFile,
      });
      expect(capturedEnvs[1].PATH).toBe('/only/bin');
      expect(capturedEnvs[1].REVYME_MERGE_PROBE).toBeUndefined();
    } finally {
      if (originalProbe === undefined) {
        delete process.env.REVYME_MERGE_PROBE;
      } else {
        process.env.REVYME_MERGE_PROBE = originalProbe;
      }
    }
  });

  it('redacts GitHub tokens and credentials across GitCommandError message, stdout, stderr, and args and formats subcommand', () => {
    const err = new GitCommandError({
      command: 'C:\\Program Files\\Git\\cmd\\git.exe',
      args: [
        '-c',
        'core.longpaths=true',
        '-c',
        'http.extraheader=Authorization: Basic eC1hY2Nlc3MtdG9rZW46Z2hvX3NlY3JldA==',
        'push',
        'https://x-access-token:ghp_1234567890abcdef@github.com/org/repo.git',
      ],
      cwd: '/tmp/repo',
      exitCode: 128,
      stdout: 'out ghu_stdoutSecretToken123 and github_pat_11ABCDEF_xyz',
      stderr: 'fatal: gho_errToken999 and ghs_actionToken888 rejected',
    });

    expect(err.message).toMatch(/^git push failed \(exit 128\):/);
    expect(err.message).not.toContain('gho_errToken999');
    expect(err.message).not.toContain('ghs_actionToken888');
    expect(err.stderr).not.toContain('gho_errToken999');
    expect(err.stderr).not.toContain('ghs_actionToken888');
    expect(err.stdout).not.toContain('ghu_stdoutSecretToken123');
    expect(err.stdout).not.toContain('github_pat_11ABCDEF_xyz');
    expect(err.args.join(' ')).not.toContain('eC1hY2Nlc3MtdG9rZW46Z2hvX3NlY3JldA==');
    expect(err.args.join(' ')).not.toContain('ghp_1234567890abcdef');
  });

  it('swallows stdin EPIPE errors safely without unhandled error crash', async () => {
    const { PassThrough } = await import('node:stream');
    const mockExecFile = ((_file: string, _args: readonly string[], _options: any, cb: any) => {
      const stdin = new PassThrough();
      // Destroy before end() so writing triggers EPIPE/ERR_STREAM_DESTROYED
      stdin.on('pipe', () => {});
      setImmediate(() => {
        stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
        cb(null, 'ok', '');
      });
      return { stdin } as any;
    }) as any;

    const res = await runGit(process.cwd(), ['hash-object', '--stdin'], {
      gitPath: 'git',
      stdin: 'payload',
      execFileFn: mockExecFile,
    });
    expect(res.exitCode).toBe(0);
  });
});

describe('runGh', () => {
  it('sets GH_PROMPT_DISABLED=1 and GH_NO_UPDATE_NOTIFIER=1 and uses shell:false', async () => {
    let capturedOptions: any;
    let capturedFile = '';
    let capturedArgs: string[] = [];

    const mockExecFile = ((file: string, args: readonly string[], options: any, cb: any) => {
      capturedFile = file;
      capturedArgs = [...args];
      capturedOptions = options;
      cb(null, 'gh version 2.50.0\n', '');
      return {} as any;
    }) as any;

    const res = await runGh(['--version'], {
      ghPath: 'C:\\Program Files\\GitHub CLI\\gh.exe',
      execFileFn: mockExecFile,
    });

    expect(res.exitCode).toBe(0);
    expect(capturedFile).toBe('C:\\Program Files\\GitHub CLI\\gh.exe');
    expect(capturedArgs).toEqual(['--version']);
    expect(capturedOptions.shell).toBe(false);
    expect(capturedOptions.env.GH_PROMPT_DISABLED).toBe('1');
    expect(capturedOptions.env.GH_NO_UPDATE_NOTIFIER).toBe('1');
  });

  it('throws GitCommandError when gh binary cannot be resolved', async () => {
    await expect(
      runGh(['--version'], {
        ghPath: null,
      }),
    ).rejects.toThrowError(GitCommandError);
  });
});

describe('checkGitEnvironment', () => {
  it('detects real git installation on host', async () => {
    const status = await checkGitEnvironment({
      ghPath: null,
    });
    expect(status.gitInstalled).toBe(true);
    expect(status.gitVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(status.gitPath).toBeTruthy();
    expect(status.minGhVersion).toBe('2.40.0');
  });

  it('reports healthy environment when git, gh >= 2.40.0, and identity are configured', async () => {
    const runGitFn = vi.fn(async (_cwd: string, args: readonly string[]) => {
      if (args[0] === '--version') return { stdout: 'git version 2.46.0\n', stderr: '', exitCode: 0 };
      if (args.includes('user.name')) return { stdout: 'Ada Lovelace\n', stderr: '', exitCode: 0 };
      if (args.includes('user.email')) return { stdout: 'ada@example.com\n', stderr: '', exitCode: 0 };
      return { stdout: '', stderr: '', exitCode: 1 };
    });
    const runGhFn = vi.fn(async () => ({
      stdout: 'gh version 2.45.1 (2024-03-01)\n',
      stderr: '',
      exitCode: 0,
    }));

    const status = await checkGitEnvironment({
      gitPath: '/usr/bin/git',
      ghPath: '/usr/bin/gh',
      runGitFn: runGitFn as any,
      runGhFn: runGhFn as any,
    });

    expect(status).toEqual({
      gitInstalled: true,
      gitVersion: '2.46.0',
      gitPath: '/usr/bin/git',
      ghInstalled: true,
      ghVersion: '2.45.1',
      ghPath: '/usr/bin/gh',
      ghSupported: true,
      minGhVersion: '2.40.0',
      gitUserName: 'Ada Lovelace',
      gitUserEmail: 'ada@example.com',
      identityConfigured: true,
      issues: [],
    });
  });

  it('reports unsupported gh version below 2.40.0 and missing identity', async () => {
    const runGitFn = vi.fn(async (_cwd: string, args: readonly string[]) => {
      if (args[0] === '--version') return { stdout: 'git version 2.44.0\n', stderr: '', exitCode: 0 };
      return { stdout: '', stderr: '', exitCode: 1 };
    });
    const runGhFn = vi.fn(async () => ({
      stdout: 'gh version 2.39.0 (2023-11-01)\n',
      stderr: '',
      exitCode: 0,
    }));

    const status = await checkGitEnvironment({
      gitPath: '/usr/bin/git',
      ghPath: '/usr/bin/gh',
      runGitFn: runGitFn as any,
      runGhFn: runGhFn as any,
    });

    expect(status.ghInstalled).toBe(true);
    expect(status.ghSupported).toBe(false);
    expect(status.identityConfigured).toBe(false);
    expect(status.issues.length).toBeGreaterThanOrEqual(2);
    expect(status.issues.some((i) => i.includes('2.40.0'))).toBe(true);
  });
});

describe('setGitIdentity', () => {
  it('validates non-empty name and email', async () => {
    const repoDir = makeTempDir('revyme-git-id-invalid-');
    await expect(setGitIdentity('', 'ada@example.com', repoDir)).rejects.toThrow();
    await expect(setGitIdentity('Ada', '   ', repoDir)).rejects.toThrow();
    await expect(setGitIdentity('Ada', 'not-an-email', repoDir)).rejects.toThrow();
    await expect(setGitIdentity('Ada\nEvil', 'ada@example.com', repoDir)).rejects.toThrow();
  });

  it('sets --local user.name and user.email when scopeDir is provided', async () => {
    const repoDir = makeTempDir('revyme-git-id-local-');
    await runGit(repoDir, ['init']);

    await setGitIdentity('  Ada Lovelace  ', '  ada@example.com  ', repoDir);

    const nameRes = await runGit(repoDir, ['config', '--local', '--get', 'user.name']);
    const emailRes = await runGit(repoDir, ['config', '--local', '--get', 'user.email']);
    expect(nameRes.stdout.trim()).toBe('Ada Lovelace');
    expect(emailRes.stdout.trim()).toBe('ada@example.com');
  });

  it('sets --global user.name and user.email when scopeDir is omitted', async () => {
    const calls: Array<{ cwd: string; args: string[] }> = [];
    const mockRunGit = vi.fn(async (cwd: string, args: readonly string[]) => {
      calls.push({ cwd, args: [...args] });
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    await setGitIdentity('Grace Hopper', 'grace@example.com', undefined, {
      runGitFn: mockRunGit as any,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0].args).toEqual(['config', '--global', 'user.name', 'Grace Hopper']);
    expect(calls[1].args).toEqual(['config', '--global', 'user.email', 'grace@example.com']);
  });
});

describe('withProjectGitLock', () => {
  it('serializes concurrent operations on the same projectId while allowing parallel different projects', async () => {
    const events: string[] = [];

    const p1a = withProjectGitLock('proj-alpha', async () => {
      events.push('alpha-1:start');
      await new Promise((r) => setTimeout(r, 40));
      events.push('alpha-1:end');
      return 'a1';
    });

    const p2 = withProjectGitLock('proj-beta', async () => {
      events.push('beta-1:start');
      await new Promise((r) => setTimeout(r, 10));
      events.push('beta-1:end');
      return 'b1';
    });

    const p1b = withProjectGitLock('proj-alpha', async () => {
      events.push('alpha-2:start');
      events.push('alpha-2:end');
      return 'a2';
    });

    const results = await Promise.all([p1a, p2, p1b]);
    expect(results).toEqual(['a1', 'b1', 'a2']);

    // alpha-2 must not start until alpha-1 finishes
    expect(events.indexOf('alpha-1:end')).toBeLessThan(events.indexOf('alpha-2:start'));
    // beta-1 should finish before alpha-1 completes because it ran in parallel
    expect(events.indexOf('beta-1:end')).toBeLessThan(events.indexOf('alpha-1:end'));
  });

  it('releases the lock if the guarded callback throws', async () => {
    await expect(
      withProjectGitLock('proj-err', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    const next = await withProjectGitLock('proj-err', async () => 'recovered');
    expect(next).toBe('recovered');
  });
});
