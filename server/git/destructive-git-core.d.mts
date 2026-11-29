export type SafeGitResult = { ok: true } | { ok: false; reason: string };

export function canonicalizePath(inputPath: string, baseDir?: string): string | null;
export function isPathInsideRoot(
  targetPath: string,
  rootPath: string,
  allowEqual?: boolean,
  baseDir?: string,
): { ok: true; resolvedTarget: string; resolvedRoot: string } | { ok: false; reason: string };
export function isPathInsideWorktree(
  targetPath: string,
  rootPath: string,
  baseDir?: string,
): { ok: true; resolvedTarget: string; resolvedRoot: string } | { ok: false; reason: string };
export function assertSafeGitEnv(env: Record<string, string | undefined>, allowedRoot: string): SafeGitResult;
export function assertSafeGitArgs(args: readonly string[], cwd: string, allowedRoot: string): SafeGitResult;
