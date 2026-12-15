import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeId } from '../folder-storage';
import { resolveRealGitPath } from './worktree-manager';

export const MIN_GH_VERSION = '2.40.0';

const MAX_BUFFER_BYTES = 64 * 1024 * 1024;

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type ExecFileFn = typeof execFile;

export interface RunGitOptions {
  env?: NodeJS.ProcessEnv;
  replaceEnv?: boolean;
  stdin?: string | Buffer;
  allowNonZero?: boolean;
  extraConfig?: ReadonlyArray<readonly [string, string]>;
  config?: Record<string, string>;
  timeoutMs?: number;
  gitPath?: string;
  execFileFn?: ExecFileFn;
}

export interface RunGhOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  replaceEnv?: boolean;
  stdin?: string | Buffer;
  allowNonZero?: boolean;
  timeoutMs?: number;
  ghPath?: string | null;
  execFileFn?: ExecFileFn;
}

export interface ResolveGhPathOptions {
  env?: NodeJS.ProcessEnv;
  forceRefresh?: boolean;
  fallbackPaths?: readonly string[];
  useWhere?: boolean;
  ghPath?: string | null;
}

export interface GitEnvironmentStatus {
  gitInstalled: boolean;
  gitVersion: string | null;
  gitPath: string | null;
  ghInstalled: boolean;
  ghVersion: string | null;
  ghPath: string | null;
  ghSupported: boolean;
  minGhVersion: string;
  gitUserName: string | null;
  gitUserEmail: string | null;
  identityConfigured: boolean;
  issues: string[];
}

export interface CheckGitEnvironmentOptions {
  gitPath?: string | null;
  ghPath?: string | null;
  resolveGitPath?: () => string;
  resolveGhPath?: () => string | null;
  runGitFn?: typeof runGit;
  runGhFn?: typeof runGh;
  scopeDir?: string;
}

export interface SetGitIdentityOptions {
  runGitFn?: typeof runGit;
}

function extractSubcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-c' || arg === '-C' || arg === '--git-dir' || arg === '--work-tree') {
      i++;
      continue;
    }
    if (arg.startsWith('-')) {
      continue;
    }
    return arg;
  }
  return args[0] ?? '';
}

export class GitCommandError extends Error {
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly signal: NodeJS.Signals | null;
  readonly code?: string;

  constructor(params: {
    command: string;
    args: readonly string[];
    cwd: string;
    exitCode: number | null;
    stdout: string;
    stderr: string;
    signal?: NodeJS.Signals | null;
    code?: string;
    message?: string;
  }) {
    const cleanStdout = redactSecrets(params.stdout);
    const cleanStderr = redactSecrets(params.stderr);
    const cleanArgs = params.args.map(redactSecrets);
    const detail = params.message || cleanStderr.trim() || cleanStdout.trim() || 'Command failed';
    const sanitizedDetail = redactSecrets(detail);
    // Split on both separators so Windows-style paths render correctly on POSIX too.
    const displayCmd = (params.command.split(/[\\/]/).pop() ?? params.command).replace(/\.(exe|cmd|bat)$/i, '');
    const subcommand = extractSubcommand(cleanArgs);
    super(
      params.message
        ? redactSecrets(params.message)
        : `${displayCmd}${subcommand ? ` ${subcommand}` : ''} failed (exit ${params.exitCode ?? 'null'}): ${sanitizedDetail}`,
    );
    this.name = 'GitCommandError';
    this.command = params.command;
    this.args = cleanArgs;
    this.cwd = params.cwd;
    this.exitCode = params.exitCode;
    this.stdout = cleanStdout;
    this.stderr = cleanStderr;
    this.signal = params.signal ?? null;
    this.code = params.code;
  }
}

function redactSecrets(text: string): string {
  return text
    .replace(/Authorization:\s*Basic\s+[A-Za-z0-9+/=]+/gi, 'Authorization: Basic [REDACTED]')
    .replace(/x-access-token:[^\s@'"]+/gi, 'x-access-token:[REDACTED]')
    .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+\b/g, '[REDACTED_GH_TOKEN]');
}

function parseSemverTuple(version: string): [number, number, number] {
  const match = String(version ?? '').trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/i);
  if (!match) {
    return [0, 0, 0];
  }
  return [
    Number.parseInt(match[1] ?? '0', 10) || 0,
    Number.parseInt(match[2] ?? '0', 10) || 0,
    Number.parseInt(match[3] ?? '0', 10) || 0,
  ];
}

/**
 * Compare two semver strings (`major.minor.patch`), returning -1, 0, or 1.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] < pb[i]) return -1;
    if (pa[i] > pb[i]) return 1;
  }
  return 0;
}

/**
 * Parse `gh --version` stdout and return the `major.minor.patch` version string or `null`.
 */
export function parseGhVersion(stdout: string): string | null {
  const text = String(stdout ?? '').trim();
  if (!text) return null;
  const match = text.match(/\bgh\s+version\s+v?(\d+\.\d+\.\d+)\b/i);
  return match ? match[1] : null;
}

/**
 * Parse `git --version` stdout and return the `major.minor.patch` version string or `null`.
 */
export function parseGitVersion(stdout: string): string | null {
  const text = String(stdout ?? '').trim();
  if (!text) return null;
  const match = text.match(/\bgit\s+version\s+v?(\d+\.\d+\.\d+)/i);
  return match ? match[1] : null;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

let cachedGhBinaryPath: string | null | undefined;

/**
 * Reset the cached `gh` executable path (primarily for unit tests).
 */
export function clearGhPathCache(): void {
  cachedGhBinaryPath = undefined;
}

function getDefaultGhFallbackPaths(env: NodeJS.ProcessEnv): string[] {
  if (process.platform === 'win32') {
    const paths = [
      'C:\\Program Files\\GitHub CLI\\gh.exe',
      'C:\\Program Files (x86)\\GitHub CLI\\gh.exe',
      'C:\\ProgramData\\chocolatey\\bin\\gh.exe',
    ];
    if (env.LOCALAPPDATA) {
      paths.push(path.join(env.LOCALAPPDATA, 'Programs', 'GitHub CLI', 'gh.exe'));
    }
    if (env.USERPROFILE) {
      paths.push(path.join(env.USERPROFILE, 'scoop', 'shims', 'gh.exe'));
    }
    return paths;
  }
  return [
    path.join(os.homedir(), '.local', 'bin', 'gh'),
    '/opt/homebrew/bin/gh',
    '/usr/local/bin/gh',
    '/usr/bin/gh',
    '/bin/gh',
  ];
}

/**
 * Locate the GitHub CLI (`gh`) binary across PATH, common OS install paths, and `where.exe`/`which`.
 */
export function resolveGhBinaryPath(opts?: ResolveGhPathOptions): string | null {
  if (opts && 'ghPath' in opts) {
    return opts.ghPath ?? null;
  }

  // Cache reads are skipped on forceRefresh (the "Re-check" path after the
  // user installs gh), but cache writes still apply so a freshly found
  // binary is reused by subsequent runGh calls.
  const canUseCache =
    opts?.env === undefined &&
    opts?.fallbackPaths === undefined &&
    opts?.useWhere === undefined;

  if (canUseCache && !opts?.forceRefresh && cachedGhBinaryPath !== undefined) {
    return cachedGhBinaryPath;
  }

  const env = opts?.env ?? process.env;
  const rawPath = env.PATH ?? env.Path ?? '';
  const pathEntries = rawPath.split(path.delimiter).filter(Boolean);
  const candidates = process.platform === 'win32'
    ? ['gh.exe', 'gh.cmd', 'gh.bat', 'gh']
    : ['gh'];

  let resolved: string | null = null;

  for (const dir of pathEntries) {
    for (const name of candidates) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) {
        resolved = candidate;
        break;
      }
    }
    if (resolved) break;
  }

  if (!resolved) {
    const fallbacks = opts?.fallbackPaths ?? getDefaultGhFallbackPaths(env);
    for (const candidate of fallbacks) {
      if (isExecutableFile(candidate)) {
        resolved = candidate;
        break;
      }
    }
  }

  if (!resolved && opts?.useWhere !== false) {
    try {
      const lookupCmd = process.platform === 'win32' ? 'where.exe' : 'which';
      const out = execFileSync(lookupCmd, ['gh'], {
        env,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const lines = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      for (const line of lines) {
        if (isExecutableFile(line)) {
          resolved = line;
          break;
        }
      }
    } catch {
      // Binary not found via where/which
    }
  }

  if (canUseCache) {
    // Never cache a miss: gh may be installed after the first lookup, and
    // the UI's Re-check must be able to find it without a server restart.
    // A forced refresh that still finds nothing clears any stale entry.
    if (resolved) {
      cachedGhBinaryPath = resolved;
    } else if (opts?.forceRefresh) {
      cachedGhBinaryPath = undefined;
    }
  }

  return resolved;
}

function mergeProcessEnv(
  customEnv: NodeJS.ProcessEnv | undefined,
  replaceEnv: boolean | undefined,
  enforcedVars: Record<string, string>,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = replaceEnv
    ? { ...(customEnv ?? {}) }
    : { ...process.env, ...(customEnv ?? {}) };

  for (const [key, val] of Object.entries(enforcedVars)) {
    merged[key] = val;
  }

  for (const key of Object.keys(merged)) {
    if (merged[key] === undefined) {
      delete merged[key];
    }
  }

  return merged;
}

function execAsync(params: {
  binary: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin?: string | Buffer;
  allowNonZero?: boolean;
  timeoutMs?: number;
  execFileFn?: ExecFileFn;
}): Promise<CommandResult> {
  const execFn = params.execFileFn ?? execFile;

  return new Promise((resolve, reject) => {
    const child = execFn(
      params.binary,
      [...params.args],
      {
        cwd: params.cwd,
        env: params.env,
        shell: false,
        windowsHide: true,
        maxBuffer: MAX_BUFFER_BYTES,
        encoding: 'utf8',
        timeout: params.timeoutMs,
      },
      (error, stdout, stderr) => {
        const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '');

        if (!error) {
          resolve({ stdout: outStr, stderr: errStr, exitCode: 0 });
          return;
        }

        const errAny = error as NodeJS.ErrnoException & {
          code?: string | number;
          status?: number | null;
          signal?: NodeJS.Signals | null;
        };

        // Distinguish process exit code from spawn/ENOENT error
        const numericExitCode =
          typeof errAny.code === 'number'
            ? errAny.code
            : typeof errAny.status === 'number'
              ? errAny.status
              : null;

        if (numericExitCode !== null && params.allowNonZero) {
          resolve({ stdout: outStr, stderr: errStr, exitCode: numericExitCode });
          return;
        }

        reject(
          new GitCommandError({
            command: params.binary,
            args: params.args,
            cwd: params.cwd,
            exitCode: numericExitCode,
            stdout: outStr,
            stderr: errStr,
            signal: errAny.signal ?? null,
            code: typeof errAny.code === 'string' ? errAny.code : undefined,
            message: numericExitCode === null ? errAny.message : undefined,
          }),
        );
      },
    );

    if (params.stdin !== undefined && child?.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(params.stdin);
    }
  });
}

/**
 * Execute a Git command safely with `shell: false`, `-c core.longpaths=true`, and non-interactive env.
 */
export async function runGit(
  cwd: string,
  args: readonly string[],
  opts?: RunGitOptions,
): Promise<CommandResult> {
  const gitBinary = opts?.gitPath ?? resolveRealGitPath();
  const fullArgs: string[] = ['-c', 'core.longpaths=true'];

  if (opts?.extraConfig) {
    for (const [key, value] of opts.extraConfig) {
      fullArgs.push('-c', `${key}=${value}`);
    }
  }
  if (opts?.config) {
    for (const [key, value] of Object.entries(opts.config)) {
      fullArgs.push('-c', `${key}=${value}`);
    }
  }
  fullArgs.push(...args);

  const env = mergeProcessEnv(opts?.env, opts?.replaceEnv, {
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  });

  return execAsync({
    binary: gitBinary,
    args: fullArgs,
    cwd,
    env,
    stdin: opts?.stdin,
    allowNonZero: opts?.allowNonZero,
    timeoutMs: opts?.timeoutMs,
    execFileFn: opts?.execFileFn,
  });
}

/**
 * Execute a GitHub CLI (`gh`) command safely with `shell: false` and prompts disabled.
 */
export async function runGh(
  args: readonly string[],
  opts?: RunGhOptions,
): Promise<CommandResult> {
  const cwd = opts?.cwd ?? process.cwd();
  const ghBinary = opts && 'ghPath' in opts ? opts.ghPath ?? null : resolveGhBinaryPath();
  if (!ghBinary) {
    throw new GitCommandError({
      command: 'gh',
      args,
      cwd,
      exitCode: null,
      stdout: '',
      stderr: '',
      code: 'GH_NOT_FOUND',
      message: 'GitHub CLI (gh) executable was not found on PATH or standard install locations.',
    });
  }

  const env = mergeProcessEnv(opts?.env, opts?.replaceEnv, {
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
  });

  return execAsync({
    binary: ghBinary,
    args,
    cwd,
    env,
    stdin: opts?.stdin,
    allowNonZero: opts?.allowNonZero,
    timeoutMs: opts?.timeoutMs,
    execFileFn: opts?.execFileFn,
  });
}

/**
 * Inspect local Git, GitHub CLI (`gh >= 2.40.0`), and configured Git user identity.
 */
export async function checkGitEnvironment(
  opts?: CheckGitEnvironmentOptions,
): Promise<GitEnvironmentStatus> {
  const issues: string[] = [];
  const runGitFn = opts?.runGitFn ?? runGit;
  const runGhFn = opts?.runGhFn ?? runGh;
  const scopeDir = opts?.scopeDir ?? os.tmpdir();

  let gitPath: string | null = null;
  if (opts && 'gitPath' in opts) {
    gitPath = opts.gitPath ?? null;
  } else {
    try {
      gitPath = (opts?.resolveGitPath ?? resolveRealGitPath)();
    } catch {
      gitPath = null;
    }
  }

  let gitInstalled = false;
  let gitVersion: string | null = null;
  let gitUserName: string | null = null;
  let gitUserEmail: string | null = null;

  if (gitPath) {
    try {
      const verRes = await runGitFn(scopeDir, ['--version'], {
        gitPath,
        allowNonZero: true,
      });
      if (verRes.exitCode === 0) {
        gitVersion = parseGitVersion(verRes.stdout);
        gitInstalled = gitVersion !== null;
      }
    } catch {
      gitInstalled = false;
      gitVersion = null;
    }
  }

  if (!gitInstalled) {
    issues.push('Git is not installed or could not be found on PATH.');
  } else {
    try {
      const nameRes = await runGitFn(scopeDir, ['config', '--get', 'user.name'], {
        gitPath: gitPath!,
        allowNonZero: true,
      });
      if (nameRes.exitCode === 0) {
        const trimmed = nameRes.stdout.trim();
        if (trimmed) gitUserName = trimmed;
      }
    } catch {
      // ignore config read failure
    }

    try {
      const emailRes = await runGitFn(scopeDir, ['config', '--get', 'user.email'], {
        gitPath: gitPath!,
        allowNonZero: true,
      });
      if (emailRes.exitCode === 0) {
        const trimmed = emailRes.stdout.trim();
        if (trimmed) gitUserEmail = trimmed;
      }
    } catch {
      // ignore config read failure
    }
  }

  const identityConfigured = Boolean(gitUserName && gitUserEmail);
  if (gitInstalled && !identityConfigured) {
    issues.push('Git user.name and user.email are not configured.');
  }

  const ghPath =
    opts && 'ghPath' in opts
      ? opts.ghPath ?? null
      : (opts?.resolveGhPath ?? (() => resolveGhBinaryPath({ forceRefresh: true })))();

  let ghInstalled = false;
  let ghVersion: string | null = null;

  if (ghPath) {
    try {
      const ghRes = await runGhFn(['--version'], {
        ghPath,
        allowNonZero: true,
      });
      if (ghRes.exitCode === 0) {
        ghVersion = parseGhVersion(ghRes.stdout);
        ghInstalled = ghVersion !== null;
      }
    } catch {
      ghInstalled = false;
      ghVersion = null;
    }
  }

  const ghSupported = Boolean(
    ghInstalled && ghVersion && compareSemver(ghVersion, MIN_GH_VERSION) >= 0,
  );

  if (!ghInstalled) {
    issues.push('GitHub CLI (gh) is not installed.');
  } else if (!ghSupported) {
    issues.push(
      `GitHub CLI version ${ghVersion ?? 'unknown'} is below the minimum supported version ${MIN_GH_VERSION}.`,
    );
  }

  return {
    gitInstalled,
    gitVersion,
    gitPath,
    ghInstalled,
    ghVersion,
    ghPath,
    ghSupported,
    minGhVersion: MIN_GH_VERSION,
    gitUserName,
    gitUserEmail,
    identityConfigured,
    issues,
  };
}

/**
 * Validate and configure Git `user.name` and `user.email` locally (`scopeDir`) or globally.
 */
export async function setGitIdentity(
  name: string,
  email: string,
  scopeDir?: string,
  opts?: SetGitIdentityOptions,
): Promise<void> {
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  const trimmedEmail = typeof email === 'string' ? email.trim() : '';

  if (!trimmedName || /[\r\n\0]/.test(trimmedName)) {
    throw new Error('Invalid git user.name: must be a non-empty single-line string.');
  }
  if (!trimmedEmail || /[\r\n\0]/.test(trimmedEmail) || !/^[^\s@]+@[^\s@]+$/.test(trimmedEmail)) {
    throw new Error('Invalid git user.email: must be a valid non-empty email address.');
  }

  const runGitFn = opts?.runGitFn ?? runGit;
  const scopeFlag = scopeDir ? '--local' : '--global';
  const cwd = scopeDir || process.cwd();

  await runGitFn(cwd, ['config', scopeFlag, 'user.name', trimmedName]);
  await runGitFn(cwd, ['config', scopeFlag, 'user.email', trimmedEmail]);
}

const projectGitLockTails = new Map<string, Promise<void>>();

/**
 * Serialize async Git operations per `projectId` while allowing distinct projects to run in parallel.
 */
export async function withProjectGitLock<T>(
  projectId: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const normalizedId = sanitizeId(String(projectId ?? '').trim());
  if (!normalizedId) {
    throw new Error('Invalid projectId for Git lock');
  }

  const prev = projectGitLockTails.get(normalizedId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate, () => gate);
  projectGitLockTails.set(normalizedId, tail);

  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (projectGitLockTails.get(normalizedId) === tail) {
      projectGitLockTails.delete(normalizedId);
    }
  }
}
