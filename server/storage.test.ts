import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  getDataDirs,
  listProjects,
  getProject,
  saveProject,
  saveProjectThumbnail,
  deleteProject,
  deleteProjects,
  duplicateProject,
  saveUpload,
  getUploadFilePath,
  getThumbnailFilePath,
  ensureThumbnail,
  listUploads,
  deleteUpload,
  getStorageInfo,
  listFolders,
  saveFolder,
  renameFolder,
  deleteFolder,
  setProjectFolder,
} from './storage';

const TEST_DATA_DIR = path.resolve(process.cwd(), '.test-data');

describe('Self-host storage', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
    }
  });

  it('saves and retrieves a project', () => {
    const data = {
      format: 'revyme-v1',
      files: {
        'app/page.tsx': 'export default function Page() { return <div>Hello</div>; }',
      },
    };

    const saved = saveProject('proj-1', data, 'Client Site 1', TEST_DATA_DIR);
    expect(saved.id).toBe('proj-1');
    expect(saved.name).toBe('Client Site 1');
    expect(saved.fileCount).toBe(1);

    const loaded = getProject('proj-1', TEST_DATA_DIR);
    expect(loaded).not.toBeNull();
    expect(loaded?.name).toBe('Client Site 1');
    expect(loaded?.data.files['app/page.tsx']).toContain('Hello');
  });

  it('lists projects sorted by updatedAt', async () => {
    saveProject('p1', { files: {} }, 'First Site', TEST_DATA_DIR);
    // slight delay for different timestamps
    await new Promise((r) => setTimeout(r, 10));
    saveProject('p2', { files: { 'a': '1', 'b': '2' } }, 'Second Site', TEST_DATA_DIR);

    const list = listProjects(TEST_DATA_DIR);
    expect(list.length).toBe(2);
    expect(list[0].id).toBe('p2');
    expect(list[0].fileCount).toBe(2);
    expect(list[1].id).toBe('p1');
    expect(list[1].fileCount).toBe(0);
  });

  it('duplicates a project', () => {
    saveProject('origin', { files: { 'index.tsx': 'code' } }, 'Original Site', TEST_DATA_DIR);
    const copy = duplicateProject('origin', 'Cloned Site', TEST_DATA_DIR);

    expect(copy).not.toBeNull();
    expect(copy?.name).toBe('Cloned Site');
    expect(copy?.id).not.toBe('origin');
    expect(copy?.data.files['index.tsx']).toBe('code');

    const all = listProjects(TEST_DATA_DIR);
    expect(all.length).toBe(2);
  });

  it('preserves folder atomic staging no-overwrite semantics and leaves no .tmp artifacts when duplicating with options', () => {
    const saved = saveProject('origin-opts', { files: { 'index.tsx': 'code' } }, 'Original', TEST_DATA_DIR);
    const origin = {
      sourceProjectId: 'origin-opts',
      operationId: 'op-1',
      planHash: 'hash-1',
      receipt: {
        operationId: 'op-1',
        kind: 'duplicate_project' as const,
        projectId: 'dup-opts',
        planHash: 'hash-1',
        status: 'committed' as const,
        createdAt: new Date().toISOString(),
      },
    };

    const copy = duplicateProject('origin-opts', 'Copy', TEST_DATA_DIR, {
      targetId: 'dup-opts',
      baseRevision: saved.revision ?? 2,
      origin,
    });
    expect(copy?.id).toBe('dup-opts');
    expect(fs.readdirSync(path.join(TEST_DATA_DIR, 'projects')).filter((f) => f.includes('.tmp'))).toEqual([]);

    expect(() =>
      duplicateProject('origin-opts', 'Copy Again', TEST_DATA_DIR, {
        targetId: 'dup-opts',
        baseRevision: saved.revision ?? 2,
        origin,
      })
    ).toThrow(/PROJECT_ALREADY_EXISTS/);
    expect(fs.readdirSync(path.join(TEST_DATA_DIR, 'projects')).filter((f) => f.includes('.tmp'))).toEqual([]);

    // Verify atomic folder staging EEXIST race guard does not overwrite a concurrently created target
    const origRenameSync = fs.renameSync;
    const targetDir = path.join(TEST_DATA_DIR, 'projects', 'dup-race');
    vi.spyOn(fs, 'renameSync').mockImplementation((srcPath, dstPath) => {
      if (String(dstPath) === targetDir) {
        fs.mkdirSync(path.join(targetDir, '.revyme'), { recursive: true });
        fs.writeFileSync(
          path.join(targetDir, '.revyme', 'project.json'),
          JSON.stringify({ id: 'dup-race', name: 'Preexisting', format: 'revyme-v1', settings: {} }),
          'utf8'
        );
      }
      return origRenameSync(srcPath, dstPath);
    });

    expect(() =>
      duplicateProject('origin-opts', 'Race Copy', TEST_DATA_DIR, {
        targetId: 'dup-race',
        baseRevision: saved.revision ?? 2,
        origin: { ...origin, operationId: 'op-2' },
      })
    ).toThrow(/EEXIST/);
    expect(getProject('dup-race', TEST_DATA_DIR)?.name).toBe('Preexisting');
    expect(fs.readdirSync(path.join(TEST_DATA_DIR, 'projects')).filter((f) => f.includes('.tmp'))).toEqual([]);
  });

  it('preserves legacy .json linkSync no-overwrite semantics and fallback CRUD for pre-existing legacy projects', () => {
    const saved = saveProject(
      'origin-legacy',
      { files: { 'index.tsx': 'legacy-code' } },
      'Original Legacy',
      TEST_DATA_DIR,
      null,
      null,
      undefined,
      { storageMode: 'legacy' }
    );
    expect(fs.existsSync(path.join(TEST_DATA_DIR, 'projects', 'origin-legacy.json'))).toBe(true);
    expect(fs.existsSync(path.join(TEST_DATA_DIR, 'projects', 'origin-legacy', '.revyme', 'project.json'))).toBe(false);

    // Updating an existing legacy project continues writing legacy .json
    const updated = saveProject(
      'origin-legacy',
      { files: { 'index.tsx': 'legacy-code-v2' } },
      'Original Legacy',
      TEST_DATA_DIR,
      null,
      null,
      saved.revision
    );
    expect(updated.revision).toBe(3);
    expect(getProject('origin-legacy', TEST_DATA_DIR)?.data.files['index.tsx']).toBe('legacy-code-v2');

    const origin = {
      sourceProjectId: 'origin-legacy',
      operationId: 'op-leg-1',
      planHash: 'hash-leg-1',
      receipt: {
        operationId: 'op-leg-1',
        kind: 'duplicate_project' as const,
        projectId: 'dup-legacy',
        planHash: 'hash-leg-1',
        status: 'committed' as const,
        createdAt: new Date().toISOString(),
      },
    };

    const copy = duplicateProject('origin-legacy', 'Copy Legacy', TEST_DATA_DIR, {
      targetId: 'dup-legacy',
      baseRevision: updated.revision ?? 3,
      origin,
    });
    expect(copy?.id).toBe('dup-legacy');
    expect(fs.existsSync(path.join(TEST_DATA_DIR, 'projects', 'dup-legacy.json'))).toBe(true);

    const origLinkSync = fs.linkSync;
    const targetFile = path.join(TEST_DATA_DIR, 'projects', 'dup-race-legacy.json');
    vi.spyOn(fs, 'linkSync').mockImplementation((existingPath, newPath) => {
      if (String(newPath) === targetFile) {
        fs.writeFileSync(targetFile, JSON.stringify({ id: 'dup-race-legacy', name: 'Preexisting Legacy' }), 'utf8');
      }
      return origLinkSync(existingPath, newPath);
    });

    expect(() =>
      duplicateProject('origin-legacy', 'Race Legacy', TEST_DATA_DIR, {
        targetId: 'dup-race-legacy',
        baseRevision: updated.revision ?? 3,
        origin: { ...origin, operationId: 'op-leg-2' },
      })
    ).toThrow(/EEXIST/);
    expect(getProject('dup-race-legacy', TEST_DATA_DIR)?.name).toBe('Preexisting Legacy');
    expect(fs.readdirSync(path.join(TEST_DATA_DIR, 'projects')).filter((f) => f.includes('.tmp.'))).toEqual([]);
  });

  it('gives a duplicate its own uploaded assets across branches and settings', () => {
    const upload = saveUpload('clip.mp4', Buffer.from('video data'), TEST_DATA_DIR, 'origin');
    const sourceCode = `<video src="${upload.url}" />`;
    saveProject('origin', {
      files: { 'app/page.tsx': sourceCode, 'content.json': JSON.stringify({ key: upload.filename, url: upload.url }, null, 2) },
      settings: { poster: upload.url },
      branches: { draft: { files: { 'app/page.tsx': sourceCode }, baseSnapshot: { 'app/page.tsx': sourceCode } } },
    }, 'Original', TEST_DATA_DIR);
    const copy = duplicateProject('origin', 'Copy', TEST_DATA_DIR)!;
    const copiedUpload = listUploads(undefined, TEST_DATA_DIR, copy.id)[0];
    expect(copiedUpload).toBeDefined();
    expect(copiedUpload.key).not.toBe(upload.filename);
    expect(copy.data.files['app/page.tsx']).toContain(copiedUpload.url);
    expect(JSON.parse(copy.data.files['content.json'])).toEqual({ key: copiedUpload.key, url: copiedUpload.url });
    expect(copy.data.settings.poster).toBe(copiedUpload.url);
    expect(copy.data.branches.draft.files['app/page.tsx']).toContain(copiedUpload.url);
    expect(copy.data.branches.draft.baseSnapshot['app/page.tsx']).toContain(copiedUpload.url);
    expect(deleteProject('origin', TEST_DATA_DIR)).toBe(true);
    expect(fs.readFileSync(getUploadFilePath(copiedUpload.key, TEST_DATA_DIR)!)).toEqual(Buffer.from('video data'));
    expect(getUploadFilePath(upload.filename, TEST_DATA_DIR)).toBeNull();
  });

  it('does not create a duplicate when a referenced uploaded asset is missing', () => {
    const upload = saveUpload('clip.mp4', Buffer.from('video'), TEST_DATA_DIR, 'origin');
    saveProject('origin', { files: { 'app/page.tsx': `<video src="${upload.url}" /><img src="/api/uploads/missing.png" />` } }, 'Original', TEST_DATA_DIR);
    expect(() => duplicateProject('origin', 'Copy', TEST_DATA_DIR)).toThrow(/missing uploaded asset/);
    expect(listProjects(TEST_DATA_DIR).map(project => project.id)).toEqual(['origin']);
    expect(fs.readdirSync(path.join(TEST_DATA_DIR, 'uploads'))).toEqual([upload.filename]);
  });

  it('copies the dashboard thumbnail into folder public/uploads without exposing it as a media upload', () => {
    saveProject('origin', { files: {} }, 'Original', TEST_DATA_DIR);
    const source = saveProjectThumbnail('origin', 'data:image/png;base64,aW1hZ2U=', TEST_DATA_DIR)!;
    expect(fs.existsSync(path.join(TEST_DATA_DIR, 'projects', 'origin', 'public', 'uploads', 'thumbnail-origin.png'))).toBe(true);
    const copy = duplicateProject('origin', 'Copy', TEST_DATA_DIR)!;
    expect(copy.previewImage).not.toBe(source.previewImage);
    expect(copy.previewImage).toContain(`thumbnail-${copy.id}.png`);
    expect(listUploads(undefined, TEST_DATA_DIR, copy.id)).toEqual([]);
    expect(deleteProject('origin', TEST_DATA_DIR)).toBe(true);
    const copyThumbPath = path.join(TEST_DATA_DIR, 'projects', copy.id, 'public', 'uploads', `thumbnail-${copy.id}.png`);
    expect(fs.existsSync(copyThumbPath)).toBe(true);
    expect(getUploadFilePath(`thumbnail-${copy.id}.png`, TEST_DATA_DIR)).toBe(copyThumbPath);
  });

  it('stores folder-backed project uploads inside public/uploads/ and resolves them without projectId', () => {
    saveProject('folder-media', { files: { 'app/page.tsx': '<main />' } }, 'Media Site', TEST_DATA_DIR);
    const up = saveUpload('hero-photo.png', Buffer.from('folder-png-bytes'), TEST_DATA_DIR, 'folder-media');

    const expectedPath = path.join(TEST_DATA_DIR, 'projects', 'folder-media', 'public', 'uploads', up.filename);
    expect(fs.existsSync(expectedPath)).toBe(true);
    expect(fs.existsSync(path.join(TEST_DATA_DIR, 'uploads', up.filename))).toBe(false);
    expect(getUploadFilePath(up.filename, TEST_DATA_DIR)).toBe(expectedPath);
    expect(listUploads(undefined, TEST_DATA_DIR, 'folder-media').map((u) => u.key)).toEqual([up.filename]);
    expect(getProject('folder-media', TEST_DATA_DIR)?.data.files[up.filename]).toBeUndefined();
    expect(deleteUpload(up.filename, TEST_DATA_DIR)).toBe(true);
    expect(getUploadFilePath(up.filename, TEST_DATA_DIR)).toBeNull();
  });

  it('preserves originalName metadata when duplicating a folder-backed project upload', () => {
    saveProject('folder-src', { files: {} }, 'Folder Src', TEST_DATA_DIR);
    const up = saveUpload('My Custom Banner.png', Buffer.from('banner-bytes'), TEST_DATA_DIR, 'folder-src');
    saveProject(
      'folder-src',
      { files: { 'app/page.tsx': `<img src="${up.url}" />` } },
      'Folder Src',
      TEST_DATA_DIR,
      null,
      null,
      2
    );

    const copy = duplicateProject('folder-src', 'Folder Copy', TEST_DATA_DIR)!;
    const copiedUploads = listUploads(undefined, TEST_DATA_DIR, copy.id);
    expect(copiedUploads.length).toBe(1);
    expect(copiedUploads[0].name).toBe('My Custom Banner.png');
    expect(copiedUploads[0].type).toBe('image');
  });

  it('deletes a project', () => {
    saveProject('to-delete', { files: {} }, 'Temp Site', TEST_DATA_DIR);
    expect(listProjects(TEST_DATA_DIR).length).toBe(1);

    const deleted = deleteProject('to-delete', TEST_DATA_DIR);
    expect(deleted).toBe(true);
    expect(listProjects(TEST_DATA_DIR).length).toBe(0);
    expect(getProject('to-delete', TEST_DATA_DIR)).toBeNull();
  });

  it('removes both builds and .ephemeral-builds project directories on deleteProject and deleteProjects', () => {
    saveProject('del-build-1', { files: {} }, 'Build Site 1', TEST_DATA_DIR);
    saveProject('del-build-2', { files: {} }, 'Build Site 2', TEST_DATA_DIR);
    saveProject('keep-build', { files: {} }, 'Keep Site', TEST_DATA_DIR);

    const dirsToCreate = [
      path.join(TEST_DATA_DIR, 'builds', 'del-build-1', '.next'),
      path.join(TEST_DATA_DIR, '.ephemeral-builds', 'del-build-1', '.next'),
      path.join(TEST_DATA_DIR, 'builds', 'del-build-2', '.next'),
      path.join(TEST_DATA_DIR, '.ephemeral-builds', 'del-build-2', '.next'),
      path.join(TEST_DATA_DIR, 'builds', 'keep-build', '.next'),
      path.join(TEST_DATA_DIR, '.ephemeral-builds', 'keep-build', '.next'),
    ];
    for (const dir of dirsToCreate) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'BUILD_ID'), 'test');
    }

    expect(deleteProject('del-build-1', TEST_DATA_DIR)).toBe(true);
    expect(fs.existsSync(path.join(TEST_DATA_DIR, 'builds', 'del-build-1'))).toBe(false);
    expect(fs.existsSync(path.join(TEST_DATA_DIR, '.ephemeral-builds', 'del-build-1'))).toBe(false);

    const batch = deleteProjects(['del-build-2'], TEST_DATA_DIR);
    expect(batch.deleted).toEqual(['del-build-2']);
    expect(fs.existsSync(path.join(TEST_DATA_DIR, 'builds', 'del-build-2'))).toBe(false);
    expect(fs.existsSync(path.join(TEST_DATA_DIR, '.ephemeral-builds', 'del-build-2'))).toBe(false);

    expect(fs.existsSync(path.join(TEST_DATA_DIR, 'builds', 'keep-build'))).toBe(true);
    expect(fs.existsSync(path.join(TEST_DATA_DIR, '.ephemeral-builds', 'keep-build'))).toBe(true);
  });

  it('deletes multiple projects and their files at once', () => {
    saveProject('proj-1', { files: { 'app/page.tsx': '// p1' } }, 'Site 1', TEST_DATA_DIR);
    saveProject('proj-2', { files: { 'app/page.tsx': '// p2' } }, 'Site 2', TEST_DATA_DIR);
    saveProject('proj-3', { files: { 'app/page.tsx': '// p3' } }, 'Site 3', TEST_DATA_DIR);
    expect(listProjects(TEST_DATA_DIR).length).toBe(3);

    // Save an upload associated with proj-1
    const upload1 = saveUpload('p1-photo.png', Buffer.from('photo 1'), TEST_DATA_DIR, 'proj-1');
    const p1FilePath = getUploadFilePath(upload1.filename, TEST_DATA_DIR);
    expect(fs.existsSync(p1FilePath!)).toBe(true);

    // Save thumbnail for proj-2
    saveProjectThumbnail(
      'proj-2',
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      TEST_DATA_DIR
    );

    const result = deleteProjects(['proj-1', 'proj-2'], TEST_DATA_DIR);
    expect(result.deleted).toEqual(['proj-1', 'proj-2']);
    expect(result.failed).toEqual([]);

    // Remaining projects
    const remaining = listProjects(TEST_DATA_DIR);
    expect(remaining.length).toBe(1);
    expect(remaining[0].id).toBe('proj-3');

    // Associated upload file for proj-1 should be cleaned up
    expect(fs.existsSync(p1FilePath!)).toBe(false);
  });

  it('handles uploads safely', () => {
    const buf = Buffer.from('fake image content');
    const upload = saveUpload('avatar photo.png', buf, TEST_DATA_DIR);

    expect(upload.url).toMatch(/^\/api\/uploads\/\d+-[a-f0-9]+-avatar_photo\.png$/);
    const filePath = getUploadFilePath(upload.filename, TEST_DATA_DIR);
    expect(filePath).not.toBeNull();
    expect(fs.readFileSync(filePath!)).toEqual(buf);
  });

  it('manages folders and project folder assignment', () => {
    // 1. Create and list folders
    const f1 = saveFolder('Marketing', TEST_DATA_DIR);
    const f2 = saveFolder('Client Sites', TEST_DATA_DIR);
    const list = listFolders(TEST_DATA_DIR);
    expect(list.length).toBe(2);
    expect(list.map(f => f.name)).toContain('Marketing');
    expect(list.map(f => f.name)).toContain('Client Sites');

    // 2. Rename folder
    const renamed = renameFolder(f1.id, 'Marketing 2026', TEST_DATA_DIR);
    expect(renamed?.name).toBe('Marketing 2026');

    // 3. Create project and assign to folder
    const p = saveProject('proj-folder-test', { files: {} }, 'Brand Site', TEST_DATA_DIR);
    expect(p.folderId).toBeNull();

    const assigned = setProjectFolder('proj-folder-test', f1.id, TEST_DATA_DIR);
    expect(assigned).toBe(true);

    const loadedP = getProject('proj-folder-test', TEST_DATA_DIR);
    expect(loadedP?.folderId).toBe(f1.id);

    const summaries = listProjects(TEST_DATA_DIR);
    expect(summaries.find(s => s.id === 'proj-folder-test')?.folderId).toBe(f1.id);

    // 4. Delete folder unassigns the project, project still exists
    const deletedFolder = deleteFolder(f1.id, TEST_DATA_DIR);
    expect(deletedFolder).toBe(true);
    expect(listFolders(TEST_DATA_DIR).length).toBe(1);

    const unassignedProject = getProject('proj-folder-test', TEST_DATA_DIR);
    expect(unassignedProject).not.toBeNull();
    expect(unassignedProject?.folderId).toBeNull();
  });

  it('saves and updates project thumbnail', () => {
    saveProject('thumb-test', { files: {} }, 'Thumbnail Site', TEST_DATA_DIR);
    const dataUrl = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg-data').toString('base64');
    const updated = saveProjectThumbnail('thumb-test', dataUrl, TEST_DATA_DIR);

    expect(updated).not.toBeNull();
    expect(updated?.previewImage).toMatch(/^\/api\/uploads\/thumbnail-thumb-test\.jpg\?t=\d+$/);

    const loaded = getProject('thumb-test', TEST_DATA_DIR);
    expect(loaded?.previewImage).toMatch(/^\/api\/uploads\/thumbnail-thumb-test\.jpg\?t=\d+$/);

    const summaries = listProjects(TEST_DATA_DIR);
    expect(summaries.find(s => s.id === 'thumb-test')?.previewImage).toMatch(/^\/api\/uploads\/thumbnail-thumb-test\.jpg\?t=\d+$/);

    // Project thumbnail must not appear in project media manager
    const mediaUploads = listUploads(undefined, TEST_DATA_DIR);
    expect(mediaUploads.some(u => u.key.startsWith('thumbnail-'))).toBe(false);
  });

  it('isolates uploads by projectId and calculates project-scoped storage', () => {
    const bufA = Buffer.from('photo A content for project A');
    const bufB = Buffer.from('photo B content for project B');

    const upA = saveUpload('photoA.png', bufA, TEST_DATA_DIR, 'project-a');
    const upB = saveUpload('photoB.png', bufB, TEST_DATA_DIR, 'project-b');

    // Listing for project-a should only contain photoA
    const listA = listUploads(undefined, TEST_DATA_DIR, 'project-a');
    expect(listA.length).toBe(1);
    expect(listA[0].key).toBe(upA.key);
    expect(listA[0].projectId).toBe('project-a');

    // Listing for project-b should only contain photoB
    const listB = listUploads(undefined, TEST_DATA_DIR, 'project-b');
    expect(listB.length).toBe(1);
    expect(listB[0].key).toBe(upB.key);
    expect(listB[0].projectId).toBe('project-b');

    // Unscoped listing returns both
    const listAll = listUploads(undefined, TEST_DATA_DIR);
    expect(listAll.length).toBe(2);

    // Storage info scoped to project-a reflects only project-a uploads
    const storageA = getStorageInfo(TEST_DATA_DIR, 'project-a');
    expect(storageA.used).toBe(bufA.length);

    // Deleting upA removes it from project-a
    expect(deleteUpload(upA.key, TEST_DATA_DIR)).toBe(true);
    expect(listUploads(undefined, TEST_DATA_DIR, 'project-a').length).toBe(0);
    expect(listUploads(undefined, TEST_DATA_DIR, 'project-b').length).toBe(1);
  });

  it('generates, caches on disk, and deletes image thumbnails', async () => {
    const sharp = (await import('sharp')).default;
    const imgBuf = await sharp({
      create: { width: 1000, height: 800, channels: 3, background: { r: 10, g: 200, b: 100 } }
    }).png().toBuffer();

    const upload = saveUpload('big-banner.png', imgBuf, TEST_DATA_DIR, 'proj-thumbs');
    expect(upload.thumbnailUrl).toBe(`/api/uploads/thumb/${upload.filename}`);

    const list = listUploads('image', TEST_DATA_DIR, 'proj-thumbs');
    expect(list[0].thumbnailUrl).toBe(`/api/uploads/thumb/${upload.filename}`);

    // Generate/ensure thumbnail on disk
    const thumbPath = await ensureThumbnail(upload.filename, TEST_DATA_DIR);
    expect(thumbPath).not.toBeNull();
    expect(fs.existsSync(thumbPath!)).toBe(true);
    expect(thumbPath!.endsWith('.webp')).toBe(true);

    // Verify thumbnail is cached on disk
    const cachedPath = getThumbnailFilePath(upload.filename, TEST_DATA_DIR);
    expect(cachedPath).toBe(thumbPath);

    // Verify thumbnail dimensions fit inside 240x240
    const meta = await sharp(thumbPath!).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.width).toBeLessThanOrEqual(240);
    expect(meta.height).toBeLessThanOrEqual(240);

    // Deleting upload must remove both original file and thumbnail from disk
    const deleted = deleteUpload(upload.filename, TEST_DATA_DIR);
    expect(deleted).toBe(true);
    expect(fs.existsSync(thumbPath!)).toBe(false);
    expect(getUploadFilePath(upload.filename, TEST_DATA_DIR)).toBeNull();
    expect(getThumbnailFilePath(upload.filename, TEST_DATA_DIR)).toBeNull();
  });

  it('throws REFUSING_UNISOLATED_TEST_DATA_DIR when getDataDirs() is called unisolated under Vitest', () => {
    const prevDataDir = process.env.REVYME_DATA_DIR;
    const prevAllow = process.env.REVYME_ALLOW_REAL_DATA_IN_TEST;
    delete process.env.REVYME_DATA_DIR;
    delete process.env.REVYME_ALLOW_REAL_DATA_IN_TEST;
    try {
      expect(() => getDataDirs()).toThrow(/REFUSING_UNISOLATED_TEST_DATA_DIR/);
    } finally {
      if (prevDataDir === undefined) delete process.env.REVYME_DATA_DIR;
      else process.env.REVYME_DATA_DIR = prevDataDir;
      if (prevAllow === undefined) delete process.env.REVYME_ALLOW_REAL_DATA_IN_TEST;
      else process.env.REVYME_ALLOW_REAL_DATA_IN_TEST = prevAllow;
    }
  });
});
