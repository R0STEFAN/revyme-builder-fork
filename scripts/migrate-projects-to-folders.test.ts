import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readFolderProject, listWorkspaceFolders } from '../server/folder-storage';
import { sha256Bytes } from '../server/fs-atomic';
import { resolveRealGitPath } from '../server/git/worktree-manager';
import { getProject } from '../server/storage';
import { isTestStubProject, migrateDataDirectory } from './migrate-projects-to-folders';

const tempRoots: string[] = [];

function createTempDataRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'revyme-migrate-test-'));
  tempRoots.push(root);
  fs.mkdirSync(path.join(root, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(root, 'versions'), { recursive: true });
  fs.mkdirSync(path.join(root, 'uploads'), { recursive: true });
  fs.mkdirSync(path.join(root, 'thumbnails'), { recursive: true });
  return root;
}

function writeProjectJson(root: string, filename: string, record: Record<string, unknown>): void {
  fs.writeFileSync(path.join(root, 'projects', filename), JSON.stringify(record, null, 2), 'utf8');
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('migrate-projects-to-folders', () => {
  it('classifies test stubs accurately without false positives on real projects', () => {
    expect(isTestStubProject({ id: 'test-ver-123', name: 'Any' })).toBe(true);
    expect(isTestStubProject({ id: 'test-fifo-999', name: 'FIFO' })).toBe(true);
    expect(isTestStubProject({ id: 'proj-111', name: 'Imported Bundle Test' })).toBe(true);
    expect(isTestStubProject({ id: 'proj-222', name: 'Font Bundle Project' })).toBe(true);
    expect(isTestStubProject({ id: 'test-thumb-proj', name: 'Thumb' })).toBe(true);
    expect(isTestStubProject({ id: 'test-website-thumb', name: 'Website Thumb' })).toBe(true);
    expect(isTestStubProject({ id: 'test-bundle-export', name: 'Export' })).toBe(true);
    expect(isTestStubProject({ id: 'test-font-bundle-proj', name: 'Font' })).toBe(true);

    expect(isTestStubProject({ id: 'local', name: 'Untitled Website' })).toBe(false);
    expect(isTestStubProject({ id: 'proj-1792479934977-oegfza', name: 'Test MCP' })).toBe(false);
    expect(isTestStubProject({ id: 'proj-1795081483614-4t6x4a', name: 'Test projects' })).toBe(false);
    expect(isTestStubProject({ id: 'proj-1795160879401-2c8apt', name: 'Test new' })).toBe(false);
    expect(isTestStubProject({ id: 'proj-1794305415944-e92wl0', name: 'grid test' })).toBe(false);
    expect(isTestStubProject({ id: 'proj-1795767925623-xkqx0q', name: 'Portfolio v2' })).toBe(false);
    expect(isTestStubProject({ id: 'recovery-proj-1791527992124-tykiq0-18', name: 'Website' })).toBe(false);
  });

  it('dry-run reports actions without mutating disk', () => {
    const root = createTempDataRoot();
    writeProjectJson(root, 'test-fifo-1.json', {
      id: 'test-fifo-1',
      name: 'FIFO Test',
      data: { format: 'revyme-v1', files: { 'src/app/page.tsx': 'export default function P(){}' } },
    });
    writeProjectJson(root, 'proj-123.json', {
      id: 'proj-123',
      name: 'Test MCP',
      data: { format: 'revyme-v1', files: { 'src/app/page.tsx': 'export default function Real(){}' } },
    });
    fs.mkdirSync(path.join(root, 'versions', 'test-fifo-orphan'), { recursive: true });

    const beforeProjects = fs.readdirSync(path.join(root, 'projects'));
    const report = migrateDataDirectory({ dataRoot: root, dryRun: true });

    expect(report.dryRun).toBe(true);
    expect(report.stubsDeleted).toEqual(['test-fifo-1']);
    expect(report.migratedProjects).toEqual(['proj-123']);
    expect(report.orphanedVersionsDeleted).toEqual(['test-fifo-orphan']);
    expect(fs.readdirSync(path.join(root, 'projects'))).toEqual(beforeProjects);
    expect(fs.readdirSync(root).some((e) => e.startsWith('_backup-pre-folder-migration-'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'versions', 'test-fifo-orphan'))).toBe(true);
  });

  it('cleans stubs, creates backup, migrates projects, branches, uploads, folders, and verifies SHA-256 parity', () => {
    const root = createTempDataRoot();
    const gitBin = resolveRealGitPath();

    // Folders
    fs.writeFileSync(
      path.join(root, 'folders.json'),
      JSON.stringify([{ id: 'folder-client', name: 'client', createdAt: 1700000000000 }], null, 2),
      'utf8'
    );

    // Uploads & metadata
    const heroBytes = Buffer.from('fake-png-hero-bytes-12345');
    const stubBytes = Buffer.from('stub-upload-bytes');
    const thumbBytes = Buffer.from('fake-thumb-jpg');
    fs.writeFileSync(path.join(root, 'uploads', '111-hero.png'), heroBytes);
    fs.writeFileSync(path.join(root, 'uploads', '222-stub.png'), stubBytes);
    fs.writeFileSync(path.join(root, 'uploads', 'thumbnail-proj-portfolio.jpg'), thumbBytes);
    fs.writeFileSync(path.join(root, 'uploads', 'thumbnail-test-thumb-proj.jpg'), stubBytes);
    fs.writeFileSync(
      path.join(root, 'uploads-meta.json'),
      JSON.stringify(
        {
          '111-hero.png': {
            key: '111-hero.png',
            filename: '111-hero.png',
            projectId: 'proj-portfolio',
            originalName: 'hero.png',
            size: heroBytes.length,
            type: 'image',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          '222-stub.png': {
            key: '222-stub.png',
            filename: '222-stub.png',
            projectId: 'test-thumb-proj',
            originalName: 'stub.png',
            size: stubBytes.length,
            type: 'image',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        },
        null,
        2
      ),
      'utf8'
    );

    // Stub projects
    writeProjectJson(root, 'test-thumb-proj.json', {
      id: 'test-thumb-proj',
      name: 'test-thumb-proj',
      data: { format: 'revyme-v1', files: { 'src/app/page.tsx': 'stub' } },
    });
    writeProjectJson(root, 'proj-imported-99.json', {
      id: 'proj-imported-99',
      name: 'Imported Bundle Test',
      data: { format: 'revyme-v1', files: { 'src/app/page.tsx': 'bundle stub' } },
    });
    fs.mkdirSync(path.join(root, 'versions', 'test-ver-dead'), { recursive: true });
    fs.writeFileSync(path.join(root, 'versions', 'test-ver-dead', 'v1.json'), '{}');

    // Real project with revyme-v2 branches + _meta/* + upload reference + folderId
    const mainPage = 'export default function MainPage() { return <img src="/api/uploads/111-hero.png" />; }\n';
    const navbarPage = 'export default function NavbarPage() { return <nav>Updated</nav>; }\n';
    const historyJson = JSON.stringify([{ id: 'h1', label: 'init' }]);
    const cameraJson = JSON.stringify({ desktop: { x: 0, y: 0, zoom: 1 } });

    writeProjectJson(root, 'proj-portfolio.json', {
      id: 'proj-portfolio',
      name: 'Portfolio v2',
      folderId: 'folder-client',
      previewImage: '/api/uploads/thumbnail-proj-portfolio.jpg?t=123',
      createdAt: 1700000001000,
      updatedAt: 1700000009000,
      revision: 4,
      data: {
        format: 'revyme-v2',
        mainBranchId: 'main',
        activeBranchId: 'navbar',
        settings: { seoTitle: 'Portfolio' },
        files: {
          'src/app/page.tsx': mainPage,
          '_meta/history.json': historyJson,
          '_meta/page-camera.json': cameraJson,
        },
        branches: {
          navbar: {
            files: {
              'src/app/page.tsx': navbarPage,
            },
            status: 'clean',
            createdAt: 1700000005000,
            parentId: 'main',
            order: 1,
          },
        },
      },
    });

    // Recovery project
    writeProjectJson(root, 'recovery-proj-1-18.json', {
      id: 'recovery-proj-1-18',
      name: 'Website',
      data: {
        format: 'revyme-v1',
        files: { 'src/app/page.tsx': 'export default function Rec(){ return null; }\n' },
      },
    });

    const report = migrateDataDirectory({ dataRoot: root, dryRun: false });

    expect(report.dryRun).toBe(false);
    expect(report.stubsDeleted.sort()).toEqual(['proj-imported-99', 'test-thumb-proj']);
    expect(report.migratedProjects.sort()).toEqual(['proj-portfolio', 'recovery-proj-1-18']);
    expect(report.orphanedVersionsDeleted).toEqual(['test-ver-dead']);
    expect(report.stubUploadsDeleted.sort()).toEqual(['222-stub.png', 'thumbnail-test-thumb-proj.jpg']);
    expect(report.parityVerifiedCount).toBe(2);
    expect(report.backupDir).toBeTruthy();

    // Backup contains pre-migration JSON snapshots
    expect(fs.existsSync(path.join(report.backupDir!, 'projects', 'proj-portfolio.json'))).toBe(true);
    expect(fs.existsSync(path.join(report.backupDir!, 'folders.json'))).toBe(true);

    // No JSON files remain in projects/
    const remainingJson = fs
      .readdirSync(path.join(root, 'projects'))
      .filter((entry) => entry.endsWith('.json'));
    expect(remainingJson).toEqual([]);

    // Git branches created & checked out on activeBranchId ('navbar')
    const portfolioDir = path.join(root, 'projects', 'proj-portfolio');
    expect(fs.existsSync(path.join(portfolioDir, '.git'))).toBe(true);
    const branchesRaw = execFileSync(gitBin, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], {
      cwd: portfolioDir,
      encoding: 'utf8',
    });
    const branches = branchesRaw.trim().split(/\r?\n/).sort();
    expect(branches).toEqual(['main', 'navbar']);

    const headBranch = execFileSync(gitBin, ['symbolic-ref', '--short', 'HEAD'], {
      cwd: portfolioDir,
      encoding: 'utf8',
    }).trim();
    expect(headBranch).toBe('navbar');

    // Read via readFolderProject and getProject
    const readActive = readFolderProject('proj-portfolio', root);
    expect(readActive).not.toBeNull();
    expect(readActive!.data.activeBranchId).toBe('navbar');
    expect(readActive!.data.files['src/app/page.tsx']).toBe(navbarPage);
    expect(readActive!.data.files['_meta/history.json']).toBe(historyJson);
    expect(readActive!.data.files['_meta/page-camera.json']).toBe(cameraJson);
    expect(readActive!.folderId).toBe('folder-client');

    // Main branch content in git matches original mainPage
    const gitMainContent = execFileSync(gitBin, ['show', 'main:src/app/page.tsx'], {
      cwd: portfolioDir,
      encoding: 'utf8',
    });
    expect(sha256Bytes(gitMainContent, 'utf8')).toBe(sha256Bytes(mainPage, 'utf8'));

    // Uploads migrated into project/public/uploads with SHA-256 parity
    const migratedHero = path.join(portfolioDir, 'public', 'uploads', '111-hero.png');
    const migratedThumb = path.join(portfolioDir, 'public', 'uploads', 'thumbnail-proj-portfolio.jpg');
    expect(fs.existsSync(migratedHero)).toBe(true);
    expect(fs.existsSync(migratedThumb)).toBe(true);
    expect(sha256Bytes(fs.readFileSync(migratedHero))).toBe(sha256Bytes(heroBytes));
    expect(sha256Bytes(fs.readFileSync(migratedThumb))).toBe(sha256Bytes(thumbBytes));

    // Stub upload deleted from global uploads
    expect(fs.existsSync(path.join(root, 'uploads', '222-stub.png'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'uploads', 'thumbnail-test-thumb-proj.jpg'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'versions', 'test-ver-dead'))).toBe(false);

    // Workspace registry populated
    expect(listWorkspaceFolders(root).map((f) => f.name)).toEqual(['client']);
    expect(
      fs.existsSync(path.join(root, 'projects', '.revyme-workspace', 'projects', 'proj-portfolio.json'))
    ).toBe(true);

    // Storage getProject works transparently on migrated folder project
    const viaStorage = getProject('recovery-proj-1-18', root);
    expect(viaStorage?.data.files['src/app/page.tsx']).toBe('export default function Rec(){ return null; }\n');

    // Idempotent re-run does not error or duplicate
    const secondRun = migrateDataDirectory({ dataRoot: root, dryRun: false });
    expect(secondRun.migratedProjects).toEqual([]);
    expect(secondRun.stubsDeleted).toEqual([]);
  });
});
