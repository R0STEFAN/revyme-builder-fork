import type { Plugin } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import {
  listProjects,
  getProject,
  saveProject,
  saveProjectThumbnail,
  deleteProject,
  deleteProjects,
  duplicateProject,
  saveUpload,
  saveUploadExact,
  getUploadFilePath,
  getThumbnailFilePath,
  ensureThumbnail,
  listFolders,
  saveFolder,
  renameFolder,
  deleteFolder,
  saveProjectVersion,
  listProjectVersions,
  getProjectVersion,
  restoreProjectVersion,
  deleteProjectVersion,
  listUploads,
  deleteUpload,
  getStorageInfo,
} from './storage';
import { LocalServerManager, localServerManager } from './local-server';
import { McpBridge, mcpBridge as defaultMcpBridge } from './mcp-bridge';
import {
  applyFolderFileDelta,
  getProjectDir,
  isFolderProject,
  readGitBranchHeader,
  withProjectFileLock,
} from './folder-storage';
import { ProjectFolderWatcher } from './project-watcher';
import { writeJsonAtomicSync } from './fs-atomic';
import { checkGitEnvironment, GitCommandError, setGitIdentity, withProjectGitLock } from './git/git-tools';
import { githubAuthSessions, listGitHubAccounts } from './git/github-auth';
import {
  cloneGitHubRepoAsProject,
  connectExistingGitHubRepo,
  createAndPublishGitHubRepo,
  listGitHubOwners,
  listGitHubRepositories,
} from './git/github-repos';
import {
  commitProjectChanges,
  createProjectBranch,
  deleteProjectBranch,
  fetchProjectRemote,
  getIncomingCommits,
  getProjectGitStatus,
  initProjectGit,
  listProjectBranches,
  mergeProjectBranch,
  pullProjectBranch,
  pushProjectBranch,
  switchProjectBranch,
} from './git/git-operations';
import { applyConflictResolutions } from './git/git-conflicts';
import {
  getCommitDiff,
  getProjectGitHistory,
  restoreFileFromCommit,
  restoreProjectFromCommit,
} from './git/git-history';
import {
  connectWorkspaceRegistry,
  getWorkspaceSyncStatus,
  syncAllProjects,
} from './git/workspace-registry';



const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.json': 'application/json',
};

function readBodyBuffer(req: any): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res: any, status: number, data: any) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(data));
}

function makeGitRouteError(code: string, message: string, status: number): Error {
  const err: any = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

async function readJsonObjectBody(req: any): Promise<Record<string, any>> {
  const buf = await readBodyBuffer(req);
  const raw = buf.toString('utf-8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw makeGitRouteError('VALIDATION_ERROR', 'Request body must be a JSON object.', 400);
  }
  return parsed;
}

function mapGitError(err: any): { status: number; code: string; message: string } {
  const message = err?.message ? String(err.message) : 'Git operation failed';
  const rawCode = typeof err?.code === 'string' ? err.code : '';

  if (rawCode === 'BRANCH_MISMATCH' || rawCode === 'REVISION_CONFLICT' || err?.status === 409) {
    return { status: 409, code: rawCode || 'CONFLICT', message };
  }
  if (
    rawCode === 'PROJECT_NOT_FOUND' ||
    rawCode === 'COMMIT_NOT_FOUND' ||
    rawCode === 'BRANCH_NOT_FOUND' ||
    rawCode === 'FILE_NOT_IN_COMMIT' ||
    rawCode === 'SESSION_NOT_FOUND' ||
    err?.status === 404
  ) {
    return { status: 404, code: rawCode || 'NOT_FOUND', message };
  }
  if (
    rawCode.startsWith('INVALID_') ||
    rawCode === 'VALIDATION_ERROR' ||
    rawCode === 'GIT_NOT_INITIALIZED' ||
    err?.status === 400 ||
    err instanceof SyntaxError
  ) {
    return {
      status: 400,
      code: err instanceof SyntaxError ? 'INVALID_JSON' : rawCode || 'VALIDATION_ERROR',
      message,
    };
  }

  if (err instanceof GitCommandError) {
    if (rawCode === 'GH_NOT_FOUND') {
      return { status: 400, code: 'GH_NOT_FOUND', message };
    }
    return { status: 500, code: rawCode || 'GIT_COMMAND_FAILED', message };
  }

  if (/not found as a folder project|project .* not found/i.test(message)) {
    return { status: 404, code: 'PROJECT_NOT_FOUND', message };
  }
  if (/branch .* does not exist/i.test(message)) {
    return { status: 404, code: 'BRANCH_NOT_FOUND', message };
  }
  if (/already exists/i.test(message)) {
    return { status: 409, code: 'ALREADY_EXISTS', message };
  }
  if (
    /^(invalid|unsupported|embedded credentials|nothing to commit|cannot |remote "origin" is not configured|no upstream|unresolved merge|manual resolution|paths must|commit message|either "repo"|project .* does not have an initialized git|protocol |workspace sync )/i.test(
      message,
    )
  ) {
    return { status: 400, code: rawCode || 'VALIDATION_ERROR', message };
  }

  return { status: 500, code: rawCode || 'INTERNAL_ERROR', message };
}

function sendGitApiError(res: any, err: any): void {
  const mapped = mapGitError(err);
  sendJson(res, mapped.status, {
    ok: false,
    error: mapped.message,
    code: mapped.code,
  });
}

async function bumpProjectRevisionAfterGit(projectId: string): Promise<{ baseRevision: number; revision: number } | null> {
  if (!isFolderProject(projectId)) return null;
  const projectDir = getProjectDir(projectId);
  return withProjectFileLock(projectDir, () => {
    const statePath = path.join(projectDir, '.revyme', 'local', 'state.json');
    let current: Record<string, any> = {};
    if (fs.existsSync(statePath)) {
      try {
        current = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, any>;
      } catch {
        current = {};
      }
    }
    const baseRevision = typeof current.revision === 'number' ? current.revision : 1;
    const revision = baseRevision + 1;
    const nextState: Record<string, unknown> = {
      revision,
      updatedAt: Date.now(),
    };
    if (typeof current.persistenceRevision === 'number') {
      nextState.persistenceRevision = current.persistenceRevision;
    }
    if (typeof current.activeBranchId === 'string') {
      nextState.activeBranchId = current.activeBranchId;
    }
    writeJsonAtomicSync(statePath, nextState);
    return { baseRevision, revision };
  });
}

function parseMultipartFile(body: Buffer, contentType: string): { filename: string; buffer: Buffer; fields?: Record<string, string> } | null {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!boundaryMatch) return null;
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const boundaryBuffer = Buffer.from(`--${boundary}`);

  let currentIdx = body.indexOf(boundaryBuffer);
  if (currentIdx === -1) return null;

  const headerSep = Buffer.from('\r\n\r\n');
  const nextBoundary = Buffer.from(`\r\n--${boundary}`);
  let fileResult: { filename: string; buffer: Buffer } | null = null;
  const fields: Record<string, string> = {};

  while (currentIdx !== -1) {
    const partStart = currentIdx + boundaryBuffer.length;
    // Check for trailing -- indicating end of multipart
    if (body.slice(partStart, partStart + 2).toString() === '--') break;

    const headerEnd = body.indexOf(headerSep, partStart);
    if (headerEnd === -1) break;

    const headerStr = body.slice(partStart, headerEnd).toString('utf-8');
    const dataStart = headerEnd + headerSep.length;
    const dataEnd = body.indexOf(nextBoundary, dataStart);
    if (dataEnd === -1) break;

    const partData = body.slice(dataStart, dataEnd);
    const nameMatch = headerStr.match(/name="([^"]+)"/i);
    const filenameMatch = headerStr.match(/filename="([^"]+)"/i);

    if (filenameMatch) {
      fileResult = {
        filename: filenameMatch[1] || 'upload.bin',
        buffer: partData,
      };
    } else if (nameMatch) {
      fields[nameMatch[1]] = partData.toString('utf-8').trim();
    }

    currentIdx = body.indexOf(boundaryBuffer, dataEnd);
  }

  if (!fileResult) return null;
  return {
    filename: fileResult.filename,
    buffer: fileResult.buffer,
    fields,
  };
}

export interface SelfHostApiPluginOptions {
  manager?: LocalServerManager;
  bridge?: McpBridge;
  mcpPort?: number;
  autoStartMcpHttp?: boolean;
  enableWatcher?: boolean;
}

export function selfHostApiPlugin(options?: SelfHostApiPluginOptions): Plugin {
  const manager = options?.manager || localServerManager;
  const bridge = options?.bridge || defaultMcpBridge;
  const mcpPort = options?.mcpPort ?? (process.env.REVYME_MCP_PORT ? parseInt(process.env.REVYME_MCP_PORT, 10) : 8082);
  const autoStartMcpHttp = options?.autoStartMcpHttp ?? false;
  const enableWatcher = options?.enableWatcher ?? (process.env.VITEST !== 'true');

  const watcher = new ProjectFolderWatcher({
    onExternalChange: (event) => {
      if (!bridge) return;
      let branchId = 'main';
      try {
        if (isFolderProject(event.projectId)) {
          branchId = readGitBranchHeader(getProjectDir(event.projectId)).activeBranchId;
        }
      } catch {
        // fallback to main
      }
      const payload = {
        projectId: event.projectId,
        branchId,
        baseRevision: event.baseRevision,
        revision: event.revision,
        changedFiles: Array.from(new Set([...event.changedFiles, ...event.deletedFiles])),
      };
      if (typeof (bridge as any).notifyProjectSnapshotChanged === 'function') {
        void (bridge as any).notifyProjectSnapshotChanged(payload, 2500).catch(() => {});
      } else if (typeof (bridge as any).sendToEditors === 'function') {
        void (bridge as any).sendToEditors('projectSnapshotChanged', payload, 2500).catch(() => {});
      }
    },
  });

  const setupMiddlewares = (middlewares: any, server?: any) => {
    middlewares.use(bridge.middleware());
    middlewares.use(async (req: any, res: any, next: any) => {
      const url = req.url || '';
      if (url.startsWith('/api/automation')) {
        try {
          if (server && typeof server.ssrLoadModule === 'function') {
            // Ask Vite's SSR runner for the current module on each request. It
            // owns HMR invalidation; retaining a middleware closure here would
            // keep old validators/generators alive until the whole dev server
            // was restarted.
            const apiModulePath = '/server/automation/api.ts';
            const apiModule = await server.ssrLoadModule(apiModulePath);
            const automationMiddleware = apiModule.createAutomationMiddleware({
              onCommit: async ({ plan, receipt }: { plan: any; receipt: any }) => {
                const results = await bridge.sendToEditors(
                  'projectSnapshotChanged',
                  {
                    projectId: plan.scope.projectId,
                    branchId: plan.scope.branchId || 'main',
                    baseRevision: plan.baseRevision,
                    revision: receipt.revision,
                    changedFiles: receipt.changedFiles,
                  },
                  2500,
                );
                const synchronizedClients = results.filter((outcome) =>
                  outcome.ok && (outcome.result?.applied === true || outcome.result?.reason === 'ALREADY_CURRENT')
                ).length;
                return {
                  applied: synchronizedClients > 0,
                  status: synchronizedClients === results.length ? 'synced' : synchronizedClients > 0 ? 'partial' : 'not_synced',
                  clientCount: results.length,
                  synchronizedClients,
                  results,
                };
              },
            });
            return automationMiddleware(req, res, next);
          }
          res.statusCode = 503;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: false, error: 'Automation middleware requires dev server SSR runner' }));
          return;
        } catch (err: any) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          return;
        }
      }
      next();
    });
    middlewares.use(async (req: any, res: any, next: any) => {

      const url = req.url || '';
      const method = req.method || 'GET';

      // ─── GET /api/selfhost/status ─────────────────────────────────────────
      if (url === '/api/selfhost/status' && method === 'GET') {
        const projects = listProjects();
        return sendJson(res, 200, {
          enabled: true,
          mode: 'selfhost',
          projectCount: projects.length,
        });
      }

      // ─── POST /api/proxy (CORS-free proxy for plugins) ───────────────────
      if (url === '/api/proxy' && method === 'POST') {
        try {
          const bodyBuf = await readBodyBuffer(req);
          const { url: targetUrl, method: targetMethod = 'GET', headers = {}, body: targetBody } = JSON.parse(bodyBuf.toString('utf-8') || '{}');
          if (!targetUrl) return sendJson(res, 400, { error: 'targetUrl required' });

          const fetchHeaders: Record<string, string> = { ...headers };
          delete fetchHeaders['host'];

          const upstreamRes = await fetch(targetUrl, {
            method: targetMethod,
            headers: fetchHeaders,
            body: targetBody ? (typeof targetBody === 'string' ? targetBody : JSON.stringify(targetBody)) : undefined,
          });

          const contentType = upstreamRes.headers.get('content-type') || 'application/json';
          res.statusCode = upstreamRes.status;
          res.setHeader('Content-Type', contentType);

          const upstreamData = await upstreamRes.arrayBuffer();
          res.end(Buffer.from(upstreamData));
          return;
        } catch (err: any) {
          return sendJson(res, 502, { error: err.message || 'Proxy request failed' });
        }
      }

      // ─── GET /api/folders ─────────────────────────────────────────────────
      if (url === '/api/folders' && method === 'GET') {
        const folders = listFolders();
        return sendJson(res, 200, folders);
      }

      // ─── POST /api/folders ────────────────────────────────────────────────
      if (url === '/api/folders' && method === 'POST') {
        try {
          const bodyBuf = await readBodyBuffer(req);
          const body = JSON.parse(bodyBuf.toString('utf-8') || '{}');
          const name = body.name || 'New Folder';
          const saved = saveFolder(name);
          return sendJson(res, 201, saved);
        } catch (err: any) {
          return sendJson(res, 400, { error: err.message || 'Failed to create folder' });
        }
      }

      // ─── GET /api/projects ────────────────────────────────────────────────
      if (url === '/api/projects' && method === 'GET') {
        const projects = listProjects();
        return sendJson(res, 200, projects);
      }

      // ─── POST /api/projects ───────────────────────────────────────────────
      if (url === '/api/projects' && method === 'POST') {
        try {
          const bodyBuf = await readBodyBuffer(req);
          const body = JSON.parse(bodyBuf.toString('utf-8') || '{}');
          const id = body.id || `proj-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          const name = body.name || 'Untitled Website';
          const data = body.data || { format: 'revyme-v1', files: {} };
          const folderId = body.folderId !== undefined ? body.folderId : null;
          const previewImage = body.previewImage !== undefined ? body.previewImage : null;
          const saved = saveProject(id, data, name, undefined, folderId, previewImage);
          return sendJson(res, 201, saved);
        } catch (err: any) {
          return sendJson(res, 400, { error: err.message || 'Failed to create project' });
        }
      }

      // ─── POST /api/projects/batch-delete ──────────────────────────────────
      if (url === '/api/projects/batch-delete' && method === 'POST') {
        try {
          const bodyBuf = await readBodyBuffer(req);
          const body = JSON.parse(bodyBuf.toString('utf-8') || '{}');
          const ids: string[] = Array.isArray(body.ids) ? body.ids : [];
          for (const id of ids) {
            watcher.unwatch(id);
            try {
              await manager.stop(id);
              const bDir = manager.getBuildDir(id);
              if (fs.existsSync(bDir)) fs.rmSync(bDir, { recursive: true, force: true });
            } catch {}
          }
          const result = deleteProjects(ids);
          return sendJson(res, 200, { success: true, ...result });
        } catch (err: any) {
          return sendJson(res, 500, { error: err.message || 'Failed to delete projects' });
        }
      }

      // ─── POST /api/projects/import-bundle ─────────────────────────────────
      if (url === '/api/projects/import-bundle' && method === 'POST') {
        try {
          const bodyBuf = await readBodyBuffer(req);
          const bundle = JSON.parse(bodyBuf.toString('utf-8') || '{}');
          const name = bundle.name || 'Imported Project';
          const data = bundle.data || { format: 'revyme-v1', files: {} };
          const assets = bundle.assets || {};

          const newId = `proj-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          let savedAssetCount = 0;
          for (const [filename, assetData] of Object.entries(assets)) {
            if (assetData && typeof assetData === 'object' && (assetData as any).base64) {
              const buf = Buffer.from((assetData as any).base64, 'base64');
              saveUploadExact(filename, buf, undefined, newId);
              savedAssetCount++;
            }
          }

          const saved = saveProject(newId, data, name, undefined, bundle.folderId ?? null, bundle.previewImage ?? null);

          // Extract any custom fonts from globals.css if not already in bundle.customFonts
          let customFonts = bundle.customFonts;
          if (!customFonts && data?.files?.['app/globals.css']) {
            const globalsCss = data.files['app/globals.css'];
            const fontFaceRegex = /@font-face\s*\{([^}]+)\}/gi;
            const parsedFonts: any[] = [];
            let ffMatch: RegExpExecArray | null;
            while ((ffMatch = fontFaceRegex.exec(globalsCss)) !== null) {
              const block = ffMatch[1];
              const famMatch = block.match(/font-family:\s*['"]?([^'";]+)['"]?/i);
              const srcMatch = block.match(/url\(['"]?([^'")]+)['"]?\)/i);
              if (!famMatch || !srcMatch) continue;
              const family = famMatch[1].trim();
              const fontUrl = srcMatch[1].trim();
              const weightMatch = block.match(/font-weight:\s*(\d+)/i);
              const weight = weightMatch ? parseInt(weightMatch[1], 10) : 400;
              const styleMatch = block.match(/font-style:\s*(normal|italic|oblique)/i);
              const style = styleMatch && styleMatch[1].toLowerCase() === 'italic' ? 'italic' : 'normal';
              const extMatch = fontUrl.match(/\.(woff2|woff|ttf|otf)(?:[?#]|$)/i);
              const ext = extMatch ? extMatch[1].toLowerCase() : 'woff2';
              parsedFonts.push({ family, weight, style, ext, url: fontUrl });
            }
            if (parsedFonts.length > 0) customFonts = parsedFonts;
          }

          return sendJson(res, 201, {
            success: true,
            project: saved,
            assetCount: savedAssetCount,
            customFonts,
          });
        } catch (err: any) {
          return sendJson(res, 400, { error: err.message || 'Failed to import bundle' });
        }
      }

      // ─── GET /api/uploads/thumb/:file ─────────────────────────────────────
      if (url.startsWith('/api/uploads/thumb/') && (method === 'GET' || method === 'HEAD')) {
        const parsedUrl = new URL(url, 'http://localhost');
        const projectId = parsedUrl.searchParams.get('projectId') || parsedUrl.searchParams.get('websiteId') || undefined;
        const rawFilename = url.replace('/api/uploads/thumb/', '').split('?')[0];
        let filename = rawFilename;
        try {
          filename = decodeURIComponent(rawFilename);
        } catch {}

        const thumbPath = await ensureThumbnail(filename, undefined, projectId);
        if (thumbPath && fs.existsSync(thumbPath)) {
          res.setHeader('Content-Type', 'image/webp');
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          if (method === 'HEAD') {
            try {
              const stat = fs.statSync(thumbPath);
              res.setHeader('Content-Length', String(stat.size));
            } catch {}
            return res.end();
          }
          const stream = fs.createReadStream(thumbPath);
          return stream.pipe(res);
        }

        // Fallback to original image if thumbnail cannot be generated or format is not convertible
        const filePath = getUploadFilePath(filename, undefined, projectId);
        if (!filePath) {
          res.statusCode = 404;
          return res.end('Not found');
        }

        const ext = path.extname(filename).toLowerCase();
        const mime = MIME_TYPES[ext] || 'application/octet-stream';
        res.setHeader('Content-Type', mime);
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        if (method === 'HEAD') {
          try {
            const stat = fs.statSync(filePath);
            res.setHeader('Content-Length', String(stat.size));
          } catch {}
          return res.end();
        }
        const stream = fs.createReadStream(filePath);
        return stream.pipe(res);
      }

      // ─── GET /api/uploads/:file or /assets/:file ─────────────────────────
      if ((url.startsWith('/api/uploads/') || url.startsWith('/assets/')) && (method === 'GET' || method === 'HEAD')) {
        const parsedUrl = new URL(url, 'http://localhost');
        const projectId = parsedUrl.searchParams.get('projectId') || parsedUrl.searchParams.get('websiteId') || undefined;
        const rawFilename = url.replace(/^\/(?:api\/uploads|assets)\//, '').split('?')[0];
        let filename = rawFilename;
        try {
          filename = decodeURIComponent(rawFilename);
        } catch {}
        let filePath = getUploadFilePath(filename, undefined, projectId);
        if (!filePath) {
          const publicAssetPath = path.resolve(process.cwd(), 'public/assets', filename);
          if (fs.existsSync(publicAssetPath)) {
            filePath = publicAssetPath;
          }
        }
        if (!filePath) {
          res.statusCode = 404;
          return res.end('Not found');
        }

        const ext = path.extname(filename).toLowerCase();
        const mime = MIME_TYPES[ext] || 'application/octet-stream';
        res.setHeader('Content-Type', mime);
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        if (method === 'HEAD') {
          try {
            const stat = fs.statSync(filePath);
            res.setHeader('Content-Length', String(stat.size));
          } catch {}
          return res.end();
        }
        const stream = fs.createReadStream(filePath);
        return stream.pipe(res);
      }

      const isUploadEndpoint = url === '/api/upload' || url.startsWith('/api/upload?') || url === '/api/upload/' || url.startsWith('/api/upload/?');

      // ─── GET /api/upload ──────────────────────────────────────────────────
      if (isUploadEndpoint && method === 'GET') {
        const parsedUrl = new URL(url, 'http://localhost');
        const typeParam = parsedUrl.searchParams.get('type');
        const websiteId = parsedUrl.searchParams.get('websiteId') ||
                          parsedUrl.searchParams.get('projectId') ||
                          (req.headers['x-website-id'] as string) ||
                          (req.headers['x-project-id'] as string) ||
                          undefined;
        if (typeParam === 'storage') {
          return sendJson(res, 200, getStorageInfo(undefined, websiteId));
        }
        const uploads = listUploads(
          typeParam === 'video' ? 'video' : typeParam === 'image' ? 'image' : undefined,
          undefined,
          websiteId
        );
        return sendJson(res, 200, { uploads });
      }

      // ─── DELETE /api/upload ───────────────────────────────────────────────
      if (isUploadEndpoint && method === 'DELETE') {
        try {
          const parsedUrl = new URL(url, 'http://localhost');
          let keys: string[] = [];
          const keyParam = parsedUrl.searchParams.get('key') || parsedUrl.searchParams.get('keys');
          if (keyParam) {
            keys = keyParam.split(',').map(s => s.trim()).filter(Boolean);
          } else {
            const bodyBuf = await readBodyBuffer(req);
            if (bodyBuf.length > 0) {
              const body = JSON.parse(bodyBuf.toString('utf-8'));
              if (Array.isArray(body.keys)) keys = body.keys;
              else if (typeof body.key === 'string') keys = [body.key];
            }
          }
          let deletedCount = 0;
          for (const key of keys) {
            if (deleteUpload(key)) deletedCount++;
          }
          return sendJson(res, 200, { success: true, deleted: deletedCount });
        } catch (err: any) {
          return sendJson(res, 500, { error: err.message || 'Failed to delete upload' });
        }
      }

      // ─── POST /api/upload ─────────────────────────────────────────────────
      if (isUploadEndpoint && method === 'POST') {
        try {
          const contentType = req.headers['content-type'] || '';
          const bodyBuf = await readBodyBuffer(req);

          let filename = 'upload.bin';
          let fileBuffer = bodyBuf;

          const parsedUrl = new URL(url, 'http://localhost');
          const isExact = parsedUrl.searchParams.get('exact') === '1' ||
                          parsedUrl.searchParams.get('exact') === 'true' ||
                          req.headers['x-exact-filename'] === 'true';

          let websiteId = parsedUrl.searchParams.get('websiteId') ||
                          parsedUrl.searchParams.get('projectId') ||
                          (req.headers['x-website-id'] as string) ||
                          (req.headers['x-project-id'] as string);

          if (contentType.includes('multipart/form-data')) {
            const parsed = parseMultipartFile(bodyBuf, contentType);
            if (parsed) {
              filename = parsed.filename;
              fileBuffer = parsed.buffer;
              if (!websiteId && parsed.fields?.websiteId) {
                websiteId = parsed.fields.websiteId;
              }
              if (!websiteId && parsed.fields?.projectId) {
                websiteId = parsed.fields.projectId;
              }
            }
          } else {
            // Check query param ?filename= or header x-filename
            const qFile = parsedUrl.searchParams.get('filename') || req.headers['x-filename'];
            if (qFile) {
              filename = decodeURIComponent(qFile);
            }
          }

          websiteId = websiteId || 'local';
          const result = isExact
            ? saveUploadExact(filename, fileBuffer, undefined, websiteId)
            : saveUpload(filename, fileBuffer, undefined, websiteId);
          return sendJson(res, 200, result);
        } catch (err: any) {
          return sendJson(res, 500, { error: err.message || 'Failed to save upload' });
        }
      }

      // ─── Snapshots / Backups routes: /api/snapshots ───────────────────────
      const snapshotMatch = url.match(/^\/api\/snapshots(?:\/([^/?#]+)(?:\/(restore))?)?(?:\?.*)?$/);
      if (snapshotMatch) {
        const parsedUrl = new URL(url, 'http://localhost');
        const websiteId = parsedUrl.searchParams.get('websiteId') || 'local';
        const snapId = snapshotMatch[1] ? decodeURIComponent(snapshotMatch[1]) : null;
        const isRestore = snapshotMatch[2] === 'restore';

        // GET /api/snapshots?websiteId=...
        if (method === 'GET' && !snapId) {
          const versions = listProjectVersions(websiteId);
          const snapshots = versions.map((v) => ({
            id: v.id,
            website_id: websiteId,
            kind: v.source,
            deploy_meta: null,
            created_at: new Date(v.timestamp).toISOString(),
            label: v.label || null,
            created_by: null,
          }));
          return sendJson(res, 200, {
            snapshots,
            effectivePlan: 'studio',
            liveSnapshotId: snapshots[0]?.id || null,
          });
        }

        // POST /api/snapshots/:id/restore
        if (method === 'POST' && snapId && isRestore) {
          const result = restoreProjectVersion(websiteId, snapId);
          if (!result.success) {
            return sendJson(res, 404, { error: result.error || 'Failed to restore snapshot' });
          }
          return sendJson(res, 200, { success: true, project: result.project });
        }

        // DELETE /api/snapshots/:id
        if (method === 'DELETE' && snapId && !isRestore) {
          const ok = deleteProjectVersion(websiteId, snapId);
          return sendJson(res, 200, { success: ok });
        }

        // PATCH /api/snapshots/:id (update label)
        if (method === 'PATCH' && snapId) {
          return sendJson(res, 200, { success: true });
        }
      }

      // ─── GET /api/analytics ───────────────────────────────────────────────
      if (url.startsWith('/api/analytics') && method === 'GET') {
        const now = Date.now();
        const days = 90;
        const viewsByDay: Array<{ date: string; views: number }> = [];
        for (let i = days - 1; i >= 0; i--) {
          const d = new Date(now - i * 86400000);
          const dateStr = d.toISOString().slice(0, 10);
          viewsByDay.push({ date: dateStr, views: Math.floor(20 + Math.sin(i / 3) * 15 + Math.random() * 10) });
        }
        return sendJson(res, 200, {
          totalViews: viewsByDay.reduce((a, b) => a + b.views, 0),
          uniqueVisitors: Math.round(viewsByDay.reduce((a, b) => a + b.views, 0) * 0.72),
          topPages: [
            { path: '/', views: 640 },
            { path: '/about', views: 180 },
            { path: '/pricing', views: 120 },
            { path: '/contact', views: 85 },
          ],
          topCountries: [
            { country: 'Ukraine', views: 450 },
            { country: 'United States', views: 280 },
            { country: 'Germany', views: 140 },
            { country: 'United Kingdom', views: 90 },
          ],
          topSources: [
            { source: 'Direct', views: 520 },
            { source: 'Google', views: 310 },
            { source: 'GitHub', views: 110 },
            { source: 'Twitter / X', views: 80 },
          ],
          topDevices: [
            { device: 'Desktop', views: 680 },
            { device: 'Mobile', views: 310 },
            { device: 'Tablet', views: 30 },
          ],
          viewsByDay,
          advanced: true,
        });
      }

      // ─── A/B Tests routes: /api/ab-tests ──────────────────────────────────
      if (url.startsWith('/api/ab-tests')) {
        if (method === 'GET') {
          return sendJson(res, 200, {
            tests: [],
            canManage: true,
            isStudio: true,
            caps: { maxVariants: 10, maxGoals: 10, maxConcurrent: 10 },
          });
        }
        if (method === 'POST') {
          const bodyBuf = await readBodyBuffer(req);
          const body = JSON.parse(bodyBuf.toString('utf-8') || '{}');
          return sendJson(res, 201, {
            test: {
              id: `ab-${Date.now()}`,
              website_id: body.websiteId || 'local',
              page_path: body.pagePath || 'page',
              name: body.name || 'New A/B Test',
              status: 'draft',
              variants: body.variants || [{ id: 'control', name: 'Control', weight: 50 }, { id: 'variant-b', name: 'Variant B', weight: 50 }],
              goals: body.goals || [{ id: 'goal-1', type: 'visit', name: 'Page Visit' }],
              audience: null,
              winner: null,
              started_at: null,
              ended_at: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          });
        }
        if (method === 'PATCH' || method === 'DELETE') {
          return sendJson(res, 200, { success: true });
        }
      }

      // ─── GET /api/websites/:id ────────────────────────────────────────────
      const websiteDetailMatch = url.match(/^\/api\/websites\/([^/?#]+)(?:\/(forms\/usage|domain))?/);
      if (websiteDetailMatch && method === 'GET') {
        const id = decodeURIComponent(websiteDetailMatch[1]);
        const sub = websiteDetailMatch[2];
        if (sub === 'forms/usage') {
          return sendJson(res, 200, { plan: 'paid', cap: null, used: 0, heldThisMonth: 0, held: 0 });
        }
        return sendJson(res, 200, {
          id,
          name: 'Local Website',
          plan: 'studio',
          planStatus: 'active',
          hide_watermark: false,
          custom_domain: null,
          domain_status: 'verified',
        });
      }


      // ─── POST /api/websites/:id/preview-image (unified thumbnail upload) ──
      const websiteThumbMatch = url.match(/^\/api\/websites\/([^/?#]+)\/preview-image/);
      if (websiteThumbMatch && method === 'POST') {
        const id = decodeURIComponent(websiteThumbMatch[1]);
        try {
          const bodyBuf = await readBodyBuffer(req);
          const body = JSON.parse(bodyBuf.toString('utf-8') || '{}');
          const dataUrl = body.dataUrl || body.previewImage || body.image;
          if (!dataUrl) {
            return sendJson(res, 400, { error: 'dataUrl required' });
          }
          const saved = saveProjectThumbnail(id, dataUrl);
          return sendJson(res, 200, { success: true, url: saved?.previewImage || '' });
        } catch (err: any) {
          return sendJson(res, 500, { error: err.message || 'Failed to save thumbnail' });
        }
      }

      // ─── Project version routes: /api/projects/:id/versions ───────────────
      const versionRouteMatch = url.match(/^\/api\/projects\/([^/?#]+)\/versions(?:\/([^/?#]+)(?:\/(restore))?)?(?:\?.*)?$/);
      if (versionRouteMatch) {
        const id = decodeURIComponent(versionRouteMatch[1]);
        const versionId = versionRouteMatch[2] ? decodeURIComponent(versionRouteMatch[2]) : null;
        const isRestore = versionRouteMatch[3] === 'restore';

        // GET /api/projects/:id/versions (list all, optional ?branchId=...)
        if (method === 'GET' && !versionId) {
          const queryPart = (url.split('?')[1] || '');
          const params = new URLSearchParams(queryPart);
          const branchId = params.get('branchId') || undefined;
          const versions = listProjectVersions(id, branchId);
          return sendJson(res, 200, { versions, count: versions.length });
        }

        // GET /api/projects/:id/versions/:versionId
        if (method === 'GET' && versionId && !isRestore) {
          const version = getProjectVersion(id, versionId);
          if (!version) {
            return sendJson(res, 404, { error: 'Version not found' });
          }
          return sendJson(res, 200, version);
        }

        // POST /api/projects/:id/versions/:versionId/restore
        if (method === 'POST' && versionId && isRestore) {
          const result = restoreProjectVersion(id, versionId);
          if (!result.success) {
            return sendJson(res, 404, { error: result.error || 'Failed to restore version' });
          }
          return sendJson(res, 200, { success: true, project: result.project, version: result.version });
        }

        // DELETE /api/projects/:id/versions/:versionId
        if (method === 'DELETE' && versionId && !isRestore) {
          const ok = deleteProjectVersion(id, versionId);
          if (!ok) {
            return sendJson(res, 404, { error: 'Version not found' });
          }
          return sendJson(res, 200, { success: true });
        }
      }

      // ─── PATCH /api/projects/:id/files (incremental file delta save) ──────
      const projectFilesDeltaMatch = url.match(/^\/api\/projects\/([^/?#]+)\/files(?:\?.*)?$/);
      if (projectFilesDeltaMatch && method === 'PATCH') {
        const id = decodeURIComponent(projectFilesDeltaMatch[1]);
        try {
          if (!isFolderProject(id)) {
            const existing = getProject(id);
            if (existing) {
              return sendJson(res, 400, {
                error: 'Incremental file delta save requires a folder-backed project',
                code: 'PROJECT_NOT_FOLDER',
              });
            }
            return sendJson(res, 404, { error: 'Project not found', code: 'PROJECT_NOT_FOUND' });
          }

          const bodyBuf = await readBodyBuffer(req);
          const body = JSON.parse(bodyBuf.toString('utf-8') || '{}');
          const updated = await withProjectFileLock(getProjectDir(id), () =>
            applyFolderFileDelta(
              id,
              { upsert: body.upsert, remove: body.remove },
              {
                baseRevision: body.baseRevision,
                expectedBranch: body.expectedBranch,
                name: body.name,
                folderId: body.folderId,
                previewImage: body.previewImage,
              }
            )
          );

          if (updated?.data?.files) {
            saveProjectVersion(id, updated.data, {
              branchId: body.branchId,
              source: body.source || 'autosave',
              label: body.label,
              changesSummary: body.changesSummary,
            });
          }

          if (enableWatcher) {
            watcher.watch(id);
          }

          return sendJson(res, 200, {
            success: true,
            project: {
              id: updated.id,
              name: updated.name,
              revision: updated.revision,
              updatedAt: updated.updatedAt,
              fileCount: updated.fileCount,
              folderId: updated.folderId ?? null,
              previewImage: updated.previewImage ?? null,
              activeBranchId: updated.data?.activeBranchId || 'main',
            },
          });
        } catch (err: any) {
          if (err.status === 409 || err.code === 'REVISION_CONFLICT' || err.code === 'BRANCH_MISMATCH') {
            return sendJson(res, 409, {
              error: err.message || 'Conflict while saving file delta',
              code: err.code,
              ...(typeof err.currentRevision === 'number' ? { currentRevision: err.currentRevision } : {}),
              ...(typeof err.currentBranch === 'string' ? { currentBranch: err.currentBranch } : {}),
            });
          }
          if (err.status === 404 || err.code === 'PROJECT_NOT_FOUND') {
            return sendJson(res, 404, { error: err.message || 'Project not found', code: err.code });
          }
          return sendJson(res, 400, { error: err.message || 'Failed to apply file delta' });
        }
      }

      const parsedReqUrl = new URL(url || '/', 'http://localhost');
      const pathname = parsedReqUrl.pathname;
      const searchParams = parsedReqUrl.searchParams;

      const notifyProjectSnapshot = (projectId: string, bump: { baseRevision: number; revision: number } | null) => {
        if (!bridge) return;
        let branchId = 'main';
        try {
          if (isFolderProject(projectId)) {
            branchId = readGitBranchHeader(getProjectDir(projectId)).activeBranchId;
          }
        } catch {
          // fallback to main
        }
        const payload = {
          projectId,
          branchId,
          baseRevision: bump?.baseRevision ?? 0,
          revision: bump?.revision ?? 1,
        };
        if (typeof (bridge as any).notifyProjectSnapshotChanged === 'function') {
          void (bridge as any).notifyProjectSnapshotChanged(payload, 2500).catch(() => {});
        } else if (typeof (bridge as any).sendToEditors === 'function') {
          void (bridge as any).sendToEditors('projectSnapshotChanged', payload, 2500).catch(() => {});
        }
      };

      const withWatcherPausedAndNotify = async <T>(
        projectId: string,
        shouldNotify: (result: T) => boolean,
        fn: () => Promise<T>,
      ): Promise<T> => {
        if (enableWatcher) {
          watcher.unwatch(projectId);
        }
        let result: T;
        try {
          result = await fn();
        } finally {
          if (enableWatcher && isFolderProject(projectId)) {
            watcher.watch(projectId);
          }
        }
        if (shouldNotify(result)) {
          const bump = await bumpProjectRevisionAfterGit(projectId).catch(() => null);
          notifyProjectSnapshot(projectId, bump);
        }
        return result;
      };

      // ─── Git Environment & Identity routes ────────────────────────────────
      if (pathname === '/api/git/environment' && method === 'GET') {
        try {
          const envStatus = await checkGitEnvironment();
          return sendJson(res, 200, { ok: true, ...envStatus });
        } catch (err: any) {
          return sendGitApiError(res, err);
        }
      }

      if (pathname === '/api/git/identity' && method === 'POST') {
        try {
          const body = await readJsonObjectBody(req);
          let scopeDir: string | undefined;
          if (body.projectId !== undefined && body.projectId !== null && body.projectId !== '') {
            const projectId = String(body.projectId);
            if (!isFolderProject(projectId)) {
              throw makeGitRouteError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
            }
            scopeDir = getProjectDir(projectId);
          }
          await setGitIdentity(body.name, body.email, scopeDir);
          return sendJson(res, 200, {
            ok: true,
            name: String(body.name).trim(),
            email: String(body.email).trim(),
            scope: scopeDir ? 'local' : 'global',
          });
        } catch (err: any) {
          return sendGitApiError(res, err);
        }
      }

      // ─── GitHub Account, Auth & Discovery routes ──────────────────────────
      if (pathname === '/api/github/accounts' && method === 'GET') {
        try {
          const accounts = await listGitHubAccounts();
          return sendJson(res, 200, { ok: true, accounts });
        } catch (err: any) {
          return sendGitApiError(res, err);
        }
      }

      if (pathname === '/api/github/auth/start' && method === 'POST') {
        try {
          await readJsonObjectBody(req);
          const session = await githubAuthSessions.startLoginSession();
          return sendJson(res, 200, { ok: true, session });
        } catch (err: any) {
          return sendGitApiError(res, err);
        }
      }

      const ghAuthStatusMatch = pathname.match(/^\/api\/github\/auth\/status\/([^/]+)$/);
      if (ghAuthStatusMatch && method === 'GET') {
        const sessionId = decodeURIComponent(ghAuthStatusMatch[1]);
        const session = githubAuthSessions.getSession(sessionId);
        if (!session) {
          return sendGitApiError(res, makeGitRouteError('SESSION_NOT_FOUND', `Auth session "${sessionId}" not found.`, 404));
        }
        return sendJson(res, 200, { ok: true, session });
      }

      const ghAuthCancelMatch = pathname.match(/^\/api\/github\/auth\/cancel\/([^/]+)$/);
      if (ghAuthCancelMatch && method === 'POST') {
        const sessionId = decodeURIComponent(ghAuthCancelMatch[1]);
        const session = githubAuthSessions.cancelSession(sessionId);
        if (!session) {
          return sendGitApiError(res, makeGitRouteError('SESSION_NOT_FOUND', `Auth session "${sessionId}" not found.`, 404));
        }
        return sendJson(res, 200, { ok: true, session });
      }

      if (pathname === '/api/github/repos' && method === 'GET') {
        try {
          const account = searchParams.get('account') || undefined;
          const query = searchParams.get('query') || undefined;
          const rawLimit = searchParams.get('limit');
          let limit: number | undefined;
          if (rawLimit !== null && rawLimit !== '') {
            const parsedLimit = Number(rawLimit);
            if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
              throw makeGitRouteError('VALIDATION_ERROR', 'Query parameter "limit" must be a positive integer.', 400);
            }
            limit = parsedLimit;
          }
          const repos = await listGitHubRepositories({ account, query, limit });
          return sendJson(res, 200, { ok: true, repos });
        } catch (err: any) {
          return sendGitApiError(res, err);
        }
      }

      if (pathname === '/api/github/owners' && method === 'GET') {
        try {
          const account = searchParams.get('account') || undefined;
          const owners = await listGitHubOwners({ account });
          return sendJson(res, 200, { ok: true, owners });
        } catch (err: any) {
          return sendGitApiError(res, err);
        }
      }

      // ─── POST /api/projects/clone-github ──────────────────────────────────
      if (pathname === '/api/projects/clone-github' && method === 'POST') {
        try {
          const body = await readJsonObjectBody(req);
          if (typeof body.repo !== 'string' || !body.repo.trim()) {
            throw makeGitRouteError('VALIDATION_ERROR', 'Field "repo" is required.', 400);
          }
          const cloned = await cloneGitHubRepoAsProject({
            repo: body.repo,
            projectName: typeof body.projectName === 'string' ? body.projectName : undefined,
            folderId: body.folderId !== undefined ? body.folderId : undefined,
            account: typeof body.account === 'string' ? body.account : undefined,
          });
          if (enableWatcher) {
            watcher.watch(cloned.projectId);
          }
          return sendJson(res, 201, { ok: true, ...cloned });
        } catch (err: any) {
          return sendGitApiError(res, err);
        }
      }

      // ─── Workspace Sync routes ────────────────────────────────────────────
      if (pathname === '/api/workspace/sync/status' && method === 'GET') {
        try {
          const status = await getWorkspaceSyncStatus();
          return sendJson(res, 200, { ok: true, ...status });
        } catch (err: any) {
          return sendGitApiError(res, err);
        }
      }

      if (pathname === '/api/workspace/sync/connect' && method === 'POST') {
        try {
          const body = await readJsonObjectBody(req);
          const result = await connectWorkspaceRegistry({
            repo: typeof body.repo === 'string' ? body.repo : undefined,
            createName: typeof body.createName === 'string' ? body.createName : undefined,
            owner: typeof body.owner === 'string' ? body.owner : undefined,
            visibility: body.visibility,
            account: typeof body.account === 'string' ? body.account : undefined,
            remoteUrlOverride: typeof body.remoteUrlOverride === 'string' ? body.remoteUrlOverride : undefined,
          });
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err: any) {
          return sendGitApiError(res, err);
        }
      }

      if (pathname === '/api/workspace/sync/run' && method === 'POST') {
        try {
          const body = await readJsonObjectBody(req);
          const result = await syncAllProjects({
            account: typeof body.account === 'string' ? body.account : undefined,
            pushLocal: typeof body.pushLocal === 'boolean' ? body.pushLocal : undefined,
          });
          for (const outcome of result.results) {
            if (outcome.action === 'cloned' && enableWatcher && isFolderProject(outcome.projectId)) {
              watcher.watch(outcome.projectId);
            } else if (outcome.action === 'pulled') {
              const bump = await bumpProjectRevisionAfterGit(outcome.projectId).catch(() => null);
              notifyProjectSnapshot(outcome.projectId, bump);
            }
          }
          (bridge as any)?.notifyDashboards?.('workspaceSynced', result);
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err: any) {
          return sendGitApiError(res, err);
        }
      }

      // ─── Per-Project Git routes (MUST precede projectRouteMatch) ──────────
      const projectGitMatch = pathname.match(/^\/api\/projects\/([^/]+)\/git\/(.+)$/);
      if (projectGitMatch) {
        const id = decodeURIComponent(projectGitMatch[1]);
        const gitSubPath = projectGitMatch[2];

        try {
          if (gitSubPath === 'status' && method === 'GET') {
            const status = await getProjectGitStatus(id);
            return sendJson(res, 200, { ok: true, ...status });
          }

          if (gitSubPath === 'init' && method === 'POST') {
            const result = await initProjectGit(id);
            return sendJson(res, 200, { ok: true, ...result });
          }

          if (gitSubPath === 'branches' && method === 'GET') {
            const branches = await listProjectBranches(id);
            return sendJson(res, 200, { ok: true, branches });
          }

          if (gitSubPath === 'branches' && method === 'POST') {
            const body = await readJsonObjectBody(req);
            const result = await withWatcherPausedAndNotify(
              id,
              () => true,
              () => createProjectBranch(id, body.name, body.fromBranch),
            );
            return sendJson(res, 201, { ok: true, ...result });
          }

          const branchDeleteMatch = gitSubPath.match(/^branches\/(.+)$/);
          if (branchDeleteMatch && method === 'DELETE') {
            const branchName = decodeURIComponent(branchDeleteMatch[1]);
            const force = searchParams.get('force') === 'true' || searchParams.get('force') === '1';
            const result = await withWatcherPausedAndNotify(
              id,
              () => true,
              () => deleteProjectBranch(id, branchName, force),
            );
            return sendJson(res, 200, { ok: true, ...result });
          }

          if (gitSubPath === 'checkout' && method === 'POST') {
            const body = await readJsonObjectBody(req);
            const result = await withWatcherPausedAndNotify(
              id,
              () => true,
              () => switchProjectBranch(id, body.branch),
            );
            return sendJson(res, 200, { ok: true, ...result });
          }

          if (gitSubPath === 'commit' && method === 'POST') {
            const body = await readJsonObjectBody(req);
            const result = await commitProjectChanges(id, {
              message: body.message,
              paths: body.paths,
              all: body.all,
            });
            return sendJson(res, 200, { ok: true, ...result });
          }

          if (gitSubPath === 'fetch' && method === 'POST') {
            const result = await fetchProjectRemote(id);
            return sendJson(res, 200, { ok: true, ...result });
          }

          if (gitSubPath === 'incoming' && method === 'GET') {
            const result = await getIncomingCommits(id);
            return sendJson(res, 200, { ok: true, ...result });
          }

          if (gitSubPath === 'push' && method === 'POST') {
            const body = await readJsonObjectBody(req);
            const result = await pushProjectBranch(id, {
              branch: typeof body.branch === 'string' ? body.branch : undefined,
              forceWithLease: typeof body.forceWithLease === 'boolean' ? body.forceWithLease : undefined,
            });
            return sendJson(res, 200, { ok: true, ...result });
          }

          if (gitSubPath === 'pull' && method === 'POST') {
            const body = await readJsonObjectBody(req);
            const result = await withWatcherPausedAndNotify(
              id,
              (r) => Boolean(r.updated),
              () => pullProjectBranch(id, {
                noFastForward: typeof body.noFastForward === 'boolean' ? body.noFastForward : undefined,
              }),
            );
            return sendJson(res, 200, { ok: true, ...result });
          }

          if (gitSubPath === 'merge' && method === 'POST') {
            const body = await readJsonObjectBody(req);
            const result = await withWatcherPausedAndNotify(
              id,
              (r) => Boolean(r.merged),
              () => mergeProjectBranch(id, body.sourceBranch),
            );
            return sendJson(res, 200, { ok: true, ...result });
          }

          if (gitSubPath === 'resolve-conflicts' && method === 'POST') {
            const body = await readJsonObjectBody(req);
            if (!isFolderProject(id)) {
              throw makeGitRouteError('PROJECT_NOT_FOUND', `Project "${id}" not found.`, 404);
            }
            if (typeof body.sourceRef !== 'string' || !Array.isArray(body.resolutions)) {
              throw makeGitRouteError(
                'VALIDATION_ERROR',
                'Fields "sourceRef" (string) and "resolutions" (array) are required.',
                400,
              );
            }
            const result = await withWatcherPausedAndNotify(
              id,
              () => true,
              () =>
                withProjectGitLock(id, () =>
                  applyConflictResolutions(getProjectDir(id), body.sourceRef, body.resolutions, {
                    commitMessage: typeof body.commitMessage === 'string' ? body.commitMessage : undefined,
                  }),
                ),
            );
            return sendJson(res, 200, { ok: true, ...result });
          }

          if (gitSubPath === 'publish-github' && method === 'POST') {
            const body = await readJsonObjectBody(req);
            if (typeof body.name !== 'string' || !body.name.trim()) {
              throw makeGitRouteError('VALIDATION_ERROR', 'Field "name" is required.', 400);
            }
            const result = await createAndPublishGitHubRepo({
              projectId: id,
              name: body.name,
              owner: typeof body.owner === 'string' ? body.owner : undefined,
              visibility: body.visibility ?? 'private',
              description: typeof body.description === 'string' ? body.description : undefined,
              account: typeof body.account === 'string' ? body.account : undefined,
            });
            return sendJson(res, 201, { ok: true, ...result });
          }

          if (gitSubPath === 'connect-github' && method === 'POST') {
            const body = await readJsonObjectBody(req);
            if (typeof body.repo !== 'string' || !body.repo.trim()) {
              throw makeGitRouteError('VALIDATION_ERROR', 'Field "repo" is required.', 400);
            }
            const result = await connectExistingGitHubRepo({
              projectId: id,
              repo: body.repo,
              account: typeof body.account === 'string' ? body.account : undefined,
              fetchAfterConnect:
                typeof body.fetchAfterConnect === 'boolean' ? body.fetchAfterConnect : undefined,
            });
            return sendJson(res, 200, { ok: true, ...result });
          }

          if (gitSubPath === 'history' && method === 'GET') {
            const rawLimit = searchParams.get('limit');
            let limit: number | undefined;
            if (rawLimit !== null && rawLimit !== '') {
              const parsedLimit = Number(rawLimit);
              if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
                throw makeGitRouteError('VALIDATION_ERROR', 'Query parameter "limit" must be a positive integer.', 400);
              }
              limit = parsedLimit;
            }
            const branch = searchParams.get('branch') || undefined;
            const filePath = searchParams.get('filePath') || undefined;
            const commits = await getProjectGitHistory(id, { limit, branch, filePath });
            return sendJson(res, 200, { ok: true, commits });
          }

          const commitDiffMatch = gitSubPath.match(/^commits\/([^/]+)$/);
          if (commitDiffMatch && method === 'GET') {
            const sha = decodeURIComponent(commitDiffMatch[1]);
            const diff = await getCommitDiff(id, sha);
            return sendJson(res, 200, { ok: true, ...diff });
          }

          if (gitSubPath === 'restore-file' && method === 'POST') {
            const body = await readJsonObjectBody(req);
            const result = await withWatcherPausedAndNotify(
              id,
              () => true,
              () => restoreFileFromCommit(id, body.sha, body.filePath),
            );
            return sendJson(res, 200, { ok: true, ...result });
          }

          if (gitSubPath === 'restore-commit' && method === 'POST') {
            const body = await readJsonObjectBody(req);
            const result = await withWatcherPausedAndNotify(
              id,
              () => true,
              () => restoreProjectFromCommit(id, body.sha),
            );
            return sendJson(res, 200, { ok: true, ...result });
          }
        } catch (err: any) {
          return sendGitApiError(res, err);
        }
      }

      // ─── Project detail routes: /api/projects/:id ─────────────────────────
      const projectRouteMatch = url.match(/^\/api\/projects\/([^/?#]+)(\/duplicate|\/thumbnail|\/bundle)?(?:\?.*)?$/);
      if (projectRouteMatch) {
        const id = decodeURIComponent(projectRouteMatch[1]);
        const subRoute = projectRouteMatch[2];
        const isDuplicate = subRoute === '/duplicate';
        const isThumbnail = subRoute === '/thumbnail';
        const isBundle = subRoute === '/bundle';

        // GET /api/projects/:id/bundle
        if (isBundle && method === 'GET') {
          const project = getProject(id);
          if (!project) {
            return sendJson(res, 404, { error: 'Project not found' });
          }

          const serialized = JSON.stringify(project.data || {});
          const assetMatches = serialized.matchAll(/(?:\/api)?\/uploads\/([a-zA-Z0-9._-]+)/g);
          const assetFileNames = Array.from(new Set(Array.from(assetMatches, (m) => m[1])));

          // Also check project previewImage
          if (project.previewImage && /(?:\/api)?\/uploads\//.test(project.previewImage)) {
            const previewFile = project.previewImage.replace(/(?:\/api)?\/uploads\//, '').split('?')[0];
            if (previewFile && !assetFileNames.includes(previewFile)) {
              assetFileNames.push(previewFile);
            }
          }

          const assets: Record<string, { base64: string; mime?: string; size: number }> = {};
          for (const filename of assetFileNames) {
            const filePath = getUploadFilePath(filename);
            if (filePath && fs.existsSync(filePath)) {
              try {
                const buf = fs.readFileSync(filePath);
                const ext = path.extname(filename).toLowerCase();
                const mime = MIME_TYPES[ext] || 'application/octet-stream';
                assets[filename] = {
                  base64: buf.toString('base64'),
                  mime,
                  size: buf.length,
                };
              } catch {}
            }
          }

          // Extract any custom fonts declared in globals.css
          const globalsCss = project.data?.files?.['app/globals.css'] || '';
          const fontFaceRegex = /@font-face\s*\{([^}]+)\}/gi;
          const customFonts: any[] = [];
          let ffMatch: RegExpExecArray | null;
          while ((ffMatch = fontFaceRegex.exec(globalsCss)) !== null) {
            const block = ffMatch[1];
            const famMatch = block.match(/font-family:\s*['"]?([^'";]+)['"]?/i);
            const srcMatch = block.match(/url\(['"]?([^'")]+)['"]?\)/i);
            if (!famMatch || !srcMatch) continue;
            const family = famMatch[1].trim();
            const fontUrl = srcMatch[1].trim();
            const weightMatch = block.match(/font-weight:\s*(\d+)/i);
            const weight = weightMatch ? parseInt(weightMatch[1], 10) : 400;
            const styleMatch = block.match(/font-style:\s*(normal|italic|oblique)/i);
            const style = styleMatch && styleMatch[1].toLowerCase() === 'italic' ? 'italic' : 'normal';
            const extMatch = fontUrl.match(/\.(woff2|woff|ttf|otf)(?:[?#]|$)/i);
            const ext = extMatch ? extMatch[1].toLowerCase() : 'woff2';
            customFonts.push({ family, weight, style, ext, url: fontUrl });
          }

          const bundle = {
            format: 'revyme-bundle-v1',
            id: project.id,
            name: project.name,
            exportedAt: new Date().toISOString(),
            data: project.data,
            previewImage: project.previewImage || null,
            folderId: project.folderId || null,
            assets,
            customFonts: customFonts.length > 0 ? customFonts : undefined,
          };

          return sendJson(res, 200, bundle);
        }

        // POST /api/projects/:id/thumbnail
        if (isThumbnail && method === 'POST') {
          try {
            const bodyBuf = await readBodyBuffer(req);
            const body = JSON.parse(bodyBuf.toString('utf-8') || '{}');
            const dataUrl = body.dataUrl || body.previewImage || body.image;
            if (!dataUrl) {
              return sendJson(res, 400, { error: 'dataUrl required' });
            }
            const saved = saveProjectThumbnail(id, dataUrl);
            if (!saved) {
              return sendJson(res, 404, { error: 'Project not found' });
            }
            return sendJson(res, 200, { success: true, previewImage: saved.previewImage, url: saved.previewImage });
          } catch (err: any) {
            return sendJson(res, 500, { error: err.message || 'Failed to save thumbnail' });
          }
        }

        // POST /api/projects/:id/duplicate
        if (isDuplicate && method === 'POST') {
          try {
            const bodyBuf = await readBodyBuffer(req);
            const body = bodyBuf.length ? JSON.parse(bodyBuf.toString('utf-8')) : {};
            const duplicate = duplicateProject(id, body.name);
            if (!duplicate) {
              return sendJson(res, 404, { error: 'Source project not found' });
            }
            return sendJson(res, 201, duplicate);
          } catch (err: any) {
            return sendJson(res, 500, { error: err.message || 'Failed to duplicate project' });
          }
        }

        // GET /api/projects/:id
        if (method === 'GET' && !isDuplicate && !isThumbnail && !isBundle) {
          const project = getProject(id);
          if (!project) {
            return sendJson(res, 404, { error: 'Project not found' });
          }
          if (enableWatcher && isFolderProject(id)) {
            watcher.watch(id);
          }
          return sendJson(res, 200, project);
        }

        // PUT /api/projects/:id
        if (method === 'PUT' && !isDuplicate && !isThumbnail && !isBundle) {
          try {
            const bodyBuf = await readBodyBuffer(req);
            const body = JSON.parse(bodyBuf.toString('utf-8') || '{}');
            const data = body.data;
            const name = body.name;
            const folderId = body.folderId;
            const previewImage = body.previewImage;
            let current = getProject(id);
            if (!current && (data || body.files)) {
              // Creating or importing via PUT
              const saved = saveProject(id, data || body, name, undefined, folderId, previewImage);
              const verData = data || body;
              if (verData && verData.files) {
                saveProjectVersion(id, verData, {
                  branchId: body.branchId,
                  source: body.source || 'manual',
                  label: body.label,
                  changesSummary: body.changesSummary,
                });
              }
              if (enableWatcher && isFolderProject(id)) {
                watcher.watch(id);
              }
              return sendJson(res, 200, { success: true, project: saved });
            }
            if (!current) {
              return sendJson(res, 404, { error: 'Project not found' });
            }
            const saved = saveProject(
              id,
              data !== undefined ? data : current.data,
              name !== undefined ? name : current.name,
              undefined,
              folderId !== undefined ? folderId : current.folderId,
              previewImage !== undefined ? previewImage : current.previewImage,
              data !== undefined ? body.baseRevision : current.revision,
              body.expectedBranch !== undefined ? { expectedBranch: body.expectedBranch } : undefined
            );
            const verData = data !== undefined ? data : current.data;
            if (verData && verData.files) {
              saveProjectVersion(id, verData, {
                branchId: body.branchId,
                source: body.source || 'autosave',
                label: body.label,
                changesSummary: body.changesSummary,
              });
            }
            if (enableWatcher && isFolderProject(id)) {
              watcher.watch(id);
            }
            return sendJson(res, 200, { success: true, project: saved });
          } catch (err: any) {
            const status =
              err.status === 409 || err.code === 'REVISION_CONFLICT' || err.code === 'BRANCH_MISMATCH'
                ? 409
                : 500;
            return sendJson(res, status, {
              error: err.message || 'Failed to save project',
              code: err.code,
              ...(typeof err.currentRevision === 'number' ? { currentRevision: err.currentRevision } : {}),
              ...(typeof err.currentBranch === 'string' ? { currentBranch: err.currentBranch } : {}),
            });
          }
        }

        // DELETE /api/projects/:id
        if (method === 'DELETE' && !isDuplicate && !isThumbnail && !isBundle) {
          watcher.unwatch(id);
          try {
            await manager.stop(id);
            const bDir = manager.getBuildDir(id);
            if (fs.existsSync(bDir)) fs.rmSync(bDir, { recursive: true, force: true });
          } catch {}
          const ok = deleteProject(id);
          if (!ok) {
            return sendJson(res, 404, { error: 'Project not found' });
          }
          return sendJson(res, 200, { success: true });
        }
      }

      // ─── Folder detail routes: /api/folders/:id ───────────────────────────
      const folderRouteMatch = url.match(/^\/api\/folders\/([^/?#]+)/);
      if (folderRouteMatch) {
        const folderId = decodeURIComponent(folderRouteMatch[1]);
        if (method === 'PUT') {
          try {
            const bodyBuf = await readBodyBuffer(req);
            const body = JSON.parse(bodyBuf.toString('utf-8') || '{}');
            const updated = renameFolder(folderId, body.name);
            if (!updated) {
              return sendJson(res, 404, { error: 'Folder not found' });
            }
            return sendJson(res, 200, updated);
          } catch (err: any) {
            return sendJson(res, 500, { error: err.message || 'Failed to rename folder' });
          }
        }
        if (method === 'DELETE') {
          const ok = deleteFolder(folderId);
          if (!ok) {
            return sendJson(res, 404, { error: 'Folder not found' });
          }
          return sendJson(res, 200, { success: true });
        }
      }

      // ─── Local Server routes: /api/local-server/:projectId/* ─────────────
      const localServerMatch = url.match(/^\/api\/local-server\/([^/?#]+)\/(status|build|start|stop|cancel)(?:\/)?(?:[?#].*)?$/);
      if (localServerMatch) {
        const projectId = decodeURIComponent(localServerMatch[1]);
        const action = localServerMatch[2];

        // GET /api/local-server/:projectId/status
        if (action === 'status' && method === 'GET') {
          const status = manager.getStatus(projectId);
          return sendJson(res, 200, { status });
        }

        // POST /api/local-server/:projectId/build
        if (action === 'build' && method === 'POST') {
          try {
            const bodyBuf = await readBodyBuffer(req);
            const body = bodyBuf.length ? JSON.parse(bodyBuf.toString('utf-8')) : {};
            const result = await manager.build(projectId, body.files, body.branch);
            if (result.success) {
              return sendJson(res, 200, { success: true, log: result.log });
            } else {
              return sendJson(res, 500, { error: 'Build failed', log: result.log });
            }
          } catch (err: any) {
            return sendJson(res, 500, { error: err.message || 'Build failed', log: err.stack || '' });
          }
        }

        // POST /api/local-server/:projectId/cancel
        if (action === 'cancel' && method === 'POST') {
          try {
            const status = await manager.cancelBuild(projectId);
            return sendJson(res, 200, status);
          } catch (err: any) {
            return sendJson(res, 500, {
              error: err.message || 'Failed to cancel build',
              status: manager.getStatus(projectId),
            });
          }
        }

        // POST /api/local-server/:projectId/start
        if (action === 'start' && method === 'POST') {
          try {
            const bodyBuf = await readBodyBuffer(req);
            const body = bodyBuf.length ? JSON.parse(bodyBuf.toString('utf-8')) : {};
            const status = await manager.start(projectId, body.port);
            return sendJson(res, 200, status);
          } catch (err: any) {
            return sendJson(res, 500, {
              error: err.message || 'Failed to start server',
              status: manager.getStatus(projectId),
            });
          }
        }

        // POST /api/local-server/:projectId/stop
        if (action === 'stop' && method === 'POST') {
          try {
            const bodyBuf = await readBodyBuffer(req);
            const body = bodyBuf.length ? JSON.parse(bodyBuf.toString('utf-8')) : {};
            const status = body.port !== undefined
              ? await manager.stop(projectId, body.port)
              : await manager.stop(projectId);
            return sendJson(res, 200, status);
          } catch (err: any) {
            return sendJson(res, 500, {
              error: err.message || 'Failed to stop server',
              status: manager.getStatus(projectId),
            });
          }
        }
      }

      next();

    });
  };

  return {
    name: 'revyme-selfhost-api',
    configureServer(server) {
      setupMiddlewares(server.middlewares, server);
      // Hand the local-server builder the publish preparation pipeline. It is
      // loaded through Vite's SSR runner because the app graph imports through
      // the '@/…' aliases, which a static import in this config bundle loses.
      const ssrLoadModule = (server as any).ssrLoadModule;
      if (typeof ssrLoadModule === 'function') {
        manager.setPrepareFiles(async (files) => {
          const mod = await ssrLoadModule.call(server, '/src/code/project/source-export.ts');
          return mod.prepareSiteFiles(files);
        });
      }
      server.httpServer?.once('close', () => {
        watcher.close();
      });
      if (autoStartMcpHttp) {
        bridge.startHttpServer(mcpPort);
        server.httpServer?.on('close', () => {
          void bridge.stopHttpServer();
        });
      }
    },
    configurePreviewServer(server) {
      setupMiddlewares(server.middlewares, server);
      server.httpServer?.once('close', () => {
        watcher.close();
      });
      if (autoStartMcpHttp) {
        bridge.startHttpServer(mcpPort);
        server.httpServer?.on('close', () => {
          void bridge.stopHttpServer();
        });
      }
    },
  };
}
