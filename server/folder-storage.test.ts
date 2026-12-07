import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256Bytes } from './fs-atomic';
import {
  sanitizeId,
  getProjectDir,
  isFolderProject,
  sanitizeRelativeProjectPath,
  ensureProjectScaffold,
  recordWrittenEcho,
  isRecordedEcho,
  withProjectFileLock,
  readFolderProject,
  writeFolderProject,
  applyFolderFileDelta,
  deleteFolderProject,
  listFolderProjects,
  readProjectLocalReceipts,
  writeProjectLocalReceipt,
  readDuplicateOrigin,
  writeDuplicateOrigin,
  listWorkspaceFolders,
  saveWorkspaceFolder,
  renameWorkspaceFolder,
  deleteWorkspaceFolder,
  setFolderProjectFolder,
  resolveFolderUploadPath,
  saveFolderUpload,
} from './folder-storage';
import type { ProjectRecord } from './storage';

let tempRoot: string;

function makeRecord(id: string, overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  const files = overrides.data?.files ?? { 'app/page.tsx': 'export default function Page() { return <main />; }' };
  return {
    id,
    name: 'Test Site',
    fileCount: Object.keys(files).length,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    folderId: null,
    previewImage: null,
    revision: 2,
    data: {
      format: 'revyme-v1',
      files,
      settings: { websiteName: 'Test Site' },
    },
    ...overrides,
  };
}

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('server/folder-storage', () => {
  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'revyme-folder-storage-'));
  });

  afterEach(() => {
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('sanitizes ids, resolves project dirs, detects folder projects, and scaffolds gitignore/gitattributes once', () => {
    expect(sanitizeId('proj.with/bad:chars')).toBe('proj_with_bad_chars');
    const dir = getProjectDir('my-site', tempRoot);
    expect(dir).toBe(path.join(tempRoot, 'projects', 'my-site'));
    expect(isFolderProject('my-site', tempRoot)).toBe(false);

    ensureProjectScaffold(dir);
    const gitignorePath = path.join(dir, '.gitignore');
    const gitattributesPath = path.join(dir, '.gitattributes');
    expect(fs.readFileSync(gitignorePath, 'utf8')).toContain('.revyme/local/');
    expect(fs.readFileSync(gitignorePath, 'utf8')).toContain('**/*.tmp.*');
    expect(fs.readFileSync(gitignorePath, 'utf8')).toContain('**/.lock-*');
    expect(fs.readFileSync(gitattributesPath, 'utf8')).toBe('* text=auto eol=lf\n');

    // Does not overwrite customized scaffold files
    fs.writeFileSync(gitignorePath, '.revyme/local/\n# custom\n', 'utf8');
    ensureProjectScaffold(dir);
    expect(fs.readFileSync(gitignorePath, 'utf8')).toContain('# custom');
  });

  it('normalizes valid relative paths and rejects path traversal or reserved segments', () => {
    expect(sanitizeRelativeProjectPath('app\\components\\Hero.tsx')).toBe('app/components/Hero.tsx');
    expect(sanitizeRelativeProjectPath('app/[slug]/page.tsx')).toBe('app/[slug]/page.tsx');

    const invalidPaths = [
      '',
      'app\0/page.tsx',
      '/etc/passwd',
      'C:\\Windows\\System32\\cmd.exe',
      'D:secret.txt',
      '.',
      '..',
      '../outside.tsx',
      'app/../../outside.tsx',
      'app/./page.tsx',
      'app//page.tsx',
      '.git/config',
      'sub/.GIT/HEAD',
      '.revyme/project.json',
      'sub/.revyme/local/state.json',
    ];
    for (const bad of invalidPaths) {
      expect(() => sanitizeRelativeProjectPath(bad)).toThrow();
    }
  });

  it('round-trips writeFolderProject and readFolderProject without leaking scaffold or binary uploads', () => {
    const record = makeRecord('site-roundtrip', {
      data: {
        format: 'revyme-v2',
        files: {
          'app/page.tsx': 'export default () => <div>Home</div>;',
          'app/[slug]/page.tsx': 'export default () => <div>Slug</div>;',
          'components/Header.tsx': 'export const Header = () => <header />;',
        },
        settings: { websiteName: 'Roundtrip', fonts: ['Inter'] },
        mainBranchId: 'main',
        activeBranchId: 'draft',
        branches: {
          draft: {
            files: { 'app/page.tsx': 'export default () => <div>Draft</div>;' },
            baseSnapshot: { 'app/page.tsx': 'export default () => <div>Home</div>;' },
            status: 'dirty',
            parentId: 'main',
            order: 0,
            createdAt: 1_700_000_000_500,
            lastEditedAt: 1_700_000_000_900,
          },
        },
        __revymePersistenceRevision: 7,
      },
      receipts: {
        'op-1': {
          operationId: 'op-1',
          projectId: 'site-roundtrip',
          branchId: 'main',
          revision: 2,
          planHash: 'ph-1',
          changedFiles: ['app/page.tsx'],
          createdIds: [],
        },
      },
    });

    writeFolderProject(record, tempRoot);
    expect(isFolderProject('site-roundtrip', tempRoot)).toBe(true);

    // Place a binary upload inside public/uploads/ — must never appear in data.files
    const projectDir = getProjectDir('site-roundtrip', tempRoot);
    saveFolderUpload('site-roundtrip', 'hero.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]), true, tempRoot);
    expect(fs.existsSync(path.join(projectDir, 'public', 'uploads', 'hero.png'))).toBe(true);

    const loaded = readFolderProject('site-roundtrip', tempRoot);
    expect(loaded).not.toBeNull();
    expect(loaded!.id).toBe('site-roundtrip');
    expect(loaded!.name).toBe('Test Site');
    expect(loaded!.revision).toBe(2);
    expect(loaded!.updatedAt).toBe(1_700_000_001_000);
    expect(loaded!.data.format).toBe('revyme-v2');
    expect(loaded!.data.__revymePersistenceRevision).toBe(7);
    expect(loaded!.data.activeBranchId).toBe('draft');
    expect(loaded!.data.branches.draft.files['app/page.tsx']).toContain('Draft');
    expect(loaded!.data.branches.draft.baseSnapshot['app/page.tsx']).toContain('Home');
    expect(Object.keys(loaded!.data.files).sort()).toEqual([
      'app/[slug]/page.tsx',
      'app/page.tsx',
      'components/Header.tsx',
    ]);
    expect(loaded!.receipts?.['op-1']?.planHash).toBe('ph-1');
  });

  it('stores revision and updatedAt in .revyme/local/state.json and NEVER in tracked .revyme/project.json', () => {
    const rec1 = makeRecord('site-meta-sep', { revision: 2, updatedAt: 1_700_000_002_000 });
    writeFolderProject(rec1, tempRoot);

    const projectDir = getProjectDir('site-meta-sep', tempRoot);
    const projectJsonPath = path.join(projectDir, '.revyme', 'project.json');
    const stateJsonPath = path.join(projectDir, '.revyme', 'local', 'state.json');

    const trackedRaw = fs.readFileSync(projectJsonPath, 'utf8');
    const tracked = JSON.parse(trackedRaw);
    expect(tracked.revision).toBeUndefined();
    expect(tracked.updatedAt).toBeUndefined();
    expect(tracked.receipts).toBeUndefined();
    expect(tracked.duplicateOrigin).toBeUndefined();
    expect(tracked.fileCount).toBeUndefined();
    expect(tracked.id).toBe('site-meta-sep');
    expect(tracked.name).toBe('Test Site');

    const state = JSON.parse(fs.readFileSync(stateJsonPath, 'utf8'));
    expect(state.revision).toBe(2);
    expect(state.updatedAt).toBe(1_700_000_002_000);

    // Pin mtime of .revyme/project.json in the past and bump only revision/updatedAt
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(projectJsonPath, past, past);
    const prevMtime = fs.statSync(projectJsonPath).mtimeMs;

    writeFolderProject(makeRecord('site-meta-sep', { revision: 3, updatedAt: 1_700_000_099_000 }), tempRoot);
    expect(fs.statSync(projectJsonPath).mtimeMs).toBe(prevMtime);
    expect(JSON.parse(fs.readFileSync(stateJsonPath, 'utf8')).revision).toBe(3);

    // If state.json is deleted (fresh Git clone), readFolderProject defaults revision=1 & updatedAt=stat.mtimeMs
    fs.unlinkSync(stateJsonPath);
    const cloned = readFolderProject('site-meta-sep', tempRoot)!;
    expect(cloned.revision).toBe(1);
    expect(cloned.updatedAt).toBeCloseTo(prevMtime, -1);
  });

  it('transparently maps _meta/history.json and _meta/agent-chats.json to .revyme/local/', () => {
    const projectDir = getProjectDir('site-meta-files', tempRoot);
    // Simulate stale working-tree _meta files that should be migrated away
    fs.mkdirSync(path.join(projectDir, '_meta'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, '_meta', 'history.json'), '{"stale":true}', 'utf8');

    const record = makeRecord('site-meta-files', {
      data: {
        format: 'revyme-v1',
        files: {
          'app/page.tsx': 'export default () => <div />;',
          '_meta/history.json': '{"undoStack":[{"id":"h1"}]}',
          '_meta/agent-chats.json': '{"sessions":[{"id":"c1"}]}',
        },
      },
    });
    writeFolderProject(record, tempRoot);

    expect(fs.existsSync(path.join(projectDir, '_meta', 'history.json'))).toBe(false);
    expect(fs.existsSync(path.join(projectDir, '_meta', 'agent-chats.json'))).toBe(false);
    expect(fs.readFileSync(path.join(projectDir, '.revyme', 'local', 'history.json'), 'utf8')).toBe(
      '{"undoStack":[{"id":"h1"}]}'
    );
    expect(fs.readFileSync(path.join(projectDir, '.revyme', 'local', 'agent-chats.json'), 'utf8')).toBe(
      '{"sessions":[{"id":"c1"}]}'
    );

    const loaded = readFolderProject('site-meta-files', tempRoot)!;
    expect(loaded.data.files['_meta/history.json']).toBe('{"undoStack":[{"id":"h1"}]}');
    expect(loaded.data.files['_meta/agent-chats.json']).toBe('{"sessions":[{"id":"c1"}]}');
  });

  it('normalizes backslash _meta paths to .revyme/local/ in both full write and delta apply', () => {
    const projectDir = getProjectDir('site-meta-backslash', tempRoot);
    writeFolderProject(
      makeRecord('site-meta-backslash', {
        revision: 2,
        data: {
          format: 'revyme-v1',
          files: {
            'app/page.tsx': 'export default () => <div />;',
            '_meta\\history.json': '{"undoStack":[{"id":"bs1"}]}',
            '.\\_meta\\agent-chats.json': '{"sessions":[{"id":"bs-chat"}]}',
          },
        },
      }),
      tempRoot
    );

    expect(fs.existsSync(path.join(projectDir, '_meta', 'history.json'))).toBe(false);
    expect(fs.existsSync(path.join(projectDir, '_meta', 'agent-chats.json'))).toBe(false);
    expect(fs.readFileSync(path.join(projectDir, '.revyme', 'local', 'history.json'), 'utf8')).toBe(
      '{"undoStack":[{"id":"bs1"}]}'
    );
    expect(fs.readFileSync(path.join(projectDir, '.revyme', 'local', 'agent-chats.json'), 'utf8')).toBe(
      '{"sessions":[{"id":"bs-chat"}]}'
    );

    const loaded = readFolderProject('site-meta-backslash', tempRoot)!;
    expect(loaded.data.files['_meta/history.json']).toBe('{"undoStack":[{"id":"bs1"}]}');
    expect(loaded.data.files['_meta/agent-chats.json']).toBe('{"sessions":[{"id":"bs-chat"}]}');

    const deltaUpdated = applyFolderFileDelta(
      'site-meta-backslash',
      {
        upsert: { '_meta\\history.json': '{"undoStack":[{"id":"bs2"}]}' },
        remove: ['_meta\\agent-chats.json'],
      },
      { baseRevision: 2 },
      tempRoot
    );
    expect(fs.existsSync(path.join(projectDir, '_meta', 'history.json'))).toBe(false);
    expect(deltaUpdated.data.files['_meta/history.json']).toBe('{"undoStack":[{"id":"bs2"}]}');
    expect(deltaUpdated.data.files['_meta/agent-chats.json']).toBeUndefined();
  });

  it('skips rewriting unchanged files via SHA-256 diff to preserve mtimeMs and records echoes', () => {
    const record1 = makeRecord('site-diff', {
      data: {
        format: 'revyme-v1',
        files: {
          'app/page.tsx': 'const a = 1;',
          'app/about.tsx': 'const b = 2;',
          'app/old.tsx': 'const old = 3;',
        },
      },
    });
    const res1 = writeFolderProject(record1, tempRoot);
    expect(res1.writtenFiles.sort()).toEqual(['app/about.tsx', 'app/old.tsx', 'app/page.tsx']);
    expect(res1.deletedFiles).toEqual([]);

    const projectDir = getProjectDir('site-diff', tempRoot);
    const unchangedPath = path.join(projectDir, 'app', 'page.tsx');
    expect(isRecordedEcho(unchangedPath, sha256Bytes('const a = 1;'))).toBe(true);
    expect(isRecordedEcho(unchangedPath, sha256Bytes('const a = 999;'))).toBe(false);

    // Preserve mtimeMs of unchanged file and protect node_modules/.next/public/uploads
    const past = new Date(Date.now() - 120_000);
    fs.utimesSync(unchangedPath, past, past);
    const mtimeBefore = fs.statSync(unchangedPath).mtimeMs;
    fs.mkdirSync(path.join(projectDir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};', 'utf8');

    const record2 = makeRecord('site-diff', {
      revision: 3,
      data: {
        format: 'revyme-v1',
        files: {
          'app/page.tsx': 'const a = 1;',
          'app/about.tsx': 'const b = 200;',
        },
      },
    });
    const res2 = writeFolderProject(record2, tempRoot);
    expect(res2.writtenFiles).toEqual(['app/about.tsx']);
    expect(res2.deletedFiles).toEqual(['app/old.tsx']);
    expect(fs.statSync(unchangedPath).mtimeMs).toBe(mtimeBefore);
    expect(fs.existsSync(path.join(projectDir, 'app', 'old.tsx'))).toBe(false);
    expect(fs.existsSync(path.join(projectDir, 'node_modules', 'pkg', 'index.js'))).toBe(true);
  });

  it('applies incremental file deltas with CAS revision check and _meta mapping', () => {
    writeFolderProject(
      makeRecord('site-delta', {
        revision: 2,
        data: {
          format: 'revyme-v1',
          files: {
            'app/page.tsx': 'v1',
            'app/remove-me.tsx': 'bye',
          },
        },
      }),
      tempRoot
    );

    expect(() =>
      applyFolderFileDelta(
        'site-delta',
        { upsert: { 'app/page.tsx': 'v2' } },
        { baseRevision: 1 },
        tempRoot
      )
    ).toThrow(/REVISION_CONFLICT/);

    const updated = applyFolderFileDelta(
      'site-delta',
      {
        upsert: {
          'app/page.tsx': 'v2',
          'app/new.tsx': 'new',
          '_meta/history.json': '{"steps":1}',
        },
        remove: ['app/remove-me.tsx'],
      },
      { baseRevision: 2, name: 'Renamed Delta Site' },
      tempRoot
    );

    expect(updated.revision).toBe(3);
    expect(updated.name).toBe('Renamed Delta Site');
    expect(updated.data.files['app/page.tsx']).toBe('v2');
    expect(updated.data.files['app/new.tsx']).toBe('new');
    expect(updated.data.files['app/remove-me.tsx']).toBeUndefined();
    expect(updated.data.files['_meta/history.json']).toBe('{"steps":1}');
  });

  it.skipIf(!hasGit())('reads Git branch headers and enforces expectedBranch BRANCH_MISMATCH (409)', () => {
    const record = makeRecord('site-git');
    writeFolderProject(record, tempRoot);
    const projectDir = getProjectDir('site-git', tempRoot);

    execFileSync('git', ['init', '-b', 'main'], { cwd: projectDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@revyme.local'], { cwd: projectDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Revyme Test'], { cwd: projectDir, stdio: 'ignore' });
    execFileSync('git', ['add', '-A'], { cwd: projectDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: projectDir, stdio: 'ignore' });
    execFileSync('git', ['checkout', '-b', 'feature/navbar'], { cwd: projectDir, stdio: 'ignore' });

    const loaded = readFolderProject('site-git', tempRoot)!;
    expect(loaded.data.activeBranchId).toBe('feature/navbar');
    expect(loaded.data.branches?.['feature/navbar']).toBeDefined();

    try {
      writeFolderProject(makeRecord('site-git', { revision: 3 }), tempRoot, { expectedBranch: 'main' });
      expect.unreachable('Should have thrown BRANCH_MISMATCH');
    } catch (err: any) {
      expect(err.code).toBe('BRANCH_MISMATCH');
      expect(err.status).toBe(409);
    }

    expect(() =>
      applyFolderFileDelta(
        'site-git',
        { upsert: { 'app/page.tsx': 'changed' } },
        { baseRevision: 2, expectedBranch: 'main' },
        tempRoot
      )
    ).toThrow(/BRANCH_MISMATCH/);

    const ok = applyFolderFileDelta(
      'site-git',
      { upsert: { 'app/page.tsx': 'changed on navbar' } },
      { baseRevision: 2, expectedBranch: 'feature/navbar' },
      tempRoot
    );
    expect(ok.data.files['app/page.tsx']).toBe('changed on navbar');
  });

  it('serializes work with withProjectFileLock and recovers stale locks > 10s', async () => {
    const projectDir = getProjectDir('site-lock', tempRoot);
    const order: string[] = [];

    await Promise.all([
      withProjectFileLock(projectDir, async () => {
        order.push('start-1');
        await new Promise((r) => setTimeout(r, 30));
        order.push('end-1');
      }),
      withProjectFileLock(projectDir, async () => {
        order.push('start-2');
        order.push('end-2');
      }),
    ]);

    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
    const lockPath = path.join(projectDir, '.revyme', 'local', '.lock-commit');
    expect(fs.existsSync(lockPath)).toBe(false);

    // Stale lock recovery (> 10_000 ms)
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, 'stale', 'utf8');
    const oldTime = new Date(Date.now() - 20_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    const result = await withProjectFileLock(projectDir, () => 'recovered');
    expect(result).toBe('recovered');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('prevents an expired first lock holder from deleting a stale-recovered second holder lock', async () => {
    const projectDir = getProjectDir('site-lock-owner', tempRoot);
    const lockPath = path.join(projectDir, '.revyme', 'local', '.lock-commit');

    let releaseFirst!: () => void;
    const firstDone = new Promise<void>((r) => { releaseFirst = r; });
    let firstAcquired!: () => void;
    const firstAcquiredPromise = new Promise<void>((r) => { firstAcquired = r; });

    let releaseSecond!: () => void;
    const secondDone = new Promise<void>((r) => { releaseSecond = r; });
    let secondAcquired!: () => void;
    const secondAcquiredPromise = new Promise<void>((r) => { secondAcquired = r; });

    const firstTask = withProjectFileLock(projectDir, async () => {
      firstAcquired();
      await firstDone;
    });
    await firstAcquiredPromise;

    // Backdate first holder's lock so second holder treats it as stale and recovers it
    const oldTime = new Date(Date.now() - 20_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    let secondTokenSeen = '';
    const secondTask = withProjectFileLock(projectDir, async () => {
      secondTokenSeen = fs.readFileSync(lockPath, 'utf8');
      secondAcquired();
      await secondDone;
    });
    await secondAcquiredPromise;

    // Now let the expired first holder exit its finally block while second holder still holds the lock
    releaseFirst();
    await firstTask;

    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(secondTokenSeen);

    releaseSecond();
    await secondTask;
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('manages per-file workspace folders with one-time legacy folders.json auto-import', () => {
    const legacyFoldersFile = path.join(tempRoot, 'folders.json');
    fs.writeFileSync(
      legacyFoldersFile,
      JSON.stringify([
        { id: '', name: 'Empty', createdAt: 900 },
        { id: '---', name: 'Punct', createdAt: 950 },
        { id: 'folder-legacy', name: 'Legacy Folder', createdAt: 1000 },
      ], null, 2),
      'utf8'
    );

    const initial = listWorkspaceFolders(tempRoot);
    expect(initial).toEqual([{ id: 'folder-legacy', name: 'Legacy Folder', createdAt: 1000 }]);
    expect(
      fs.existsSync(path.join(tempRoot, 'projects', '.revyme-workspace', 'folders', 'folder-legacy.json'))
    ).toBe(true);

    const created = saveWorkspaceFolder('Clients', tempRoot);
    expect(created.name).toBe('Clients');
    expect(listWorkspaceFolders(tempRoot).length).toBe(2);

    const renamed = renameWorkspaceFolder(created.id, 'VIP Clients', tempRoot);
    expect(renamed?.name).toBe('VIP Clients');

    writeFolderProject(makeRecord('site-in-folder'), tempRoot);
    expect(setFolderProjectFolder('site-in-folder', created.id, tempRoot)).toBe(true);
    expect(readFolderProject('site-in-folder', tempRoot)?.folderId).toBe(created.id);
    const wsProject = JSON.parse(
      fs.readFileSync(path.join(tempRoot, 'projects', '.revyme-workspace', 'projects', 'site-in-folder.json'), 'utf8')
    );
    expect(wsProject.folderId).toBe(created.id);

    expect(deleteWorkspaceFolder(created.id, tempRoot)).toBe(true);
    expect(listWorkspaceFolders(tempRoot).map((f) => f.id)).toEqual(['folder-legacy']);
  });

  it('resolves project public/uploads/ assets and thumbnails without ?projectId= and lists/deletes projects', () => {
    writeFolderProject(makeRecord('site-media', { updatedAt: 100 }), tempRoot);
    writeFolderProject(makeRecord('site-other', { updatedAt: 200 }), tempRoot);

    const savedAsset = saveFolderUpload('site-media', 'banner.png', Buffer.from('png-bytes'), false, tempRoot);
    expect(savedAsset.url).toBe(`/api/uploads/${savedAsset.filename}`);
    const thumbFile = 'thumbnail-site-media.jpg';
    fs.writeFileSync(
      path.join(getProjectDir('site-media', tempRoot), 'public', 'uploads', thumbFile),
      Buffer.from('jpg-bytes')
    );

    expect(resolveFolderUploadPath(savedAsset.filename, tempRoot)).toBe(
      path.join(getProjectDir('site-media', tempRoot), 'public', 'uploads', savedAsset.filename)
    );
    expect(resolveFolderUploadPath(`${savedAsset.filename}?foo=/bar#baz`, tempRoot)).toBe(
      path.join(getProjectDir('site-media', tempRoot), 'public', 'uploads', savedAsset.filename)
    );
    expect(resolveFolderUploadPath(thumbFile, tempRoot)).toBe(
      path.join(getProjectDir('site-media', tempRoot), 'public', 'uploads', thumbFile)
    );
    expect(resolveFolderUploadPath('does-not-exist.png', tempRoot)).toBeNull();

    // Local receipts & duplicate origin helpers
    writeProjectLocalReceipt(
      'site-media',
      'op-2',
      { operationId: 'op-2', projectId: 'site-media', branchId: 'main', revision: 2, planHash: 'h', changedFiles: [], createdIds: [] },
      tempRoot
    );
    expect(readProjectLocalReceipts('site-media', tempRoot)['op-2']?.planHash).toBe('h');
    writeDuplicateOrigin(
      'site-other',
      {
        sourceProjectId: 'site-media',
        operationId: 'op-dup',
        planHash: 'h-dup',
        receipt: { operationId: 'op-dup', projectId: 'site-media', branchId: 'main', revision: 2, planHash: 'h-dup', changedFiles: [], createdIds: ['site-other'] },
      },
      tempRoot
    );
    expect(readDuplicateOrigin('site-other', tempRoot)?.sourceProjectId).toBe('site-media');

    const list = listFolderProjects(tempRoot);
    expect(list.map((p) => p.id).sort()).toEqual(['site-media', 'site-other']);

    expect(deleteFolderProject('site-media', tempRoot)).toBe(true);
    expect(isFolderProject('site-media', tempRoot)).toBe(false);
    expect(
      fs.existsSync(path.join(tempRoot, 'projects', '.revyme-workspace', 'projects', 'site-media.json'))
    ).toBe(false);
    expect(deleteFolderProject('site-media', tempRoot)).toBe(false);
  });

  it('stores _meta/page-camera.json in .revyme/local and keeps ?t= preview timestamps out of .revyme/project.json', () => {
    writeFolderProject(
      makeRecord('site-meta-preview', {
        previewImage: '/api/uploads/thumbnail-site-meta-preview.jpg?t=1700000123456',
        data: {
          format: 'revyme-v1',
          files: {
            'app/page.tsx': 'export default function P(){ return null; }\n',
            '_meta/page-camera.json': '{"app/page.tsx":{"x":12,"y":24,"scale":1}}',
          },
        },
      }),
      tempRoot
    );

    const projectDir = getProjectDir('site-meta-preview', tempRoot);
    expect(fs.existsSync(path.join(projectDir, '.revyme', 'local', 'page-camera.json'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, '_meta', 'page-camera.json'))).toBe(false);

    const projectMetaRaw = fs.readFileSync(path.join(projectDir, '.revyme', 'project.json'), 'utf8');
    expect(JSON.parse(projectMetaRaw).previewImage).toBe('/api/uploads/thumbnail-site-meta-preview.jpg');

    const loaded = readFolderProject('site-meta-preview', tempRoot)!;
    expect(loaded.previewImage).toBe('/api/uploads/thumbnail-site-meta-preview.jpg?t=1700000123456');
    expect(loaded.data.files['_meta/page-camera.json']).toBe('{"app/page.tsx":{"x":12,"y":24,"scale":1}}');

    const listed = listFolderProjects(tempRoot).find((p) => p.id === 'site-meta-preview');
    expect(listed?.previewImage).toBe('/api/uploads/thumbnail-site-meta-preview.jpg?t=1700000123456');
  });
});
