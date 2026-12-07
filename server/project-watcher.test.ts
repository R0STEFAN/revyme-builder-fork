import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProjectFolderWatcher, type ExternalChangeEvent } from './project-watcher';
import {
  applyFolderFileDelta,
  getProjectDir,
  readFolderProject,
  writeFolderProject,
} from './folder-storage';
import type { ProjectRecord } from './storage';

function makeRecord(id: string, files: Record<string, string>, revision = 1): ProjectRecord {
  return {
    id,
    name: 'Watcher Test Site',
    fileCount: Object.keys(files).length,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    folderId: null,
    previewImage: null,
    revision,
    data: {
      format: 'revyme-v1',
      files,
      settings: { websiteName: 'Watcher Test Site' },
    },
  };
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await waitMs(25);
  }
}

describe('ProjectFolderWatcher', () => {
  let tempRoot: string;
  let watcher: ProjectFolderWatcher | null = null;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'revyme-project-watcher-'));
  });

  afterEach(() => {
    watcher?.close();
    watcher = null;
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('ignores self-writes recorded via writeFolderProject and applyFolderFileDelta', async () => {
    const projectId = 'proj-echo';
    writeFolderProject(
      makeRecord(projectId, { 'app/page.client.tsx': 'export default function Page() { return <div>v1</div>; }' }, 1),
      tempRoot
    );

    const events: ExternalChangeEvent[] = [];
    watcher = new ProjectFolderWatcher({
      customRoot: tempRoot,
      debounceMs: 60,
      onExternalChange: (ev) => events.push(ev),
    });
    watcher.watch(projectId);

    // Give fs.watch a brief moment to attach on Windows
    await waitMs(50);

    writeFolderProject(
      makeRecord(projectId, { 'app/page.client.tsx': 'export default function Page() { return <div>v2</div>; }' }, 2),
      tempRoot
    );
    applyFolderFileDelta(
      projectId,
      { upsert: { 'app/page.client.tsx': 'export default function Page() { return <div>v3</div>; }' } },
      { baseRevision: 2 },
      tempRoot
    );

    await waitMs(300);
    expect(events).toHaveLength(0);
  });

  it('fires onExternalChange with incremented revision when a real external file write occurs', async () => {
    const projectId = 'proj-external-write';
    writeFolderProject(
      makeRecord(projectId, { 'app/page.client.tsx': 'export default function Page() { return <div>initial</div>; }' }, 4),
      tempRoot
    );

    const events: ExternalChangeEvent[] = [];
    watcher = new ProjectFolderWatcher({
      customRoot: tempRoot,
      debounceMs: 60,
      onExternalChange: (ev) => events.push(ev),
    });
    watcher.watch(projectId);

    await waitMs(50);

    const projectDir = getProjectDir(projectId, tempRoot);
    fs.writeFileSync(
      path.join(projectDir, 'app', 'page.client.tsx'),
      'export default function Page() { return <div>edited on disk</div>; }',
      'utf8'
    );

    await waitForCondition(() => events.length > 0);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      projectId,
      changedFiles: ['app/page.client.tsx'],
      deletedFiles: [],
      baseRevision: 4,
      revision: 5,
    });

    const refreshed = readFolderProject(projectId, tempRoot);
    expect(refreshed?.revision).toBe(5);
  });

  it('ignores external writes inside .git/, .revyme/local/history.json, node_modules/, public/uploads/, and temp/lock files', async () => {
    const projectId = 'proj-ignored-dirs';
    writeFolderProject(
      makeRecord(projectId, { 'app/page.client.tsx': 'export default () => <main />;' }, 1),
      tempRoot
    );

    const events: ExternalChangeEvent[] = [];
    watcher = new ProjectFolderWatcher({
      customRoot: tempRoot,
      debounceMs: 60,
      onExternalChange: (ev) => events.push(ev),
    });
    watcher.watch(projectId);

    await waitMs(50);

    const projectDir = getProjectDir(projectId, tempRoot);
    fs.mkdirSync(path.join(projectDir, '.git', 'refs'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, '.git', 'refs', 'head'), 'abc123', 'utf8');
    fs.writeFileSync(path.join(projectDir, '.revyme', 'local', 'history.json'), '[]', 'utf8');
    fs.mkdirSync(path.join(projectDir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};', 'utf8');
    fs.mkdirSync(path.join(projectDir, 'public', 'uploads'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'public', 'uploads', 'photo.png'), 'png', 'utf8');
    fs.writeFileSync(path.join(projectDir, 'app', 'page.client.tsx.tmp.123.abc'), 'tmp', 'utf8');
    fs.writeFileSync(path.join(projectDir, '.lock-custom'), 'lock', 'utf8');

    await waitMs(300);
    expect(events).toHaveLength(0);
  });

  it('reports deleted files on external unlink', async () => {
    const projectId = 'proj-external-delete';
    writeFolderProject(
      makeRecord(
        projectId,
        {
          'app/page.client.tsx': 'export default () => <main />;',
          'components/Old.tsx': 'export const Old = () => <div />;',
        },
        7
      ),
      tempRoot
    );

    const events: ExternalChangeEvent[] = [];
    watcher = new ProjectFolderWatcher({
      customRoot: tempRoot,
      debounceMs: 60,
      onExternalChange: (ev) => events.push(ev),
    });
    watcher.watch(projectId);

    await waitMs(50);

    const projectDir = getProjectDir(projectId, tempRoot);
    fs.unlinkSync(path.join(projectDir, 'components', 'Old.tsx'));

    await waitForCondition(() => events.length > 0);
    expect(events[0]).toEqual({
      projectId,
      changedFiles: [],
      deletedFiles: ['components/Old.tsx'],
      baseRevision: 7,
      revision: 8,
    });
  });

  it('releases directory handles on unwatch(id) so fs.rmSync succeeds immediately on Windows', async () => {
    const projectId = 'proj-unwatch-rm';
    writeFolderProject(
      makeRecord(projectId, { 'app/page.client.tsx': 'export default () => <main />;' }, 1),
      tempRoot
    );

    watcher = new ProjectFolderWatcher({
      customRoot: tempRoot,
      debounceMs: 60,
    });
    watcher.watch(projectId);
    await waitMs(50);

    watcher.unwatch(projectId);

    const projectDir = getProjectDir(projectId, tempRoot);
    expect(() => fs.rmSync(projectDir, { recursive: true, force: true })).not.toThrow();
    expect(fs.existsSync(projectDir)).toBe(false);
  });
});
