import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { resolveGhBinaryPath, runGh, type RunGhOptions } from './git-tools';

const DEFAULT_GITHUB_HOST = 'github.com';
const DEFAULT_VERIFICATION_URL = 'https://github.com/login/device';
const DEFAULT_SESSION_TIMEOUT_MS = 10 * 60 * 1000;
const ANSI_ESCAPE_RE = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]/g;
const DEVICE_CODE_RE = /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/;
const VERIFICATION_URL_RE = /https:\/\/github\.com\/login\/device(?:[^\s.,;)'"]*)?/;
const PRESS_ENTER_PROMPT_RE = /press\s+enter\s+to\s+open/i;

export interface GitHubAccountInfo {
  login: string;
  active: boolean;
  host: string;
  scopes?: string[];
}

export interface GitHubAuthCommandOptions {
  host?: string;
  runGhFn?: typeof runGh;
  ghPath?: string | null;
}

export interface BuildGitHubChildEnvOptions extends GitHubAuthCommandOptions {
  token?: string | null;
}

export type GitHubAuthSessionStatus = 'pending' | 'authenticated' | 'failed' | 'cancelled';

export interface GitHubAuthSession {
  id: string;
  status: GitHubAuthSessionStatus;
  deviceCode: string | null;
  verificationUrl: string | null;
  account: string | null;
  error: string | null;
  createdAt: number;
}

export interface GitHubAuthSessionManagerOptions {
  spawnFn?: typeof spawn;
  resolveGhPathFn?: () => string | null;
  listAccountsFn?: () => Promise<GitHubAccountInfo[]>;
  deviceCodeWaitTimeoutMs?: number;
  sessionTimeoutMs?: number;
  nowFn?: () => number;
}

export interface StartLoginSessionOptions {
  host?: string;
  ghPath?: string | null;
  env?: NodeJS.ProcessEnv;
}

interface InternalSessionRecord {
  snapshot: GitHubAuthSession;
  child: ChildProcess | null;
  settledWait: boolean;
  resolveWait?: () => void;
  waitTimer?: ReturnType<typeof setTimeout>;
  ttlTimer?: ReturnType<typeof setTimeout>;
}

function killChildProcess(child: ChildProcess | null): void {
  if (!child || child.killed) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore if already exited
  }
  if (process.platform === 'win32' && typeof child.pid === 'number' && !child.killed) {
    try {
      execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
      });
    } catch {
      // ignore fallback failure
    }
  }
}

function stripAnsi(text: string): string {
  return String(text ?? '').replace(ANSI_ESCAPE_RE, '');
}

function parseScopesList(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const cleaned = raw
      .map((item) => String(item).trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (typeof raw === 'string') {
    const cleaned = raw
      .split(',')
      .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  return undefined;
}

/**
 * Parse `gh auth status` output (either `--json hosts` or human-readable text) into `GitHubAccountInfo[]`.
 */
export function parseGhAuthStatusOutput(
  rawStdout: string,
  targetHost = DEFAULT_GITHUB_HOST,
): GitHubAccountInfo[] {
  const cleaned = stripAnsi(rawStdout).trim();
  if (!cleaned) return [];

  // 1. Try JSON output from `gh auth status --json hosts`
  if (cleaned.startsWith('{') || cleaned.startsWith('[')) {
    try {
      const parsed = JSON.parse(cleaned) as {
        hosts?: Record<
          string,
          Array<{
            login?: string;
            active?: boolean;
            host?: string;
            scopes?: string | string[];
          }>
        >;
      };
      if (parsed && parsed.hosts && typeof parsed.hosts === 'object') {
        const entries = parsed.hosts[targetHost] ?? [];
        const accounts: GitHubAccountInfo[] = [];
        for (const item of entries) {
          if (!item || typeof item.login !== 'string' || !item.login.trim()) continue;
          const info: GitHubAccountInfo = {
            login: item.login.trim(),
            active: Boolean(item.active),
            host: (item.host && item.host.trim()) || targetHost,
          };
          const scopes = parseScopesList(item.scopes);
          if (scopes) info.scopes = scopes;
          accounts.push(info);
        }
        return accounts;
      }
    } catch {
      // Fall through to text parser
    }
  }

  // 2. Text output parser
  const lines = cleaned.split(/\r?\n/);
  const accounts: GitHubAccountInfo[] = [];
  let currentHost = targetHost;
  let currentAccount: GitHubAccountInfo | null = null;
  let sawActiveField = false;

  const flushCurrent = () => {
    if (!currentAccount) return;
    if (!sawActiveField) {
      currentAccount.active = true;
    }
    if (currentAccount.host.toLowerCase() === targetHost.toLowerCase()) {
      accounts.push(currentAccount);
    }
    currentAccount = null;
    sawActiveField = false;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Top-level host header line (non-indented hostname without spaces)
    if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t') && /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(line)) {
      flushCurrent();
      currentHost = line;
      continue;
    }

    const loginMatch =
      line.match(/Logged in to\s+([^\s]+)\s+account\s+([^\s(]+)/i) ||
      line.match(/Logged in to\s+([^\s]+)\s+as\s+([^\s(]+)/i);
    if (loginMatch) {
      flushCurrent();
      currentAccount = {
        login: loginMatch[2].trim(),
        active: false,
        host: loginMatch[1].trim() || currentHost,
      };
      sawActiveField = false;
      continue;
    }

    if (!currentAccount) continue;

    const activeMatch = line.match(/Active account:\s*(true|false)/i);
    if (activeMatch) {
      currentAccount.active = activeMatch[1].toLowerCase() === 'true';
      sawActiveField = true;
      continue;
    }

    const scopesMatch = line.match(/Token scopes:\s*(.+)$/i);
    if (scopesMatch) {
      const scopes = parseScopesList(scopesMatch[1]);
      if (scopes) {
        currentAccount.scopes = scopes;
      }
    }
  }

  flushCurrent();
  return accounts;
}

/**
 * List authenticated GitHub accounts for `github.com` via `gh auth status`.
 */
export async function listGitHubAccounts(
  opts?: GitHubAuthCommandOptions,
): Promise<GitHubAccountInfo[]> {
  const host = opts?.host || DEFAULT_GITHUB_HOST;
  const runGhFn = opts?.runGhFn ?? runGh;
  const ghOpts: RunGhOptions = {
    allowNonZero: true,
    ...(opts && 'ghPath' in opts ? { ghPath: opts.ghPath } : {}),
  };

  const jsonRes = await runGhFn(
    ['auth', 'status', '--hostname', host, '--json', 'hosts'],
    ghOpts,
  );

  const combinedJsonAttempt = `${jsonRes.stdout}\n${jsonRes.stderr}`.trim();
  if (combinedJsonAttempt && !/unknown flag:\s*--json/i.test(combinedJsonAttempt)) {
    return parseGhAuthStatusOutput(jsonRes.stdout.trim() ? jsonRes.stdout : combinedJsonAttempt, host);
  }

  const textRes = await runGhFn(['auth', 'status', '--hostname', host], ghOpts);
  return parseGhAuthStatusOutput(`${textRes.stdout}\n${textRes.stderr}`, host);
}

/**
 * Retrieve the OAuth token for a specific (or active) `github.com` account without persisting it.
 */
export async function getGitHubTokenForAccount(
  accountLogin?: string,
  opts?: GitHubAuthCommandOptions,
): Promise<string | null> {
  const host = opts?.host || DEFAULT_GITHUB_HOST;
  const runGhFn = opts?.runGhFn ?? runGh;
  const args = ['auth', 'token', '--hostname', host];
  if (accountLogin && accountLogin.trim()) {
    args.push('--user', accountLogin.trim());
  }

  try {
    const res = await runGhFn(args, {
      allowNonZero: true,
      ...(opts && 'ghPath' in opts ? { ghPath: opts.ghPath } : {}),
    });
    if (res.exitCode !== 0) {
      return null;
    }
    const token = res.stdout.trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

/**
 * Build an isolated child-process environment with transient `GIT_CONFIG_*` credentials
 * so tokens are never written into `.git/config`.
 */
export async function buildGitHubChildEnv(
  accountLogin?: string,
  baseEnv?: NodeJS.ProcessEnv,
  opts?: BuildGitHubChildEnvOptions,
): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...(baseEnv ?? process.env) };

  // Remove conflicting askpass/token/credential overrides from parent environment
  delete env.GIT_ASKPASS;
  delete env.SSH_ASKPASS;
  delete env.GIT_CREDENTIALS;
  delete env.GCM_INTERACTIVE;
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  delete env.GIT_CONFIG_PARAMETERS;

  env.GIT_TERMINAL_PROMPT = '0';
  env.GH_PROMPT_DISABLED = '1';
  env.GH_NO_UPDATE_NOTIFIER = '1';

  const token =
    opts && 'token' in opts
      ? opts.token ?? null
      : await getGitHubTokenForAccount(accountLogin, opts);

  if (token) {
    env.GH_TOKEN = token;

    const rawExistingCount = Number.parseInt(String(env.GIT_CONFIG_COUNT ?? '0'), 10);
    const existingCount = Number.isFinite(rawExistingCount) && rawExistingCount > 0 ? rawExistingCount : 0;

    const basicAuth = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
    const entries: Array<[string, string]> = [
      ['credential.helper', ''],
      ['credential.https://github.com.helper', ''],
      ['http.https://github.com/.extraheader', `Authorization: Basic ${basicAuth}`],
    ];

    env.GIT_CONFIG_COUNT = String(existingCount + entries.length);
    entries.forEach(([key, value], offset) => {
      const idx = existingCount + offset;
      env[`GIT_CONFIG_KEY_${idx}`] = key;
      env[`GIT_CONFIG_VALUE_${idx}`] = value;
    });
  }

  return env;
}

/**
 * Manages non-blocking GitHub CLI (`gh auth login --web`) device-code authentication sessions.
 */
export class GitHubAuthSessionManager {
  private readonly sessions = new Map<string, InternalSessionRecord>();
  private readonly spawnFn: typeof spawn;
  private readonly resolveGhPathFn: () => string | null;
  private readonly listAccountsFn: () => Promise<GitHubAccountInfo[]>;
  private readonly deviceCodeWaitTimeoutMs: number;
  private readonly sessionTimeoutMs: number;
  private readonly nowFn: () => number;
  private exitListenerAttached = false;

  private readonly onProcessExit = () => {
    for (const record of this.sessions.values()) {
      killChildProcess(record.child);
      record.child = null;
    }
  };

  constructor(opts?: GitHubAuthSessionManagerOptions) {
    this.spawnFn = opts?.spawnFn ?? spawn;
    this.resolveGhPathFn = opts?.resolveGhPathFn ?? resolveGhBinaryPath;
    this.listAccountsFn = opts?.listAccountsFn ?? (() => listGitHubAccounts());
    this.deviceCodeWaitTimeoutMs = opts?.deviceCodeWaitTimeoutMs ?? 5000;
    this.sessionTimeoutMs = opts?.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS;
    this.nowFn = opts?.nowFn ?? (() => Date.now());
  }

  private syncExitListener(): void {
    let hasActiveChild = false;
    for (const record of this.sessions.values()) {
      if (record.child !== null) {
        hasActiveChild = true;
        break;
      }
    }
    if (hasActiveChild && !this.exitListenerAttached) {
      process.on('exit', this.onProcessExit);
      this.exitListenerAttached = true;
    } else if (!hasActiveChild && this.exitListenerAttached) {
      process.off('exit', this.onProcessExit);
      this.exitListenerAttached = false;
    }
  }

  private clearSessionTimers(record: InternalSessionRecord): void {
    if (record.waitTimer) {
      clearTimeout(record.waitTimer);
      record.waitTimer = undefined;
    }
    if (record.ttlTimer) {
      clearTimeout(record.ttlTimer);
      record.ttlTimer = undefined;
    }
  }

  async startLoginSession(opts?: StartLoginSessionOptions): Promise<GitHubAuthSession> {
    const ghBinary =
      opts && 'ghPath' in opts ? opts.ghPath ?? null : this.resolveGhPathFn();
    if (!ghBinary) {
      throw new Error('GitHub CLI (gh) is not installed or could not be found.');
    }

    const host = opts?.host || DEFAULT_GITHUB_HOST;
    const id = crypto.randomUUID();
    const snapshot: GitHubAuthSession = {
      id,
      status: 'pending',
      deviceCode: null,
      verificationUrl: null,
      account: null,
      error: null,
      createdAt: this.nowFn(),
    };

    const record: InternalSessionRecord = {
      snapshot,
      child: null,
      settledWait: false,
    };
    this.sessions.set(id, record);

    const env: NodeJS.ProcessEnv = {
      ...(opts?.env ?? process.env),
      GH_NO_UPDATE_NOTIFIER: '1',
    };

    const child = this.spawnFn(
      ghBinary,
      ['auth', 'login', '--hostname', host, '--git-protocol', 'https', '--web'],
      {
        env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    record.child = child;
    this.syncExitListener();
    child.stdin?.on('error', () => {});

    let combinedOutput = '';
    let sentEnter = false;

    const finishWait = () => {
      if (record.settledWait) return;
      record.settledWait = true;
      if (record.waitTimer) {
        clearTimeout(record.waitTimer);
        record.waitTimer = undefined;
      }
      record.resolveWait?.();
    };

    record.ttlTimer = setTimeout(() => {
      if (snapshot.status === 'pending') {
        snapshot.status = 'failed';
        snapshot.error = 'GitHub authentication session timed out.';
        const activeChild = record.child;
        record.child = null;
        killChildProcess(activeChild);
        this.clearSessionTimers(record);
        this.syncExitListener();
        finishWait();
      }
    }, this.sessionTimeoutMs);
    record.ttlTimer.unref?.();

    const handleChunk = (chunk: Buffer | string) => {
      const text = stripAnsi(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      combinedOutput += text;

      if (!snapshot.deviceCode) {
        const codeMatch = combinedOutput.match(DEVICE_CODE_RE);
        if (codeMatch) {
          snapshot.deviceCode = codeMatch[0];
        }
      }

      if (!snapshot.verificationUrl) {
        const urlMatch = combinedOutput.match(VERIFICATION_URL_RE);
        if (urlMatch) {
          snapshot.verificationUrl = urlMatch[0];
        }
      }

      if (!sentEnter && PRESS_ENTER_PROMPT_RE.test(combinedOutput)) {
        sentEnter = true;
        child.stdin?.write('\n');
        if (!snapshot.verificationUrl) {
          snapshot.verificationUrl = DEFAULT_VERIFICATION_URL;
        }
      }

      if (snapshot.deviceCode && snapshot.verificationUrl) {
        finishWait();
      }
    };

    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);

    child.on('error', (err) => {
      if (snapshot.status === 'pending') {
        snapshot.status = 'failed';
        snapshot.error = err.message;
      }
      record.child = null;
      this.clearSessionTimers(record);
      this.syncExitListener();
      finishWait();
    });

    child.on('exit', async (code) => {
      record.child = null;
      this.clearSessionTimers(record);
      this.syncExitListener();

      if (snapshot.status !== 'pending') {
        finishWait();
        return;
      }

      if (code === 0) {
        try {
          const accounts = await this.listAccountsFn();
          const active = accounts.find((acc) => acc.active) ?? accounts[0];
          if (active) {
            snapshot.account = active.login;
          }
        } catch {
          // Best-effort account resolution
        }
        if (!snapshot.account) {
          const fallbackMatch =
            combinedOutput.match(/Logged in as\s+([^\s!]+)/i) ||
            combinedOutput.match(/account\s+([^\s(]+)/i);
          if (fallbackMatch) {
            snapshot.account = fallbackMatch[1].trim();
          }
        }
        snapshot.status = 'authenticated';
        snapshot.error = null;
      } else {
        snapshot.status = 'failed';
        snapshot.error =
          combinedOutput.trim() || `gh auth login exited with code ${code ?? 'null'}`;
      }
      finishWait();
    });

    await new Promise<void>((resolve) => {
      if (record.settledWait) {
        resolve();
        return;
      }
      record.resolveWait = resolve;
      record.waitTimer = setTimeout(() => {
        if (!snapshot.deviceCode && snapshot.status === 'pending') {
          snapshot.status = 'failed';
          snapshot.error = 'Timed out waiting for GitHub device code.';
          const activeChild = record.child;
          record.child = null;
          killChildProcess(activeChild);
          this.clearSessionTimers(record);
          this.syncExitListener();
        }
        finishWait();
      }, this.deviceCodeWaitTimeoutMs);
    });

    return { ...snapshot };
  }

  getSession(sessionId: string): GitHubAuthSession | null {
    const record = this.sessions.get(sessionId);
    return record ? { ...record.snapshot } : null;
  }

  cancelSession(sessionId: string): GitHubAuthSession | null {
    const record = this.sessions.get(sessionId);
    if (!record) return null;

    if (record.snapshot.status === 'pending') {
      record.snapshot.status = 'cancelled';
    }
    this.clearSessionTimers(record);
    const activeChild = record.child;
    record.child = null;
    killChildProcess(activeChild);
    this.syncExitListener();
    record.settledWait = true;
    record.resolveWait?.();

    return { ...record.snapshot };
  }

  cancelAll(): void {
    for (const id of this.sessions.keys()) {
      this.cancelSession(id);
    }
    this.syncExitListener();
  }

  dispose(): void {
    this.cancelAll();
    if (this.exitListenerAttached) {
      process.off('exit', this.onProcessExit);
      this.exitListenerAttached = false;
    }
  }
}

export const githubAuthSessions = new GitHubAuthSessionManager();
