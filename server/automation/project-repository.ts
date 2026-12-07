// server/automation/project-repository.ts
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  getProject,
  listProjects,
  duplicateProject,
  saveUploadExact,
  deleteUpload,
} from '../storage';
import {
  getProjectDir,
  isFolderProject,
  writeFolderProject,
  applyFolderFileDelta,
  withProjectFileLock,
  readProjectLocalReceipts,
  writeProjectLocalReceipt,
  readDuplicateOrigin,
  readGitBranchHeader,
} from '../folder-storage';
import {
  commitProjectChanges,
  createProjectBranch,
  deleteProjectBranch,
  switchProjectBranch,
} from '../git/git-operations';
import { runGit } from '../git/git-tools';
import type {
  Scope,
  Snapshot,
  Plan,
  Receipt,
} from '../../packages/automation-core/src/contracts';

export interface ProjectRepository {
  getSnapshot(scope: Scope): Promise<Snapshot | null>;
  getRevision(projectId: string, branchId?: string): Promise<number>;
  getReceipt(projectId: string, operationId: string): Promise<Receipt | null>;
  applyPlan(plan: Plan): Promise<Receipt>;
}

export class ConflictError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

export class LocalProjectRepository implements ProjectRepository {
  private projectsDir: string;
  private dataDir: string;
  private receiptsCache = new Map<string, Receipt>(); // key: `${projectId}:${operationId}`

  constructor(customDataDir?: string) {
    const root = customDataDir || process.env.REVYME_DATA_DIR || path.resolve(process.cwd(), 'data');
    this.dataDir = root;
    this.projectsDir = path.join(root, 'projects');
    if (!fs.existsSync(this.projectsDir)) {
      fs.mkdirSync(this.projectsDir, { recursive: true });
    }
  }

  private getProjectFilePath(projectId: string): string {
    const safe = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.projectsDir, `${safe}.json`);
  }

  private getDuplicateReceiptPath(projectId: string, operationId: string): string {
    const key = createHash('sha256').update(JSON.stringify([projectId, operationId])).digest('hex');
    return path.join(this.dataDir, 'automation-receipts', `${key}.json`);
  }

  private persistDuplicateReceipt(receipt: Receipt): void {
    const receiptPath = this.getDuplicateReceiptPath(receipt.projectId, receipt.operationId);
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    const tmp = `${receiptPath}.tmp.${process.pid}.${randomUUID()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(receipt), 'utf8');
      fs.renameSync(tmp, receiptPath);
    } finally {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* target retains recovery record */ }
    }
  }

  private isUploadAssetPath(filePath: string): boolean {
    return (
      filePath.startsWith('public/assets/') ||
      filePath.startsWith('public/images/') ||
      filePath.startsWith('public/uploads/') ||
      filePath.startsWith('public/api/uploads/')
    );
  }

  private isFolderUploadPath(filePath: string): boolean {
    return filePath === 'public/uploads' || filePath.startsWith('public/uploads/');
  }

  private syncUploadChanges(projectId: string, changes: Plan['changes']): void {
    for (const change of changes) {
      if (!this.isUploadAssetPath(change.path)) continue;
      if (change.content === null) {
        try {
          deleteUpload(path.basename(change.path), this.dataDir, projectId);
        } catch {
          // Ignore asset delete sync errors
        }
        continue;
      }
      try {
        const safeName = path.basename(change.path);
        let buf: Buffer;
        if (change.content.startsWith('data:')) {
          const base64Data = change.content.replace(/^data:[^;]+;base64,/, '');
          buf = Buffer.from(base64Data, 'base64');
        } else if (change.path.endsWith('.svg') || change.path.endsWith('.json') || change.path.endsWith('.txt')) {
          buf = Buffer.from(change.content, 'utf8');
        } else {
          try {
            const isBase64 = /^[A-Za-z0-9+/=]+$/.test(change.content.trim().slice(0, 100));
            buf = isBase64 ? Buffer.from(change.content, 'base64') : Buffer.from(change.content, 'utf8');
          } catch {
            buf = Buffer.from(change.content, 'utf8');
          }
        }
        saveUploadExact(safeName, buf, this.dataDir, projectId);
        try {
          const publicApiDir = path.resolve(process.cwd(), 'public/api/uploads');
          if (fs.existsSync(publicApiDir)) {
            fs.writeFileSync(path.join(publicApiDir, safeName), buf);
          }
        } catch {
          // Ignore public/api/uploads mirror errors
        }
      } catch {
        // Ignore asset upload sync errors
      }
    }
  }

  private isValidDuplicateOrigin(
    targetId: string,
    origin: any,
    projectId: string,
    operationId: string
  ): boolean {
    return Boolean(
      origin?.sourceProjectId === projectId &&
      origin.operationId === operationId &&
      origin.receipt?.planHash === origin.planHash &&
      origin.receipt?.projectId === projectId &&
      origin.receipt?.operationId === operationId &&
      Array.isArray(origin.receipt?.createdIds) &&
      origin.receipt.createdIds.includes(targetId)
    );
  }

  private createEmptyRecord(projectId: string): any {
    return {
      id: projectId,
      name: projectId,
      fileCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      revision: 1,
      data: {
        format: 'revyme-v2',
        files: {},
        branches: {},
        settings: {},
      },
      receipts: {},
    };
  }

  private applyChangesAndActionToRecord(
    record: any,
    plan: Plan,
    opts: { isFolder: boolean; hasGit: boolean }
  ): string[] {
    const branchId = plan.scope.branchId || 'main';
    if (!record.data) record.data = { format: 'revyme-v2', files: {} };
    if (!record.data.files) record.data.files = {};

    const activeBranchId = record.data.activeBranchId || 'main';
    const isWorkingTreeBranch =
      opts.isFolder && opts.hasGit
        ? activeBranchId === branchId
        : branchId === 'main';

    let targetFiles: Record<string, string>;
    if (isWorkingTreeBranch) {
      targetFiles = record.data.files;
    } else {
      if (!record.data.branches) record.data.branches = {};
      if (!record.data.branches[branchId] || !record.data.branches[branchId].files) {
        throw new ConflictError('BRANCH_NOT_FOUND', `Branch "${branchId}" does not exist.`);
      }
      targetFiles = record.data.branches[branchId].files;
    }

    const changedFiles: string[] = [];
    for (const change of plan.changes) {
      changedFiles.push(change.path);
      if (opts.isFolder && this.isFolderUploadPath(change.path)) {
        // Binary upload files in public/uploads/ are written via saveUploadExact / deleteUpload.
        continue;
      }
      const destination = change.path.startsWith('_meta/') ? record.data.files : targetFiles;
      if (change.content === null) {
        delete destination[change.path];
      } else {
        destination[change.path] = change.content;
      }
    }

    if (!isWorkingTreeBranch && plan.changes.some(change => !change.path.startsWith('_meta/'))) {
      const branch = record.data.branches[branchId];
      const current = Object.entries(branch.files).filter(([p]) => !p.startsWith('_meta/'));
      const base = branch.baseSnapshot || {};
      const basePaths = Object.keys(base).filter(p => !p.startsWith('_meta/'));
      branch.status = current.length === basePaths.length && current.every(([p, content]) => base[p] === content) ? 'clean' : 'dirty';
      branch.lastEditedAt = Date.now();
    }

    // Branch metadata and the receipt share the same CAS and durable write as
    // file changes. The validator has checked the action against this revision.
    const action = plan.projectAction;
    if (action && action.kind !== 'project.duplicate') {
      record.data.branches ||= {};
      if (action.kind === 'branch.create') {
        const source = action.from === 'main' ? record.data.files : record.data.branches[action.from].files;
        const files = Object.fromEntries(Object.entries(source).filter(([p]) => !p.startsWith('_meta/')));
        const order = Object.values(record.data.branches).reduce<number>((max, branch: any) => Math.max(max, (branch.order ?? -1) + 1), 0);
        record.data.branches[action.id] = {
          files,
          baseSnapshot: { ...files },
          status: 'clean',
          parentId: action.from,
          order,
          createdAt: action.createdAt,
          lastEditedAt: null,
        };
        record.data.activeBranchId = action.id;
      } else if (action.kind === 'branch.switch') {
        record.data.activeBranchId = action.id;
      } else if (action.kind === 'branch.delete') {
        delete record.data.branches[action.id];
        if (record.data.activeBranchId === action.id) record.data.activeBranchId = 'main';
      } else if (action.kind === 'branch.apply') {
        for (const change of action.mainChanges) {
          changedFiles.push(change.path);
          if (change.content === null) delete record.data.files[change.path];
          else record.data.files[change.path] = change.content;
        }
        const files = Object.fromEntries(Object.entries(record.data.files).filter(([p]) => !p.startsWith('_meta/')));
        const branch = record.data.branches[action.id];
        branch.files = files;
        branch.baseSnapshot = { ...files };
        branch.status = 'clean';
        if (action.mainChanges.length) record.data.activeBranchId = 'main';
      } else {
        for (const change of action.mainChanges) {
          changedFiles.push(change.path);
          if (change.content === null) delete record.data.files[change.path];
          else record.data.files[change.path] = change.content;
        }
        if (action.branches) {
          record.data.branches = action.branches;
          record.data.activeBranchId = action.activeBranchId ?? 'main';
        }
      }
      record.data.format = 'revyme-v2';
      record.data.mainBranchId = 'main';
    }

    return changedFiles;
  }

  private isIgnoredBranchTreePath(relPath: string): boolean {
    const parts = relPath.split('/');
    if (parts.some((p) => p === '.git' || p === '.revyme' || p === 'node_modules' || p === '.next' || p === 'out' || p === 'dist')) {
      return true;
    }
    if (
      relPath === '.gitignore' ||
      relPath === '.gitattributes' ||
      relPath === '.DS_Store' ||
      relPath === 'Thumbs.db' ||
      relPath === '_meta/history.json' ||
      relPath === '_meta/agent-chats.json' ||
      relPath === 'public/uploads' ||
      relPath.startsWith('public/uploads/')
    ) {
      return true;
    }
    return false;
  }

  private async readGitBranchFiles(
    projectDir: string,
    targetBranch: string,
    workingTreeFiles: Record<string, string>,
  ): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    const treeRes = await runGit(
      projectDir,
      ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', `refs/heads/${targetBranch}`],
      { allowNonZero: true },
    );

    if (treeRes.exitCode === 0 && treeRes.stdout) {
      const entries = treeRes.stdout.split('\0').filter(Boolean);
      for (const entry of entries) {
        const tabIdx = entry.indexOf('\t');
        if (tabIdx === -1) continue;
        const meta = entry.slice(0, tabIdx).trim().split(/\s+/);
        const objType = meta[1];
        const sha = meta[2];
        const relPath = entry.slice(tabIdx + 1);
        if (objType !== 'blob' || !sha || !relPath || this.isIgnoredBranchTreePath(relPath)) {
          continue;
        }
        const blobRes = await runGit(projectDir, ['cat-file', '-p', sha]);
        files[relPath] = blobRes.stdout;
      }
    }

    for (const [p, content] of Object.entries(workingTreeFiles)) {
      if (p.startsWith('_meta/') && typeof content === 'string') {
        files[p] = content;
      }
    }
    return files;
  }

  async getSnapshot(scope: Scope): Promise<Snapshot | null> {
    const record = getProject(scope.projectId, this.dataDir);
    if (!record) return null;

    const revision = typeof record.revision === 'number' ? record.revision : 1;
    const branchId = scope.branchId || 'main';
    const projectDir = isFolderProject(scope.projectId, this.dataDir)
      ? getProjectDir(scope.projectId, this.dataDir)
      : null;
    const hasGit = Boolean(projectDir && fs.existsSync(path.join(projectDir, '.git')));
    const gitHeader = hasGit && projectDir ? readGitBranchHeader(projectDir) : null;
    const activeBranchId = gitHeader ? gitHeader.activeBranchId : (record.data?.activeBranchId || 'main');
    const workingTreeFiles: Record<string, string> = record.data?.files || {};

    let filesMap: Record<string, string> = {};
    let mainFilesMap: Record<string, string> = workingTreeFiles;

    if (hasGit && projectDir && gitHeader) {
      if (!gitHeader.branchNames.includes(branchId)) {
        return null;
      }
      if (branchId === activeBranchId) {
        filesMap = workingTreeFiles;
      } else {
        filesMap = await this.readGitBranchFiles(projectDir, branchId, workingTreeFiles);
      }

      if (activeBranchId !== 'main') {
        if (branchId === 'main') {
          mainFilesMap = filesMap;
        } else if (gitHeader.branchNames.includes('main')) {
          mainFilesMap = await this.readGitBranchFiles(projectDir, 'main', workingTreeFiles);
        }
      }
    } else if (branchId === 'main') {
      filesMap = workingTreeFiles;
    } else {
      const branch = record.data?.branches?.[branchId];
      if (branch && branch.files) {
        // ProjectFS keeps editor metadata in main even while a work branch is
        // active. Ignore stale metadata in older branch snapshots.
        filesMap = {};
        for (const [p, content] of Object.entries(branch.files)) {
          if (!p.startsWith('_meta/') && typeof content === 'string') filesMap[p] = content;
        }
        for (const [p, content] of Object.entries(workingTreeFiles)) {
          if (p.startsWith('_meta/') && typeof content === 'string') filesMap[p] = content;
        }
      } else {
        return null;
      }
    }

    return {
      scope: { ...scope },
      revision,
      files: new Map(Object.entries(filesMap)),
      config: record.data?.settings || {},
      branches: record.data?.branches || {},
      mainFiles: mainFilesMap,
      activeBranchId,
    };
  }

  async getRevision(projectId: string, _branchId = 'main'): Promise<number> {
    const record = getProject(projectId, this.dataDir);
    return typeof record?.revision === 'number' ? record.revision : 1;
  }

  async getReceipt(projectId: string, operationId: string): Promise<Receipt | null> {
    const cacheKey = `${projectId}:${operationId}`;
    if (this.receiptsCache.has(cacheKey)) {
      return this.receiptsCache.get(cacheKey)!;
    }

    if (isFolderProject(projectId, this.dataDir)) {
      const localReceipts = readProjectLocalReceipts(projectId, this.dataDir);
      if (localReceipts?.[operationId]) {
        const r = localReceipts[operationId] as Receipt;
        this.receiptsCache.set(cacheKey, r);
        return r;
      }
    } else {
      const record = getProject(projectId, this.dataDir);
      if (record?.receipts?.[operationId]) {
        const r = record.receipts[operationId] as Receipt;
        this.receiptsCache.set(cacheKey, r);
        return r;
      }
    }

    try {
      const persisted = JSON.parse(fs.readFileSync(this.getDuplicateReceiptPath(projectId, operationId), 'utf8'));
      if (persisted.projectId === projectId && persisted.operationId === operationId) {
        this.receiptsCache.set(cacheKey, persisted);
        return persisted as Receipt;
      }
    } catch { /* an absent receipt may still be recovered from the target */ }

    // If publication succeeded but the source receipt write was interrupted,
    // the duplicate itself is the durable recovery record.
    for (const summary of listProjects(this.dataDir)) {
      if (!isFolderProject(summary.id, this.dataDir)) continue;
      try {
        const origin = readDuplicateOrigin(summary.id, this.dataDir);
        if (origin && this.isValidDuplicateOrigin(summary.id, origin, projectId, operationId)) {
          try { this.persistDuplicateReceipt(origin.receipt); } catch { /* target still provides the receipt */ }
          this.receiptsCache.set(cacheKey, origin.receipt);
          return origin.receipt as Receipt;
        }
      } catch { /* ignore invalid folder records */ }
    }

    if (fs.existsSync(this.projectsDir)) {
      for (const file of fs.readdirSync(this.projectsDir)) {
        if (!file.endsWith('.json') || file.includes('.tmp.')) continue;
        try {
          const target = JSON.parse(fs.readFileSync(path.join(this.projectsDir, file), 'utf8'));
          const origin = target.duplicateOrigin;
          if (origin && this.isValidDuplicateOrigin(target.id, origin, projectId, operationId)) {
            // Repair the independent journal so recovery survives target deletion.
            try { this.persistDuplicateReceipt(origin.receipt); } catch { /* target still provides the receipt */ }
            this.receiptsCache.set(cacheKey, origin.receipt);
            return origin.receipt as Receipt;
          }
        } catch { /* ignore unrelated invalid records */ }
      }
    }
    return null;
  }

  private assertIdempotency(existing: Receipt | null, plan: Plan): Receipt | null {
    if (!existing) return null;
    if (existing.planHash === plan.planHash) {
      return existing;
    }
    throw new ConflictError(
      'OPERATION_ID_CONFLICT',
      `Operation ID "${plan.operationId}" was already applied with a different planHash.`
    );
  }

  private applyPlanLegacy(plan: Plan, filePath: string): Receipt {
    const projectId = plan.scope.projectId;
    const branchId = plan.scope.branchId || 'main';
    const record = getProject(projectId, this.dataDir) || this.createEmptyRecord(projectId);

    const currentRevision = typeof record.revision === 'number' ? record.revision : 1;
    if (plan.baseRevision !== currentRevision) {
      throw new ConflictError(
        'REVISION_CONFLICT',
        `CAS rejection: plan base revision is ${plan.baseRevision}, but current project revision is ${currentRevision}.`
      );
    }

    const changedFiles = this.applyChangesAndActionToRecord(record, plan, { isFolder: false, hasGit: false });
    this.syncUploadChanges(projectId, plan.changes);

    const nextRevision = currentRevision + 1;
    record.revision = nextRevision;
    record.updatedAt = Date.now();
    record.fileCount = Object.keys(record.data.files).length;

    const receipt: Receipt = {
      operationId: plan.operationId,
      projectId,
      branchId,
      revision: nextRevision,
      planHash: plan.planHash,
      changedFiles,
      createdIds: [...plan.createdIds],
    };

    if (!record.receipts) record.receipts = {};
    record.receipts[plan.operationId] = receipt;

    // Durable atomic write via temporary file
    const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2), 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      if (fs.existsSync(tmpPath)) {
        try { fs.unlinkSync(tmpPath); } catch {}
      }
      throw err;
    }

    this.receiptsCache.set(`${projectId}:${plan.operationId}`, receipt);
    return receipt;
  }

  async applyPlan(plan: Plan): Promise<Receipt> {
    const projectId = plan.scope.projectId;
    const branchId = plan.scope.branchId || 'main';

    // 1. Check idempotency
    const idempotent = this.assertIdempotency(await this.getReceipt(projectId, plan.operationId), plan);
    if (idempotent) return idempotent;

    // 2. Handle project.duplicate without creating or locking a missing source dir
    if (plan.projectAction?.kind === 'project.duplicate') {
      const action = plan.projectAction;
      const sourceRecord = getProject(projectId, this.dataDir);
      const currentRevision = typeof sourceRecord?.revision === 'number' ? sourceRecord.revision : 1;
      if (plan.baseRevision !== currentRevision) {
        throw new ConflictError(
          'REVISION_CONFLICT',
          `CAS rejection: plan base revision is ${plan.baseRevision}, but current project revision is ${currentRevision}.`
        );
      }
      if (!sourceRecord) {
        throw new ConflictError('PROJECT_NOT_FOUND', `Source project "${projectId}" no longer exists.`);
      }
      // A duplicate creates a separate record; it does not change the source
      // document revision. The receipt is also embedded in the new record.
      const receipt: Receipt = {
        operationId: plan.operationId,
        projectId,
        branchId,
        revision: currentRevision,
        planHash: plan.planHash,
        changedFiles: [],
        createdIds: [action.id],
      };
      try {
        const duplicate = duplicateProject(projectId, action.name, this.dataDir, {
          targetId: action.id,
          baseRevision: currentRevision,
          folderId: action.folderId,
          origin: {
            sourceProjectId: projectId,
            operationId: plan.operationId,
            planHash: plan.planHash,
            receipt,
          },
        });
        if (!duplicate) {
          throw new ConflictError('PROJECT_NOT_FOUND', `Source project "${projectId}" no longer exists.`);
        }
      } catch (err) {
        if (err instanceof ConflictError) throw err;
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes('REVISION_CONFLICT')) throw new ConflictError('REVISION_CONFLICT', message);
        if (message.includes('PROJECT_ALREADY_EXISTS') || (err as NodeJS.ErrnoException)?.code === 'EEXIST') {
          throw new ConflictError('PROJECT_ALREADY_EXISTS', `Project "${action.id}" already exists.`);
        }
        throw err;
      }
      // The source document is untouched. Persist the receipt independently so
      // a concurrent editor save cannot be overwritten by an older snapshot.
      this.persistDuplicateReceipt(receipt);
      this.receiptsCache.set(`${projectId}:${plan.operationId}`, receipt);
      return receipt;
    }

    // 3. Preserve unmigrated legacy .json projects in place
    const folderExists = isFolderProject(projectId, this.dataDir);
    const legacyFilePath = this.getProjectFilePath(projectId);
    if (!folderExists && fs.existsSync(legacyFilePath)) {
      return this.applyPlanLegacy(plan, legacyFilePath);
    }

    // Reject stale or non-main commits on absent projects before creating lock dirs
    if (!folderExists) {
      if (plan.baseRevision !== 1) {
        throw new ConflictError(
          'REVISION_CONFLICT',
          `CAS rejection: plan base revision is ${plan.baseRevision}, but current project revision is 1.`
        );
      }
      if (branchId !== 'main') {
        throw new ConflictError('BRANCH_NOT_FOUND', `Branch "${branchId}" does not exist.`);
      }
    }

    // 4. Folder-backed project write protected by per-project file lock
    const projectDir = getProjectDir(projectId, this.dataDir);
    return withProjectFileLock(projectDir, async () => {
      const lockedIdempotent = this.assertIdempotency(await this.getReceipt(projectId, plan.operationId), plan);
      if (lockedIdempotent) return lockedIdempotent;

      const existing = getProject(projectId, this.dataDir);
      const existsNow = Boolean(existing && isFolderProject(projectId, this.dataDir));
      const currentRevision = typeof existing?.revision === 'number' ? existing.revision : 1;

      if (plan.baseRevision !== currentRevision) {
        throw new ConflictError(
          'REVISION_CONFLICT',
          `CAS rejection: plan base revision is ${plan.baseRevision}, but current project revision is ${currentRevision}.`
        );
      }

      const hasGit = fs.existsSync(path.join(projectDir, '.git'));
      const gitHeader = hasGit ? readGitBranchHeader(projectDir) : null;
      const activeBranchId = gitHeader
        ? gitHeader.activeBranchId
        : (existing?.data?.activeBranchId || 'main');
      const isWorkingTreeBranch = hasGit
        ? activeBranchId === branchId
        : branchId === 'main';

      if (existsNow && !plan.projectAction && hasGit && !isWorkingTreeBranch) {
        if (!gitHeader!.branchNames.includes(branchId)) {
          throw new ConflictError('BRANCH_NOT_FOUND', `Branch "${branchId}" does not exist.`);
        }
        throw new ConflictError(
          'BRANCH_MISMATCH',
          `Expected branch "${branchId}", but repository is on "${activeBranchId}"`
        );
      }

      // Git-backed branch lifecycle actions for folder projects with `.git/`
      if (
        existsNow &&
        hasGit &&
        plan.projectAction &&
        (plan.projectAction.kind === 'branch.create' ||
          plan.projectAction.kind === 'branch.switch' ||
          plan.projectAction.kind === 'branch.delete' ||
          plan.projectAction.kind === 'branch.apply')
      ) {
        const action = plan.projectAction;
        let expectedBranchAfterAction: string | undefined;
        let upsert: Record<string, string> = {};
        let remove: string[] = [];
        const changedFiles: string[] = [];

        if (action.kind === 'branch.create') {
          await createProjectBranch(projectId, action.id, action.from, this.dataDir);
          expectedBranchAfterAction = action.id;
        } else if (action.kind === 'branch.switch') {
          await switchProjectBranch(projectId, action.id, this.dataDir);
          expectedBranchAfterAction = action.id;
        } else if (action.kind === 'branch.delete') {
          if (activeBranchId === action.id && action.id !== 'main') {
            await switchProjectBranch(projectId, 'main', this.dataDir);
          }
          await deleteProjectBranch(projectId, action.id, true, this.dataDir);
        } else if (action.kind === 'branch.apply') {
          if (activeBranchId !== 'main') {
            await switchProjectBranch(projectId, 'main', this.dataDir);
          }
          expectedBranchAfterAction = 'main';
          for (const change of action.mainChanges) {
            changedFiles.push(change.path);
            if (this.isFolderUploadPath(change.path)) {
              continue;
            }
            if (change.content === null) {
              remove.push(change.path);
            } else {
              upsert[change.path] = change.content;
            }
          }
        }

        let updatedRevision = currentRevision + 1;
        try {
          const updated = applyFolderFileDelta(
            projectId,
            { upsert, remove },
            {
              baseRevision: plan.baseRevision,
              ...(expectedBranchAfterAction !== undefined
                ? { expectedBranch: expectedBranchAfterAction }
                : {}),
            },
            this.dataDir
          );
          if (typeof updated.revision === 'number') {
            updatedRevision = updated.revision;
          }
        } catch (err: any) {
          if (err?.code === 'REVISION_CONFLICT') {
            throw new ConflictError('REVISION_CONFLICT', err.message);
          }
          if (err?.code === 'BRANCH_MISMATCH') {
            throw new ConflictError('BRANCH_MISMATCH', err.message);
          }
          throw err;
        }

        if (action.kind === 'branch.apply') {
          this.syncUploadChanges(projectId, action.mainChanges);
          const statusRes = await runGit(projectDir, ['status', '--porcelain'], {
            allowNonZero: true,
          });
          if (statusRes.exitCode === 0 && statusRes.stdout.trim()) {
            await commitProjectChanges(
              projectId,
              { message: `Apply branch ${action.id} to main`, all: true },
              this.dataDir
            );
          }
        }

        const receipt: Receipt = {
          operationId: plan.operationId,
          projectId,
          branchId,
          revision: updatedRevision,
          planHash: plan.planHash,
          changedFiles,
          createdIds: [...plan.createdIds],
        };
        writeProjectLocalReceipt(projectId, plan.operationId, receipt, this.dataDir);
        this.receiptsCache.set(`${projectId}:${plan.operationId}`, receipt);
        return receipt;
      }

      // Incremental delta path for pure file changes on existing folder working tree
      if (existsNow && !plan.projectAction && isWorkingTreeBranch) {
        const upsert: Record<string, string> = {};
        const remove: string[] = [];
        const changedFiles: string[] = [];

        for (const change of plan.changes) {
          changedFiles.push(change.path);
          if (this.isFolderUploadPath(change.path)) {
            continue;
          }
          if (change.content === null) {
            remove.push(change.path);
          } else {
            upsert[change.path] = change.content;
          }
        }

        let updatedRevision = currentRevision + 1;
        try {
          const updated = applyFolderFileDelta(
            projectId,
            { upsert, remove },
            {
              baseRevision: plan.baseRevision,
              ...(hasGit ? { expectedBranch: branchId } : {}),
            },
            this.dataDir
          );
          if (typeof updated.revision === 'number') {
            updatedRevision = updated.revision;
          }
        } catch (err: any) {
          if (err?.code === 'REVISION_CONFLICT') {
            throw new ConflictError('REVISION_CONFLICT', err.message);
          }
          if (err?.code === 'BRANCH_MISMATCH') {
            throw new ConflictError('BRANCH_MISMATCH', err.message);
          }
          throw err;
        }

        this.syncUploadChanges(projectId, plan.changes);

        const receipt: Receipt = {
          operationId: plan.operationId,
          projectId,
          branchId,
          revision: updatedRevision,
          planHash: plan.planHash,
          changedFiles,
          createdIds: [...plan.createdIds],
        };
        writeProjectLocalReceipt(projectId, plan.operationId, receipt, this.dataDir);
        this.receiptsCache.set(`${projectId}:${plan.operationId}`, receipt);
        return receipt;
      }

      // Full write path: new folder project initialization, non-main revyme-v2 branch, or projectAction
      const record = existing || this.createEmptyRecord(projectId);
      if (hasGit && gitHeader) {
        record.data ||= { format: 'revyme-v2', files: {} };
        record.data.activeBranchId = activeBranchId;
      }
      const changedFiles = this.applyChangesAndActionToRecord(record, plan, {
        isFolder: true,
        hasGit,
      });

      const nextRevision = currentRevision + 1;
      record.revision = nextRevision;
      record.updatedAt = Date.now();
      record.fileCount = Object.keys(record.data.files).length;

      try {
        writeFolderProject(record, this.dataDir, hasGit ? { expectedBranch: branchId } : undefined);
      } catch (err: any) {
        if (err?.code === 'BRANCH_MISMATCH') {
          throw new ConflictError('BRANCH_MISMATCH', err.message);
        }
        throw err;
      }

      // Run after writeFolderProject so isFolderProject() is true for brand-new projects
      this.syncUploadChanges(projectId, plan.changes);

      const receipt: Receipt = {
        operationId: plan.operationId,
        projectId,
        branchId,
        revision: nextRevision,
        planHash: plan.planHash,
        changedFiles,
        createdIds: [...plan.createdIds],
      };
      writeProjectLocalReceipt(projectId, plan.operationId, receipt, this.dataDir);
      this.receiptsCache.set(`${projectId}:${plan.operationId}`, receipt);
      return receipt;
    });
  }
}
