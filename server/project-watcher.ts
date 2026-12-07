import fs from 'node:fs';
import path from 'node:path';
import { sha256Bytes, writeJsonAtomicSync } from './fs-atomic';
import {
  getProjectDir,
  isFolderProject,
  isRecordedEcho,
  sanitizeId,
  sanitizeRelativeProjectPath,
  withProjectFileLock,
} from './folder-storage';

const DEFAULT_DEBOUNCE_MS = 120;
const IGNORED_SEGMENTS = new Set(['.git', '.revyme', 'node_modules', '.next', 'out', 'dist']);
const IGNORED_ROOT_FILES = new Set(['.gitignore', '.gitattributes', '.DS_Store', 'Thumbs.db']);

export interface ExternalChangeEvent {
  projectId: string;
  changedFiles: string[];
  deletedFiles: string[];
  revision: number;
  baseRevision: number;
}

export interface ProjectFolderWatcherOptions {
  customRoot?: string;
  debounceMs?: number;
  onExternalChange?: (event: ExternalChangeEvent) => void;
}

interface WatchEntry {
  projectId: string;
  safeId: string;
  projectDir: string;
  fsWatcher: fs.FSWatcher;
  pendingPaths: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  flushChain: Promise<void>;
}

function shouldIgnoreRelativePath(rawRel: string): boolean {
  const normalized = rawRel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized === '.') return true;

  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return true;
    const lower = seg.toLowerCase();
    if (IGNORED_SEGMENTS.has(lower)) return true;
    if (/\.tmp\./i.test(seg) || seg.startsWith('.lock-')) return true;
  }

  if (normalized === 'public/uploads' || normalized.startsWith('public/uploads/')) {
    return true;
  }
  if (segments.length === 1 && IGNORED_ROOT_FILES.has(segments[0])) {
    return true;
  }

  return false;
}

function readStateJsonSafe(statePath: string): {
  revision: number;
  updatedAt: number;
  persistenceRevision?: number;
  activeBranchId?: string;
} {
  try {
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, unknown>;
      return {
        revision: typeof parsed?.revision === 'number' ? parsed.revision : 1,
        updatedAt: typeof parsed?.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
        persistenceRevision:
          typeof parsed?.persistenceRevision === 'number' ? parsed.persistenceRevision : undefined,
        activeBranchId: typeof parsed?.activeBranchId === 'string' ? parsed.activeBranchId : undefined,
      };
    }
  } catch {
    // fallback to defaults
  }
  return { revision: 1, updatedAt: Date.now() };
}

/**
 * Watches active folder-backed project directories for external disk edits,
 * filters self-writes via SHA-256 echo matching, bumps local revision state,
 * and notifies listeners.
 */
export class ProjectFolderWatcher {
  private readonly customRoot?: string;
  private readonly debounceMs: number;
  private readonly onExternalChange?: (event: ExternalChangeEvent) => void;
  private readonly watchers = new Map<string, WatchEntry>();

  constructor(options?: ProjectFolderWatcherOptions) {
    this.customRoot = options?.customRoot;
    this.debounceMs = options?.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.onExternalChange = options?.onExternalChange;
  }

  /**
   * Start watching `projectId` if it is a folder-backed project and not already watched.
   */
  watch(projectId: string): void {
    if (!isFolderProject(projectId, this.customRoot)) {
      return;
    }
    const safeId = sanitizeId(projectId);
    if (!safeId || this.watchers.has(safeId)) {
      return;
    }

    const projectDir = getProjectDir(safeId, this.customRoot);
    let watchDir = projectDir;
    try {
      watchDir = typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(projectDir)
        : fs.realpathSync(projectDir);
    } catch {
      watchDir = projectDir;
    }
    const entry: WatchEntry = {
      projectId,
      safeId,
      projectDir,
      fsWatcher: undefined as unknown as fs.FSWatcher,
      pendingPaths: new Set<string>(),
      timer: null,
      closed: false,
      flushChain: Promise.resolve(),
    };

    const fsWatcher = fs.watch(watchDir, { recursive: true }, (_eventType, filename) => {
      if (entry.closed || !filename) return;
      const rawRel = typeof filename === 'string' ? filename : filename.toString('utf8');
      if (shouldIgnoreRelativePath(rawRel)) return;

      entry.pendingPaths.add(rawRel);
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      entry.timer = setTimeout(() => {
        entry.timer = null;
        entry.flushChain = entry.flushChain
          .then(() => this.flushBatch(entry))
          .catch(() => {
            // keep watcher chain alive on transient fs errors
          });
      }, this.debounceMs);
    });

    fsWatcher.on('error', () => {
      this.unwatch(safeId);
    });

    entry.fsWatcher = fsWatcher;
    this.watchers.set(safeId, entry);
  }

  /**
   * Stop watching `projectId` immediately and release all directory handles.
   */
  unwatch(projectId: string): void {
    const safeId = sanitizeId(projectId);
    if (!safeId) return;
    const entry = this.watchers.get(safeId);
    if (!entry) return;

    entry.closed = true;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.pendingPaths.clear();
    this.watchers.delete(safeId);

    try {
      entry.fsWatcher.close();
    } catch {
      // ignore close errors
    }
  }

  /**
   * Close all active project watchers.
   */
  close(): void {
    for (const safeId of Array.from(this.watchers.keys())) {
      this.unwatch(safeId);
    }
  }

  private async flushBatch(entry: WatchEntry): Promise<void> {
    if (entry.closed || !isFolderProject(entry.safeId, this.customRoot)) {
      entry.pendingPaths.clear();
      return;
    }

    const rawBatch = Array.from(entry.pendingPaths).sort();
    entry.pendingPaths.clear();
    if (rawBatch.length === 0) return;

    const changedFiles: string[] = [];
    const deletedFiles: string[] = [];
    const seenRel = new Set<string>();

    for (const rawRel of rawBatch) {
      if (shouldIgnoreRelativePath(rawRel)) continue;
      let relPath: string;
      try {
        relPath = sanitizeRelativeProjectPath(rawRel);
      } catch {
        continue;
      }
      if (seenRel.has(relPath)) continue;
      seenRel.add(relPath);

      const absPath = path.join(entry.projectDir, relPath);
      if (fs.existsSync(absPath)) {
        try {
          const stat = fs.statSync(absPath);
          if (stat.isDirectory()) continue;
          if (!stat.isFile()) continue;
          const bytes = fs.readFileSync(absPath);
          const hash = sha256Bytes(bytes);
          if (isRecordedEcho(absPath, hash)) {
            continue;
          }
          changedFiles.push(relPath);
        } catch {
          // ignore transient read failure
        }
      } else {
        deletedFiles.push(relPath);
      }
    }

    if (changedFiles.length === 0 && deletedFiles.length === 0) {
      return;
    }
    if (entry.closed || !isFolderProject(entry.safeId, this.customRoot)) {
      return;
    }

    const bumped = await withProjectFileLock(entry.projectDir, () => {
      if (entry.closed || !isFolderProject(entry.safeId, this.customRoot)) {
        return null;
      }
      const statePath = path.join(entry.projectDir, '.revyme', 'local', 'state.json');
      const current = readStateJsonSafe(statePath);
      const baseRevision = current.revision;
      const revision = baseRevision + 1;
      const payload: Record<string, unknown> = {
        revision,
        updatedAt: Date.now(),
      };
      if (current.persistenceRevision !== undefined) {
        payload.persistenceRevision = current.persistenceRevision;
      }
      if (current.activeBranchId !== undefined) {
        payload.activeBranchId = current.activeBranchId;
      }
      writeJsonAtomicSync(statePath, payload);
      return { baseRevision, revision };
    });

    if (!bumped || entry.closed) return;

    this.onExternalChange?.({
      projectId: entry.projectId,
      changedFiles,
      deletedFiles,
      revision: bumped.revision,
      baseRevision: bumped.baseRevision,
    });
  }
}
