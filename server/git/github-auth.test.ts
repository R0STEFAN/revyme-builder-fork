import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildGitHubChildEnv,
  getGitHubTokenForAccount,
  GitHubAuthSessionManager,
  githubAuthSessions,
  listGitHubAccounts,
  parseGhAuthStatusOutput,
} from './github-auth';

class MockChildProcess extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  killed = false;
  killSignal: NodeJS.Signals | number | undefined;

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignal = signal;
    this.emit('exit', null, typeof signal === 'string' ? signal : 'SIGTERM');
    return true;
  }
}

describe('parseGhAuthStatusOutput', () => {
  it('parses gh auth status --json hosts output with active and inactive accounts', () => {
    const json = JSON.stringify({
      hosts: {
        'github.com': [
          {
            state: 'success',
            active: true,
            host: 'github.com',
            login: 'alice',
            scopes: 'repo, read:org, workflow',
          },
          {
            state: 'success',
            active: false,
            host: 'github.com',
            login: 'bob',
            scopes: ['gist', 'repo'],
          },
        ],
      },
    });

    expect(parseGhAuthStatusOutput(json)).toEqual([
      { login: 'alice', active: true, host: 'github.com', scopes: ['repo', 'read:org', 'workflow'] },
      { login: 'bob', active: false, host: 'github.com', scopes: ['gist', 'repo'] },
    ]);
  });

  it('parses gh auth status text output with ANSI codes and multiple accounts', () => {
    const raw = [
      '\u001b[1mgithub.com\u001b[0m',
      '  \u001b[32m✓\u001b[0m Logged in to github.com account \u001b[1malice\u001b[0m (keyring)',
      '  - Active account: true',
      '  - Git operations protocol: https',
      '  - Token: gho_****',
      "  - Token scopes: 'repo', 'read:org'",
      '',
      '  ✓ Logged in to github.com account bob (keyring)',
      '  - Active account: false',
      '  - Git operations protocol: https',
      '  - Token: gho_****',
      "  - Token scopes: 'gist'",
    ].join('\n');

    expect(parseGhAuthStatusOutput(raw)).toEqual([
      { login: 'alice', active: true, host: 'github.com', scopes: ['repo', 'read:org'] },
      { login: 'bob', active: false, host: 'github.com', scopes: ['gist'] },
    ]);
  });

  it('parses legacy single-account text output and handles empty output', () => {
    const legacy = [
      'github.com',
      '  ✓ Logged in to github.com as octocat (oauth_token)',
      "  ✓ Token scopes: 'repo'",
    ].join('\n');

    expect(parseGhAuthStatusOutput(legacy)).toEqual([
      { login: 'octocat', active: true, host: 'github.com', scopes: ['repo'] },
    ]);
    expect(parseGhAuthStatusOutput('')).toEqual([]);
  });
});

describe('listGitHubAccounts & getGitHubTokenForAccount', () => {
  it('lists accounts via gh auth status --hostname github.com', async () => {
    const runGhFn = vi.fn(async (args: readonly string[]) => {
      expect(args).toContain('status');
      expect(args).toContain('--hostname');
      expect(args).toContain('github.com');
      return {
        stdout: JSON.stringify({
          hosts: {
            'github.com': [{ login: 'octocat', active: true, host: 'github.com', scopes: 'repo' }],
          },
        }),
        stderr: '',
        exitCode: 0,
      };
    });

    const accounts = await listGitHubAccounts({ runGhFn: runGhFn as any });
    expect(accounts).toEqual([
      { login: 'octocat', active: true, host: 'github.com', scopes: ['repo'] },
    ]);
  });

  it('gets token with --user when accountLogin is specified and without --user when omitted', async () => {
    const calls: string[][] = [];
    const runGhFn = vi.fn(async (args: readonly string[]) => {
      calls.push([...args]);
      if (args.includes('--user')) {
        return { stdout: '  gho_user_token_123 \r\n', stderr: '', exitCode: 0 };
      }
      return { stdout: 'gho_default_token_456\n', stderr: '', exitCode: 0 };
    });

    const userToken = await getGitHubTokenForAccount('alice', { runGhFn: runGhFn as any });
    const defaultToken = await getGitHubTokenForAccount(undefined, { runGhFn: runGhFn as any });

    expect(userToken).toBe('gho_user_token_123');
    expect(defaultToken).toBe('gho_default_token_456');
    expect(calls[0]).toEqual(['auth', 'token', '--hostname', 'github.com', '--user', 'alice']);
    expect(calls[1]).toEqual(['auth', 'token', '--hostname', 'github.com']);
  });

  it('returns null when gh auth token exits non-zero or returns empty', async () => {
    const runGhFn = vi.fn(async () => ({ stdout: '', stderr: 'no token', exitCode: 1 }));
    await expect(getGitHubTokenForAccount('missing', { runGhFn: runGhFn as any })).resolves.toBeNull();
  });
});

describe('buildGitHubChildEnv', () => {
  it('clears conflicting askpass/token vars and injects GIT_CONFIG_COUNT=3 without persisting config', async () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      GIT_ASKPASS: '/bad/askpass',
      SSH_ASKPASS: '/bad/ssh-askpass',
      GIT_CREDENTIALS: 'bad',
      GCM_INTERACTIVE: 'always',
      GITHUB_TOKEN: 'stale-token',
      GIT_CONFIG_PARAMETERS: "'credential.helper=store'",
    };

    const runGhFn = vi.fn(async () => ({
      stdout: 'gho_secret_token\n',
      stderr: '',
      exitCode: 0,
    }));

    const childEnv = await buildGitHubChildEnv('octocat', baseEnv, { runGhFn: runGhFn as any });

    expect(childEnv.GIT_ASKPASS).toBeUndefined();
    expect(childEnv.SSH_ASKPASS).toBeUndefined();
    expect(childEnv.GIT_CREDENTIALS).toBeUndefined();
    expect(childEnv.GCM_INTERACTIVE).toBeUndefined();
    expect(childEnv.GITHUB_TOKEN).toBeUndefined();
    expect(childEnv.GIT_CONFIG_PARAMETERS).toBeUndefined();
    expect(childEnv.GIT_TERMINAL_PROMPT).toBe('0');
    expect(childEnv.GH_PROMPT_DISABLED).toBe('1');

    expect(childEnv.GH_TOKEN).toBe('gho_secret_token');
    expect(childEnv.GIT_CONFIG_COUNT).toBe('3');
    expect(childEnv.GIT_CONFIG_KEY_0).toBe('credential.helper');
    expect(childEnv.GIT_CONFIG_VALUE_0).toBe('');
    expect(childEnv.GIT_CONFIG_KEY_1).toBe('credential.https://github.com.helper');
    expect(childEnv.GIT_CONFIG_VALUE_1).toBe('');
    expect(childEnv.GIT_CONFIG_KEY_2).toBe('http.https://github.com/.extraheader');
    expect(childEnv.GIT_CONFIG_VALUE_2).toBe(
      `Authorization: Basic ${Buffer.from('x-access-token:gho_secret_token').toString('base64')}`,
    );
  });

  it('preserves existing GIT_CONFIG_COUNT entries from baseEnv', async () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'safe.directory',
      GIT_CONFIG_VALUE_0: '*',
    };

    const childEnv = await buildGitHubChildEnv('octocat', baseEnv, {
      token: 'tok_123',
    });

    expect(childEnv.GIT_CONFIG_COUNT).toBe('4');
    expect(childEnv.GIT_CONFIG_KEY_0).toBe('safe.directory');
    expect(childEnv.GIT_CONFIG_VALUE_0).toBe('*');
    expect(childEnv.GIT_CONFIG_KEY_1).toBe('credential.helper');
    expect(childEnv.GIT_CONFIG_KEY_2).toBe('credential.https://github.com.helper');
    expect(childEnv.GIT_CONFIG_KEY_3).toBe('http.https://github.com/.extraheader');
  });

  it('omits GH_TOKEN and extraheader when no token resolves', async () => {
    const childEnv = await buildGitHubChildEnv(undefined, { PATH: '/usr/bin' }, { token: null });
    expect(childEnv.GH_TOKEN).toBeUndefined();
    expect(childEnv.GIT_CONFIG_COUNT).toBeUndefined();
    expect(childEnv.GIT_TERMINAL_PROMPT).toBe('0');
    expect(childEnv.GH_PROMPT_DISABLED).toBe('1');
  });

  describe('with process.env GIT_CONFIG_COUNT fallback', () => {
    const savedKeys = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'] as const;
    const backup: Record<string, string | undefined> = {};

    afterEach(() => {
      for (const k of savedKeys) {
        if (backup[k] === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = backup[k];
        }
      }
    });

    it('reads existing GIT_CONFIG_COUNT from process.env when baseEnv is omitted', async () => {
      for (const k of savedKeys) {
        backup[k] = process.env[k];
      }
      process.env.GIT_CONFIG_COUNT = '1';
      process.env.GIT_CONFIG_KEY_0 = 'safe.directory';
      process.env.GIT_CONFIG_VALUE_0 = '*';

      const childEnv = await buildGitHubChildEnv('octocat', undefined, { token: 'tok_from_proc' });
      expect(childEnv.GIT_CONFIG_COUNT).toBe('4');
      expect(childEnv.GIT_CONFIG_KEY_0).toBe('safe.directory');
      expect(childEnv.GIT_CONFIG_VALUE_0).toBe('*');
      expect(childEnv.GIT_CONFIG_KEY_1).toBe('credential.helper');
      expect(childEnv.GIT_CONFIG_KEY_2).toBe('credential.https://github.com.helper');
      expect(childEnv.GIT_CONFIG_KEY_3).toBe('http.https://github.com/.extraheader');
    });
  });
});

describe('GitHubAuthSessionManager', () => {
  it('exports default singleton githubAuthSessions', () => {
    expect(githubAuthSessions).toBeInstanceOf(GitHubAuthSessionManager);
  });

  it('starts device-code login session, sends Enter only on prompt, and completes authentication', async () => {
    const child = new MockChildProcess();
    const stdinChunks: string[] = [];
    child.stdin.on('data', (chunk) => stdinChunks.push(chunk.toString('utf8')));

    let spawnedArgs: string[] = [];
    const manager = new GitHubAuthSessionManager({
      resolveGhPathFn: () => '/usr/bin/gh',
      spawnFn: ((_cmd: string, args: readonly string[]) => {
        spawnedArgs = [...args];
        setTimeout(() => {
          child.stderr.write('\u001b[1m! First copy your one-time code:\u001b[0m ABCD-1234\n');
          expect(stdinChunks).toEqual([]);
          child.stderr.write('Press Enter to open https://github.com/login/device in your browser... ');
        }, 15);
        return child as any;
      }) as any,
      listAccountsFn: async () => [{ login: 'octocat', active: true, host: 'github.com' }],
      deviceCodeWaitTimeoutMs: 1000,
    });

    const session = await manager.startLoginSession();
    expect(spawnedArgs).toEqual(['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web']);
    expect(session.status).toBe('pending');
    expect(session.deviceCode).toBe('ABCD-1234');
    expect(session.verificationUrl).toBe('https://github.com/login/device');
    expect(stdinChunks.join('')).toBe('\n');

    child.stdout.write('✓ Authentication complete.\n');
    child.emit('exit', 0, null);
    await new Promise((r) => setTimeout(r, 20));

    const updated = manager.getSession(session.id);
    expect(updated?.status).toBe('authenticated');
    expect(updated?.account).toBe('octocat');
    expect(updated?.error).toBeNull();
  });

  it('marks session failed when gh exits non-zero', async () => {
    const child = new MockChildProcess();
    const manager = new GitHubAuthSessionManager({
      resolveGhPathFn: () => '/usr/bin/gh',
      spawnFn: (() => {
        setTimeout(() => {
          child.stderr.write('error: device flow expired\n');
          child.emit('exit', 1, null);
        }, 10);
        return child as any;
      }) as any,
      deviceCodeWaitTimeoutMs: 500,
    });

    const session = await manager.startLoginSession();
    expect(session.status).toBe('failed');
    expect(session.error).toContain('device flow expired');
  });

  it('cancels an active session and kills the child process', async () => {
    const child = new MockChildProcess();
    const manager = new GitHubAuthSessionManager({
      resolveGhPathFn: () => '/usr/bin/gh',
      spawnFn: (() => {
        setTimeout(() => {
          child.stderr.write('! First copy your one-time code: WXYZ-9876\n');
          child.stderr.write('Open https://github.com/login/device\n');
        }, 10);
        return child as any;
      }) as any,
      deviceCodeWaitTimeoutMs: 500,
    });

    const session = await manager.startLoginSession();
    expect(session.status).toBe('pending');

    const cancelled = manager.cancelSession(session.id);
    expect(cancelled?.status).toBe('cancelled');
    expect(child.killed).toBe(true);
    expect(manager.getSession(session.id)?.status).toBe('cancelled');
  });

  it('kills child and marks failed if deviceCodeWaitTimeoutMs elapses with no device code', async () => {
    const child = new MockChildProcess();
    const manager = new GitHubAuthSessionManager({
      resolveGhPathFn: () => '/usr/bin/gh',
      spawnFn: (() => child as any) as any,
      deviceCodeWaitTimeoutMs: 40,
    });

    const session = await manager.startLoginSession();
    expect(session.status).toBe('failed');
    expect(session.error).toMatch(/timed out/i);
    expect(child.killed).toBe(true);
    expect(manager.getSession(session.id)?.status).toBe('failed');
  });

  it('kills abandoned pending child when sessionTimeoutMs TTL expires', async () => {
    const child = new MockChildProcess();
    const manager = new GitHubAuthSessionManager({
      resolveGhPathFn: () => '/usr/bin/gh',
      spawnFn: (() => {
        setTimeout(() => {
          child.stderr.write('! First copy your one-time code: TTL1-2222\n');
          child.stderr.write('Open https://github.com/login/device\n');
        }, 5);
        return child as any;
      }) as any,
      deviceCodeWaitTimeoutMs: 500,
      sessionTimeoutMs: 50,
    });

    const session = await manager.startLoginSession();
    expect(session.status).toBe('pending');
    expect(session.deviceCode).toBe('TTL1-2222');

    await new Promise((r) => setTimeout(r, 80));
    const updated = manager.getSession(session.id);
    expect(updated?.status).toBe('failed');
    expect(updated?.error).toMatch(/timed out/i);
    expect(child.killed).toBe(true);
  });

  it('cancelAll and dispose terminate all active child processes and remove exit listener', async () => {
    const beforeExitListeners = process.listenerCount('exit');
    const child1 = new MockChildProcess();
    const child2 = new MockChildProcess();
    const children = [child1, child2];
    let idx = 0;

    const manager = new GitHubAuthSessionManager({
      resolveGhPathFn: () => '/usr/bin/gh',
      spawnFn: (() => {
        const c = children[idx++];
        setTimeout(() => {
          c.stderr.write('! First copy your one-time code: DISP-0001\n');
          c.stderr.write('Open https://github.com/login/device\n');
        }, 5);
        return c as any;
      }) as any,
      deviceCodeWaitTimeoutMs: 500,
    });

    const s1 = await manager.startLoginSession();
    const s2 = await manager.startLoginSession();
    expect(process.listenerCount('exit')).toBe(beforeExitListeners + 1);

    manager.dispose();

    expect(child1.killed).toBe(true);
    expect(child2.killed).toBe(true);
    expect(manager.getSession(s1.id)?.status).toBe('cancelled');
    expect(manager.getSession(s2.id)?.status).toBe('cancelled');
    expect(process.listenerCount('exit')).toBe(beforeExitListeners);
  });
});
