import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { LocalServerManager, localServerManager, sanitizeId, parseBuildProgress, detectLanIpv4, neutralizeCloudflareWorkersForLocalBuild, localizeGoogleFontsForLocalBuild, type BuildProgress } from './local-server';
import { saveProject, saveUpload } from './storage';
import { prepareSiteFiles } from '../src/code/project/source-export';

const TEST_DIR = path.resolve(process.cwd(), '.test-local-server', 'unit');
const TEST_BUILDS_DIR = path.join(TEST_DIR, 'builds');
const TEST_STORAGE_DIR = path.join(TEST_DIR, 'storage');

function restoreDataDir(prevEnv: string | undefined): void {
  if (prevEnv === undefined) delete process.env.REVYME_DATA_DIR;
  else process.env.REVYME_DATA_DIR = prevEnv;
}

interface MockChildProcess extends EventEmitter {
  pid: number;
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
  killed?: boolean;
}

function createMockChild(pid = 12345): MockChildProcess {
  const child = new EventEmitter() as MockChildProcess;
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn((signal?: string) => {
    child.killed = true;
    child.emit('exit', 0, signal || 'SIGTERM');
    child.emit('close', 0);
    return true;
  });
  return child;
}

describe('LocalServerManager', () => {
  let manager: LocalServerManager;
  let mockSpawn: ReturnType<typeof vi.fn>;
  let mockExec: ReturnType<typeof vi.fn>;
  let mockExecSync: ReturnType<typeof vi.fn>;
  let prevSuiteDataDir: string | undefined;

  beforeEach(() => {
    prevSuiteDataDir = process.env.REVYME_DATA_DIR;
    process.env.REVYME_DATA_DIR = TEST_STORAGE_DIR;
    mockSpawn = vi.fn();
    mockExec = vi.fn((cmd: string, cb: any) => {
      cb?.(null, '', '');
      return {} as any;
    });
    mockExecSync = vi.fn();

    const safeClean = () => {
      try {
        if (fs.existsSync(TEST_DIR)) {
          fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
      } catch {
        // ignore Windows file lock delays
      }
    };

    safeClean();
    fs.mkdirSync(TEST_BUILDS_DIR, { recursive: true });
    const testPublicDir = path.join(TEST_DIR, 'public');
    fs.mkdirSync(path.join(testPublicDir, 'fonts'), { recursive: true });
    fs.writeFileSync(path.join(testPublicDir, 'fonts', 'test-font.woff2'), 'fake-font-content');

    manager = new LocalServerManager(TEST_BUILDS_DIR, {
      spawn: mockSpawn as any,
      exec: mockExec as any,
      execSync: mockExecSync as any,
      startupTimeoutMs: 1000,
      publicDir: testPublicDir,
    });
  });

  afterEach(() => {
    manager.dispose();
    restoreDataDir(prevSuiteDataDir);
    vi.restoreAllMocks();
    try {
      if (fs.existsSync(TEST_DIR)) {
        fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    } catch {
      // ignore
    }
  });

  describe('Configuration & Initialization', () => {
    it('uses provided builds directory and sanitizes project id', () => {
      expect(manager.getBuildDir('my-site$123')).toBe(
        path.join(TEST_BUILDS_DIR, 'my-site_123')
      );
      expect(sanitizeId('project/name with spaces')).toBe('project_name_with_spaces');
    });

    it('returns initial idle status with isBuilt: false when .next does not exist', () => {
      const status = manager.getStatus('site-1');
      expect(status).toEqual({
        status: 'idle',
        port: null,
        url: null,
        isBuilt: false,
        lastBuiltAt: null,
        lastError: null,
        pid: null,
        buildProgress: null,
      });
    });

    it('detects existing .next build on disk in getStatus', () => {
      const buildDir = manager.getBuildDir('site-built');
      const nextDir = path.join(buildDir, '.next');
      fs.mkdirSync(nextDir, { recursive: true });
      fs.writeFileSync(path.join(nextDir, 'BUILD_ID'), 'test-build-id');
      fs.writeFileSync(
        path.join(nextDir, 'revyme-build-success.json'),
        JSON.stringify({ success: true, builtAt: Date.now() })
      );

      const status = manager.getStatus('site-built');
      expect(status.isBuilt).toBe(true);
      expect(typeof status.lastBuiltAt).toBe('number');
      expect(status.status).toBe('idle');
    });

    it('resolves builds directory lazily without creating directories in constructor and honors REVYME_EPHEMERAL_BUILDS=1', () => {
      const prevDataDir = process.env.REVYME_DATA_DIR;
      const prevEphemeral = process.env.REVYME_EPHEMERAL_BUILDS;
      const lazyRoot = path.join(TEST_DIR, 'lazy-root');
      process.env.REVYME_DATA_DIR = lazyRoot;
      process.env.REVYME_EPHEMERAL_BUILDS = '1';

      const lazyManager = new LocalServerManager(undefined, {
        spawn: mockSpawn as any,
        exec: mockExec as any,
        execSync: mockExecSync as any,
        startupTimeoutMs: 1000,
        publicDir: null,
      });

      try {
        // Constructor must not eagerly create default builds or ephemeral-builds directories
        expect(fs.existsSync(lazyRoot)).toBe(false);

        const ephemeralDir = lazyManager.getBuildDir('site$eph');
        expect(ephemeralDir).toBe(path.join(lazyRoot, '.ephemeral-builds', 'site_eph'));
        expect(fs.existsSync(path.join(lazyRoot, '.ephemeral-builds'))).toBe(false);

        // Module-scope singleton also resolves env vars lazily rather than freezing at import time
        expect(localServerManager.getBuildDir('site$eph')).toBe(ephemeralDir);

        const exportedDir = lazyManager.exportProject('site$eph', {
          'app/page.tsx': 'export default function Page() { return <div>Ephemeral</div>; }',
        });
        expect(exportedDir).toBe(ephemeralDir);
        expect(fs.existsSync(path.join(ephemeralDir, 'app/page.tsx'))).toBe(true);
        expect(fs.existsSync(path.join(lazyRoot, 'builds'))).toBe(false);

        delete process.env.REVYME_EPHEMERAL_BUILDS;
        expect(lazyManager.getBuildDir('site$eph')).toBe(path.join(lazyRoot, 'builds', 'site_eph'));
        expect(localServerManager.getBuildDir('site$eph')).toBe(path.join(lazyRoot, 'builds', 'site_eph'));
      } finally {
        lazyManager.dispose();
        if (prevDataDir === undefined) delete process.env.REVYME_DATA_DIR;
        else process.env.REVYME_DATA_DIR = prevDataDir;
        if (prevEphemeral === undefined) delete process.env.REVYME_EPHEMERAL_BUILDS;
        else process.env.REVYME_EPHEMERAL_BUILDS = prevEphemeral;
      }
    });

    it('creates .ephemeral-builds directory on demand in build and start when REVYME_EPHEMERAL_BUILDS=1', async () => {
      const prevDataDir = process.env.REVYME_DATA_DIR;
      const prevEphemeral = process.env.REVYME_EPHEMERAL_BUILDS;
      const ephRoot = path.join(TEST_DIR, 'eph-build-start');
      process.env.REVYME_DATA_DIR = ephRoot;
      process.env.REVYME_EPHEMERAL_BUILDS = '1';

      const buildChild = createMockChild(9101);
      const startChild = createMockChild(9102);
      mockSpawn.mockImplementation((_cmd: string, args: string[]) => {
        if (args[1] === 'build') {
          setTimeout(() => {
            buildChild.stdout.emit('data', Buffer.from('Compiled successfully'));
            buildChild.emit('close', 0);
          }, 10);
          return buildChild;
        }
        setTimeout(() => {
          startChild.stdout.emit('data', Buffer.from('✓ Ready in 50ms'));
        }, 10);
        return startChild;
      });

      const ephManager = new LocalServerManager(undefined, {
        spawn: mockSpawn as any,
        exec: mockExec as any,
        execSync: mockExecSync as any,
        startupTimeoutMs: 1000,
        publicDir: null,
      });

      try {
        expect(fs.existsSync(path.join(ephRoot, '.ephemeral-builds'))).toBe(false);

        const buildRes = await ephManager.build('eph-build-proj', {
          'app/page.tsx': 'export default () => <div>Built</div>;',
        });
        expect(buildRes.success).toBe(true);
        const expectedBuildDir = path.join(ephRoot, '.ephemeral-builds', 'eph-build-proj');
        expect(fs.existsSync(path.join(expectedBuildDir, 'app/page.tsx'))).toBe(true);
        expect(fs.existsSync(path.join(ephRoot, 'builds'))).toBe(false);

        const startStatus = await ephManager.start('eph-start-only', 3099);
        expect(startStatus.status).toBe('running');
        const expectedStartDir = path.join(ephRoot, '.ephemeral-builds', 'eph-start-only');
        expect(fs.existsSync(expectedStartDir)).toBe(true);
        expect(mockSpawn).toHaveBeenLastCalledWith(
          process.execPath,
          expect.arrayContaining(['start', '-p', '3099']),
          expect.objectContaining({ cwd: expectedStartDir })
        );
      } finally {
        ephManager.dispose();
        if (prevDataDir === undefined) delete process.env.REVYME_DATA_DIR;
        else process.env.REVYME_DATA_DIR = prevDataDir;
        if (prevEphemeral === undefined) delete process.env.REVYME_EPHEMERAL_BUILDS;
        else process.env.REVYME_EPHEMERAL_BUILDS = prevEphemeral;
      }
    });
  });

  describe('exportProject', () => {
    it('writes project files to build directory and skips files with leading underscore', () => {
      const files: Record<string, string> = {
        'app/page.tsx': 'export default function Page() { return <div>Home</div>; }',
        'public/favicon.ico': 'fake-icon',
        '_meta/project.json': '{"internal": true}',
        '_revyme/canvas.json': '{"nodes": []}',
        '_secret.txt': 'super-secret',
      };

      const targetDir = manager.exportProject('test-export', files);
      expect(targetDir).toBe(manager.getBuildDir('test-export'));

      // Check included files
      expect(fs.existsSync(path.join(targetDir, 'app/page.tsx'))).toBe(true);
      expect(fs.readFileSync(path.join(targetDir, 'app/page.tsx'), 'utf-8')).toContain('Home');
      expect(fs.existsSync(path.join(targetDir, 'public/favicon.ico'))).toBe(true);
      expect(fs.existsSync(path.join(targetDir, 'public/fonts/test-font.woff2'))).toBe(true);

      // Check skipped files
      expect(fs.existsSync(path.join(targetDir, '_meta/project.json'))).toBe(false);
      expect(fs.existsSync(path.join(targetDir, '_revyme/canvas.json'))).toBe(false);
      expect(fs.existsSync(path.join(targetDir, '_secret.txt'))).toBe(false);

      // Check auto-generated boilerplates
      expect(fs.existsSync(path.join(targetDir, 'next.config.mjs'))).toBe(true);
      const nextCfg = fs.readFileSync(path.join(targetDir, 'next.config.mjs'), 'utf-8');
      expect(nextCfg).toContain('cacheComponents: true');
      expect(nextCfg).not.toContain('partialPrefetching');
      expect(fs.existsSync(path.join(targetDir, 'tsconfig.json'))).toBe(true);
      expect(fs.existsSync(path.join(targetDir, 'package.json'))).toBe(true);

      const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf-8'));
      expect(pkg.name).toBe('revyme-live-site');
      expect(pkg.scripts.build).toBe('next build');
    });

    it('does not overwrite existing next.config.mjs, tsconfig.json or package.json', () => {
      const customPkg = JSON.stringify({ name: 'custom-site', version: '2.0.0' });
      const customNextConfig = 'export default { custom: true };';
      const customTsConfig = JSON.stringify({ custom: 'ts' });

      const files: Record<string, string> = {
        'package.json': customPkg,
        'next.config.mjs': customNextConfig,
        'tsconfig.json': customTsConfig,
      };

      const targetDir = manager.exportProject('custom-configs', files);

      expect(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf-8')).toBe(customPkg);
      expect(fs.readFileSync(path.join(targetDir, 'next.config.mjs'), 'utf-8')).toBe(customNextConfig);
      expect(fs.readFileSync(path.join(targetDir, 'tsconfig.json'), 'utf-8')).toBe(customTsConfig);
    });

    it('syncs uploaded assets into public/api/uploads and public/uploads', () => {
      const prevEnv = process.env.REVYME_DATA_DIR;
      process.env.REVYME_DATA_DIR = TEST_STORAGE_DIR;
      const uploadsDir = path.join(TEST_STORAGE_DIR, 'uploads');
      fs.mkdirSync(uploadsDir, { recursive: true });
      fs.writeFileSync(path.join(uploadsDir, 'sample-image.webp'), 'fake-webp');

      try {
        const files: Record<string, string> = {
          'app/page.tsx': 'export default () => <img src="/api/uploads/sample-image.webp" alt="Sample" />;',
        };
        const targetDir = manager.exportProject('test-uploads-sync', files);

        const pubApiUploads = path.join(targetDir, 'public', 'api', 'uploads', 'sample-image.webp');
        const pubUploads = path.join(targetDir, 'public', 'uploads', 'sample-image.webp');
        expect(fs.existsSync(pubApiUploads)).toBe(true);
        expect(fs.existsSync(pubUploads)).toBe(true);
      } finally {
        restoreDataDir(prevEnv);
      }
    });

    it('decodes base64 data-URL upload entries in files map to binary bytes without clobbering synced binaries', () => {
      const prevEnv = process.env.REVYME_DATA_DIR;
      process.env.REVYME_DATA_DIR = TEST_STORAGE_DIR;
      const uploadsDir = path.join(TEST_STORAGE_DIR, 'uploads');
      fs.mkdirSync(uploadsDir, { recursive: true });
      const rawPngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
      const uploadPath = path.join(uploadsDir, 'hero-portrait.png');
      fs.writeFileSync(uploadPath, rawPngHeader);
      const past = new Date(Date.now() - 60_000);
      fs.utimesSync(uploadPath, past, past);

      try {
        const files: Record<string, string> = {
          'app/page.tsx': 'export default () => <div><img src="/api/uploads/hero-portrait.png" alt="Hero" /><img src="/images/badge.png" alt="Badge" /></div>;',
          'public/api/uploads/hero-portrait.png': `data:image/png;base64,${rawPngHeader.toString('base64')}`,
          'public/images/badge.png': `data:image/png;base64,${rawPngHeader.toString('base64')}`,
        };
        const targetDir = manager.exportProject('test-base64-decode', files);
        const writtenUpload = fs.readFileSync(path.join(targetDir, 'public', 'api', 'uploads', 'hero-portrait.png'));
        const writtenImage = fs.readFileSync(path.join(targetDir, 'public', 'images', 'badge.png'));
        expect(writtenUpload).toEqual(rawPngHeader);
        expect(writtenImage).toEqual(rawPngHeader);
      } finally {
        restoreDataDir(prevEnv);
      }
    });

    it('optimizes images in public/uploads producing responsive WebP variants and ignores invalid images gracefully', async () => {
      const prevEnv = process.env.REVYME_DATA_DIR;
      process.env.REVYME_DATA_DIR = TEST_STORAGE_DIR;
      const uploadsDir = path.join(TEST_STORAGE_DIR, 'uploads');
      fs.mkdirSync(uploadsDir, { recursive: true });

      const sharp = (await import('sharp')).default;
      const validBuf = await sharp({
        create: {
          width: 800,
          height: 600,
          channels: 3,
          background: { r: 255, g: 0, b: 0 },
        },
      }).png().toBuffer();

      fs.writeFileSync(path.join(uploadsDir, 'banner.png'), validBuf);
      fs.writeFileSync(path.join(uploadsDir, 'corrupt.jpg'), 'not-an-image');

      try {
        const files: Record<string, string> = {
          'app/page.tsx': 'export default () => <div><img src="/api/uploads/banner.png" alt="Banner" /><img src="/api/uploads/corrupt.jpg" alt="Corrupt" /></div>;',
        };
        const targetDir = manager.exportProject('test-opt-sync', files);
        await manager.syncUploads(targetDir, undefined, undefined, 'test-opt-sync', files);

        const pubUploads = path.join(targetDir, 'public', 'uploads');
        expect(fs.existsSync(path.join(pubUploads, 'banner.png'))).toBe(true);
        expect(fs.existsSync(path.join(pubUploads, 'corrupt.jpg'))).toBe(true);

        // Check generated responsive webp variants
        expect(fs.existsSync(path.join(pubUploads, 'banner-320w.webp'))).toBe(true);
        expect(fs.existsSync(path.join(pubUploads, 'banner-640w.webp'))).toBe(true);
        expect(fs.existsSync(path.join(pubUploads, 'banner-768w.webp'))).toBe(true);

        // Rebuild with stale scaffold files and verify scaffolds/proxy refresh while optimized images are preserved
        const variantPath = path.join(pubUploads, 'banner-320w.webp');
        const oldVariantStat = fs.statSync(variantPath);
        fs.writeFileSync(path.join(targetDir, 'next.config.mjs'), 'export default { legacy: true };', 'utf-8');
        fs.writeFileSync(path.join(targetDir, 'tsconfig.json'), '{"legacy":true}', 'utf-8');
        fs.writeFileSync(path.join(targetDir, 'proxy.ts'), 'export function proxy() {}', 'utf-8');
        fs.writeFileSync(path.join(targetDir, 'lib', 'stale.ts'), 'export const stale = 1;', 'utf-8');

        manager.exportProject('test-opt-sync', files);
        await manager.syncUploads(targetDir, undefined, undefined, 'test-opt-sync', files);

        expect(fs.readFileSync(path.join(targetDir, 'next.config.mjs'), 'utf-8')).toContain('cacheComponents: true');
        expect(fs.readFileSync(path.join(targetDir, 'tsconfig.json'), 'utf-8')).not.toBe('{"legacy":true}');
        expect(fs.existsSync(path.join(targetDir, 'proxy.ts'))).toBe(false);
        expect(fs.existsSync(path.join(targetDir, 'lib', 'stale.ts'))).toBe(false);
        expect(fs.existsSync(variantPath)).toBe(true);
        expect(fs.statSync(variantPath).mtimeMs).toBe(oldVariantStat.mtimeMs);
      } finally {
        restoreDataDir(prevEnv);
      }
    });

    it('removes stale files when pages or components are moved or deleted', () => {
      const initialFiles: Record<string, string> = {
        'app/about-me/page.tsx': 'export default () => <div>About</div>;',
        'app/page.tsx': 'export default () => <div>Home</div>;',
      };
      const targetDir = manager.exportProject('stale-test', initialFiles);
      expect(fs.existsSync(path.join(targetDir, 'app/about-me/page.tsx'))).toBe(true);

      // Now page moved to (main)/about-me
      const updatedFiles: Record<string, string> = {
        'app/(main)/about-me/page.tsx': 'export default () => <div>About (main)</div>;',
        'app/(main)/page.tsx': 'export default () => <div>Home (main)</div>;',
      };
      manager.exportProject('stale-test', updatedFiles);

      // Old files should be removed
      expect(fs.existsSync(path.join(targetDir, 'app/about-me/page.tsx'))).toBe(false);
      expect(fs.existsSync(path.join(targetDir, 'app/about-me'))).toBe(false);
      expect(fs.existsSync(path.join(targetDir, 'app/page.tsx'))).toBe(false);

      // New files should exist
      expect(fs.existsSync(path.join(targetDir, 'app/(main)/about-me/page.tsx'))).toBe(true);
      expect(fs.existsSync(path.join(targetDir, 'app/(main)/page.tsx'))).toBe(true);
    });

    it('isolates uploads per project and ignores foreign CMS project assets unless referenced', () => {
      const prevEnv = process.env.REVYME_DATA_DIR;
      process.env.REVYME_DATA_DIR = TEST_STORAGE_DIR;
      const uploadsDir = path.join(TEST_STORAGE_DIR, 'uploads');
      fs.mkdirSync(uploadsDir, { recursive: true });

      try {
        const upForeign = saveUpload('foreign-cms-img.webp', Buffer.from('foreign-cms'), TEST_STORAGE_DIR, 'proj-cms');
        const upOwn = saveUpload('my-own-img.webp', Buffer.from('my-img'), TEST_STORAGE_DIR, 'proj-new');
        const upRef = saveUpload('referenced-cms-img.webp', Buffer.from('ref-cms'), TEST_STORAGE_DIR, 'proj-cms');

        const files: Record<string, string> = {
          'app/page.tsx': `export default () => <img src="/api/uploads/${upRef.filename}" />;`,
        };

        const targetDir = manager.exportProject('proj-new', files);
        const pubUploads = path.join(targetDir, 'public', 'uploads');

        // my-own-img should be included because its projectId is proj-new
        expect(fs.existsSync(path.join(pubUploads, upOwn.filename))).toBe(true);

        // referenced-cms-img should be included because it is referenced in page.tsx
        expect(fs.existsSync(path.join(pubUploads, upRef.filename))).toBe(true);

        // foreign-cms-img MUST NOT be included because it belongs to proj-cms and is not referenced
        expect(fs.existsSync(path.join(pubUploads, upForeign.filename))).toBe(false);
      } finally {
        restoreDataDir(prevEnv);
      }
    });

    it('cleans up stale foreign uploads and responsive variants from previous builds', () => {
      const prevEnv = process.env.REVYME_DATA_DIR;
      process.env.REVYME_DATA_DIR = TEST_STORAGE_DIR;
      const uploadsDir = path.join(TEST_STORAGE_DIR, 'uploads');
      fs.mkdirSync(uploadsDir, { recursive: true });

      try {
        // Project A (CMS) uploads
        saveUpload('old-cms.webp', Buffer.from('old-cms'), TEST_STORAGE_DIR, 'proj-cms');

        // Pre-populate target build directory with old foreign assets and their variants
        const targetDir = manager.getBuildDir('proj-clean');
        const pubUploads = path.join(targetDir, 'public', 'uploads');
        fs.mkdirSync(pubUploads, { recursive: true });
        fs.writeFileSync(path.join(pubUploads, 'old-cms.webp'), 'foreign');
        fs.writeFileSync(path.join(pubUploads, 'old-cms-640w.webp'), 'foreign-variant');
        fs.writeFileSync(path.join(pubUploads, 'thumbnail-proj-cms.jpg'), 'foreign-thumb');

        // Export proj-clean with NO uploads referenced
        const files: Record<string, string> = {
          'app/page.tsx': 'export default () => <div>Pure page</div>;',
        };
        manager.exportProject('proj-clean', files);

        // All foreign assets and their variants should be cleaned up
        expect(fs.existsSync(path.join(pubUploads, 'old-cms.webp'))).toBe(false);
        expect(fs.existsSync(path.join(pubUploads, 'old-cms-640w.webp'))).toBe(false);
        expect(fs.existsSync(path.join(pubUploads, 'thumbnail-proj-cms.jpg'))).toBe(false);
      } finally {
        restoreDataDir(prevEnv);
      }
    });

    it('copies assets from folder project public/uploads even when global data/uploads does not exist, and prioritizes folder uploads over legacy uploads', () => {
      const prevEnv = process.env.REVYME_DATA_DIR;
      process.env.REVYME_DATA_DIR = TEST_STORAGE_DIR;

      try {
        // Ensure global uploads directory does NOT exist
        const legacyUploadsDir = path.join(TEST_STORAGE_DIR, 'uploads');
        if (fs.existsSync(legacyUploadsDir)) {
          fs.rmSync(legacyUploadsDir, { recursive: true, force: true });
        }
        expect(fs.existsSync(legacyUploadsDir)).toBe(false);

        // Create a folder-backed project and save an upload directly into its public/uploads/
        saveProject(
          'folder-upload-proj',
          { format: 'revyme-v1', files: { 'app/page.tsx': 'export default () => <main />;' } },
          'Folder Upload Proj',
          TEST_STORAGE_DIR
        );
        const uploaded = saveUpload('folder-only.webp', Buffer.from('folder-bytes'), TEST_STORAGE_DIR, 'folder-upload-proj');
        // Remove global uploads directory so it does not exist prior to export
        fs.rmSync(legacyUploadsDir, { recursive: true, force: true });
        expect(fs.existsSync(legacyUploadsDir)).toBe(false);

        const files: Record<string, string> = {
          'app/page.tsx': `export default () => <img src="/api/uploads/${uploaded.filename}" alt="Folder" />;`,
        };
        const targetDir = manager.exportProject('folder-upload-proj', files);

        const pubUploadsFile = path.join(targetDir, 'public', 'uploads', uploaded.filename);
        const pubApiUploadsFile = path.join(targetDir, 'public', 'api', 'uploads', uploaded.filename);
        expect(fs.existsSync(pubUploadsFile)).toBe(true);
        expect(fs.existsSync(pubApiUploadsFile)).toBe(true);
        expect(fs.readFileSync(pubUploadsFile, 'utf8')).toBe('folder-bytes');

        // If a legacy upload exists with the same filename, folder project upload takes priority
        fs.mkdirSync(legacyUploadsDir, { recursive: true });
        fs.writeFileSync(path.join(legacyUploadsDir, uploaded.filename), 'stale-legacy-bytes');
        fs.writeFileSync(path.join(legacyUploadsDir, 'legacy-fallback.webp'), 'legacy-fallback-bytes');

        const filesWithFallback: Record<string, string> = {
          'app/page.tsx': `export default () => <div><img src="/api/uploads/${uploaded.filename}" /><img src="/api/uploads/legacy-fallback.webp" /></div>;`,
        };
        manager.exportProject('folder-upload-proj', filesWithFallback);
        expect(fs.readFileSync(pubUploadsFile, 'utf8')).toBe('folder-bytes');
        expect(fs.readFileSync(path.join(targetDir, 'public', 'uploads', 'legacy-fallback.webp'), 'utf8')).toBe('legacy-fallback-bytes');
      } finally {
        restoreDataDir(prevEnv);
      }
    });
  });

  describe('build', () => {
    it('executes next build with Node and updates status on success', async () => {
      const mockChild = createMockChild(1111);
      mockSpawn.mockImplementation(() => {
        setTimeout(() => {
          mockChild.stdout.emit('data', Buffer.from('Creating an optimized production build...\nCompiled successfully'));
          mockChild.emit('close', 0);
        }, 10);
        return mockChild;
      });

      const files = { 'app/page.tsx': 'export default () => <h1>Hello</h1>;' };
      const buildPromise = manager.build('build-ok', files);

      // Verify status is building while running
      expect(manager.getStatus('build-ok').status).toBe('building');

      const result = await buildPromise;
      expect(result.success).toBe(true);
      expect(result.log).toContain('Compiled successfully');

      const status = manager.getStatus('build-ok');
      expect(status.status).toBe('idle');
      expect(status.isBuilt).toBe(true);
      expect(typeof status.lastBuiltAt).toBe('number');
      expect(status.lastError).toBeNull();

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      const [cmd, args, opts] = mockSpawn.mock.calls[0];
      expect(cmd).toBe(process.execPath);
      expect(args[1]).toBe('build');
      expect(opts?.cwd).toBe(manager.getBuildDir('build-ok'));
    });

    it('runs prepareSiteFiles so the local build matches the published site', async () => {
      const mockChild = createMockChild(1212);
      mockSpawn.mockImplementation(() => {
        setTimeout(() => {
          mockChild.stdout.emit('data', Buffer.from('Compiled successfully'));
          mockChild.emit('close', 0);
        }, 10);
        return mockChild;
      });

      // The dev server injects prepareSiteFiles through Vite's SSR runner.
      manager.setPrepareFiles(async (files) => prepareSiteFiles(files));

      const files = {
        'app/page.client.tsx':
          'export default () => <><img src="/api/uploads/hero.webp" /><img src="/api/uploads/logo.svg" /></>;',
      };

      const result = await manager.build('build-srcset', files);
      expect(result.success).toBe(true);

      const exported = fs.readFileSync(
        path.join(manager.getBuildDir('build-srcset'), 'app/page.client.tsx'),
        'utf8',
      );
      // Raster uploads get the -<w>w.webp srcSet the optimizer produces…
      expect(exported).toContain('srcSet="/api/uploads/hero-320w.webp 320w');
      // …while a vector keeps its plain src (no variants exist for it).
      expect(exported).not.toContain('logo-320w.webp');
    });

    it('updates status and captures log on build error', async () => {
      const mockChild = createMockChild(2222);
      mockSpawn.mockImplementation(() => {
        setTimeout(() => {
          mockChild.stderr.emit('data', Buffer.from('SyntaxError: Unexpected token'));
          mockChild.emit('close', 1);
        }, 10);
        return mockChild;
      });

      const files = { 'app/page.tsx': 'bad syntax' };
      const result = await manager.build('build-fail', files);

      expect(result.success).toBe(false);
      expect(result.log).toContain('SyntaxError');

      const status = manager.getStatus('build-fail');
      expect(status.status).toBe('error');
      expect(status.lastError).toContain('SyntaxError');
    });

    it('retries with --webpack when Turbopack fails on next/font/google import map query', async () => {
      let attempt = 0;
      mockSpawn.mockImplementation(() => {
        attempt++;
        const child = createMockChild(3000 + attempt);
        setTimeout(() => {
          if (attempt === 1) {
            child.stderr.emit(
              'data',
              Buffer.from(
                "Module not found: Can't resolve '@vercel/turbopack-next/internal/font/google/font'\nnext/font/google queries have exactly one entry",
              ),
            );
            child.emit('close', 1);
          } else {
            child.stdout.emit('data', Buffer.from('Compiled successfully'));
            child.emit('close', 0);
          }
        }, 10);
        return child;
      });

      const result = await manager.build('build-font-fallback', {
        'app/page.tsx': 'export default () => <main>Hi</main>;',
      });

      expect(result.success).toBe(true);
      expect(mockSpawn).toHaveBeenCalledTimes(2);
      expect(mockSpawn.mock.calls[0][1]).toEqual([expect.any(String), 'build']);
      expect(mockSpawn.mock.calls[1][1]).toEqual([expect.any(String), 'build', '--webpack']);
    });

    it('neutralizes cloudflare:workers imports in exported files so the local webpack build does not fail on the scheme', async () => {
      const route = [
        'async function getEnv() {',
        '  try {',
        '    const cf = await import("cloudflare:workers");',
        '    return ((cf as any).env || process.env);',
        '  } catch { return process.env; }',
        '}',
      ].join('\n');
      const out = neutralizeCloudflareWorkersForLocalBuild({
        'app/api/form/route.ts': route,
        'app/page.tsx': 'export default () => <main>Hi</main>;',
      });
      expect(out['app/api/form/route.ts']).not.toContain('import("cloudflare:workers")');
      expect(out['app/api/form/route.ts']).toContain('Promise.reject');
      expect(out['app/page.tsx']).toBe('export default () => <main>Hi</main>;');

      // …and the manager applies it to the files it materializes for the build.
      const mockChild = createMockChild(4321);
      mockSpawn.mockImplementation(() => {
        setTimeout(() => {
          mockChild.stdout.emit('data', Buffer.from('Compiled successfully'));
          mockChild.emit('close', 0);
        }, 10);
        return mockChild;
      });
      const result = await manager.build('build-cf-neutralized', {
        'app/page.tsx': 'export default () => <main>Hi</main>;',
        'app/api/form/route.ts': route,
      });
      expect(result.success).toBe(true);
      const exported = fs.readFileSync(
        path.join(manager.getBuildDir('build-cf-neutralized'), 'app/api/form/route.ts'),
        'utf8',
      );
      expect(exported).not.toContain('cloudflare:workers");');
      expect(exported).toContain('Promise.reject');
    });

    it('localizes next/font/google to a shim + css2 @import for the local build', () => {
      const layout = [
        "import { JetBrains_Mono, Unbounded } from 'next/font/google';",
        "const jb = JetBrains_Mono({ subsets: ['latin', 'cyrillic'], weight: ['400', '500', '600'], variable: '--font-jetbrains-mono', display: 'swap' });",
        "const ub = Unbounded({ subsets: ['latin'], weight: ['700'], variable: '--font-unbounded' });",
        'export default function L({ children }: any) { return <html className={jb.variable + ub.variable}><body>{children}</body></html>; }',
      ].join('\n');
      const out = localizeGoogleFontsForLocalBuild({
        'app/layout.tsx': layout,
        'app/globals.css': 'body { margin: 0; }\n',
      });

      // No next/font/google import remains (the flaky build-time fetch is gone)…
      expect(out['app/layout.tsx']).not.toContain('next/font/google');
      expect(out['app/layout.tsx']).toContain("from '../lib/revyme-next-font-google'");
      // …the shim exports both font factories with the next/font contract…
      const shim = out['lib/revyme-next-font-google.ts'];
      expect(shim).toContain('export function JetBrains_Mono');
      expect(shim).toContain('export function Unbounded');
      expect(shim).toContain('"--font-jetbrains-mono": "revyme-f-0"');
      // …globals.css @imports the css2 sheets first and defines the variables.
      expect(out['app/globals.css'].startsWith('@import url(')).toBe(true);
      expect(out['app/globals.css']).toContain('family=JetBrains+Mono:wght@400;500;600');
      expect(out['app/globals.css']).toContain('family=Unbounded:wght@700');
      expect(out['app/globals.css']).toContain("--font-jetbrains-mono: 'JetBrains Mono'");
      expect(out['app/globals.css']).toContain('--font-unbounded:');
      expect(out['app/globals.css']).toContain('body { margin: 0; }');
    });

    it('retries --webpack once when the Google Fonts loader flakes (legacy kit URLs crash)', async () => {
      let attempt = 0;
      mockSpawn.mockImplementation(() => {
        attempt++;
        const child = createMockChild(5000 + attempt);
        setTimeout(() => {
          if (attempt === 1) {
            child.stderr.emit(
              'data',
              Buffer.from(
                "TypeError: Cannot read properties of null (reading '1')\n" +
                  'at node_modules/next/dist/compiled/@next/font/dist/google/loader.js:122:78',
              ),
            );
            child.emit('close', 1);
          } else {
            child.stdout.emit('data', Buffer.from('Compiled successfully'));
            child.emit('close', 0);
          }
        }, 10);
        return child;
      });

      const result = await manager.build('build-font-flake-retry', {
        'app/page.tsx': 'export default () => <main>Hi</main>;',
      });

      expect(result.success).toBe(true);
      expect(mockSpawn).toHaveBeenCalledTimes(2);
      expect(mockSpawn.mock.calls[1][1]).toEqual([expect.any(String), 'build', '--webpack']);
    });

    it('builds from storage if files argument is not provided', async () => {
      saveProject('proj-stored', {
        files: { 'app/page.tsx': 'export default () => <p>Stored</p>;' }
      }, 'Stored Project', TEST_STORAGE_DIR);

      const mockChild = createMockChild(3333);
      mockSpawn.mockImplementation(() => {
        setTimeout(() => {
          mockChild.stdout.emit('data', Buffer.from('Compiled successfully'));
          mockChild.emit('close', 0);
        }, 10);
        return mockChild;
      });

      const prevEnv = process.env.REVYME_DATA_DIR;
      process.env.REVYME_DATA_DIR = TEST_STORAGE_DIR;

      try {
        const result = await manager.build('proj-stored');
        expect(result.success).toBe(true);
        const targetDir = manager.getBuildDir('proj-stored');
        expect(fs.existsSync(path.join(targetDir, 'app/page.tsx'))).toBe(true);
      } finally {
        restoreDataDir(prevEnv);
      }
    });

    it('builds from storage branch if branchId is provided', async () => {
      saveProject('proj-stored-branch', {
        files: { 'app/page.tsx': 'export default () => <p>Main</p>;' },
        branches: {
          'feature-redesign': {
            files: { 'app/page.tsx': 'export default () => <p>Redesign</p>;' }
          }
        }
      }, 'Stored Project Branch', TEST_STORAGE_DIR);

      const mockChild = createMockChild(3334);
      mockSpawn.mockImplementation(() => {
        setTimeout(() => {
          mockChild.stdout.emit('data', Buffer.from('Compiled successfully'));
          mockChild.emit('close', 0);
        }, 10);
        return mockChild;
      });

      const prevEnv = process.env.REVYME_DATA_DIR;
      process.env.REVYME_DATA_DIR = TEST_STORAGE_DIR;

      try {
        const result = await manager.build('proj-stored-branch', undefined, 'feature-redesign');
        expect(result.success).toBe(true);
        const targetDir = manager.getBuildDir('proj-stored-branch');
        expect(fs.readFileSync(path.join(targetDir, 'app/page.tsx'), 'utf-8')).toContain('Redesign');
      } finally {
        restoreDataDir(prevEnv);
      }
    });

    it('tracks build progress across Next.js build milestones', async () => {
      const mockChild = createMockChild(1112);
      mockSpawn.mockReturnValue(mockChild);

      const files = { 'app/page.tsx': 'export default () => <h1>Hello</h1>;' };
      const buildPromise = manager.build('progress-test', files);

      // Initial progress before chunks
      expect(manager.getStatus('progress-test').buildProgress).toMatchObject({
        percent: 10,
      });
      expect(['exporting', 'preparing-assets', 'compiling']).toContain(
        manager.getStatus('progress-test').buildProgress?.stage
      );

      // Yield for async export/sync before child is spawned
      await new Promise((r) => setTimeout(r, 5));

      mockChild.stdout.emit('data', Buffer.from('Creating an optimized production build ...\n'));
      expect(manager.getStatus('progress-test').buildProgress?.percent).toBe(20);

      mockChild.stdout.emit('data', Buffer.from('Compiled successfully\nCollecting page data ...\n'));
      expect(manager.getStatus('progress-test').buildProgress?.stage).toBe('collecting');

      mockChild.stdout.emit('data', Buffer.from('Generating static pages (4/8) ...\n'));
      const ssgProgress = manager.getStatus('progress-test').buildProgress;
      expect(ssgProgress?.stage).toBe('generating');
      expect(ssgProgress?.label).toContain('4/8');

      mockChild.stdout.emit('data', Buffer.from('Finalizing page optimization ...\n'));
      expect(manager.getStatus('progress-test').buildProgress?.stage).toBe('optimizing');

      mockChild.emit('close', 0);

      const result = await buildPromise;
      expect(result.success).toBe(true);

      const finalStatus = manager.getStatus('progress-test');
      expect(finalStatus.buildProgress).toMatchObject({
        stage: 'done',
        label: 'Build completed successfully',
        percent: 100,
      });
    });

    it('parses build output strings correctly in parseBuildProgress', () => {
      const initial = parseBuildProgress('');
      expect(initial).toEqual({ stage: 'compiling', label: 'Preparing build...', percent: 10 });

      const creating = parseBuildProgress('Creating an optimized production build ...');
      expect(creating).toEqual({ stage: 'compiling', label: 'Creating optimized production build...', percent: 20 });

      const compiled = parseBuildProgress('Compiled successfully');
      expect(compiled).toEqual({ stage: 'compiling', label: 'Validating and compiling...', percent: 45 });

      const collecting = parseBuildProgress('Collecting page data ...');
      expect(collecting).toEqual({ stage: 'collecting', label: 'Collecting page data...', percent: 60 });

      const ssg0 = parseBuildProgress('Generating static pages (0/10) ...');
      expect(ssg0).toEqual({ stage: 'generating', label: 'Generating static pages (0/10)...', percent: 65 });

      const ssg5 = parseBuildProgress('Generating static pages (5/10) ...');
      expect(ssg5).toEqual({ stage: 'generating', label: 'Generating static pages (5/10)...', percent: 79 });

      const ssg10 = parseBuildProgress('Generating static pages (10/10) ...');
      expect(ssg10).toEqual({ stage: 'generating', label: 'Generating static pages (10/10)...', percent: 92 });

      const optimizing = parseBuildProgress('Finalizing page optimization ...');
      expect(optimizing).toEqual({ stage: 'optimizing', label: 'Finalizing page optimization...', percent: 95 });
    });
  });

  describe('start & stop lifecycle', () => {
    it('spawns next start and detects ready status from stdout', async () => {
      const mockChild = createMockChild(4444);
      mockSpawn.mockImplementation(() => {
        setTimeout(() => {
          mockChild.stdout.emit('data', Buffer.from('- Local: http://localhost:3000\n✓ Ready in 150ms'));
        }, 10);
        return mockChild;
      });

      const status = await manager.start('start-ok', 3000);

      expect(status.status).toBe('running');
      expect(status.port).toBe(3000);
      expect(status.url).toBe('http://127.0.0.1:3000');
      expect(status.pid).toBe(4444);

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      const [cmd, args, opts] = mockSpawn.mock.calls[0];
      expect(cmd).toBe(process.execPath);
      expect(args[1]).toBe('start');
      expect(args).toContain('-H');
      expect(args).toContain('0.0.0.0');
      expect(args).toContain('-p');
      expect(args).toContain('3000');
      expect(opts?.cwd).toBe(manager.getBuildDir('start-ok'));

      // Calling start again while running returns current status without re-spawning
      const secondStatus = await manager.start('start-ok', 3000);
      expect(secondStatus.status).toBe('running');
      expect(mockSpawn).toHaveBeenCalledTimes(1);
    });

    it('handles unexpected process exit by updating status', async () => {
      const mockChild = createMockChild(5555);
      mockSpawn.mockImplementation(() => {
        setTimeout(() => {
          mockChild.stdout.emit('data', Buffer.from('✓ Ready in 50ms'));
        }, 10);
        return mockChild;
      });

      await manager.start('exit-test', 3005);
      expect(manager.getStatus('exit-test').status).toBe('running');

      // Simulate child process unexpected exit
      mockChild.emit('exit', 1, null);

      const statusAfterExit = manager.getStatus('exit-test');
      expect(statusAfterExit.status).toBe('error');
      expect(statusAfterExit.pid).toBeNull();
      expect(statusAfterExit.port).toBeNull();
      expect(statusAfterExit.url).toBeNull();
    });

    it('stops a running server and cleans up state', async () => {
      const mockChild = createMockChild(6666);
      mockSpawn.mockImplementation(() => {
        setTimeout(() => {
          mockChild.stdout.emit('data', Buffer.from('✓ Ready'));
        }, 10);
        return mockChild;
      });

      await manager.start('stop-test', 3010);
      expect(manager.getStatus('stop-test').status).toBe('running');

      const stoppedStatus = await manager.stop('stop-test');
      expect(stoppedStatus.status).toBe('idle');
      expect(stoppedStatus.lastError).toBeNull();
      expect(stoppedStatus.port).toBeNull();
      expect(stoppedStatus.url).toBeNull();
      expect(stoppedStatus.pid).toBeNull();

      if (process.platform === 'win32') {
        expect(mockExec).toHaveBeenCalledWith(
          expect.stringContaining('taskkill /pid 6666 /T /F'),
          expect.any(Function)
        );
      } else {
        expect(mockChild.kill).toHaveBeenCalled();
      }
    });

    it('does not treat intentional stop as error even if child exits with non-zero code', async () => {
      const mockChild = createMockChild(6667);
      mockSpawn.mockImplementation(() => {
        setTimeout(() => {
          mockChild.stdout.emit('data', Buffer.from('- Local: http://localhost:3000\n✓ Ready in 100ms'));
        }, 10);
        return mockChild;
      });

      await manager.start('stop-clean', 3012);
      expect(manager.getStatus('stop-clean').status).toBe('running');

      // Stop the server
      const stopped = await manager.stop('stop-clean');
      // Even if child emits exit with code 1 after taskkill
      mockChild.emit('exit', 1, null);

      expect(stopped.status).toBe('idle');
      expect(stopped.lastError).toBeNull();
      expect(manager.getStatus('stop-clean').status).toBe('idle');
      expect(manager.getStatus('stop-clean').lastError).toBeNull();
    });

    it('handles start failure if process exits before becoming ready', async () => {
      const mockChild = createMockChild(7777);
      mockSpawn.mockImplementation(() => {
        setTimeout(() => {
          mockChild.stderr.emit('data', Buffer.from('Port 3000 is already in use'));
          mockChild.emit('exit', 1, null);
        }, 10);
        return mockChild;
      });

      const status = await manager.start('fail-start', 3000);
      expect(status.status).toBe('error');
      expect(status.lastError).toContain('Port 3000 is already in use');
    });
  });

  describe('dispose', () => {
    it('stops all running servers on dispose', async () => {
      const child1 = createMockChild(8001);
      const child2 = createMockChild(8002);

      let count = 0;
      mockSpawn.mockImplementation(() => {
        count++;
        const child = count === 1 ? child1 : child2;
        setTimeout(() => {
          child.stdout.emit('data', Buffer.from('✓ Ready'));
        }, 10);
        return child;
      });

      await manager.start('site-1', 4001);
      await manager.start('site-2', 4002);

      expect(manager.getStatus('site-1').status).toBe('running');
      expect(manager.getStatus('site-2').status).toBe('running');

      manager.dispose();

      expect(manager.getStatus('site-1').status).toBe('idle');
      expect(manager.getStatus('site-2').status).toBe('idle');

      if (process.platform === 'win32') {
        expect(mockExecSync).toHaveBeenCalledWith(
          expect.stringContaining('taskkill /pid 8001 /T /F'),
          expect.anything()
        );
        expect(mockExecSync).toHaveBeenCalledWith(
          expect.stringContaining('taskkill /pid 8002 /T /F'),
          expect.anything()
        );
      }
    });
  });

  describe('detectLanIpv4', () => {
    it('prefers real Wi-Fi RFC1918 LAN IPv4 addresses over virtual adapters and link-local IPs', () => {
      const ip = detectLanIpv4({
        'vEthernet (WSL)': [
          { address: '172.28.96.1', netmask: '255.255.240.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '172.28.96.1/20' },
        ],
        'Wi-Fi': [
          { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '00:00:00:00:00:00', internal: false, cidr: 'fe80::1/64', scopeid: 0 },
          { address: '192.168.1.42', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '192.168.1.42/24' },
        ],
        Loopback: [
          { address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' },
        ],
      });
      expect(ip).toBe('192.168.1.42');
    });
  });
});
