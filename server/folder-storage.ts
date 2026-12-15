import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Receipt } from '../packages/automation-core/src/contracts';
import { sha256Bytes, writeFileAtomicSync, writeJsonAtomicSync } from './fs-atomic';
import { getDataDirs } from './storage';
import type { ProjectFolder, ProjectRecord, ProjectSummary, UploadMeta, UploadRecord } from './storage';

const WORKSPACE_DIR_NAME = '.revyme-workspace';
const IGNORED_DIR_NAMES = new Set(['.git', '.revyme', 'node_modules', '.next', 'out', 'dist']);
const IGNORED_ROOT_FILES = new Set(['.gitignore', '.gitattributes', '.DS_Store', 'Thumbs.db']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogg']);
export const LOCAL_META_FILE_MAP: Record<string, string> = {
  '_meta/history.json': 'history.json',
  '_meta/agent-chats.json': 'agent-chats.json',
  '_meta/page-camera.json': 'page-camera.json',
};
const MAX_ECHO_ENTRIES = 4096;
const LOCK_STALE_MS = 10_000;
const LOCK_MAX_ATTEMPTS = 250;
const LOCK_RETRY_DELAY_MS = 20;
const LOCK_CONTENTION_CODES = new Set(['EEXIST', 'EPERM', 'EACCES']);

function normalizeMetaKey(rawRelPath: string): string {
  return rawRelPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

const writtenEchoes = new Map<string, string>();

const DEFAULT_GITIGNORE = [
  '.revyme/local/',
  '.revyme/tmp/',
  '**/*.tmp.*',
  '**/.lock-*',
  'node_modules/',
  '.next/',
  'out/',
  '.env',
  '.env.local',
  '.env.*.local',
  '.DS_Store',
  'Thumbs.db',
  '',
].join('\n');

const DEFAULT_GITATTRIBUTES = '* text=auto eol=lf\n';

function makeHttpError(code: string, message: string, status: number, extra?: Record<string, unknown>): Error {
  const err: any = new Error(`${code}: ${message}`);
  err.code = code;
  err.status = status;
  if (extra) Object.assign(err, extra);
  return err;
}

function isTempArtifactName(name: string): boolean {
  return /\.tmp\.\d+\.[0-9a-f-]+$/i.test(name) || name.startsWith('.lock-');
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const prop = (value as Record<string, unknown>)[key];
      if (prop !== undefined) {
        out[key] = sortKeysDeep(prop);
      }
    }
    return out;
  }
  return value;
}

function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value), null, 2);
}

function writeTextIfChangedSync(absPath: string, content: string, recordEcho = false): boolean {
  const nextHash = sha256Bytes(content, 'utf8');
  if (fs.existsSync(absPath)) {
    try {
      const existing = fs.readFileSync(absPath);
      if (sha256Bytes(existing) === nextHash) {
        return false;
      }
    } catch {
      // fall through and rewrite
    }
  }
  writeFileAtomicSync(absPath, content, 'utf8');
  if (recordEcho) {
    recordWrittenEcho(absPath, nextHash);
  }
  return true;
}

function normalizeEchoPath(absPath: string): string {
  const resolved = path.resolve(absPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function pruneEmptyParentDirs(startDir: string, stopDir: string): void {
  let current = path.resolve(startDir);
  const root = path.resolve(stopDir);
  while (current !== root && current.startsWith(root + path.sep)) {
    try {
      if (fs.readdirSync(current).length > 0) break;
      fs.rmdirSync(current);
      current = path.dirname(current);
    } catch {
      break;
    }
  }
}

/**
 * Sanitize a project or folder identifier into filesystem-safe characters.
 */
export function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Resolve the per-project folder path inside `<projectsDir>`.
 */
export function getProjectDir(projectId: string, customRoot?: string): string {
  const { projectsDir } = getDataDirs(customRoot);
  const safeId = sanitizeId(projectId);
  if (!safeId) {
    throw new Error('Invalid project id');
  }
  return path.join(projectsDir, safeId);
}

/**
 * Return true iff `<projectDir>/.revyme/project.json` exists.
 */
export function isFolderProject(projectId: string, customRoot?: string): boolean {
  const safeId = sanitizeId(projectId);
  if (!safeId) return false;
  const { projectsDir } = getDataDirs(customRoot);
  const marker = path.join(projectsDir, safeId, '.revyme', 'project.json');
  try {
    return fs.existsSync(marker) && fs.statSync(marker).isFile();
  } catch {
    return false;
  }
}

/**
 * Normalize and validate a project-relative file path against traversal and reserved directories.
 */
export function sanitizeRelativeProjectPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.includes('\0')) {
    throw new Error(`Invalid project file path: ${String(rawPath)}`);
  }
  const normalized = rawPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Absolute or drive-prefixed path is not allowed: ${rawPath}`);
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new Error(`Path traversal or empty segment is not allowed: ${rawPath}`);
    }
    const lower = seg.toLowerCase();
    if (lower === '.git' || lower === '.revyme') {
      throw new Error(`Reserved directory segment "${seg}" is not allowed: ${rawPath}`);
    }
  }
  return segments.join('/');
}

/**
 * Create default `.gitignore` and `.gitattributes` inside `projectDir` if absent.
 */
export function ensureProjectScaffold(projectDir: string): void {
  fs.mkdirSync(projectDir, { recursive: true });
  const gitignorePath = path.join(projectDir, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    writeFileAtomicSync(gitignorePath, DEFAULT_GITIGNORE, 'utf8');
  }
  const gitattributesPath = path.join(projectDir, '.gitattributes');
  if (!fs.existsSync(gitattributesPath)) {
    writeFileAtomicSync(gitattributesPath, DEFAULT_GITATTRIBUTES, 'utf8');
  }
}

/**
 * Record an editor-written file SHA-256 so file watchers can ignore self-writes.
 */
export function recordWrittenEcho(absPath: string, sha256: string): void {
  const key = normalizeEchoPath(absPath);
  if (writtenEchoes.has(key)) {
    writtenEchoes.delete(key);
  } else if (writtenEchoes.size >= MAX_ECHO_ENTRIES) {
    const oldest = writtenEchoes.keys().next().value;
    if (oldest !== undefined) {
      writtenEchoes.delete(oldest);
    }
  }
  writtenEchoes.set(key, sha256);
}

/**
 * Return true if `(absPath, sha256)` matches a recent self-write recorded by `recordWrittenEcho`.
 */
export function isRecordedEcho(absPath: string, sha256: string): boolean {
  const key = normalizeEchoPath(absPath);
  return writtenEchoes.get(key) === sha256;
}

/**
 * Serialize file-system mutations inside a project folder using `.revyme/local/.lock-commit`.
 */
export async function withProjectFileLock<T>(
  projectDir: string,
  fn: () => Promise<T> | T
): Promise<T> {
  const lockDir = path.join(projectDir, '.revyme', 'local');
  const lockPath = path.join(lockDir, '.lock-commit');
  const lockToken = `${process.pid}:${Date.now()}:${crypto.randomUUID()}`;
  fs.mkdirSync(lockDir, { recursive: true });

  let acquired = false;
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, lockToken, 0, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err: any) {
      if (!LOCK_CONTENTION_CODES.has(err?.code)) {
        throw err;
      }
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // Lock disappeared or remained locked concurrently; fall through to sleep before retrying
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_DELAY_MS));
    }
  }

  if (!acquired) {
    throw new Error(`PROJECT_LOCK_TIMEOUT: Could not acquire lock at ${lockPath}`);
  }

  try {
    return await fn();
  } finally {
    try {
      if (fs.existsSync(lockPath) && fs.readFileSync(lockPath, 'utf8') === lockToken) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // ignore lock cleanup failure
    }
  }
}

function hasGitDirectory(projectDir: string): boolean {
  return fs.existsSync(path.join(projectDir, '.git'));
}

/**
 * Read current branch and local branch list from `.git` when present, falling back to `'main'`.
 */
export function readGitBranchHeader(projectDir: string): { activeBranchId: string; branchNames: string[] } {
  if (!hasGitDirectory(projectDir)) {
    return { activeBranchId: 'main', branchNames: ['main'] };
  }
  let activeBranchId = 'main';
  let branchNames: string[] = [];
  try {
    const head = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: projectDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (head) activeBranchId = head;
  } catch {
    try {
      const abbrev = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: projectDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (abbrev && abbrev !== 'HEAD') activeBranchId = abbrev;
    } catch {
      // fallback to 'main'
    }
  }

  try {
    const refs = execFileSync('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], {
      cwd: projectDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    branchNames = refs
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    branchNames = [];
  }

  if (!branchNames.includes(activeBranchId)) {
    branchNames.unshift(activeBranchId);
  }
  return { activeBranchId, branchNames };
}

function walkSourceFiles(projectDir: string, relDir = ''): string[] {
  const targetDir = relDir ? path.join(projectDir, relDir) : projectDir;
  if (!fs.existsSync(targetDir)) return [];
  const entries = fs.readdirSync(targetDir, { withFileTypes: true });
  const results: string[] = [];

  for (const entry of entries) {
    const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (IGNORED_DIR_NAMES.has(entry.name)) continue;
      if (relPath === 'public/uploads') continue;
      results.push(...walkSourceFiles(projectDir, relPath));
    } else if (entry.isFile()) {
      if (relDir === '' && IGNORED_ROOT_FILES.has(entry.name)) continue;
      if (isTempArtifactName(entry.name)) continue;
      if (relPath in LOCAL_META_FILE_MAP) continue;
      results.push(relPath);
    }
  }

  return results;
}

function readJsonIfValid<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function splitPreviewImageVersion(previewImage: string | null | undefined): {
  baseUrl: string | null;
  version?: number;
} {
  if (!previewImage) return { baseUrl: previewImage ?? null };
  const match = /^(.*)\?t=(\d+)$/.exec(previewImage);
  if (!match) return { baseUrl: previewImage };
  return { baseUrl: match[1], version: Number(match[2]) };
}

function formatPreviewImage(
  baseUrl: string | null | undefined,
  version: number | undefined
): string | null {
  if (!baseUrl) return baseUrl ?? null;
  if (version !== undefined && !baseUrl.includes('?')) {
    return `${baseUrl}?t=${version}`;
  }
  return baseUrl;
}

function readStateJson(projectDir: string, fallbackUpdatedAt: number): {
  revision: number;
  updatedAt: number;
  persistenceRevision?: number;
  activeBranchId?: string;
  previewVersion?: number;
} {
  const statePath = path.join(projectDir, '.revyme', 'local', 'state.json');
  const parsed = readJsonIfValid<Record<string, any>>(statePath);
  return {
    revision: typeof parsed?.revision === 'number' ? parsed.revision : 1,
    updatedAt: typeof parsed?.updatedAt === 'number' ? parsed.updatedAt : fallbackUpdatedAt,
    persistenceRevision: typeof parsed?.persistenceRevision === 'number' ? parsed.persistenceRevision : undefined,
    activeBranchId: typeof parsed?.activeBranchId === 'string' ? parsed.activeBranchId : undefined,
    previewVersion: typeof parsed?.previewVersion === 'number' ? parsed.previewVersion : undefined,
  };
}

function writeStateJson(
  projectDir: string,
  state: {
    revision: number;
    updatedAt: number;
    persistenceRevision?: number;
    activeBranchId?: string;
    previewVersion?: number;
  }
): void {
  const statePath = path.join(projectDir, '.revyme', 'local', 'state.json');
  const existing = readJsonIfValid<Record<string, unknown>>(statePath) || {};
  const payload: Record<string, unknown> = {
    revision: state.revision,
    updatedAt: state.updatedAt,
  };
  if (state.persistenceRevision !== undefined) {
    payload.persistenceRevision = state.persistenceRevision;
  }
  if (state.activeBranchId !== undefined) {
    payload.activeBranchId = state.activeBranchId;
  }
  const previewVersion =
    state.previewVersion !== undefined
      ? state.previewVersion
      : typeof existing.previewVersion === 'number'
        ? existing.previewVersion
        : undefined;
  if (previewVersion !== undefined) {
    payload.previewVersion = previewVersion;
  }
  writeJsonAtomicSync(statePath, payload);
}

function readLegacyBranches(projectDir: string): Record<string, any> | undefined {
  const branchesRoot = path.join(projectDir, '.revyme', 'branches');
  if (!fs.existsSync(branchesRoot)) return undefined;
  const entries = fs.readdirSync(branchesRoot, { withFileTypes: true });
  const branches: Record<string, any> = {};
  let count = 0;

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const branchDir = path.join(branchesRoot, entry.name);
    const meta = readJsonIfValid<Record<string, any>>(path.join(branchDir, 'meta.json')) || {};
    const branchId = typeof meta.id === 'string' && meta.id ? meta.id : entry.name;

    const filesDir = path.join(branchDir, 'files');
    const baseDir = path.join(branchDir, 'base');
    const files: Record<string, string> = {};
    const baseSnapshot: Record<string, string> = {};

    if (fs.existsSync(filesDir)) {
      for (const rel of walkSourceFiles(filesDir)) {
        files[rel] = fs.readFileSync(path.join(filesDir, rel), 'utf8');
      }
    }
    if (fs.existsSync(baseDir)) {
      for (const rel of walkSourceFiles(baseDir)) {
        baseSnapshot[rel] = fs.readFileSync(path.join(baseDir, rel), 'utf8');
      }
    }

    const branchRecord: Record<string, unknown> = {
      files,
      baseSnapshot,
    };
    for (const key of ['status', 'parentId', 'order', 'createdAt', 'lastEditedAt']) {
      if (meta[key] !== undefined) branchRecord[key] = meta[key];
    }
    branches[branchId] = branchRecord;
    count++;
  }

  return count > 0 ? branches : undefined;
}

function syncLegacyBranches(projectDir: string, branches: Record<string, any> | undefined): void {
  const branchesRoot = path.join(projectDir, '.revyme', 'branches');
  const targetBranches = branches && typeof branches === 'object' ? branches : {};
  const desiredDirs = new Set<string>();

  for (const [branchId, rawBranch] of Object.entries(targetBranches)) {
    if (!rawBranch || typeof rawBranch !== 'object') continue;
    const safeBranchId = sanitizeId(branchId);
    if (!safeBranchId) continue;
    desiredDirs.add(safeBranchId);

    const branchDir = path.join(branchesRoot, safeBranchId);
    const meta: Record<string, unknown> = { id: branchId };
    for (const key of ['status', 'parentId', 'order', 'createdAt', 'lastEditedAt']) {
      if (rawBranch[key] !== undefined) meta[key] = rawBranch[key];
    }
    writeTextIfChangedSync(path.join(branchDir, 'meta.json'), canonicalJsonStringify(meta));

    const syncTree = (subDirName: string, fileMap: Record<string, string> | undefined) => {
      const rootDir = path.join(branchDir, subDirName);
      const map = fileMap && typeof fileMap === 'object' ? fileMap : {};
      const desired = new Set<string>();
      for (const [rawRel, content] of Object.entries(map)) {
        if (typeof content !== 'string') continue;
        const rel = sanitizeRelativeProjectPath(rawRel);
        desired.add(rel);
        writeTextIfChangedSync(path.join(rootDir, rel), content);
      }
      if (fs.existsSync(rootDir)) {
        for (const existingRel of walkSourceFiles(rootDir)) {
          if (!desired.has(existingRel)) {
            const abs = path.join(rootDir, existingRel);
            fs.unlinkSync(abs);
            pruneEmptyParentDirs(path.dirname(abs), rootDir);
          }
        }
      }
    };

    syncTree('files', rawBranch.files);
    syncTree('base', rawBranch.baseSnapshot);
  }

  if (fs.existsSync(branchesRoot)) {
    for (const entry of fs.readdirSync(branchesRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && !desiredDirs.has(entry.name)) {
        fs.rmSync(path.join(branchesRoot, entry.name), { recursive: true, force: true });
      }
    }
    if (desiredDirs.size === 0) {
      fs.rmSync(branchesRoot, { recursive: true, force: true });
    }
  }
}

function getWorkspaceRoot(customRoot?: string): string {
  const { projectsDir } = getDataDirs(customRoot);
  return path.join(projectsDir, WORKSPACE_DIR_NAME);
}

function writeWorkspaceProjectEntry(
  projectId: string,
  meta: {
    id: string;
    name: string;
    folderId: string | null;
    repoUrl?: string;
    defaultBranch?: string;
    githubAccount?: string;
  },
  customRoot?: string
): void {
  const safeId = sanitizeId(projectId);
  const entryPath = path.join(getWorkspaceRoot(customRoot), 'projects', `${safeId}.json`);
  const existing = readJsonIfValid<Record<string, any>>(entryPath) || {};
  const payload: Record<string, unknown> = {
    id: meta.id,
    name: meta.name,
    folderId: meta.folderId ?? null,
  };
  const repoUrl = meta.repoUrl ?? existing.repoUrl;
  const defaultBranch = meta.defaultBranch ?? existing.defaultBranch;
  const githubAccount = meta.githubAccount ?? existing.githubAccount;
  if (repoUrl !== undefined) payload.repoUrl = repoUrl;
  if (defaultBranch !== undefined) payload.defaultBranch = defaultBranch;
  if (githubAccount !== undefined) payload.githubAccount = githubAccount;
  writeTextIfChangedSync(entryPath, canonicalJsonStringify(payload));
}

/**
 * Read a folder-backed project by ID, returning null if it does not exist as a folder project.
 */
export function readFolderProject(projectId: string, customRoot?: string): ProjectRecord | null {
  if (!isFolderProject(projectId, customRoot)) {
    return null;
  }
  const safeId = sanitizeId(projectId);
  const projectDir = getProjectDir(safeId, customRoot);
  const projectJsonPath = path.join(projectDir, '.revyme', 'project.json');
  const stat = fs.statSync(projectJsonPath);
  const meta = readJsonIfValid<Record<string, any>>(projectJsonPath);
  if (!meta) return null;

  const state = readStateJson(projectDir, stat.mtimeMs);
  const receipts = readProjectLocalReceipts(safeId, customRoot);
  const duplicateOrigin = readDuplicateOrigin(safeId, customRoot);

  const files: Record<string, string> = {};
  for (const relPath of walkSourceFiles(projectDir)) {
    try {
      files[relPath] = fs.readFileSync(path.join(projectDir, relPath), 'utf8');
    } catch {
      // skip unreadable file
    }
  }

  for (const [virtualPath, localName] of Object.entries(LOCAL_META_FILE_MAP)) {
    const localPath = path.join(projectDir, '.revyme', 'local', localName);
    const workingTreePath = path.join(projectDir, virtualPath);
    const sourcePath = fs.existsSync(localPath) ? localPath : fs.existsSync(workingTreePath) ? workingTreePath : null;
    if (sourcePath) {
      try {
        files[virtualPath] = fs.readFileSync(sourcePath, 'utf8');
      } catch {
        // ignore
      }
    }
  }

  const data: Record<string, any> = {
    format: meta.format || 'revyme-v1',
    files,
    settings: meta.settings ?? {},
  };
  if (meta.mainBranchId !== undefined) {
    data.mainBranchId = meta.mainBranchId;
  }
  if (meta.githubAccount !== undefined) {
    data.githubAccount = meta.githubAccount;
  }
  if (state.persistenceRevision !== undefined) {
    data.__revymePersistenceRevision = state.persistenceRevision;
  }

  if (hasGitDirectory(projectDir)) {
    const gitHeader = readGitBranchHeader(projectDir);
    data.activeBranchId = gitHeader.activeBranchId;
    const mainId = meta.mainBranchId || 'main';
    const branchHeaders: Record<string, { status: string; git: true }> = {};
    for (const b of gitHeader.branchNames) {
      if (b !== mainId) {
        branchHeaders[b] = { status: 'clean', git: true };
      }
    }
    if (Object.keys(branchHeaders).length > 0) {
      data.branches = branchHeaders;
    }
  } else {
    const legacyBranches = readLegacyBranches(projectDir);
    if (legacyBranches) {
      data.branches = legacyBranches;
    }
    if (state.activeBranchId !== undefined) {
      data.activeBranchId = state.activeBranchId;
    }
  }

  return {
    id: meta.id || safeId,
    name: meta.name || 'Untitled Website',
    fileCount: Object.keys(files).length,
    createdAt: typeof meta.createdAt === 'number' ? meta.createdAt : Math.floor(stat.birthtimeMs || stat.mtimeMs),
    updatedAt: state.updatedAt,
    data,
    folderId: meta.folderId ?? null,
    previewImage: formatPreviewImage(meta.previewImage, state.previewVersion),
    revision: state.revision,
    receipts,
    ...(duplicateOrigin ? { duplicateOrigin } : {}),
  };
}

/**
 * Internal core writer targeting an arbitrary `projectDir` (used directly and for atomic staging).
 */
export function writeFolderProjectToDir(
  projectDir: string,
  record: ProjectRecord,
  customRoot?: string,
  opts?: { expectedBranch?: string; skipWorkspaceEntry?: boolean }
): { writtenFiles: string[]; deletedFiles: string[]; hashes: Map<string, string> } {
  const safeId = sanitizeId(record.id);
  if (!safeId) {
    throw new Error('Invalid project id');
  }

  if (opts?.expectedBranch !== undefined && hasGitDirectory(projectDir)) {
    const { activeBranchId } = readGitBranchHeader(projectDir);
    if (opts.expectedBranch !== activeBranchId) {
      throw makeHttpError(
        'BRANCH_MISMATCH',
        `Expected branch "${opts.expectedBranch}", but repository is on "${activeBranchId}"`,
        409,
        { expectedBranch: opts.expectedBranch, currentBranch: activeBranchId }
      );
    }
  }

  ensureProjectScaffold(projectDir);
  const localDir = path.join(projectDir, '.revyme', 'local');
  fs.mkdirSync(localDir, { recursive: true });

  const writtenFiles: string[] = [];
  const deletedFiles: string[] = [];
  const hashes = new Map<string, string>();
  const desiredSourceFiles = new Set<string>();

  const rawFiles: Record<string, unknown> =
    record.data?.files && typeof record.data.files === 'object' ? record.data.files : {};
  const normalizedMetaFiles = new Map<string, string>();
  for (const [rawRelPath, content] of Object.entries(rawFiles)) {
    const normMeta = normalizeMetaKey(rawRelPath);
    if (normMeta in LOCAL_META_FILE_MAP && typeof content === 'string') {
      normalizedMetaFiles.set(normMeta, content);
    }
  }

  // Handle _meta/* local-only files and move any stale working-tree _meta/* copies out
  for (const [virtualPath, localName] of Object.entries(LOCAL_META_FILE_MAP)) {
    const localPath = path.join(localDir, localName);
    const workingTreePath = path.join(projectDir, virtualPath);
    if (fs.existsSync(workingTreePath)) {
      try {
        fs.unlinkSync(workingTreePath);
        pruneEmptyParentDirs(path.dirname(workingTreePath), projectDir);
      } catch {
        // ignore cleanup
      }
    }
    const content = normalizedMetaFiles.get(virtualPath);
    if (typeof content === 'string') {
      const hash = sha256Bytes(content, 'utf8');
      hashes.set(virtualPath, hash);
      if (writeTextIfChangedSync(localPath, content, true)) {
        writtenFiles.push(virtualPath);
      }
    } else if (fs.existsSync(localPath)) {
      try {
        fs.unlinkSync(localPath);
      } catch {
        // ignore
      }
    }
  }

  // Write changed source files
  for (const [rawRelPath, content] of Object.entries(rawFiles)) {
    if (normalizeMetaKey(rawRelPath) in LOCAL_META_FILE_MAP) continue;
    if (typeof content !== 'string') continue;
    const relPath = sanitizeRelativeProjectPath(rawRelPath);
    if (relPath === 'public/uploads' || relPath.startsWith('public/uploads/')) continue;
    if (IGNORED_ROOT_FILES.has(relPath)) continue;

    desiredSourceFiles.add(relPath);
    const hash = sha256Bytes(content, 'utf8');
    hashes.set(relPath, hash);
    const absPath = path.join(projectDir, relPath);
    if (writeTextIfChangedSync(absPath, content, true)) {
      writtenFiles.push(relPath);
    }
  }

  // Delete removed source files from disk
  for (const existingRel of walkSourceFiles(projectDir)) {
    if (!desiredSourceFiles.has(existingRel)) {
      const absPath = path.join(projectDir, existingRel);
      fs.unlinkSync(absPath);
      deletedFiles.push(existingRel);
      pruneEmptyParentDirs(path.dirname(absPath), projectDir);
    }
  }

  // Legacy revyme-v2 branches when .git does not exist yet
  if (!hasGitDirectory(projectDir)) {
    syncLegacyBranches(projectDir, record.data?.branches);
  }

  // Tracked stable project metadata (never volatile revision/updatedAt/receipts/fileCount)
  const projectJsonPath = path.join(projectDir, '.revyme', 'project.json');
  const existingProjectMeta = readJsonIfValid<Record<string, any>>(projectJsonPath) || {};
  const previewSplit = splitPreviewImageVersion(record.previewImage ?? null);
  const projectMeta: Record<string, unknown> = {
    id: safeId,
    name: record.name || 'Untitled Website',
    folderId: record.folderId ?? null,
    format: record.data?.format || existingProjectMeta.format || 'revyme-v1',
    settings: record.data?.settings ?? {},
    previewImage: previewSplit.baseUrl,
    createdAt: record.createdAt || existingProjectMeta.createdAt || Date.now(),
    mainBranchId: record.data?.mainBranchId ?? existingProjectMeta.mainBranchId ?? 'main',
  };
  const githubAccount = record.data?.githubAccount ?? existingProjectMeta.githubAccount;
  if (githubAccount !== undefined) {
    projectMeta.githubAccount = githubAccount;
  }
  writeTextIfChangedSync(projectJsonPath, canonicalJsonStringify(projectMeta));

  // Volatile local state
  const persistenceRevision =
    typeof record.data?.__revymePersistenceRevision === 'number'
      ? record.data.__revymePersistenceRevision
      : undefined;
  const activeBranchId =
    !hasGitDirectory(projectDir) && typeof record.data?.activeBranchId === 'string'
      ? record.data.activeBranchId
      : undefined;
  writeStateJson(projectDir, {
    revision: typeof record.revision === 'number' ? record.revision : 1,
    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : Date.now(),
    persistenceRevision,
    activeBranchId,
    previewVersion: previewSplit.version,
  });

  if (record.receipts && Object.keys(record.receipts).length > 0) {
    writeJsonAtomicSync(path.join(localDir, 'receipts.json'), record.receipts);
  }
  if (record.duplicateOrigin) {
    writeJsonAtomicSync(path.join(localDir, 'duplicate-origin.json'), record.duplicateOrigin);
  }

  if (!opts?.skipWorkspaceEntry) {
    writeWorkspaceProjectEntry(
      safeId,
      {
        id: safeId,
        name: String(projectMeta.name),
        folderId: (projectMeta.folderId as string | null) ?? null,
        githubAccount: typeof githubAccount === 'string' ? githubAccount : undefined,
      },
      customRoot
    );
  }

  return { writtenFiles, deletedFiles, hashes };
}

/**
 * Write or update a folder-backed project with SHA-256 diffing.
 */
export function writeFolderProject(
  record: ProjectRecord,
  customRoot?: string,
  opts?: { expectedBranch?: string; skipWorkspaceEntry?: boolean }
): { writtenFiles: string[]; deletedFiles: string[]; hashes: Map<string, string> } {
  const projectDir = getProjectDir(record.id, customRoot);
  return writeFolderProjectToDir(projectDir, record, customRoot, opts);
}

/**
 * Incrementally apply file upserts/deletions and metadata updates to an existing folder project.
 */
export function applyFolderFileDelta(
  projectId: string,
  delta: { upsert?: Record<string, string>; remove?: string[] },
  opts: {
    baseRevision?: number | null;
    expectedBranch?: string;
    name?: string;
    folderId?: string | null;
    previewImage?: string | null;
  },
  customRoot?: string
): ProjectRecord {
  if (!isFolderProject(projectId, customRoot)) {
    throw makeHttpError('PROJECT_NOT_FOUND', `Project "${projectId}" not found`, 404);
  }
  const safeId = sanitizeId(projectId);
  const projectDir = getProjectDir(safeId, customRoot);

  if (opts?.expectedBranch !== undefined && hasGitDirectory(projectDir)) {
    const { activeBranchId } = readGitBranchHeader(projectDir);
    if (opts.expectedBranch !== activeBranchId) {
      throw makeHttpError(
        'BRANCH_MISMATCH',
        `Expected branch "${opts.expectedBranch}", but repository is on "${activeBranchId}"`,
        409,
        { expectedBranch: opts.expectedBranch, currentBranch: activeBranchId }
      );
    }
  }

  const projectJsonPath = path.join(projectDir, '.revyme', 'project.json');
  const stat = fs.statSync(projectJsonPath);
  const state = readStateJson(projectDir, stat.mtimeMs);
  if (opts?.baseRevision !== undefined && opts.baseRevision !== null && opts.baseRevision !== state.revision) {
    throw makeHttpError(
      'REVISION_CONFLICT',
      `Base revision ${opts.baseRevision} does not match current server revision ${state.revision}`,
      409,
      { currentRevision: state.revision }
    );
  }

  const localDir = path.join(projectDir, '.revyme', 'local');
  fs.mkdirSync(localDir, { recursive: true });

  if (delta.upsert) {
    for (const [rawRel, content] of Object.entries(delta.upsert)) {
      if (typeof content !== 'string') continue;
      const normMeta = normalizeMetaKey(rawRel);
      if (normMeta in LOCAL_META_FILE_MAP) {
        const localPath = path.join(localDir, LOCAL_META_FILE_MAP[normMeta]);
        writeTextIfChangedSync(localPath, content, true);
        const staleWorkingPath = path.join(projectDir, normMeta);
        if (fs.existsSync(staleWorkingPath)) {
          try {
            fs.unlinkSync(staleWorkingPath);
            pruneEmptyParentDirs(path.dirname(staleWorkingPath), projectDir);
          } catch {
            // ignore cleanup
          }
        }
        continue;
      }
      const rel = sanitizeRelativeProjectPath(rawRel);
      if (rel === 'public/uploads' || rel.startsWith('public/uploads/') || IGNORED_ROOT_FILES.has(rel)) {
        continue;
      }
      writeTextIfChangedSync(path.join(projectDir, rel), content, true);
    }
  }

  if (delta.remove) {
    for (const rawRel of delta.remove) {
      const normMeta = normalizeMetaKey(rawRel);
      if (normMeta in LOCAL_META_FILE_MAP) {
        const localPath = path.join(localDir, LOCAL_META_FILE_MAP[normMeta]);
        if (fs.existsSync(localPath)) {
          fs.unlinkSync(localPath);
        }
        continue;
      }
      const rel = sanitizeRelativeProjectPath(rawRel);
      if (rel === 'public/uploads' || rel.startsWith('public/uploads/') || IGNORED_ROOT_FILES.has(rel)) {
        continue;
      }
      const absPath = path.join(projectDir, rel);
      if (fs.existsSync(absPath)) {
        fs.unlinkSync(absPath);
        pruneEmptyParentDirs(path.dirname(absPath), projectDir);
      }
    }
  }

  const meta = readJsonIfValid<Record<string, any>>(projectJsonPath) || { id: safeId };
  let metaChanged = false;
  if (opts?.name && opts.name.trim() && opts.name.trim() !== meta.name) {
    meta.name = opts.name.trim();
    metaChanged = true;
  }
  if (opts?.folderId !== undefined && opts.folderId !== meta.folderId) {
    meta.folderId = opts.folderId;
    metaChanged = true;
  }
  if (opts?.previewImage !== undefined && opts.previewImage !== meta.previewImage) {
    meta.previewImage = opts.previewImage;
    metaChanged = true;
  }
  if (metaChanged) {
    writeTextIfChangedSync(projectJsonPath, canonicalJsonStringify(meta));
    writeWorkspaceProjectEntry(
      safeId,
      {
        id: safeId,
        name: meta.name || 'Untitled Website',
        folderId: meta.folderId ?? null,
        githubAccount: typeof meta.githubAccount === 'string' ? meta.githubAccount : undefined,
      },
      customRoot
    );
  }

  writeStateJson(projectDir, {
    revision: state.revision + 1,
    updatedAt: Date.now(),
    persistenceRevision: state.persistenceRevision,
    activeBranchId: state.activeBranchId,
  });

  return readFolderProject(safeId, customRoot)!;
}

/**
 * Delete a folder-backed project directory and its `.revyme-workspace/projects/<id>.json` entry.
 */
export function deleteFolderProject(projectId: string, customRoot?: string): boolean {
  const safeId = sanitizeId(projectId);
  if (!safeId) return false;
  const { projectsDir } = getDataDirs(customRoot);
  const baseDir = path.resolve(projectsDir);
  const projectDir = path.resolve(projectsDir, safeId);
  const workspaceEntry = path.join(getWorkspaceRoot(customRoot), 'projects', `${safeId}.json`);

  if (!isFolderProject(safeId, customRoot)) {
    if (fs.existsSync(workspaceEntry)) {
      try { fs.unlinkSync(workspaceEntry); } catch {}
    }
    return false;
  }

  if (projectDir !== baseDir && projectDir.startsWith(baseDir + path.sep) && fs.existsSync(projectDir)) {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
  if (fs.existsSync(workspaceEntry)) {
    try { fs.unlinkSync(workspaceEntry); } catch {}
  }
  return true;
}

/**
 * List summaries for all folder-backed projects inside `<projectsDir>`.
 */
export function listFolderProjects(customRoot?: string): ProjectSummary[] {
  const { projectsDir } = getDataDirs(customRoot);
  if (!fs.existsSync(projectsDir)) return [];

  const summaries: ProjectSummary[] = [];
  const entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const projectDir = path.join(projectsDir, entry.name);
    const projectJsonPath = path.join(projectDir, '.revyme', 'project.json');
    if (!fs.existsSync(projectJsonPath)) continue;

    try {
      const stat = fs.statSync(projectJsonPath);
      const meta = JSON.parse(fs.readFileSync(projectJsonPath, 'utf8'));
      const state = readStateJson(projectDir, stat.mtimeMs);
      let fileCount = walkSourceFiles(projectDir).length;
      for (const localName of Object.values(LOCAL_META_FILE_MAP)) {
        if (fs.existsSync(path.join(projectDir, '.revyme', 'local', localName))) {
          fileCount++;
        }
      }

      summaries.push({
        id: meta.id || entry.name,
        name: meta.name || 'Untitled Website',
        fileCount,
        createdAt: typeof meta.createdAt === 'number' ? meta.createdAt : Math.floor(stat.birthtimeMs || stat.mtimeMs),
        updatedAt: state.updatedAt,
        folderId: meta.folderId ?? null,
        previewImage: formatPreviewImage(meta.previewImage, state.previewVersion),
      });
    } catch {
      // skip invalid folder project
    }
  }

  return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Read local automation receipts from `.revyme/local/receipts.json`.
 */
export function readProjectLocalReceipts(projectId: string, customRoot?: string): Record<string, Receipt> {
  const projectDir = getProjectDir(projectId, customRoot);
  const parsed = readJsonIfValid<Record<string, Receipt>>(path.join(projectDir, '.revyme', 'local', 'receipts.json'));
  return parsed && typeof parsed === 'object' ? parsed : {};
}

/**
 * Persist a single automation receipt into `.revyme/local/receipts.json`.
 */
export function writeProjectLocalReceipt(
  projectId: string,
  operationId: string,
  receipt: Receipt,
  customRoot?: string
): void {
  const projectDir = getProjectDir(projectId, customRoot);
  const receiptsPath = path.join(projectDir, '.revyme', 'local', 'receipts.json');
  const current = readProjectLocalReceipts(projectId, customRoot);
  current[operationId] = receipt;
  writeJsonAtomicSync(receiptsPath, current);
}

/**
 * Read optional duplicate-origin recovery metadata from `.revyme/local/duplicate-origin.json`.
 */
export function readDuplicateOrigin(
  projectId: string,
  customRoot?: string
): ProjectRecord['duplicateOrigin'] | undefined {
  const projectDir = getProjectDir(projectId, customRoot);
  const parsed = readJsonIfValid<NonNullable<ProjectRecord['duplicateOrigin']>>(
    path.join(projectDir, '.revyme', 'local', 'duplicate-origin.json')
  );
  return parsed || undefined;
}

/**
 * Persist duplicate-origin recovery metadata into `.revyme/local/duplicate-origin.json`.
 */
export function writeDuplicateOrigin(
  projectId: string,
  origin: NonNullable<ProjectRecord['duplicateOrigin']>,
  customRoot?: string
): void {
  const projectDir = getProjectDir(projectId, customRoot);
  writeJsonAtomicSync(path.join(projectDir, '.revyme', 'local', 'duplicate-origin.json'), origin);
}

function ensureWorkspaceFoldersMigrated(customRoot?: string): string {
  const { foldersFile } = getDataDirs(customRoot);
  const workspaceFoldersDir = path.join(getWorkspaceRoot(customRoot), 'folders');
  if (!fs.existsSync(workspaceFoldersDir) && fs.existsSync(foldersFile)) {
    fs.mkdirSync(workspaceFoldersDir, { recursive: true });
    try {
      const parsed = JSON.parse(fs.readFileSync(foldersFile, 'utf8'));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.id === 'string') {
            const trimmedId = item.id.trim();
            const safeFolderId = sanitizeId(trimmedId);
            if (!trimmedId || !safeFolderId || !/[a-zA-Z0-9]/.test(safeFolderId)) {
              continue;
            }
            const folder: ProjectFolder = {
              id: trimmedId,
              name: typeof item.name === 'string' ? item.name : 'Folder',
              createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
            };
            writeJsonAtomicSync(path.join(workspaceFoldersDir, `${safeFolderId}.json`), folder);
          }
        }
      }
    } catch {
      // ignore invalid legacy folders.json
    }
  }
  return workspaceFoldersDir;
}

/**
 * List workspace dashboard folders from `.revyme-workspace/folders/`.
 */
export function listWorkspaceFolders(customRoot?: string): ProjectFolder[] {
  const workspaceFoldersDir = ensureWorkspaceFoldersMigrated(customRoot);
  if (!fs.existsSync(workspaceFoldersDir)) {
    return [];
  }
  const folders: ProjectFolder[] = [];
  for (const file of fs.readdirSync(workspaceFoldersDir)) {
    if (!file.endsWith('.json') || file.includes('.tmp.')) continue;
    const parsed = readJsonIfValid<ProjectFolder>(path.join(workspaceFoldersDir, file));
    if (parsed && typeof parsed.id === 'string') {
      folders.push(parsed);
    }
  }
  return folders.sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Create a new workspace folder under `.revyme-workspace/folders/`.
 */
export function saveWorkspaceFolder(name: string, customRoot?: string): ProjectFolder {
  const workspaceFoldersDir = ensureWorkspaceFoldersMigrated(customRoot);
  fs.mkdirSync(workspaceFoldersDir, { recursive: true });
  const id = `folder-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const folder: ProjectFolder = {
    id,
    name: name.trim() || 'New Folder',
    createdAt: Date.now(),
  };
  writeJsonAtomicSync(path.join(workspaceFoldersDir, `${sanitizeId(id)}.json`), folder);
  return folder;
}

/**
 * Rename an existing workspace folder under `.revyme-workspace/folders/`.
 */
export function renameWorkspaceFolder(id: string, name: string, customRoot?: string): ProjectFolder | null {
  const workspaceFoldersDir = ensureWorkspaceFoldersMigrated(customRoot);
  const filePath = path.join(workspaceFoldersDir, `${sanitizeId(id)}.json`);
  const existing = readJsonIfValid<ProjectFolder>(filePath);
  if (!existing) return null;
  existing.name = name.trim() || existing.name;
  writeJsonAtomicSync(filePath, existing);
  return existing;
}

/**
 * Delete a workspace folder from `.revyme-workspace/folders/` (without modifying projects).
 */
export function deleteWorkspaceFolder(id: string, customRoot?: string): boolean {
  const workspaceFoldersDir = ensureWorkspaceFoldersMigrated(customRoot);
  const filePath = path.join(workspaceFoldersDir, `${sanitizeId(id)}.json`);
  if (!fs.existsSync(filePath)) return false;
  fs.unlinkSync(filePath);
  return true;
}

/**
 * Update a folder-backed project's assigned `folderId` in `.revyme/project.json` and `.revyme-workspace/projects/`.
 */
export function setFolderProjectFolder(
  projectId: string,
  folderId: string | null,
  customRoot?: string
): boolean {
  if (!isFolderProject(projectId, customRoot)) return false;
  const safeId = sanitizeId(projectId);
  const projectDir = getProjectDir(safeId, customRoot);
  const projectJsonPath = path.join(projectDir, '.revyme', 'project.json');
  const meta = readJsonIfValid<Record<string, any>>(projectJsonPath);
  if (!meta) return false;
  meta.folderId = folderId;
  writeTextIfChangedSync(projectJsonPath, canonicalJsonStringify(meta));
  writeWorkspaceProjectEntry(
    safeId,
    {
      id: meta.id || safeId,
      name: meta.name || 'Untitled Website',
      folderId,
      githubAccount: typeof meta.githubAccount === 'string' ? meta.githubAccount : undefined,
    },
    customRoot
  );
  return true;
}

export function readFolderUploadsMeta(projectDir: string, projectId: string): Record<string, UploadMeta> {
  const pubUploadsDir = path.join(projectDir, 'public', 'uploads');
  const metaPath = path.join(projectDir, '.revyme', 'local', 'uploads-meta.json');
  const meta = readJsonIfValid<Record<string, UploadMeta>>(metaPath) || {};

  if (fs.existsSync(pubUploadsDir)) {
    let changed = false;
    for (const file of fs.readdirSync(pubUploadsDir)) {
      if (meta[file] || isTempArtifactName(file)) continue;
      const fullPath = path.join(pubUploadsDir, file);
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        const ext = path.extname(file).toLowerCase();
        const isVideo = VIDEO_EXTS.has(ext);
        meta[file] = {
          key: file,
          filename: file,
          projectId,
          originalName: file,
          size: stat.size,
          type: isVideo ? 'video' : 'image',
          createdAt: stat.mtime.toISOString(),
        };
        changed = true;
      } catch {
        // ignore
      }
    }
    if (changed) {
      try {
        writeJsonAtomicSync(metaPath, meta);
      } catch {
        // ignore
      }
    }
  }
  return meta;
}

/**
 * Resolve an uploaded asset or `thumbnail-<id>.<ext>` inside folder project `public/uploads/`.
 */
export function resolveFolderUploadPath(
  filename: string,
  customRoot?: string,
  projectId?: string
): string | null {
  const safeName = path.basename(filename.split(/[?#]/)[0]);
  if (!safeName || safeName === '.' || safeName === '..') {
    return null;
  }

  if (projectId && isFolderProject(projectId, customRoot)) {
    const candidate = path.join(getProjectDir(projectId, customRoot), 'public', 'uploads', safeName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // fall through
    }
  }

  const thumbMatch = safeName.match(/^thumbnail-([A-Za-z0-9_-]+)\./);
  if (thumbMatch) {
    const thumbProjId = thumbMatch[1];
    if (isFolderProject(thumbProjId, customRoot)) {
      const candidate = path.join(getProjectDir(thumbProjId, customRoot), 'public', 'uploads', safeName);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // fall through
      }
    }
  }

  const { projectsDir } = getDataDirs(customRoot);
  if (!fs.existsSync(projectsDir)) return null;
  for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const candidate = path.join(projectsDir, entry.name, 'public', 'uploads', safeName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Save an uploaded file into `<projectDir>/public/uploads/`.
 */
export function saveFolderUpload(
  projectId: string,
  filename: string,
  buffer: Buffer,
  exact: boolean,
  customRoot?: string
): { filename: string; url: string; thumbnailUrl?: string; size: number; key: string } {
  const safeId = sanitizeId(projectId);
  const projectDir = getProjectDir(safeId, customRoot);
  const pubUploadsDir = path.join(projectDir, 'public', 'uploads');
  fs.mkdirSync(pubUploadsDir, { recursive: true });

  const safeBase = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!safeBase || safeBase === '.' || safeBase === '..') {
    throw new Error(`Invalid upload filename: ${filename}`);
  }

  let finalName = safeBase;
  if (!exact) {
    const ext = path.extname(safeBase) || '.bin';
    const nameWithoutExt = path.basename(safeBase, ext);
    const uniquePrefix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    finalName = `${uniquePrefix}-${nameWithoutExt}${ext}`;
  }

  const destPath = path.join(pubUploadsDir, finalName);
  writeFileAtomicSync(destPath, buffer);

  const ext = path.extname(finalName).toLowerCase();
  const isVideo = VIDEO_EXTS.has(ext);
  const metaPath = path.join(projectDir, '.revyme', 'local', 'uploads-meta.json');
  const meta = readFolderUploadsMeta(projectDir, safeId);
  meta[finalName] = {
    key: finalName,
    filename: finalName,
    projectId: safeId,
    originalName: exact ? finalName : filename,
    size: buffer.length,
    type: isVideo ? 'video' : 'image',
    createdAt: new Date().toISOString(),
  };
  writeJsonAtomicSync(metaPath, meta);

  return {
    filename: finalName,
    url: `/api/uploads/${finalName}`,
    thumbnailUrl: isVideo ? undefined : `/api/uploads/thumb/${finalName}`,
    size: buffer.length,
    key: finalName,
  };
}

/**
 * List media uploads stored inside a folder project's `public/uploads/` (excluding `thumbnail-*`).
 */
export function listFolderUploads(
  projectId: string,
  type?: 'image' | 'video',
  customRoot?: string
): UploadRecord[] {
  if (!isFolderProject(projectId, customRoot)) return [];
  const safeId = sanitizeId(projectId);
  const projectDir = getProjectDir(safeId, customRoot);
  const pubUploadsDir = path.join(projectDir, 'public', 'uploads');
  if (!fs.existsSync(pubUploadsDir)) return [];

  const meta = readFolderUploadsMeta(projectDir, safeId);
  const records: UploadRecord[] = [];
  for (const file of fs.readdirSync(pubUploadsDir)) {
    if (file.startsWith('thumbnail-') || isTempArtifactName(file)) continue;
    const fullPath = path.join(pubUploadsDir, file);
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      const ext = path.extname(file).toLowerCase();
      const fileType: 'image' | 'video' = VIDEO_EXTS.has(ext) ? 'video' : 'image';
      if (type && fileType !== type) continue;
      const fileMeta = meta[file];
      records.push({
        key: file,
        url: `/api/uploads/${file}`,
        thumbnailUrl: fileType === 'image' ? `/api/uploads/thumb/${file}` : undefined,
        name: fileMeta?.originalName || file,
        size: stat.size,
        type: fileType,
        createdAt: fileMeta?.createdAt || stat.mtime.toISOString(),
        projectId: safeId,
      });
    } catch {
      // ignore
    }
  }
  return records;
}

/**
 * Delete an uploaded asset from a folder project's `public/uploads/` and its local metadata entry.
 */
export function deleteFolderUpload(
  filename: string,
  customRoot?: string,
  projectId?: string
): boolean {
  const safeName = path.basename(filename.split(/[?#]/)[0]);
  const resolved = resolveFolderUploadPath(safeName, customRoot, projectId);
  if (!resolved) return false;

  try {
    fs.unlinkSync(resolved);
  } catch {
    return false;
  }

  // `resolved` is `<projectDir>/public/uploads/<safeName>`
  const projectDir = path.dirname(path.dirname(path.dirname(resolved)));
  const metaPath = path.join(projectDir, '.revyme', 'local', 'uploads-meta.json');
  const meta = readJsonIfValid<Record<string, UploadMeta>>(metaPath);
  if (meta && meta[safeName]) {
    delete meta[safeName];
    try {
      writeJsonAtomicSync(metaPath, meta);
    } catch {
      // ignore
    }
  }
  return true;
}

/**
 * Calculate disk bytes used by a folder project's working files and `public/uploads/`.
 */
export function getFolderProjectBytes(projectId: string, customRoot?: string): number {
  if (!isFolderProject(projectId, customRoot)) return 0;
  const projectDir = getProjectDir(projectId, customRoot);
  let total = 0;
  for (const rel of walkSourceFiles(projectDir)) {
    try {
      total += fs.statSync(path.join(projectDir, rel)).size;
    } catch {
      // ignore
    }
  }
  const pubUploadsDir = path.join(projectDir, 'public', 'uploads');
  if (fs.existsSync(pubUploadsDir)) {
    for (const file of fs.readdirSync(pubUploadsDir)) {
      if (isTempArtifactName(file)) continue;
      try {
        const stat = fs.statSync(path.join(pubUploadsDir, file));
        if (stat.isFile()) total += stat.size;
      } catch {
        // ignore
      }
    }
  }
  return total;
}
