import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomicSync } from '../fs-atomic';
import { canonicalizePath, isPathInsideRoot } from './destructive-git';

const SHIM_MARKER = 'REVYME_DESTRUCTIVE_GIT_SHIM_v1';

const GIT_ENV_KEYS_TO_STRIP = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CEILING_DIRECTORIES',
] as const;

export function buildGitCeilingDirectories(allowedRoot: string): string {
  const resolvedRoot = path.resolve(allowedRoot);
  const canonRoot = canonicalizePath(resolvedRoot) ?? resolvedRoot;
  const dirs: string[] = [];
  for (const dir of [canonRoot, path.dirname(canonRoot), resolvedRoot, path.dirname(resolvedRoot)]) {
    if (dir && !dirs.includes(dir)) {
      dirs.push(dir);
    }
  }
  return dirs.join(path.delimiter);
}

export function resolveWorktreesRoot(baseRoot?: string): string {
  if (typeof baseRoot === 'string' && baseRoot.trim()) {
    return path.resolve(baseRoot.trim());
  }
  const dataDir = process.env.REVYME_DATA_DIR || path.resolve(process.cwd(), 'data');
  return path.resolve(dataDir, 'worktrees');
}

export function sanitizePathSegment(segment: string, fallback: string): string {
  const raw = String(segment ?? '').replace(/\0/g, '').trim();
  const cleaned = raw
    .replace(/\.\.+/g, '_')
    .replace(/[/\\]/g, '_')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 128);

  if (!cleaned || cleaned === '.' || cleaned === '..' || !/[a-zA-Z0-9]/.test(cleaned)) {
    const safeFallback = String(fallback || 'default')
      .replace(/\0/g, '')
      .replace(/\.\.+/g, '_')
      .replace(/[/\\]/g, '_')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^\.+/, '');
    return safeFallback && safeFallback !== '.' && safeFallback !== '..' && /[a-zA-Z0-9]/.test(safeFallback)
      ? safeFallback
      : 'default';
  }

  return cleaned;
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_ENV_KEYS_TO_STRIP) {
    delete env[key];
  }
  return env;
}

function isShimScript(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 32 * 1024) return false;
    const head = fs.readFileSync(filePath, 'utf8');
    return head.includes(SHIM_MARKER);
  } catch {
    return false;
  }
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

export function resolveRealGitPath(excludeDirs: readonly string[] = []): string {
  const excluded = new Set(
    excludeDirs.map((dir) => canonicalizePath(dir)).filter((d): d is string => Boolean(d)),
  );
  const candidates = process.platform === 'win32'
    ? ['git.exe', 'git.cmd', 'git.bat', 'git']
    : ['git'];

  const pathEntries = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const seenDirs = new Set<string>();

  for (const entry of pathEntries) {
    const canonicalDir = canonicalizePath(entry);
    if (!canonicalDir || seenDirs.has(canonicalDir) || excluded.has(canonicalDir)) continue;
    seenDirs.add(canonicalDir);

    for (const name of candidates) {
      const candidate = path.join(entry, name);
      if (isExecutableFile(candidate) && !isShimScript(candidate)) {
        return candidate;
      }
    }
  }

  const fallbacks = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files\\Git\\bin\\git.exe']
    : ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git', '/bin/git'];

  for (const fallback of fallbacks) {
    const canonFallbackDir = canonicalizePath(path.dirname(fallback));
    if (canonFallbackDir && excluded.has(canonFallbackDir)) continue;
    if (isExecutableFile(fallback) && !isShimScript(fallback)) {
      return fallback;
    }
  }

  throw new Error('Could not locate real git executable on PATH');
}

function isSafeRelativeFilePath(rawKey: string): string | null {
  if (typeof rawKey !== 'string' || !rawKey || rawKey.includes('\0')) return null;
  const normalized = rawKey.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    return null;
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..' || seg === '.git')) {
    return null;
  }
  return normalized;
}

function removeStaleEntries(dir: string, expectedFiles: Set<string>, isRoot = false): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }

  let hasRemaining = false;
  for (const entry of entries) {
    if (entry.name === '.git') {
      hasRemaining = true;
      continue;
    }
    const fullPath = path.resolve(dir, entry.name);
    if (entry.isSymbolicLink()) {
      fs.unlinkSync(fullPath);
      continue;
    }
    if (entry.isDirectory()) {
      const keptChild = removeStaleEntries(fullPath, expectedFiles, false);
      if (!keptChild) {
        try {
          fs.rmdirSync(fullPath);
        } catch {
          hasRemaining = true;
        }
      } else {
        hasRemaining = true;
      }
      continue;
    }
    if (!expectedFiles.has(fullPath)) {
      fs.unlinkSync(fullPath);
    } else {
      hasRemaining = true;
    }
  }

  return isRoot ? true : hasRemaining;
}

function isValidGitBranchRef(branchName: string): boolean {
  if (!branchName || branchName.startsWith('.') || branchName.endsWith('.') || branchName.endsWith('.lock')) {
    return false;
  }
  return /^[a-zA-Z0-9._-]+$/.test(branchName) && !branchName.includes('..');
}

function execRealGit(realGitPath: string, args: string[], cwd: string): void {
  execFileSync(realGitPath, args, {
    cwd,
    env: cleanGitEnv(),
    stdio: 'pipe',
  });
}

function materializeFiles(worktreeDir: string, files: Record<string, string>): void {
  const expectedFiles = new Set<string>();
  const validEntries: Array<{ absPath: string; content: string }> = [];

  for (const [rawKey, content] of Object.entries(files || {})) {
    if (typeof content !== 'string') continue;
    const relPath = isSafeRelativeFilePath(rawKey);
    if (!relPath) continue;

    const absPath = path.resolve(worktreeDir, relPath);
    const insideCheck = isPathInsideRoot(absPath, worktreeDir, false);
    if (!insideCheck.ok) continue;

    expectedFiles.add(absPath);
    validEntries.push({ absPath, content });
  }

  removeStaleEntries(worktreeDir, expectedFiles, true);

  for (const { absPath, content } of validEntries) {
    const parentDir = path.dirname(absPath);
    fs.mkdirSync(parentDir, { recursive: true });
    const parentCheck = isPathInsideRoot(parentDir, worktreeDir, true);
    if (!parentCheck.ok) continue;

    try {
      const stat = fs.lstatSync(absPath);
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(absPath);
      } else if (stat.isFile()) {
        const existing = fs.readFileSync(absPath, 'utf8');
        if (existing === content) continue;
      }
    } catch {
      // File does not exist yet
    }

    fs.writeFileSync(absPath, content, 'utf8');
  }
}

export function ensureProjectWorktree(
  projectId: string,
  branchId: string,
  files: Record<string, string>,
  baseRoot?: string,
): string {
  const root = resolveWorktreesRoot(baseRoot);
  fs.mkdirSync(root, { recursive: true });

  const safeProjectId = sanitizePathSegment(projectId, 'project');
  const safeBranchId = sanitizePathSegment(branchId, 'main');
  const projectDir = path.resolve(root, safeProjectId);
  const worktreeDir = path.resolve(projectDir, safeBranchId);

  const projectCheck = isPathInsideRoot(projectDir, root, false);
  if (!projectCheck.ok) {
    throw new Error(`Unsafe project worktree directory: ${projectCheck.reason}`);
  }

  const worktreeCheck = isPathInsideRoot(worktreeDir, root, false);
  if (!worktreeCheck.ok) {
    throw new Error(`Unsafe branch worktree directory: ${worktreeCheck.reason}`);
  }

  fs.mkdirSync(worktreeDir, { recursive: true });

  const postMkdirCheck = isPathInsideRoot(worktreeDir, root, false);
  if (!postMkdirCheck.ok) {
    throw new Error(`Unsafe branch worktree directory after creation: ${postMkdirCheck.reason}`);
  }

  materializeFiles(worktreeDir, files);

  const dotGitPath = path.join(worktreeDir, '.git');
  const realGitPath = resolveRealGitPath();

  if (!fs.existsSync(dotGitPath)) {
    execRealGit(realGitPath, ['init'], worktreeDir);
    const refBranch = isValidGitBranchRef(safeBranchId) ? safeBranchId : 'main';
    try {
      execRealGit(realGitPath, ['symbolic-ref', 'HEAD', `refs/heads/${refBranch}`], worktreeDir);
    } catch {
      // Fallback gracefully if git rejects custom ref
    }
    execRealGit(realGitPath, ['config', 'user.name', 'Revyme'], worktreeDir);
    execRealGit(realGitPath, ['config', 'user.email', 'revyme@local'], worktreeDir);
    execRealGit(realGitPath, ['add', '-A'], worktreeDir);
    execRealGit(
      realGitPath,
      ['-c', 'user.name=Revyme', '-c', 'user.email=revyme@local', 'commit', '--allow-empty', '-m', 'chore: initialize revyme worktree'],
      worktreeDir,
    );
  } else {
    let hasHead = true;
    try {
      execRealGit(realGitPath, ['rev-parse', '--verify', 'HEAD'], worktreeDir);
    } catch {
      hasHead = false;
    }
    if (!hasHead) {
      execRealGit(realGitPath, ['config', 'user.name', 'Revyme'], worktreeDir);
      execRealGit(realGitPath, ['config', 'user.email', 'revyme@local'], worktreeDir);
      execRealGit(realGitPath, ['add', '-A'], worktreeDir);
      execRealGit(
        realGitPath,
        ['-c', 'user.name=Revyme', '-c', 'user.email=revyme@local', 'commit', '--allow-empty', '-m', 'chore: initialize revyme worktree'],
        worktreeDir,
      );
    }
  }

  return worktreeDir;
}

function resolveCoreModuleSourcePath(): string {
  try {
    const candidate = fileURLToPath(new URL('./destructive-git-core.mjs', import.meta.url));
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  } catch {
    // Ignore import.meta.url failures in bundled contexts
  }
  const cwdCandidate = path.resolve(process.cwd(), 'server', 'git', 'destructive-git-core.mjs');
  if (fs.existsSync(cwdCandidate)) {
    return cwdCandidate;
  }
  throw new Error('Could not locate server/git/destructive-git-core.mjs');
}

function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function ensureGuardedGitShimDir(
  allowedRoot: string,
  shimDir?: string,
): { shimDir: string; realGitPath: string } {
  fs.mkdirSync(path.resolve(allowedRoot), { recursive: true });
  const resolvedAllowedRoot = canonicalizePath(allowedRoot);
  if (!resolvedAllowedRoot) {
    throw new Error(`Unable to resolve worktrees root "${allowedRoot}"`);
  }
  const targetShimDir = path.resolve(
    shimDir && shimDir.trim() ? shimDir.trim() : path.join(resolvedAllowedRoot, '.git-shim'),
  );
  fs.mkdirSync(targetShimDir, { recursive: true });

  const realGitPath = resolveRealGitPath([targetShimDir]);
  const ceilingDirs = buildGitCeilingDirectories(resolvedAllowedRoot);
  const coreSource = fs.readFileSync(resolveCoreModuleSourcePath(), 'utf8');
  writeFileAtomicSync(path.join(targetShimDir, 'destructive-git-core.mjs'), coreSource, 'utf8');

  const shimEntryPath = path.join(targetShimDir, 'git-shim.mjs');
  const shimJs = `// ${SHIM_MARKER}
import { spawnSync } from 'node:child_process';
import { assertSafeGitArgs, assertSafeGitEnv } from './destructive-git-core.mjs';

const ALLOWED_ROOT = ${JSON.stringify(resolvedAllowedRoot)};
const REAL_GIT_PATH = ${JSON.stringify(realGitPath)};
const GIT_CEILING_DIRECTORIES = ${JSON.stringify(ceilingDirs)};
const args = process.argv.slice(2);

const envCheck = assertSafeGitEnv(process.env, ALLOWED_ROOT);
if (!envCheck.ok) {
  process.stderr.write(\`Blocked destructive git command: \${envCheck.reason}\\n\`);
  process.exit(126);
}

const check = assertSafeGitArgs(args, process.cwd(), ALLOWED_ROOT);
if (!check.ok) {
  process.stderr.write(\`Blocked destructive git command: \${check.reason}\\n\`);
  process.exit(126);
}

const result = spawnSync(REAL_GIT_PATH, args, {
  stdio: 'inherit',
  env: {
    ...process.env,
    GIT_CEILING_DIRECTORIES,
  },
});
if (result.error) {
  process.stderr.write(\`Failed to execute git (\${REAL_GIT_PATH}): \${result.error.message}\\n\`);
  process.exit(127);
}
if (result.signal) {
  process.kill(process.pid, result.signal);
  process.exit(1);
}
process.exit(result.status ?? 1);
`;
  writeFileAtomicSync(shimEntryPath, shimJs, 'utf8');

  const posixShimPath = path.join(targetShimDir, 'git');
  const posixWrapper = `#!/bin/sh
# ${SHIM_MARKER}
exec ${shellQuotePosix(process.execPath)} ${shellQuotePosix(shimEntryPath)} "$@"
`;
  writeFileAtomicSync(posixShimPath, posixWrapper, 'utf8');
  fs.chmodSync(posixShimPath, 0o755);

  if (process.platform === 'win32') {
    const cmdPath = path.join(targetShimDir, 'git.cmd');
    const cmdWrapper = `@echo off\r\nREM ${SHIM_MARKER}\r\n"${process.execPath}" "%~dp0git-shim.mjs" %*\r\n`;
    writeFileAtomicSync(cmdPath, cmdWrapper, 'utf8');
  }

  return { shimDir: targetShimDir, realGitPath };
}
