import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  getProjectDir,
  listWorkspaceFolders,
  readFolderProject,
  readFolderUploadsMeta,
  sanitizeId,
  sanitizeRelativeProjectPath,
  writeFolderProject,
} from '../server/folder-storage';
import { sha256Bytes, writeFileAtomicSync, writeJsonAtomicSync } from '../server/fs-atomic';
import { resolveRealGitPath } from '../server/git/worktree-manager';
import { getDataDirs } from '../server/storage';
import type { ProjectRecord, UploadMeta } from '../server/storage';

const STUB_PROJECT_NAMES = new Set([
  'Imported Bundle Test',
  'Font Bundle Project',
  'test-thumb-proj',
  'test-website-thumb',
  'test-bundle-export',
  'test-font-bundle-proj',
]);

const LOCAL_META_MAP: Record<string, string> = {
  '_meta/history.json': 'history.json',
  '_meta/agent-chats.json': 'agent-chats.json',
};

const IGNORED_ROOT_FILES = new Set(['.gitignore', '.gitattributes', '.DS_Store', 'Thumbs.db']);

export interface MigrationOptions {
  dataRoot?: string;
  dryRun: boolean;
}

export interface MigrationReport {
  dryRun: boolean;
  dataRoot: string;
  backupDir: string | null;
  stubsDeleted: string[];
  migratedProjects: string[];
  orphanedVersionsDeleted: string[];
  stubUploadsDeleted: string[];
  foldersMigrated: number;
  parityVerifiedCount: number;
}

export function isTestStubProject(project: { id?: string; name?: string } | string): boolean {
  if (typeof project === 'string') {
    const id = project.trim();
    return /^test-/i.test(id) || id.includes('fifo') || STUB_PROJECT_NAMES.has(id);
  }
  const id = (project.id || '').trim();
  const name = (project.name || '').trim();
  return (
    /^test-/i.test(id) ||
    id.includes('fifo') ||
    STUB_PROJECT_NAMES.has(id) ||
    STUB_PROJECT_NAMES.has(name)
  );
}

function normalizeRelPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '');
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
}

function runGit(gitBin: string, cwd: string, args: string[], withIdentity = false): string {
  const fullArgs = ['-c', 'core.longpaths=true'];
  if (withIdentity) {
    fullArgs.push('-c', 'user.name=Revyme Migration', '-c', 'user.email=migration@revyme.local');
  }
  fullArgs.push(...args);
  return execFileSync(gitBin, fullArgs, {
    cwd,
    env: gitEnv(),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runGitBuffer(gitBin: string, cwd: string, args: string[]): Buffer {
  return execFileSync(gitBin, ['-c', 'core.longpaths=true', ...args], {
    cwd,
    env: gitEnv(),
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function collectReferencedUploadNames(record: ProjectRecord): Set<string> {
  const names = new Set<string>();
  const uploadUrlRe = /\/api\/uploads\/(?:thumb\/)?([A-Za-z0-9._-]+)/g;

  const scanText = (text: unknown) => {
    if (typeof text !== 'string') return;
    let match: RegExpExecArray | null;
    uploadUrlRe.lastIndex = 0;
    while ((match = uploadUrlRe.exec(text)) !== null) {
      names.add(match[1]);
    }
  };

  scanText(record.previewImage);

  const scanFiles = (files: unknown) => {
    if (!files || typeof files !== 'object') return;
    for (const content of Object.values(files as Record<string, unknown>)) {
      scanText(content);
    }
  };

  scanFiles(record.data?.files);
  if (record.data?.branches && typeof record.data.branches === 'object') {
    for (const branch of Object.values(record.data.branches as Record<string, any>)) {
      scanFiles(branch?.files);
    }
  }

  return names;
}

function verifyDiskParity(projectDir: string, expectedFiles: Record<string, unknown>, contextLabel: string): void {
  for (const [rawRel, content] of Object.entries(expectedFiles)) {
    if (typeof content !== 'string') continue;
    const normMeta = normalizeRelPath(rawRel);
    if (normMeta in LOCAL_META_MAP) {
      const localPath = path.join(projectDir, '.revyme', 'local', LOCAL_META_MAP[normMeta]);
      if (!fs.existsSync(localPath)) {
        throw new Error(`Parity check failed (${contextLabel}): missing local meta file ${normMeta}`);
      }
      const diskHash = sha256Bytes(fs.readFileSync(localPath));
      const expectedHash = sha256Bytes(content, 'utf8');
      if (diskHash !== expectedHash) {
        throw new Error(`Parity check failed (${contextLabel}): hash mismatch for ${normMeta}`);
      }
      continue;
    }

    const relPath = sanitizeRelativeProjectPath(rawRel);
    if (relPath === 'public/uploads' || relPath.startsWith('public/uploads/')) continue;
    if (IGNORED_ROOT_FILES.has(relPath)) continue;

    const absPath = path.join(projectDir, relPath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Parity check failed (${contextLabel}): missing source file ${relPath}`);
    }
    const diskHash = sha256Bytes(fs.readFileSync(absPath));
    const expectedHash = sha256Bytes(content, 'utf8');
    if (diskHash !== expectedHash) {
      throw new Error(`Parity check failed (${contextLabel}): hash mismatch for ${relPath}`);
    }
  }
}

function migrateProjectUploads(
  record: ProjectRecord,
  dataRoot: string,
  globalMeta: Record<string, UploadMeta>
): void {
  const safeId = sanitizeId(record.id);
  const projectDir = getProjectDir(safeId, dataRoot);
  const srcUploadsDir = path.join(dataRoot, 'uploads');
  const srcThumbsDir = path.join(dataRoot, 'thumbnails');
  const destUploadsDir = path.join(projectDir, 'public', 'uploads');

  const candidateNames = collectReferencedUploadNames(record);
  for (const [key, meta] of Object.entries(globalMeta)) {
    if (meta && meta.projectId === safeId) {
      candidateNames.add(key);
    }
  }
  for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) {
    const thumbName = `thumbnail-${safeId}${ext}`;
    if (fs.existsSync(path.join(srcUploadsDir, thumbName)) || fs.existsSync(path.join(srcThumbsDir, thumbName))) {
      candidateNames.add(thumbName);
    }
  }

  if (candidateNames.size === 0) return;

  const projectMeta = readFolderUploadsMeta(projectDir, safeId);
  let metaChanged = false;

  for (const rawName of candidateNames) {
    const safeName = path.basename(rawName);
    if (!safeName || safeName === '.' || safeName === '..') continue;

    let sourcePath = path.join(srcUploadsDir, safeName);
    if (!fs.existsSync(sourcePath)) {
      sourcePath = path.join(srcThumbsDir, safeName);
    }
    if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) continue;

    fs.mkdirSync(destUploadsDir, { recursive: true });
    const bytes = fs.readFileSync(sourcePath);
    const expectedHash = sha256Bytes(bytes);
    const destPath = path.join(destUploadsDir, safeName);
    writeFileAtomicSync(destPath, bytes);

    const actualHash = sha256Bytes(fs.readFileSync(destPath));
    if (actualHash !== expectedHash) {
      throw new Error(`Upload parity check failed for ${safeId}/${safeName}`);
    }

    const existing = globalMeta[safeName];
    if (!projectMeta[safeName]) {
      const ext = path.extname(safeName).toLowerCase();
      const isVideo = ext === '.mp4' || ext === '.webm' || ext === '.mov' || ext === '.m4v' || ext === '.ogg';
      projectMeta[safeName] = {
        key: safeName,
        filename: safeName,
        projectId: safeId,
        originalName: existing?.originalName || safeName,
        size: bytes.length,
        type: existing?.type || (isVideo ? 'video' : 'image'),
        createdAt: existing?.createdAt || new Date().toISOString(),
      };
      metaChanged = true;
    }
  }

  if (metaChanged) {
    const metaPath = path.join(projectDir, '.revyme', 'local', 'uploads-meta.json');
    fs.mkdirSync(path.dirname(metaPath), { recursive: true });
    writeJsonAtomicSync(metaPath, projectMeta);
  }
}

function migrateSingleProject(
  record: ProjectRecord,
  jsonPath: string,
  dataRoot: string,
  gitBin: string,
  globalUploadsMeta: Record<string, UploadMeta>
): void {
  const safeId = sanitizeId(record.id);
  const projectDir = getProjectDir(safeId, dataRoot);
  if (fs.existsSync(projectDir)) {
    // Legacy .json still exists alongside target dir => interrupted prior run; reset cleanly from JSON.
    fs.rmSync(projectDir, { recursive: true, force: true });
  }

  const mainBranchId =
    typeof record.data?.mainBranchId === 'string' && record.data.mainBranchId.trim()
      ? record.data.mainBranchId.trim()
      : 'main';
  const rawMainFiles: Record<string, unknown> =
    record.data?.files && typeof record.data.files === 'object' ? record.data.files : {};

  // Separate local _meta/* files so branch checkouts never strip them.
  const sharedMetaFiles: Record<string, string> = {};
  for (const [rawRel, content] of Object.entries(rawMainFiles)) {
    const norm = normalizeRelPath(rawRel);
    if (norm in LOCAL_META_MAP && typeof content === 'string') {
      sharedMetaFiles[norm] = content;
    }
  }

  // Write main state cleanly before initializing Git.
  const mainData: Record<string, any> = {
    ...(record.data || {}),
    format: record.data?.format || 'revyme-v1',
    files: rawMainFiles,
    mainBranchId,
    activeBranchId: mainBranchId,
  };
  delete mainData.branches;

  const mainRecord: ProjectRecord = {
    ...record,
    id: safeId,
    data: mainData,
  };

  writeFolderProject(mainRecord, dataRoot);
  migrateProjectUploads(record, dataRoot, globalUploadsMeta);
  verifyDiskParity(projectDir, rawMainFiles, `${safeId}@${mainBranchId}`);

  // Initialize Git repository on mainBranchId with initial commit.
  runGit(gitBin, projectDir, ['init', '-b', mainBranchId]);
  runGit(gitBin, projectDir, ['add', '-A']);
  runGit(gitBin, projectDir, ['commit', '--allow-empty', '-m', 'chore: migrate project from JSON snapshot'], true);

  // Migrate legacy revyme-v2 branches into real Git branches.
  const createdBranches = new Set<string>([mainBranchId]);
  const rawBranches =
    record.data?.branches && typeof record.data.branches === 'object'
      ? (record.data.branches as Record<string, any>)
      : {};

  const sortedBranches = Object.entries(rawBranches).sort(([, a], [, b]) => {
    const orderDiff = (Number(a?.order) || 0) - (Number(b?.order) || 0);
    if (orderDiff !== 0) return orderDiff;
    return (Number(a?.createdAt) || 0) - (Number(b?.createdAt) || 0);
  });

  for (const [branchId, branchVal] of sortedBranches) {
    if (!branchId || branchId === mainBranchId || !branchVal || typeof branchVal !== 'object') continue;
    const baseBranch =
      typeof branchVal.parentId === 'string' && createdBranches.has(branchVal.parentId)
        ? branchVal.parentId
        : mainBranchId;

    runGit(gitBin, projectDir, ['checkout', '-b', branchId, baseBranch]);

    const branchFilesRaw =
      branchVal.files && typeof branchVal.files === 'object' ? (branchVal.files as Record<string, unknown>) : {};
    const mergedBranchFiles: Record<string, unknown> = {
      ...sharedMetaFiles,
      ...branchFilesRaw,
    };

    writeFolderProject(
      {
        ...record,
        id: safeId,
        data: {
          ...mainData,
          files: mergedBranchFiles,
        },
      },
      dataRoot,
      { skipWorkspaceEntry: true }
    );

    verifyDiskParity(projectDir, branchFilesRaw, `${safeId}@${branchId}`);
    runGit(gitBin, projectDir, ['add', '-A']);
    const statusOut = runGit(gitBin, projectDir, ['status', '--porcelain']).trim();
    if (statusOut) {
      runGit(gitBin, projectDir, ['commit', '-m', `chore: migrate branch ${branchId}`], true);
    }
    createdBranches.add(branchId);
  }

  // Switch HEAD to originally active branch if it exists in Git.
  const desiredActive =
    typeof record.data?.activeBranchId === 'string' && createdBranches.has(record.data.activeBranchId)
      ? record.data.activeBranchId
      : mainBranchId;

  if (desiredActive !== Array.from(createdBranches)[createdBranches.size - 1] || createdBranches.size === 1) {
    const currentHead = runGit(gitBin, projectDir, ['symbolic-ref', '--short', 'HEAD']).trim();
    if (currentHead !== desiredActive) {
      runGit(gitBin, projectDir, ['checkout', desiredActive]);
    }
  }

  // Final read-back & git show parity check for main before deleting legacy JSON.
  const readBack = readFolderProject(safeId, dataRoot);
  if (!readBack) {
    throw new Error(`Read-back failed after migrating ${safeId}`);
  }
  if (readBack.data.activeBranchId !== desiredActive) {
    throw new Error(
      `Active branch mismatch for ${safeId}: expected ${desiredActive}, got ${readBack.data.activeBranchId}`
    );
  }

  for (const [rawRel, content] of Object.entries(rawMainFiles)) {
    if (typeof content !== 'string') continue;
    const norm = normalizeRelPath(rawRel);
    if (norm in LOCAL_META_MAP) continue;
    const relPath = sanitizeRelativeProjectPath(rawRel);
    if (relPath === 'public/uploads' || relPath.startsWith('public/uploads/')) continue;
    if (IGNORED_ROOT_FILES.has(relPath)) continue;

    const committedBytes = runGitBuffer(gitBin, projectDir, ['show', `${mainBranchId}:${relPath}`]);
    if (sha256Bytes(committedBytes) !== sha256Bytes(content, 'utf8')) {
      throw new Error(`Git main-branch parity mismatch for ${safeId}:${relPath}`);
    }
  }

  // Parity verified — remove legacy JSON (backup copy was saved first).
  fs.unlinkSync(jsonPath);
}

export function migrateDataDirectory(options: MigrationOptions): MigrationReport {
  const dirs = getDataDirs(options.dataRoot);
  const dataRoot = dirs.root;
  const projectsDir = dirs.projectsDir;
  const versionsDir = dirs.versionsDir;
  const uploadsDir = dirs.uploadsDir;
  const thumbnailsDir = dirs.thumbnailsDir;
  const uploadsMetaPath = dirs.uploadsMetaFile;
  const foldersJsonPath = dirs.foldersFile;

  const stubsDeleted: string[] = [];
  const migratedProjects: string[] = [];
  const orphanedVersionsDeleted: string[] = [];
  const stubUploadsDeleted: string[] = [];
  const stubRecords: Array<{ id: string; jsonPath: string }> = [];
  const realRecords: Array<{ record: ProjectRecord; jsonPath: string }> = [];

  if (fs.existsSync(projectsDir)) {
    const entries = fs.readdirSync(projectsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.includes('.tmp.')) continue;
      const jsonPath = path.join(projectsDir, entry.name);
      const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as ProjectRecord;
      const id = parsed.id || entry.name.replace(/\.json$/i, '');
      if (isTestStubProject({ id, name: parsed.name })) {
        stubsDeleted.push(id);
        stubRecords.push({ id, jsonPath });
      } else {
        migratedProjects.push(id);
        realRecords.push({ record: { ...parsed, id }, jsonPath });
      }
    }
  }

  const stubIdSet = new Set(stubsDeleted);

  if (fs.existsSync(versionsDir)) {
    for (const entry of fs.readdirSync(versionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (isTestStubProject(entry.name) || stubIdSet.has(entry.name)) {
        orphanedVersionsDeleted.push(entry.name);
      }
    }
  }

  let globalUploadsMeta: Record<string, UploadMeta> = {};
  if (fs.existsSync(uploadsMetaPath)) {
    try {
      globalUploadsMeta = JSON.parse(fs.readFileSync(uploadsMetaPath, 'utf8')) as Record<string, UploadMeta>;
    } catch {
      globalUploadsMeta = {};
    }
  }

  const stubUploadCandidateSet = new Set<string>();
  for (const [key, meta] of Object.entries(globalUploadsMeta)) {
    if (meta && typeof meta.projectId === 'string' && (stubIdSet.has(meta.projectId) || isTestStubProject(meta.projectId))) {
      stubUploadCandidateSet.add(key);
    }
  }
  if (fs.existsSync(uploadsDir)) {
    for (const file of fs.readdirSync(uploadsDir)) {
      if (file.startsWith('thumbnail-')) {
        const stem = file.replace(/^thumbnail-/, '').replace(/\.[^.]+$/, '');
        if (stubIdSet.has(stem) || isTestStubProject(stem)) {
          stubUploadCandidateSet.add(file);
        }
      }
    }
  }
  for (const file of stubUploadCandidateSet) {
    if (
      fs.existsSync(path.join(uploadsDir, file)) ||
      fs.existsSync(path.join(thumbnailsDir, file)) ||
      file in globalUploadsMeta
    ) {
      stubUploadsDeleted.push(file);
    }
  }

  let foldersCount = 0;
  if (fs.existsSync(foldersJsonPath)) {
    try {
      const rawFolders = JSON.parse(fs.readFileSync(foldersJsonPath, 'utf8'));
      if (Array.isArray(rawFolders)) foldersCount = rawFolders.length;
    } catch {
      foldersCount = 0;
    }
  }

  if (options.dryRun) {
    return {
      dryRun: true,
      dataRoot,
      backupDir: null,
      stubsDeleted,
      migratedProjects,
      orphanedVersionsDeleted,
      stubUploadsDeleted,
      foldersMigrated: foldersCount,
      parityVerifiedCount: 0,
    };
  }

  // Apply mode: create timestamped backup only when there is legacy state to back up or clean.
  const hasWork =
    stubRecords.length > 0 ||
    realRecords.length > 0 ||
    orphanedVersionsDeleted.length > 0 ||
    stubUploadsDeleted.length > 0 ||
    fs.existsSync(foldersJsonPath);

  let backupDir: string | null = null;
  if (hasWork) {
    backupDir = path.join(dataRoot, `_backup-pre-folder-migration-${Date.now()}`);
    fs.mkdirSync(path.join(backupDir, 'projects'), { recursive: true });
    for (const { jsonPath } of realRecords) {
      fs.copyFileSync(jsonPath, path.join(backupDir, 'projects', path.basename(jsonPath)));
    }
    if (fs.existsSync(foldersJsonPath)) {
      fs.copyFileSync(foldersJsonPath, path.join(backupDir, 'folders.json'));
    }
    if (fs.existsSync(uploadsMetaPath)) {
      fs.copyFileSync(uploadsMetaPath, path.join(backupDir, 'uploads-meta.json'));
    }
  }

  // 1. Delete test stubs & orphaned test versions & stub-only uploads.
  for (const { jsonPath } of stubRecords) {
    if (fs.existsSync(jsonPath)) fs.unlinkSync(jsonPath);
  }
  for (const verDir of orphanedVersionsDeleted) {
    const absVer = path.join(versionsDir, verDir);
    if (fs.existsSync(absVer)) {
      fs.rmSync(absVer, { recursive: true, force: true });
    }
  }
  let uploadsMetaDirty = false;
  for (const uploadFile of stubUploadsDeleted) {
    const p1 = path.join(uploadsDir, uploadFile);
    const p2 = path.join(thumbnailsDir, uploadFile);
    if (fs.existsSync(p1)) fs.unlinkSync(p1);
    if (fs.existsSync(p2)) fs.unlinkSync(p2);
    if (uploadFile in globalUploadsMeta) {
      delete globalUploadsMeta[uploadFile];
      uploadsMetaDirty = true;
    }
  }
  if (uploadsMetaDirty) {
    writeJsonAtomicSync(uploadsMetaPath, globalUploadsMeta);
  }
  // Remove stub thumbnails even if only under data/thumbnails/
  if (fs.existsSync(thumbnailsDir)) {
    for (const file of fs.readdirSync(thumbnailsDir)) {
      const stem = file.replace(/^thumbnail-/, '').replace(/\.[^.]+$/, '');
      if (stubIdSet.has(stem) || isTestStubProject(stem)) {
        fs.unlinkSync(path.join(thumbnailsDir, file));
      }
    }
  }

  // 2. Migrate workspace folders into .revyme-workspace/folders/
  const migratedFolders = listWorkspaceFolders(dataRoot);

  // 3. Migrate real + recovery projects with Git initialization & SHA-256 parity check
  const gitBin = realRecords.length > 0 ? resolveRealGitPath() : 'git';
  let parityVerifiedCount = 0;
  for (const { record, jsonPath } of realRecords) {
    migrateSingleProject(record, jsonPath, dataRoot, gitBin, globalUploadsMeta);
    parityVerifiedCount++;
  }

  return {
    dryRun: false,
    dataRoot,
    backupDir,
    stubsDeleted,
    migratedProjects,
    orphanedVersionsDeleted,
    stubUploadsDeleted,
    foldersMigrated: migratedFolders.length,
    parityVerifiedCount,
  };
}

function isDirectCliRun(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(arg)).href;
  } catch {
    return false;
  }
}

if (isDirectCliRun()) {
  const args = new Set(process.argv.slice(2));
  const apply = args.has('--apply');
  const dryRun = args.has('--dry-run') || !apply;
  const customRootIdx = process.argv.indexOf('--data-root');
  const dataRoot = customRootIdx !== -1 ? process.argv[customRootIdx + 1] : undefined;

  const report = migrateDataDirectory({ dataRoot, dryRun });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
