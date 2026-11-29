export type SafeGitResult = { ok: true } | { ok: false; reason: string };

export function canonicalizePath(inputPath: string, depth?: number): string;
export function isPathInsideRoot(
  targetPath: string,
  rootPath: string,
  allowEqual?: boolean,
): { ok: true; resolvedTarget: string; resolvedRoot: string } | { ok: false; reason: string };
export function assertSafeGitEnv(env: Record<string, string | undefined>, allowedRoot: string): SafeGitResult;
export function assertSafeGitArgs(args: readonly string[], cwd: string, allowedRoot: string): SafeGitResult;
