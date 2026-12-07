import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import type { Receipt } from '../packages/automation-core/src/contracts';
import { renameWithRetrySync, sha256Bytes, writeFileAtomicSync, writeJsonAtomicSync, writeTempAndPublishSync } from './fs-atomic';
import {
  deleteFolderProject,
  deleteFolderUpload,
  deleteWorkspaceFolder,
  getFolderProjectBytes,
  getProjectDir,
  isFolderProject,
  listFolderProjects,
  listFolderUploads,
  listWorkspaceFolders,
  readFolderProject,
  readFolderUploadsMeta,
  renameWorkspaceFolder,
  resolveFolderUploadPath,
  saveFolderUpload,
  saveWorkspaceFolder,
  setFolderProjectFolder,
  writeFolderProject,
  writeFolderProjectToDir,
} from './folder-storage';

// Disable sharp cache so Windows file locks on thumbnail files are released immediately after processing
sharp.cache(false);

export interface ProjectFolder {
  id: string;
  name: string;
  createdAt: number;
}

export interface ProjectSummary {
  id: string;
  name: string;
  fileCount: number;
  createdAt: number;
  updatedAt: number;
  folderId?: string | null;
  previewImage?: string | null;
}

export interface ProjectRecord {
  id: string;
  name: string;
  fileCount: number;
  createdAt: number;
  updatedAt: number;
  data: any;
  folderId?: string | null;
  previewImage?: string | null;
  revision?: number;
  receipts?: Record<string, any>;
  duplicateOrigin?: { sourceProjectId: string; operationId: string; planHash: string; receipt: Receipt };
}

export interface ProjectVersionSummary {
  id: string;
  projectId: string;
  branchId: string;
  timestamp: number;
  label?: string;
  source: 'manual' | 'autosave' | 'restore';
  fileCount: number;
  changesSummary?: string;
}

export interface ProjectVersionRecord extends ProjectVersionSummary {
  data: any;
}

/**
 * Resolve data directory paths.
 * Default: ./data relative to current working directory, or REVYME_DATA_DIR env var.
 */
export function getDataDirs(customRoot?: string) {
  if (
    !customRoot &&
    !process.env.REVYME_DATA_DIR &&
    process.env.VITEST === 'true' &&
    process.env.REVYME_ALLOW_REAL_DATA_IN_TEST !== '1'
  ) {
    throw new Error(
      'REFUSING_UNISOLATED_TEST_DATA_DIR: Tests must pass customRoot or set process.env.REVYME_DATA_DIR to a temp directory.'
    );
  }
  const root = customRoot || process.env.REVYME_DATA_DIR || path.resolve(process.cwd(), 'data');
  const projectsDir = path.join(root, 'projects');
  const uploadsDir = path.join(root, 'uploads');
  const thumbnailsDir = path.join(root, 'thumbnails');
  const foldersFile = path.join(root, 'folders.json');
  const versionsDir = path.join(root, 'versions');
  const uploadsMetaFile = path.join(root, 'uploads-meta.json');

  if (!fs.existsSync(projectsDir)) {
    fs.mkdirSync(projectsDir, { recursive: true });
  }
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  if (!fs.existsSync(thumbnailsDir)) {
    fs.mkdirSync(thumbnailsDir, { recursive: true });
  }
  if (!fs.existsSync(versionsDir)) {
    fs.mkdirSync(versionsDir, { recursive: true });
  }

  return { root, projectsDir, uploadsDir, thumbnailsDir, foldersFile, versionsDir, uploadsMetaFile };
}

/**
 * List all projects from the filesystem (folder projects + unmigrated legacy .json projects).
 */
export function listProjects(customRoot?: string): ProjectSummary[] {
  const { projectsDir } = getDataDirs(customRoot);
  const folderSummaries = listFolderProjects(customRoot);
  const seenIds = new Set(folderSummaries.map((s) => s.id));
  const summaries: ProjectSummary[] = [...folderSummaries];

  const files = fs.readdirSync(projectsDir);
  for (const file of files) {
    if (!file.endsWith('.json') || file.includes('.tmp.')) continue;
    const filePath = path.join(projectsDir, file);
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const parsed = JSON.parse(raw);
      const id = parsed.id || file.replace(/\.json$/, '');
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      summaries.push({
        id,
        name: parsed.name || 'Untitled Website',
        fileCount: parsed.fileCount ?? (parsed.data?.files ? Object.keys(parsed.data.files).length : 0),
        createdAt: parsed.createdAt || Date.now(),
        updatedAt: parsed.updatedAt || Date.now(),
        folderId: parsed.folderId ?? null,
        previewImage: parsed.previewImage ?? parsed.data?.previewImage ?? null,
      });
    } catch (err) {
      console.error(`[Revyme Storage] Failed to read project ${file}:`, err);
    }
  }

  // Sort newest first
  return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Get full project by ID.
 */
export function getProject(id: string, customRoot?: string): ProjectRecord | null {
  if (isFolderProject(id, customRoot)) {
    return readFolderProject(id, customRoot);
  }

  const { projectsDir } = getDataDirs(customRoot);
  const safeId = sanitizeId(id);
  const filePath = path.join(projectsDir, `${safeId}.json`);

  if (!fs.existsSync(filePath)) {
    return null;
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    return {
      id: parsed.id || safeId,
      name: parsed.name || 'Untitled Website',
      fileCount: parsed.fileCount ?? (parsed.data?.files ? Object.keys(parsed.data.files).length : 0),
      createdAt: parsed.createdAt || Date.now(),
      updatedAt: parsed.updatedAt || Date.now(),
      data: parsed.data || null,
      folderId: parsed.folderId ?? null,
      previewImage: parsed.previewImage ?? parsed.data?.previewImage ?? null,
      revision: typeof parsed.revision === 'number' ? parsed.revision : 1,
      receipts: parsed.receipts || {},
      duplicateOrigin: parsed.duplicateOrigin,
    };
  } catch (err) {
    console.error(`[Revyme Storage] Error loading project ${safeId}:`, err);
    return null;
  }
}

/**
 * Save project data to disk atomically (folder-backed by default, legacy .json only for existing legacy projects or explicit storageMode: 'legacy').
 */
export function saveProject(
  id: string,
  data: any,
  name?: string,
  customRoot?: string,
  folderId?: string | null,
  previewImage?: string | null,
  baseRevision?: number | null,
  options?: { expectedBranch?: string; storageMode?: 'folder' | 'legacy' }
): ProjectRecord {
  const { projectsDir } = getDataDirs(customRoot);
  const safeId = sanitizeId(id);
  const filePath = path.join(projectsDir, `${safeId}.json`);
  const folderExists = isFolderProject(safeId, customRoot);
  const legacyExists = fs.existsSync(filePath);
  const useLegacy = !folderExists && (legacyExists || options?.storageMode === 'legacy');

  let createdAt = Date.now();
  let existingName = 'Untitled Website';
  let existingFolderId: string | null = null;
  let existingPreviewImage: string | null = null;
  let existingRevision = 1;
  let existingReceipts: Record<string, any> = {};
  let existingDuplicateOrigin: ProjectRecord['duplicateOrigin'];
  let requiresRevision = false;

  if (folderExists) {
    const existing = readFolderProject(safeId, customRoot);
    if (existing) {
      if (existing.createdAt) createdAt = existing.createdAt;
      if (existing.name) existingName = existing.name;
      if (existing.folderId !== undefined) existingFolderId = existing.folderId;
      if (existing.previewImage !== undefined) existingPreviewImage = existing.previewImage;
      if (typeof existing.revision === 'number') {
        existingRevision = existing.revision;
        requiresRevision = true;
      }
      if (existing.receipts) existingReceipts = existing.receipts;
      existingDuplicateOrigin = existing.duplicateOrigin;
    }
  } else if (legacyExists) {
    try {
      const existing = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (existing.createdAt) createdAt = existing.createdAt;
      if (existing.name) existingName = existing.name;
      if (existing.folderId !== undefined) existingFolderId = existing.folderId;
      if (existing.previewImage !== undefined) existingPreviewImage = existing.previewImage;
      if (typeof existing.revision === 'number') {
        existingRevision = existing.revision;
        requiresRevision = true;
      }
      if (existing.receipts) existingReceipts = existing.receipts;
      existingDuplicateOrigin = existing.duplicateOrigin;
    } catch {
      // ignore read error on overwrite
    }
  }

  if (requiresRevision || (baseRevision !== undefined && baseRevision !== null)) {
    if (baseRevision !== existingRevision) {
      const err: any = new Error(
        `REVISION_CONFLICT: Base revision ${baseRevision} does not match current server revision ${existingRevision}`
      );
      err.code = 'REVISION_CONFLICT';
      err.status = 409;
      err.currentRevision = existingRevision;
      throw err;
    }
  }

  const finalName = (name && name.trim()) ? name.trim() : existingName;
  const finalFolderId = folderId !== undefined ? folderId : existingFolderId;
  const finalPreviewImage = previewImage !== undefined ? previewImage : existingPreviewImage;
  const fileCount = data?.files ? Object.keys(data.files).length : 0;
  const updatedAt = Date.now();
  const nextRevision = existingRevision + 1;

  const record: ProjectRecord = {
    id: safeId,
    name: finalName,
    fileCount,
    createdAt,
    updatedAt,
    data,
    folderId: finalFolderId,
    previewImage: finalPreviewImage,
    revision: nextRevision,
    receipts: existingReceipts,
    ...(existingDuplicateOrigin ? { duplicateOrigin: existingDuplicateOrigin } : {}),
  };

  if (useLegacy) {
    // Atomic write via temp file
    writeJsonAtomicSync(filePath, record);
    return record;
  }

  writeFolderProject(record, customRoot, { expectedBranch: options?.expectedBranch });
  return record;
}

/**
 * Save or update project thumbnail image.
 */
export function saveProjectThumbnail(
  id: string,
  dataUrl: string,
  customRoot?: string
): ProjectRecord | null {
  const { uploadsDir, projectsDir } = getDataDirs(customRoot);
  const safeId = sanitizeId(id);
  const project = getProject(id, customRoot);
  if (!project) return null;

  const isFolder = isFolderProject(safeId, customRoot);
  let previewUrl = dataUrl;

  const match = dataUrl.match(/^data:image\/([a-zA-Z+]+);base64,(.+)$/);
  if (match) {
    const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
    const buffer = Buffer.from(match[2], 'base64');
    const filename = `thumbnail-${safeId}.${ext}`;
    const destDir = isFolder ? path.join(getProjectDir(safeId, customRoot), 'public', 'uploads') : uploadsDir;
    const filePath = path.join(destDir, filename);
    const nextHash = sha256Bytes(buffer);
    let unchanged = false;
    if (fs.existsSync(filePath)) {
      try {
        unchanged = sha256Bytes(fs.readFileSync(filePath)) === nextHash;
      } catch {
        unchanged = false;
      }
    }
    if (!unchanged) {
      writeFileAtomicSync(filePath, buffer);
    }
    previewUrl =
      unchanged && project.previewImage
        ? project.previewImage
        : `/api/uploads/${filename}?t=${Date.now()}`;
  }

  const record: ProjectRecord = {
    ...project,
    previewImage: previewUrl,
    updatedAt: Date.now(),
  };

  if (isFolder) {
    writeFolderProject(record, customRoot);
    return record;
  }

  const filePath = path.join(projectsDir, `${safeId}.json`);
  writeJsonAtomicSync(filePath, record);
  return record;
}

/**
 * Delete a project by ID (folder project and/or legacy .json).
 */
export function deleteProject(id: string, customRoot?: string): boolean {
  const { root, projectsDir, versionsDir, uploadsDir, thumbnailsDir } = getDataDirs(customRoot);
  const safeId = sanitizeId(id);
  const filePath = path.join(projectsDir, `${safeId}.json`);
  const isFolder = isFolderProject(safeId, customRoot);
  const hasLegacy = fs.existsSync(filePath);

  if (!isFolder && !hasLegacy) {
    return false;
  }

  // Collect folder upload filenames before removing projectDir so cached WebP thumbnails are also purged
  const folderUploadNames: string[] = [];
  if (isFolder) {
    const pubUploads = path.join(getProjectDir(safeId, customRoot), 'public', 'uploads');
    if (fs.existsSync(pubUploads)) {
      try {
        for (const fn of fs.readdirSync(pubUploads)) {
          folderUploadNames.push(fn);
        }
      } catch {
        // ignore
      }
    }
    deleteFolderProject(safeId, customRoot);
  }

  if (hasLegacy) {
    fs.unlinkSync(filePath);
  }

  const workspaceEntry = path.join(projectsDir, '.revyme-workspace', 'projects', `${safeId}.json`);
  if (fs.existsSync(workspaceEntry)) {
    try { fs.unlinkSync(workspaceEntry); } catch {}
  }

  const projectVersionsDir = path.join(versionsDir, safeId);
  if (fs.existsSync(projectVersionsDir)) {
    try {
      fs.rmSync(projectVersionsDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }

  for (const buildsSubdir of ['builds', '.ephemeral-builds']) {
    const buildsBase = path.resolve(root, buildsSubdir);
    const projectBuildDir = path.resolve(buildsBase, safeId);
    if (
      safeId &&
      projectBuildDir !== buildsBase &&
      projectBuildDir.startsWith(buildsBase + path.sep) &&
      fs.existsSync(projectBuildDir)
    ) {
      try {
        fs.rmSync(projectBuildDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }

  // Clean up cached thumbnails for folder project's public/uploads
  for (const fn of folderUploadNames) {
    const thumbCache = path.join(thumbnailsDir, `${fn}.webp`);
    if (fs.existsSync(thumbCache)) {
      try { fs.unlinkSync(thumbCache); } catch {}
    }
  }

  // Also clean up thumbnail file if exists in legacy uploadsDir
  try {
    for (const ext of ['png', 'jpg', 'jpeg', 'webp']) {
      const thumbUpload = path.join(uploadsDir, `thumbnail-${safeId}.${ext}`);
      if (fs.existsSync(thumbUpload)) {
        try { fs.unlinkSync(thumbUpload); } catch {}
      }
      const thumbCache = path.join(thumbnailsDir, `thumbnail-${safeId}.${ext}.webp`);
      if (fs.existsSync(thumbCache)) {
        try { fs.unlinkSync(thumbCache); } catch {}
      }
    }
  } catch {
    // ignore
  }

  // Clean up any uploaded assets tagged to this project in legacy uploadsDir
  try {
    const meta = readUploadsMeta(customRoot);
    let metaChanged = false;
    for (const [fn, item] of Object.entries(meta)) {
      if (item.projectId === id || item.projectId === safeId) {
        const uPath = path.join(uploadsDir, fn);
        if (fs.existsSync(uPath)) {
          try { fs.unlinkSync(uPath); } catch {}
        }
        const tPath = path.join(thumbnailsDir, `${fn}.webp`);
        if (fs.existsSync(tPath)) {
          try { fs.unlinkSync(tPath); } catch {}
        }
        delete meta[fn];
        metaChanged = true;
      }
    }
    if (metaChanged) {
      writeUploadsMeta(meta, customRoot);
    }
  } catch {
    // ignore
  }

  return true;
}

/**
 * Delete multiple projects by ID.
 */
export function deleteProjects(
  ids: string[],
  customRoot?: string
): { deleted: string[]; failed: string[] } {
  const deleted: string[] = [];
  const failed: string[] = [];
  for (const id of ids) {
    if (deleteProject(id, customRoot)) {
      deleted.push(id);
    } else {
      failed.push(id);
    }
  }
  return { deleted, failed };
}


/**
 * Duplicate an existing project (supports both folder-backed and legacy .json projects).
 */
export function duplicateProject(
  sourceId: string,
  newName?: string,
  customRoot?: string,
  options?: {
    targetId: string;
    baseRevision: number;
    folderId?: string | null;
    origin: NonNullable<ProjectRecord['duplicateOrigin']>;
    storageMode?: 'folder' | 'legacy';
  }
): ProjectRecord | null {
  const source = getProject(sourceId, customRoot);
  if (!source) return null;

  const newId = options?.targetId ?? `proj-${crypto.randomUUID()}`;
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(newId) || newId === source.id) throw new Error('Invalid duplicate project id');
  if (options && source.revision !== options.baseRevision) throw new Error('REVISION_CONFLICT: Source project changed before duplication');
  const duplicateName = newName || `${source.name} (Copy)`;
  const { uploadsDir, uploadsMetaFile, projectsDir } = getDataDirs(customRoot);
  const targetLegacyPath = path.join(projectsDir, `${newId}.json`);
  const targetProjectDir = getProjectDir(newId, customRoot);
  if (fs.existsSync(targetLegacyPath) || fs.existsSync(targetProjectDir)) {
    throw new Error('PROJECT_ALREADY_EXISTS: Duplicate target already exists');
  }

  const sourceIsFolder = isFolderProject(sourceId, customRoot);
  const targetIsLegacy = options?.storageMode === 'legacy' || (!sourceIsFolder && Boolean(options));

  const meta = readUploadsMeta(customRoot);
  const sourceFolderMeta = sourceIsFolder
    ? readFolderUploadsMeta(getProjectDir(sourceId, customRoot), sanitizeId(sourceId))
    : {};
  const referenced = new Set<string>();
  const scan = (value: unknown): void => {
    if (typeof value === 'string') {
      for (const match of value.matchAll(/\/(?:api\/)?uploads\/(?:thumb\/)?([a-zA-Z0-9_.-]+)/g)) referenced.add(match[1]);
    } else if (Array.isArray(value)) value.forEach(scan);
    else if (value && typeof value === 'object') Object.values(value).forEach(scan);
  };
  scan(source.data);
  scan(source.previewImage);
  if (sourceIsFolder) {
    const sourcePubUploads = path.join(getProjectDir(sourceId, customRoot), 'public', 'uploads');
    if (fs.existsSync(sourcePubUploads)) {
      for (const fn of fs.readdirSync(sourcePubUploads)) {
        if (!/\.tmp\.\d+\.[0-9a-f-]+$/i.test(fn)) {
          referenced.add(fn);
        }
      }
    }
  }
  for (const [filename, info] of Object.entries(meta)) if (info.projectId === source.id) referenced.add(filename);

  const remap = new Map<string, string>();
  const rewrite = (value: any, jsonFile = false): any => {
    if (typeof value === 'string') {
      if (remap.has(value)) return remap.get(value)!;
      const rewritten = value.replace(/(\/(?:api\/)?uploads\/(?:thumb\/)?)([a-zA-Z0-9_.-]+)/g,
        (match, prefix: string, filename: string) => remap.has(filename) ? prefix + remap.get(filename) : match);
      if (jsonFile) {
        try {
          JSON.parse(rewritten);
          return rewritten.replace(/"(?:\\.|[^"\\])*"/g, token => {
            const decoded = JSON.parse(token);
            return remap.has(decoded) ? JSON.stringify(remap.get(decoded)) : token;
          });
        } catch { /* retain non-JSON content unchanged apart from URLs */ }
      }
      return rewritten;
    }
    if (Array.isArray(value)) return value.map(item => rewrite(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewrite(item, key.endsWith('.json'))]));
    return value;
  };

  if (!targetIsLegacy) {
    const stagingDir = path.join(projectsDir, `.revyme-tmp-dup-${newId}-${process.pid}-${crypto.randomUUID()}`);
    const stagingUploadsDir = path.join(stagingDir, 'public', 'uploads');
    const stagingUploadsMeta: Record<string, UploadMeta> = {};
    const videoExts = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogg']);

    try {
      for (const filename of referenced) {
        const from = getUploadFilePath(filename, customRoot, source.id);
        if (!from || !fs.existsSync(from)) throw new Error(`Cannot duplicate missing uploaded asset: ${filename}`);
        const stableId = options ? crypto.createHash('sha256')
          .update(JSON.stringify([source.id, newId, options.origin.operationId, options.origin.planHash, filename])).digest('hex').slice(0, 32)
          : crypto.randomUUID();
        const target = filename.startsWith(`thumbnail-${source.id}.`)
          ? `thumbnail-${newId}${path.extname(filename)}`
          : `copy-${stableId}${path.extname(filename)}`;
        fs.mkdirSync(stagingUploadsDir, { recursive: true });
        const to = path.join(stagingUploadsDir, target);
        fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
        remap.set(filename, target);

        const ext = path.extname(target).toLowerCase();
        const stat = fs.statSync(to);
        const info = sourceFolderMeta[filename] ?? meta[filename];
        stagingUploadsMeta[target] = {
          key: target,
          filename: target,
          projectId: newId,
          originalName: info?.originalName || filename,
          size: stat.size,
          type: info?.type || (videoExts.has(ext) ? 'video' : 'image'),
          createdAt: new Date().toISOString(),
        };
      }

      const duplicateData = rewrite(source.data);
      const duplicateFolder = options?.folderId === undefined ? source.folderId ?? null : options.folderId;
      if (options && getProject(sourceId, customRoot)?.revision !== options.baseRevision) {
        throw new Error('REVISION_CONFLICT: Source project changed during duplication');
      }

      const now = Date.now();
      const record: ProjectRecord = {
        id: newId,
        name: duplicateName,
        fileCount: Object.keys(duplicateData?.files ?? {}).length,
        createdAt: now,
        updatedAt: now,
        data: duplicateData,
        folderId: duplicateFolder,
        previewImage: rewrite(source.previewImage),
        revision: options ? 1 : 2,
        receipts: {},
        ...(options ? { duplicateOrigin: options.origin } : {}),
      };

      writeFolderProjectToDir(stagingDir, record, customRoot, { skipWorkspaceEntry: true });
      if (Object.keys(stagingUploadsMeta).length > 0) {
        writeJsonAtomicSync(path.join(stagingDir, '.revyme', 'local', 'uploads-meta.json'), stagingUploadsMeta);
      }

      renameWithRetrySync(stagingDir, targetProjectDir, (src, dst) => {
        if (fs.existsSync(dst)) {
          const err: any = new Error(`EEXIST: target project already exists: ${dst}`);
          err.code = 'EEXIST';
          throw err;
        }
        try {
          fs.renameSync(src, dst);
        } catch (err: any) {
          if (fs.existsSync(dst)) {
            const eexist: any = new Error(`EEXIST: target project already exists: ${dst}`);
            eexist.code = 'EEXIST';
            throw eexist;
          }
          throw err;
        }
      });

      setFolderProjectFolder(newId, duplicateFolder, customRoot);
      return record;
    } finally {
      if (fs.existsSync(stagingDir)) {
        try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
      }
    }
  }

  const copied: string[] = [];
  let metadataWritten = false;
  const writeMetaAtomically = () => {
    writeJsonAtomicSync(uploadsMetaFile, meta);
  };
  try {
    for (const filename of referenced) {
      const info = sourceFolderMeta[filename] ?? meta[filename];
      const from = getUploadFilePath(filename, customRoot, source.id);
      if (!info || !from || !fs.existsSync(from)) throw new Error(`Cannot duplicate missing uploaded asset: ${filename}`);
      const stableId = options ? crypto.createHash('sha256')
        .update(JSON.stringify([source.id, newId, options.origin.operationId, options.origin.planHash, filename])).digest('hex').slice(0, 32)
        : crypto.randomUUID();
      const target = filename.startsWith(`thumbnail-${source.id}.`)
        ? `thumbnail-${newId}${path.extname(filename)}`
        : `copy-${stableId}${path.extname(filename)}`;
      const to = path.join(uploadsDir, target);
      try {
        fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      } catch (err) {
        // An interrupted attempt can have copied the same deterministic
        // asset before publishing the target project. Reuse it only if exact.
        if (!options || (err as NodeJS.ErrnoException).code !== 'EEXIST' ||
            !fs.readFileSync(from).equals(fs.readFileSync(to))) throw err;
      }
      copied.push(target);
      remap.set(filename, target);
      meta[target] = { ...info, key: target, filename: target, projectId: newId, createdAt: new Date().toISOString() };
    }
    if (copied.length) {
      writeMetaAtomically();
      metadataWritten = true;
    }
    const duplicateData = rewrite(source.data);
    const duplicateFolder = options?.folderId === undefined ? source.folderId ?? null : options.folderId;
    if (!options) return saveProject(newId, duplicateData, duplicateName, customRoot, duplicateFolder, rewrite(source.previewImage), undefined, { storageMode: 'legacy' });
    if (getProject(sourceId, customRoot)?.revision !== options.baseRevision) throw new Error('REVISION_CONFLICT: Source project changed during duplication');
    const now = Date.now();
    const record: ProjectRecord = { id: newId, name: duplicateName, fileCount: Object.keys(duplicateData?.files ?? {}).length,
      createdAt: now, updatedAt: now, data: duplicateData, folderId: duplicateFolder,
      previewImage: rewrite(source.previewImage), revision: 1, receipts: {}, duplicateOrigin: options.origin };
    writeTempAndPublishSync(
      targetLegacyPath,
      JSON.stringify(record, null, 2),
      (tmpPath) => {
        fs.linkSync(tmpPath, targetLegacyPath); // publish without ever overwriting an existing project
      },
      'utf8'
    );
    return record;
  } catch (error) {
    for (const filename of copied) delete meta[filename];
    let rollbackError: unknown;
    if (metadataWritten) {
      try { writeMetaAtomically(); } catch (err) { rollbackError = err; }
    }
    for (const filename of copied) {
      try { fs.unlinkSync(path.join(uploadsDir, filename)); } catch { /* preserve the original error */ }
    }
    if (rollbackError) throw new Error(`Project duplication failed: ${String(error)}; metadata rollback failed: ${String(rollbackError)}`);
    throw error;
  }
}

/**
 * List all folders from `.revyme-workspace/folders/` (auto-importing legacy `folders.json` once if needed).
 */
export function listFolders(customRoot?: string): ProjectFolder[] {
  return listWorkspaceFolders(customRoot);
}

/**
 * Save a new folder to `.revyme-workspace/folders/`.
 */
export function saveFolder(name: string, customRoot?: string): ProjectFolder {
  return saveWorkspaceFolder(name, customRoot);
}

/**
 * Rename an existing folder in `.revyme-workspace/folders/`.
 */
export function renameFolder(id: string, name: string, customRoot?: string): ProjectFolder | null {
  return renameWorkspaceFolder(id, name, customRoot);
}

/**
 * Delete a folder and unassign all folder-backed and legacy projects in it.
 */
export function deleteFolder(id: string, customRoot?: string): boolean {
  if (!deleteWorkspaceFolder(id, customRoot)) return false;

  const { projectsDir } = getDataDirs(customRoot);

  // Unassign folder-backed projects
  for (const proj of listFolderProjects(customRoot)) {
    if (proj.folderId === id) {
      setFolderProjectFolder(proj.id, null, customRoot);
    }
  }

  // Unassign legacy .json projects that belonged to this folder
  try {
    const files = fs.readdirSync(projectsDir);
    for (const file of files) {
      if (!file.endsWith('.json') || file.includes('.tmp.')) continue;
      const filePath = path.join(projectsDir, file);
      try {
        const raw = fs.readFileSync(filePath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed.folderId === id) {
          parsed.folderId = null;
          writeJsonAtomicSync(filePath, parsed);
        }
      } catch {
        // ignore single file error
      }
    }
  } catch {
    // ignore
  }

  return true;
}

/**
 * Update a project's assigned folder.
 */
export function setProjectFolder(
  projectId: string,
  folderId: string | null,
  customRoot?: string
): boolean {
  if (isFolderProject(projectId, customRoot)) {
    return setFolderProjectFolder(projectId, folderId, customRoot);
  }

  const { projectsDir } = getDataDirs(customRoot);
  const safeId = sanitizeId(projectId);
  const filePath = path.join(projectsDir, `${safeId}.json`);

  if (!fs.existsSync(filePath)) {
    return false;
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    parsed.folderId = folderId;
    parsed.updatedAt = Date.now();
    writeJsonAtomicSync(filePath, parsed);
    return true;
  } catch (err) {
    console.error(`[Revyme Storage] Error updating project folder for ${safeId}:`, err);
    return false;
  }
}

export interface UploadMeta {
  key: string;
  filename: string;
  projectId: string;
  originalName?: string;
  size: number;
  type: 'image' | 'video';
  createdAt: string;
}

/**
 * Read uploads-meta.json and auto-index any unindexed files found in uploadsDir.
 */
export function readUploadsMeta(customRoot?: string): Record<string, UploadMeta> {
  const { uploadsMetaFile, uploadsDir, projectsDir } = getDataDirs(customRoot);
  let meta: Record<string, UploadMeta> = {};
  if (fs.existsSync(uploadsMetaFile)) {
    try {
      meta = JSON.parse(fs.readFileSync(uploadsMetaFile, 'utf-8')) || {};
    } catch {
      meta = {};
    }
  }

  // Auto-index existing/unindexed files in uploadsDir
  if (fs.existsSync(uploadsDir)) {
    let changed = false;
    const files = fs.readdirSync(uploadsDir);
    const videoExts = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogg']);

    let projectCache: Array<{ id: string; content: string }> | null = null;
    const getProjects = () => {
      if (!projectCache) {
        projectCache = [];
        if (fs.existsSync(projectsDir)) {
          const pFiles = fs.readdirSync(projectsDir);
          for (const pf of pFiles) {
            if (!pf.endsWith('.json') || pf.includes('.tmp.')) continue;
            try {
              const content = fs.readFileSync(path.join(projectsDir, pf), 'utf-8');
              const pId = pf.replace(/\.json$/, '');
              projectCache.push({ id: pId, content });
            } catch {}
          }
        }
      }
      return projectCache;
    };

    for (const file of files) {
      if (meta[file] || /\.tmp\.\d+\.[0-9a-f-]+$/i.test(file)) continue;
      const fullPath = path.join(uploadsDir, file);
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        const ext = path.extname(file).toLowerCase();
        const isVideo = videoExts.has(ext);

        let assignedProject = 'local';
        if (file.startsWith('thumbnail-')) {
          const match = file.replace(/^thumbnail-/, '').replace(/\.[^.]+$/, '');
          if (match) assignedProject = match;
        } else {
          const projs = getProjects();
          for (const p of projs) {
            if (p.content.includes(file)) {
              assignedProject = p.id;
              break;
            }
          }
        }

        meta[file] = {
          key: file,
          filename: file,
          projectId: assignedProject,
          originalName: file,
          size: stat.size,
          type: isVideo ? 'video' : 'image',
          createdAt: stat.mtime.toISOString(),
        };
        changed = true;
      } catch {}
    }

    if (changed) {
      try {
        writeJsonAtomicSync(uploadsMetaFile, meta);
      } catch {}
    }
  }

  return meta;
}

export function writeUploadsMeta(meta: Record<string, UploadMeta>, customRoot?: string): void {
  const { uploadsMetaFile } = getDataDirs(customRoot);
  try {
    writeJsonAtomicSync(uploadsMetaFile, meta);
  } catch (err) {
    console.error('[Revyme Storage] Failed to write uploads-meta.json:', err);
  }
}

/**
 * Save an uploaded file to disk and record its projectId.
 */
export function saveUpload(
  originalFilename: string,
  buffer: Buffer,
  customRoot?: string,
  projectId = 'local'
): { filename: string; url: string; size: number; key: string; thumbnailUrl?: string } {
  if (projectId && projectId !== 'local' && isFolderProject(projectId, customRoot)) {
    const res = saveFolderUpload(projectId, originalFilename, buffer, false, customRoot);
    if (res.thumbnailUrl) {
      ensureThumbnail(res.filename, customRoot, projectId).catch(() => {});
    }
    return res;
  }

  const { uploadsDir } = getDataDirs(customRoot);
  const safeBase = path.basename(originalFilename).replace(/[^a-zA-Z0-9._-]/g, '_');
  const ext = path.extname(safeBase) || '.bin';
  const nameWithoutExt = path.basename(safeBase, ext);
  const uniquePrefix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const filename = `${uniquePrefix}-${nameWithoutExt}${ext}`;
  const filePath = path.join(uploadsDir, filename);

  writeFileAtomicSync(filePath, buffer);

  const videoExts = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogg']);
  const isVideo = videoExts.has(ext.toLowerCase());
  const meta = readUploadsMeta(customRoot);
  meta[filename] = {
    key: filename,
    filename,
    projectId: projectId || 'local',
    originalName: originalFilename,
    size: buffer.length,
    type: isVideo ? 'video' : 'image',
    createdAt: new Date().toISOString(),
  };
  writeUploadsMeta(meta, customRoot);

  if (!isVideo) {
    ensureThumbnail(filename, customRoot).catch(() => {});
  }

  return {
    filename,
    url: `/api/uploads/${filename}`,
    thumbnailUrl: isVideo ? undefined : `/api/uploads/thumb/${filename}`,
    size: buffer.length,
    key: filename,
  };
}

/**
 * Save an uploaded file with its exact filename (used during bundle import).
 */
export function saveUploadExact(
  filename: string,
  buffer: Buffer,
  customRoot?: string,
  projectId = 'local'
): { filename: string; url: string; thumbnailUrl?: string; size: number; key: string } {
  if (projectId && projectId !== 'local' && isFolderProject(projectId, customRoot)) {
    const res = saveFolderUpload(projectId, filename, buffer, true, customRoot);
    if (res.thumbnailUrl) {
      ensureThumbnail(res.filename, customRoot, projectId).catch(() => {});
    }
    return res;
  }

  const { uploadsDir } = getDataDirs(customRoot);
  const safeName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_');
  const filePath = path.join(uploadsDir, safeName);

  writeFileAtomicSync(filePath, buffer);

  const ext = path.extname(safeName).toLowerCase();
  const videoExts = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogg']);
  const isVideo = videoExts.has(ext);
  const meta = readUploadsMeta(customRoot);
  meta[safeName] = {
    key: safeName,
    filename: safeName,
    projectId: projectId || 'local',
    originalName: safeName,
    size: buffer.length,
    type: isVideo ? 'video' : 'image',
    createdAt: new Date().toISOString(),
  };
  writeUploadsMeta(meta, customRoot);

  if (!isVideo) {
    ensureThumbnail(safeName, customRoot).catch(() => {});
  }

  return {
    filename: safeName,
    url: `/api/uploads/${safeName}`,
    thumbnailUrl: isVideo ? undefined : `/api/uploads/thumb/${safeName}`,
    size: buffer.length,
    key: safeName,
  };
}

/**
 * Get upload file path if it exists safely (checks folder project `public/uploads/` first, then legacy `uploads/`).
 */
export function getUploadFilePath(filename: string, customRoot?: string, projectId?: string): string | null {
  const folderUpload = resolveFolderUploadPath(filename, customRoot, projectId);
  if (folderUpload) {
    return folderUpload;
  }

  const { uploadsDir } = getDataDirs(customRoot);
  const safeName = path.basename(filename.split(/[?#]/)[0]);
  const fullPath = path.join(uploadsDir, safeName);

  if (fs.existsSync(fullPath)) {
    return fullPath;
  }
  return null;
}

/**
 * Get cached thumbnail file path if it exists on disk.
 */
export function getThumbnailFilePath(filename: string, customRoot?: string): string | null {
  const { thumbnailsDir } = getDataDirs(customRoot);
  const safeName = path.basename(filename.split(/[?#]/)[0]);
  const thumbPath = path.join(thumbnailsDir, `${safeName}.webp`);

  if (fs.existsSync(thumbPath)) {
    return thumbPath;
  }
  return null;
}

/**
 * Generate (if needed) and return the absolute filesystem path to the thumbnail for the given file.
 * Returns null if the original file does not exist or if image processing fails (e.g. SVG or corrupt image).
 */
export async function ensureThumbnail(filename: string, customRoot?: string, projectId?: string): Promise<string | null> {
  const { thumbnailsDir } = getDataDirs(customRoot);
  const safeName = path.basename(filename.split(/[?#]/)[0]);
  const originalPath = getUploadFilePath(safeName, customRoot, projectId);

  if (!originalPath || !fs.existsSync(originalPath)) {
    return null;
  }

  const thumbName = `${safeName}.webp`;
  const thumbPath = path.join(thumbnailsDir, thumbName);

  if (fs.existsSync(thumbPath)) {
    return thumbPath;
  }

  const tmpPath = path.join(thumbnailsDir, `${thumbName}.tmp.${process.pid}.${crypto.randomUUID()}`);
  try {
    // Decode from memory so Sharp does not keep the source file locked while a
    // project or asset is deleted on Windows.
    const original = fs.readFileSync(originalPath);
    await sharp(original, { failOnError: false } as any)
      .rotate()
      .resize(240, 240, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .toFile(tmpPath);

    if (!fs.existsSync(originalPath)) {
      fs.unlinkSync(tmpPath);
      return null;
    }
    fs.renameSync(tmpPath, thumbPath);
    return thumbPath;
  } catch {
    if (fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
    if (fs.existsSync(thumbPath)) {
      return thumbPath;
    }
    return null;
  }
}

export interface UploadRecord {
  key: string;
  url: string;
  thumbnailUrl?: string;
  name: string;
  size: number;
  type: 'image' | 'video';
  createdAt: string;
  projectId?: string;
}

export function listUploads(type?: 'image' | 'video', customRoot?: string, projectId?: string): UploadRecord[] {
  const { uploadsDir } = getDataDirs(customRoot);
  const records: UploadRecord[] = [];
  const seenKeys = new Set<string>();

  if (projectId) {
    if (isFolderProject(projectId, customRoot)) {
      for (const rec of listFolderUploads(projectId, type, customRoot)) {
        seenKeys.add(rec.key);
        records.push(rec);
      }
    }
  } else {
    for (const proj of listFolderProjects(customRoot)) {
      for (const rec of listFolderUploads(proj.id, type, customRoot)) {
        if (!seenKeys.has(rec.key)) {
          seenKeys.add(rec.key);
          records.push(rec);
        }
      }
    }
  }

  if (fs.existsSync(uploadsDir)) {
    const meta = readUploadsMeta(customRoot);
    const files = fs.readdirSync(uploadsDir);
    const videoExts = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogg']);
    for (const file of files) {
      // Project preview screenshots for dashboard cards must not appear in project media manager
      if (file.startsWith('thumbnail-') || /\.tmp\.\d+\.[0-9a-f-]+$/i.test(file) || seenKeys.has(file)) continue;
      const filePath = path.join(uploadsDir, file);
      try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) continue;
        const fileMeta = meta[file];
        const fileProjectId = fileMeta?.projectId || 'local';
        if (projectId && fileProjectId !== projectId) continue;

        const ext = path.extname(file).toLowerCase();
        const isVideo = videoExts.has(ext);
        const fileType: 'image' | 'video' = isVideo ? 'video' : 'image';
        if (type && fileType !== type) continue;
        records.push({
          key: file,
          url: `/api/uploads/${file}`,
          thumbnailUrl: fileType === 'image' ? `/api/uploads/thumb/${file}` : undefined,
          name: fileMeta?.originalName || file,
          size: stat.size,
          type: fileType,
          createdAt: fileMeta?.createdAt || stat.mtime.toISOString(),
          projectId: fileProjectId,
        });
      } catch {
        // ignore
      }
    }
  }
  return records.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

export function deleteUpload(filename: string, customRoot?: string, projectId?: string): boolean {
  const { uploadsDir, thumbnailsDir } = getDataDirs(customRoot);
  const safeName = path.basename(filename.split(/[?#]/)[0]);
  const filePath = path.join(uploadsDir, safeName);
  const thumbPath = path.join(thumbnailsDir, `${safeName}.webp`);
  let deleted = deleteFolderUpload(safeName, customRoot, projectId);
  if (fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
      deleted = true;
    } catch {
      // ignore
    }
  }
  if (fs.existsSync(thumbPath)) {
    try {
      fs.unlinkSync(thumbPath);
    } catch {
      // ignore
    }
  }
  const meta = readUploadsMeta(customRoot);
  if (meta[safeName]) {
    delete meta[safeName];
    writeUploadsMeta(meta, customRoot);
    deleted = true;
  }
  return deleted;
}

export function getStorageInfo(customRoot?: string, projectId?: string): { used: number; limit: number; total: number; percentage: number } {
  const { uploadsDir, projectsDir } = getDataDirs(customRoot);
  let totalBytes = 0;
  const limit = 10 * 1024 * 1024 * 1024; // 10 GB

  if (projectId) {
    totalBytes += getFolderProjectBytes(projectId, customRoot);
    const meta = readUploadsMeta(customRoot);
    for (const [fn, item] of Object.entries(meta)) {
      if (item.projectId === projectId) {
        const p = path.join(uploadsDir, fn);
        try { totalBytes += fs.statSync(p).size; } catch { totalBytes += item.size || 0; }
      }
    }
    const projFile = path.join(projectsDir, `${sanitizeId(projectId)}.json`);
    try { totalBytes += fs.statSync(projFile).size; } catch {}
  } else {
    const countDir = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const p = path.join(dir, entry.name);
        if (entry.isFile()) {
          try { totalBytes += fs.statSync(p).size; } catch {}
        } else if (entry.isDirectory()) {
          countDir(p);
        }
      }
    };
    countDir(uploadsDir);
    countDir(projectsDir);
  }

  return {
    used: totalBytes,
    limit,
    total: limit,
    percentage: Math.min(100, Math.round((totalBytes / limit) * 100)),
  };
}

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_');
}

// ─── Version History on Disk (Cap 100 / Branch-aware) ───────────────────────

export const MAX_PROJECT_VERSIONS = 100;

function isDataIdentical(dataA: any, dataB: any): boolean {
  if (!dataA || !dataB) return false;
  const filesA = dataA.files || {};
  const filesB = dataB.files || {};
  const keysA = Object.keys(filesA);
  const keysB = Object.keys(filesB);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (filesA[k] !== filesB[k]) return false;
  }
  const branchesA = JSON.stringify(dataA.branches || null);
  const branchesB = JSON.stringify(dataB.branches || null);
  return branchesA === branchesB;
}

/**
 * Save a new project version snapshot to disk.
 * Enforces deduplication against latest version on same branch,
 * and maintains a maximum of 100 versions per project (FIFO rotation).
 */
export function saveProjectVersion(
  id: string,
  data: any,
  options?: {
    branchId?: string;
    source?: 'manual' | 'autosave' | 'restore';
    label?: string;
    changesSummary?: string;
  },
  customRoot?: string
): ProjectVersionRecord | null {
  if (!data || typeof data !== 'object' || !data.files) {
    return null;
  }

  const { versionsDir } = getDataDirs(customRoot);
  const safeId = sanitizeId(id);
  const projectVersionsDir = path.join(versionsDir, safeId);
  const manifestPath = path.join(projectVersionsDir, 'manifest.json');

  if (!fs.existsSync(projectVersionsDir)) {
    fs.mkdirSync(projectVersionsDir, { recursive: true });
  }

  let manifest: ProjectVersionSummary[] = [];
  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      if (Array.isArray(parsed)) manifest = parsed;
    } catch {
      manifest = [];
    }
  }

  const branchId = options?.branchId || data?.activeBranchId || 'main';

  // Deduplication check: compare against latest version of the same branch
  const latestSameBranch = manifest.find((v) => v.branchId === branchId);
  if (latestSameBranch) {
    const latestFilePath = path.join(projectVersionsDir, `${sanitizeId(latestSameBranch.id)}.json`);
    if (fs.existsSync(latestFilePath)) {
      try {
        const latestRecord: ProjectVersionRecord = JSON.parse(fs.readFileSync(latestFilePath, 'utf-8'));
        if (isDataIdentical(latestRecord.data, data)) {
          // If manual save over autosave without changes, upgrade label without duplicate
          if (options?.source === 'manual' && latestSameBranch.source !== 'manual') {
            latestSameBranch.source = 'manual';
            if (options.label) latestSameBranch.label = options.label;
            latestRecord.source = 'manual';
            if (options.label) latestRecord.label = options.label;
            writeJsonAtomicSync(latestFilePath, latestRecord);
            writeJsonAtomicSync(manifestPath, manifest);
            return latestRecord;
          }
          return null; // identical, skip saving duplicate
        }
      } catch {
        // ignore read error
      }
    }
  }

  const now = Date.now();
  const source = options?.source || 'autosave';
  const versionId = `ver-${now}-${source}-${Math.random().toString(36).slice(2, 6)}`;
  const fileCount = Object.keys(data.files).length;

  const record: ProjectVersionRecord = {
    id: versionId,
    projectId: safeId,
    branchId,
    timestamp: now,
    label: options?.label || (source === 'manual' ? 'Manual save' : source === 'restore' ? 'Before restore' : 'Autosave'),
    source,
    fileCount,
    changesSummary: options?.changesSummary,
    data,
  };

  const versionFilePath = path.join(projectVersionsDir, `${versionId}.json`);
  writeJsonAtomicSync(versionFilePath, record);

  const summary: ProjectVersionSummary = {
    id: versionId,
    projectId: safeId,
    branchId,
    timestamp: now,
    label: record.label,
    source,
    fileCount,
    changesSummary: record.changesSummary,
  };

  manifest.unshift(summary);

  // FIFO pruning: cap to MAX_PROJECT_VERSIONS (100)
  if (manifest.length > MAX_PROJECT_VERSIONS) {
    const toRemove = manifest.slice(MAX_PROJECT_VERSIONS);
    manifest = manifest.slice(0, MAX_PROJECT_VERSIONS);
    for (const old of toRemove) {
      const oldFilePath = path.join(projectVersionsDir, `${sanitizeId(old.id)}.json`);
      if (fs.existsSync(oldFilePath)) {
        try {
          fs.unlinkSync(oldFilePath);
        } catch {
          // ignore
        }
      }
    }
  }

  writeJsonAtomicSync(manifestPath, manifest);

  return record;
}

/**
 * List all saved versions for a project, optionally filtered by branchId.
 */
export function listProjectVersions(
  id: string,
  branchId?: string,
  customRoot?: string
): ProjectVersionSummary[] {
  const { versionsDir } = getDataDirs(customRoot);
  const safeId = sanitizeId(id);
  const manifestPath = path.join(versionsDir, safeId, 'manifest.json');

  if (!fs.existsSync(manifestPath)) {
    return [];
  }

  try {
    const raw = fs.readFileSync(manifestPath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    if (branchId) {
      return parsed.filter((v: ProjectVersionSummary) => v.branchId === branchId);
    }
    return parsed;
  } catch {
    return [];
  }
}

/**
 * Get full project version record by ID.
 */
export function getProjectVersion(
  id: string,
  versionId: string,
  customRoot?: string
): ProjectVersionRecord | null {
  const { versionsDir } = getDataDirs(customRoot);
  const safeId = sanitizeId(id);
  const safeVersionId = sanitizeId(versionId);
  const filePath = path.join(versionsDir, safeId, `${safeVersionId}.json`);

  if (!fs.existsSync(filePath)) {
    return null;
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Restore a version snapshot: auto-checkpoints current state to disk
 * as "Before restore" and updates data/projects/{id}.json.
 */
export function restoreProjectVersion(
  id: string,
  versionId: string,
  customRoot?: string
): { success: boolean; project?: ProjectRecord; version?: ProjectVersionRecord; error?: string } {
  const version = getProjectVersion(id, versionId, customRoot);
  if (!version || !version.data) {
    return { success: false, error: 'Version not found' };
  }

  const current = getProject(id, customRoot);
  // Auto-checkpoint current state as "Before restore" so restore is 100% reversible
  if (current && current.data && current.data.files && Object.keys(current.data.files).length > 0) {
    saveProjectVersion(id, current.data, {
      branchId: version.branchId || current.data.activeBranchId || 'main',
      source: 'restore',
      label: 'Before restore',
    }, customRoot);
  }

  // Update active project file on disk
  const savedProject = saveProject(
    id,
    version.data,
    current?.name,
    customRoot,
    current?.folderId,
    current?.previewImage,
    current?.revision
  );

  return { success: true, project: savedProject, version };
}

/**
 * Delete a specific version by ID.
 */
export function deleteProjectVersion(
  id: string,
  versionId: string,
  customRoot?: string
): boolean {
  const { versionsDir } = getDataDirs(customRoot);
  const safeId = sanitizeId(id);
  const safeVersionId = sanitizeId(versionId);
  const projectVersionsDir = path.join(versionsDir, safeId);
  const filePath = path.join(projectVersionsDir, `${safeVersionId}.json`);
  const manifestPath = path.join(projectVersionsDir, 'manifest.json');

  if (fs.existsSync(filePath)) {
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
  }

  if (fs.existsSync(manifestPath)) {
    try {
      const manifest: ProjectVersionSummary[] = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      const updated = manifest.filter((v) => v.id !== versionId);
      writeJsonAtomicSync(manifestPath, updated);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

