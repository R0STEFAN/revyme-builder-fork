// server/automation/automation.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { LocalProjectRepository, ConflictError } from './project-repository';
import { CommitService } from './commit-service';
import { createAutomationMiddleware } from './api';
import { createPlan } from '../../packages/automation-core/src/plan';
import { saveProject, getProject } from '../storage';
import {
  isFolderProject,
  getProjectDir,
  readProjectLocalReceipts,
} from '../folder-storage';
import { execFileSync } from 'node:child_process';

function createMockReqRes(opts: {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: string | object;
}) {
  const req = new EventEmitter() as any;
  req.method = opts.method || 'GET';
  req.url = opts.url;
  req.headers = { ...(opts.headers || {}) };

  const bodyData =
    opts.body !== undefined
      ? typeof opts.body === 'string'
        ? opts.body
        : JSON.stringify(opts.body)
      : '';

  const res = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    writtenData: [] as string[],
    setHeader(name: string, val: string) {
      this.headers[name.toLowerCase()] = val;
    },
    writeHead(code: number, headers?: Record<string, string>) {
      this.statusCode = code;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          this.headers[k.toLowerCase()] = v;
        }
      }
    },
    write(chunk: string) {
      this.writtenData.push(chunk);
    },
    end(chunk?: string) {
      if (chunk) this.writtenData.push(chunk);
      this.ended = true;
    },
    ended: false,
  };

  return { req, res, bodyData };
}

describe('T04: Canonical Repository, CAS/Idempotency and Commit Service', () => {
  let tmpDir: string;
  let repo: LocalProjectRepository;
  let service: CommitService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revyme-t04-test-'));
    repo = new LocalProjectRepository(tmpDir);
    service = new CommitService(repo);
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  describe('CAS & Concurrent Commit Enforcement', () => {
    it('applies initial plan at baseRevision 1 and increments to revision 2', async () => {
      const scope = { projectId: 'test-p1', branchId: 'main' };
      const plan = createPlan({
        scope,
        baseRevision: 1,
        operationId: 'op-init',
        changes: [
          {
            path: 'app/page.tsx',
            beforeHash: null,
            content: `export default function Page() { return <div data-id="root">Init</div>; }`,
          },
        ],
      });

      const receipt = await repo.applyPlan(plan);
      expect(receipt.revision).toBe(2);
      expect(receipt.operationId).toBe('op-init');

      const snapshot = await repo.getSnapshot(scope);
      expect(snapshot?.revision).toBe(2);
      expect(snapshot?.files.get('app/page.tsx')).toContain('Init');
    });

    it('rejects concurrent commits based on the same base revision', async () => {
      const scope = { projectId: 'test-concurrency', branchId: 'main' };

      // Initialize project at revision 7
      const initPlan = createPlan({
        scope,
        baseRevision: 1,
        operationId: 'op-setup',
        changes: [
          {
            path: 'app/page.tsx',
            beforeHash: null,
            content: `export default function Page() { return <div data-id="root">Rev7</div>; }`,
          },
        ],
      });
      await repo.applyPlan(initPlan); // Revision is now 2
      const previousHash = createHash('sha256').update(initPlan.changes[0].content!).digest('hex');

      // Two concurrent plans based on revision 2
      const planA = createPlan({
        scope,
        baseRevision: 2,
        operationId: 'op-concurrent-A',
        changes: [
          {
            path: 'app/page.tsx',
            beforeHash: previousHash,
            content: `export default function Page() { return <div data-id="root">From A</div>; }`,
          },
        ],
      });

      const planB = createPlan({
        scope,
        baseRevision: 2,
        operationId: 'op-concurrent-B',
        changes: [
          {
            path: 'app/page.tsx',
            beforeHash: previousHash,
            content: `export default function Page() { return <div data-id="root">From B</div>; }`,
          },
        ],
      });

      // Commit through service to test serialized CAS
      const [resA, resB] = await Promise.all([service.commit(planA), service.commit(planB)]);

      // Exactly one should succeed with committed status, the other must fail with REVISION_CONFLICT
      const successes = [resA, resB].filter((r) => r.ok);
      const conflicts = [resA, resB].filter((r) => !r.ok && r.error?.code === 'REVISION_CONFLICT');

      expect(successes).toHaveLength(1);
      expect(conflicts).toHaveLength(1);
      expect(successes[0].meta.revision).toBe(3);
    });

    it('stale plan write is refused without modifying project files', async () => {
      const scope = { projectId: 'test-stale', branchId: 'main' };
      const plan1 = createPlan({
        scope,
        baseRevision: 1,
        operationId: 'op-1',
        changes: [
          {
            path: 'app/page.tsx',
            beforeHash: null,
            content: `export default function Page() { return <div data-id="root">First</div>; }`,
          },
        ],
      });
      await repo.applyPlan(plan1); // revision 2

      const stalePlan = createPlan({
        scope,
        baseRevision: 1, // stale
        operationId: 'op-stale',
        changes: [
          {
            path: 'app/page.tsx',
            beforeHash: null,
            content: `export default function Page() { return <div data-id="root">Clobber Attempt</div>; }`,
          },
        ],
      });

      const result = await service.commit(stalePlan);
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('REVISION_CONFLICT');

      // Check that content was NOT overwritten
      const snapshot = await repo.getSnapshot(scope);
      expect(snapshot?.revision).toBe(2);
      expect(snapshot?.files.get('app/page.tsx')).toContain('First');
    });
  });

  describe('Idempotency & Operation Recovery', () => {
    it('returns the same receipt when re-applying identical operationId and planHash', async () => {
      const scope = { projectId: 'test-idempotent', branchId: 'main' };
      const plan = createPlan({
        scope,
        baseRevision: 1,
        operationId: 'op-repeat',
        changes: [
          {
            path: 'app/page.tsx',
            beforeHash: null,
            content: `export default function Page() { return <div data-id="root">Repeatable</div>; }`,
          },
        ],
      });

      const receipt1 = await repo.applyPlan(plan);
      const receipt2 = await repo.applyPlan(plan);

      expect(receipt1.revision).toBe(receipt2.revision);
      expect(receipt1.planHash).toBe(receipt2.planHash);
      expect(receipt1.operationId).toBe(receipt2.operationId);

      // Verify status query returns the exact receipt
      const queried = await service.status('test-idempotent', 'op-repeat');
      expect(queried).toEqual(receipt1);
    });

    it('rejects duplicate operationId with different planHash', async () => {
      const scope = { projectId: 'test-conflict-id', branchId: 'main' };
      const plan1 = createPlan({
        scope,
        baseRevision: 1,
        operationId: 'op-reuse',
        changes: [
          {
            path: 'app/page.tsx',
            beforeHash: null,
            content: `export default function Page() { return <div data-id="root">First Content</div>; }`,
          },
        ],
      });
      await repo.applyPlan(plan1);

      const plan2 = createPlan({
        scope,
        baseRevision: 1,
        operationId: 'op-reuse', // Reused operationId but different changes!
        changes: [
          {
            path: 'app/page.tsx',
            beforeHash: null,
            content: `export default function Page() { return <div data-id="root">Different Content</div>; }`,
          },
        ],
      });

      await expect(repo.applyPlan(plan2)).rejects.toThrow(ConflictError);
    });
  });

  describe('HTTP Automation API Middleware', () => {
    it('notifies the live editor after a committed automation plan', async () => {
      const scope = { projectId: 'test-live-editor', branchId: 'main' };
      const initial = createPlan({
        scope,
        baseRevision: 1,
        operationId: 'op-live-init',
        changes: [{ path: 'notes.txt', beforeHash: null, content: 'before' }],
      });
      await repo.applyPlan(initial);

      const plan = createPlan({
        scope,
        baseRevision: 2,
        operationId: 'op-live-update',
        changes: [{
          path: 'notes.txt',
          beforeHash: createHash('sha256').update('before').digest('hex'),
          content: 'after',
        }],
      });
      const onCommit = vi.fn().mockResolvedValue({ applied: true });
      const middleware = createAutomationMiddleware({ repository: repo, commitService: service, onCommit });
      const { req, res, bodyData } = createMockReqRes({
        method: 'POST', url: '/api/automation/commit', body: plan,
      });
      const ended = new Promise<void>((resolve) => {
        const end = res.end;
        res.end = function (chunk?: string) { end.call(this, chunk); resolve(); };
      });

      middleware(req, res, () => {});
      req.emit('data', Buffer.from(bodyData));
      req.emit('end');
      await ended;

      expect(res.statusCode).toBe(200);
      expect(onCommit).toHaveBeenCalledOnce();
      expect(onCommit.mock.calls[0][0]).toMatchObject({
        plan: { scope, baseRevision: 2 },
        receipt: { operationId: 'op-live-update', revision: 3, changedFiles: ['notes.txt'] },
      });
    });

    it('preserves UTF-8 characters split across request chunks during plan validation', async () => {
      const middleware = createAutomationMiddleware({ repository: repo, commitService: service });
      const scope = { projectId: 'test-http-utf8', branchId: 'main' };
      const initial = createPlan({
        scope,
        baseRevision: 1,
        operationId: 'op-http-utf8-init',
        changes: [{ path: 'notes.txt', beforeHash: null, content: 'old' }],
      });
      await repo.applyPlan(initial);

      const nextContent = 'Привіт, Україно 🌻';
      const plan = createPlan({
        scope,
        baseRevision: 2,
        operationId: 'op-http-utf8-validation',
        changes: [{
          path: 'notes.txt',
          beforeHash: createHash('sha256').update('old').digest('hex'),
          content: nextContent,
        }],
      });
      const { req, res, bodyData } = createMockReqRes({
        method: 'POST',
        url: '/api/automation/plan',
        body: plan,
      });
      const endPromise = new Promise<void>((resolve) => {
        const originalEnd = res.end;
        res.end = function (chunk?: string) {
          originalEnd.call(this, chunk);
          resolve();
        };
      });

      const body = Buffer.from(bodyData);
      const splitAt = body.indexOf(Buffer.from('Привіт')) + 1;
      expect(splitAt).toBeGreaterThan(0);
      middleware(req, res, () => {});
      req.emit('data', body.subarray(0, splitAt));
      req.emit('data', body.subarray(splitAt));
      req.emit('end');
      await endPromise;

      expect(res.statusCode).toBe(200);
      const result = JSON.parse(res.writtenData.join(''));
      expect(result.ok).toBe(true);
      expect(result.data.issues).not.toContainEqual(expect.objectContaining({ code: 'PLAN_HASH_MISMATCH' }));
    });

    it('serves snapshot, validates plan, and commits with CAS via HTTP', async () => {
      const middleware = createAutomationMiddleware({ repository: repo, commitService: service });

      // 1. Initialize project
      const scope = { projectId: 'test-http', branchId: 'main' };
      const plan = createPlan({
        scope,
        baseRevision: 1,
        operationId: 'op-http-init',
        changes: [
          {
            path: 'app/page.tsx',
            beforeHash: null,
            content: `export default function Page() { return <div data-id="root">Hello HTTP</div>; }`,
          },
        ],
      });
      await repo.applyPlan(plan); // rev 2
      const previousHash = createHash('sha256').update(plan.changes[0].content!).digest('hex');

      // 2. GET /api/automation/snapshot
      const { req: snapReq, res: snapRes } = createMockReqRes({
        method: 'GET',
        url: '/api/automation/snapshot?projectId=test-http&branchId=main',
      });
      await middleware(snapReq, snapRes, () => {});
      expect(snapRes.statusCode).toBe(200);
      const snapJson = JSON.parse(snapRes.writtenData.join(''));
      expect(snapJson.ok).toBe(true);
      expect(snapJson.snapshot.revision).toBe(2);

      // 3. POST /api/automation/commit
      const nextPlan = createPlan({
        scope,
        baseRevision: 2,
        operationId: 'op-http-commit',
        changes: [
          {
            path: 'app/page.tsx',
            beforeHash: previousHash,
            content: `export default function Page() { return <div data-id="root">Hello Next HTTP</div>; }`,
          },
        ],
      });

      const { req: commitReq, res: commitRes, bodyData } = createMockReqRes({
        method: 'POST',
        url: '/api/automation/commit',
        body: nextPlan,
      });

      const endPromise = new Promise<void>((resolve) => {
        const origEnd = commitRes.end;
        commitRes.end = function (chunk?: string) {
          origEnd.call(this, chunk);
          resolve();
        };
      });

      middleware(commitReq, commitRes, () => {});
      commitReq.emit('data', Buffer.from(bodyData));
      commitReq.emit('end');
      await endPromise;

      expect(commitRes.statusCode).toBe(200);
      const commitJson = JSON.parse(commitRes.writtenData.join(''));
      expect(commitJson.ok).toBe(true);
      expect(commitJson.data.revision).toBe(3);
    });
  });

  describe('Storage saveProject CAS Integration', () => {
    it('enforces baseRevision check on saveProject and increments revision', () => {
      // 1. Save new project (revision 2)
      const p1 = saveProject('proj-cas', { files: { 'app/page.tsx': 'Init' } }, 'Test CAS', tmpDir);
      expect(p1.revision).toBe(2);

      // 2. Save with matching baseRevision 2 (advances to 3)
      const p2 = saveProject(
        'proj-cas',
        { files: { 'app/page.tsx': 'Updated' } },
        'Test CAS',
        tmpDir,
        undefined,
        undefined,
        2
      );
      expect(p2.revision).toBe(3);

      // 3. Save with stale baseRevision 2 (conflicts)
      expect(() => {
        saveProject(
          'proj-cas',
          { files: { 'app/page.tsx': 'Stale Write' } },
          'Test CAS',
          tmpDir,
          undefined,
          undefined,
          2
        );
      }).toThrow(/REVISION_CONFLICT/);

      // Verify that content remains 'Updated'
      const check = getProject('proj-cas', tmpDir);
      expect(check?.data?.files['app/page.tsx']).toBe('Updated');
    });
  });

  describe('Folder-Backed Project Storage Integration', () => {
    it('creates a folder-backed project on initial applyPlan with .tsx on disk and receipts in .revyme/local/receipts.json', async () => {
      const scope = { projectId: 'folder-p1', branchId: 'main' };
      const pageCode = `export default function Page() { return <div data-id="root">Folder Init</div>; }`;
      const plan = createPlan({
        scope,
        baseRevision: 1,
        operationId: 'op-folder-init',
        changes: [
          {
            path: 'app/page.tsx',
            beforeHash: null,
            content: pageCode,
          },
        ],
      });

      const receipt = await repo.applyPlan(plan);
      expect(receipt.revision).toBe(2);

      expect(isFolderProject('folder-p1', tmpDir)).toBe(true);
      const projectDir = getProjectDir('folder-p1', tmpDir);
      expect(fs.existsSync(path.join(tmpDir, 'projects', 'folder-p1.json'))).toBe(false);
      expect(fs.readFileSync(path.join(projectDir, 'app', 'page.tsx'), 'utf8')).toBe(pageCode);

      const projectJson = JSON.parse(fs.readFileSync(path.join(projectDir, '.revyme', 'project.json'), 'utf8'));
      expect(projectJson.receipts).toBeUndefined();

      const localReceipts = readProjectLocalReceipts('folder-p1', tmpDir);
      expect(localReceipts['op-folder-init']).toEqual(receipt);

      const freshRepo = new LocalProjectRepository(tmpDir);
      expect(await freshRepo.getRevision('folder-p1', 'main')).toBe(2);
      expect(await freshRepo.getReceipt('folder-p1', 'op-folder-init')).toEqual(receipt);
    });

    it('writes real binary bytes to <projectDir>/public/uploads/hero.png and cleans up when content is null', async () => {
      const scope = { projectId: 'folder-media', branchId: 'main' };
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
      const dataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;

      const uploadPlan = createPlan({
        scope,
        baseRevision: 1,
        operationId: 'op-upload-hero',
        changes: [
          { path: 'app/page.tsx', beforeHash: null, content: `export default function Page() { return <img data-id="img" src="/api/uploads/hero.png" />; }` },
          { path: 'public/uploads/hero.png', beforeHash: null, content: dataUrl },
        ],
      });

      const receipt1 = await repo.applyPlan(uploadPlan);
      expect(receipt1.revision).toBe(2);

      const projectDir = getProjectDir('folder-media', tmpDir);
      const heroPath = path.join(projectDir, 'public', 'uploads', 'hero.png');
      expect(fs.existsSync(heroPath)).toBe(true);
      expect(fs.readFileSync(heroPath)).toEqual(pngBytes);

      const deletePlan = createPlan({
        scope,
        baseRevision: 2,
        operationId: 'op-delete-hero',
        changes: [
          { path: 'public/uploads/hero.png', beforeHash: null, content: null },
        ],
      });

      const receipt2 = await repo.applyPlan(deletePlan);
      expect(receipt2.revision).toBe(3);
      expect(fs.existsSync(heroPath)).toBe(false);
    });

    it('enforces idempotency, OPERATION_ID_CONFLICT, and REVISION_CONFLICT over folder storage', async () => {
      const scope = { projectId: 'folder-cas', branchId: 'main' };
      const plan1 = createPlan({
        scope,
        baseRevision: 1,
        operationId: 'op-1',
        changes: [{ path: 'app/page.tsx', beforeHash: null, content: 'export default function Page() { return <div data-id="r">V1</div>; }' }],
      });

      const r1 = await repo.applyPlan(plan1);
      expect(r1.revision).toBe(2);
      expect(isFolderProject('folder-cas', tmpDir)).toBe(true);

      // Replay with fresh repo (cache miss -> reads .revyme/local/receipts.json)
      const freshRepo = new LocalProjectRepository(tmpDir);
      const replay = await freshRepo.applyPlan(plan1);
      expect(replay).toEqual(r1);

      // Same operationId with different planHash -> OPERATION_ID_CONFLICT
      const conflictPlan = createPlan({
        scope,
        baseRevision: 2,
        operationId: 'op-1',
        changes: [{ path: 'app/page.tsx', beforeHash: null, content: 'export default function Page() { return <div data-id="r">Diff</div>; }' }],
      });
      await expect(freshRepo.applyPlan(conflictPlan)).rejects.toMatchObject({
        code: 'OPERATION_ID_CONFLICT',
      });

      // Stale baseRevision -> REVISION_CONFLICT
      const stalePlan = createPlan({
        scope,
        baseRevision: 1,
        operationId: 'op-stale',
        changes: [{ path: 'app/page.tsx', beforeHash: null, content: 'export default function Page() { return <div data-id="r">Stale</div>; }' }],
      });
      await expect(freshRepo.applyPlan(stalePlan)).rejects.toMatchObject({
        code: 'REVISION_CONFLICT',
      });
    });

    it('duplicates folder projects and recovers duplicateOrigin receipt when automation-receipts cache is removed', async () => {
      const scope = { projectId: 'folder-src', branchId: 'main' };
      await repo.applyPlan(createPlan({
        scope,
        baseRevision: 1,
        operationId: 'op-src-init',
        changes: [{ path: 'app/page.tsx', beforeHash: null, content: 'export default function Page() { return <div data-id="r">Src</div>; }' }],
      }));

      const dupPlan = createPlan({
        scope,
        baseRevision: 2,
        operationId: 'op-dup-folder',
        changes: [],
        projectAction: {
          kind: 'project.duplicate',
          id: 'folder-copy',
          name: 'Folder Copy',
          folderId: null,
        },
      });

      const dupReceipt = await repo.applyPlan(dupPlan);
      expect(dupReceipt.createdIds).toEqual(['folder-copy']);
      expect(isFolderProject('folder-copy', tmpDir)).toBe(true);
      expect(fs.existsSync(path.join(getProjectDir('folder-copy', tmpDir), 'app', 'page.tsx'))).toBe(true);

      // Remove automation-receipts journal so recovery must scan folder project's duplicate-origin.json
      const receiptsDir = path.join(tmpDir, 'automation-receipts');
      fs.rmSync(receiptsDir, { recursive: true, force: true });

      const freshRepo = new LocalProjectRepository(tmpDir);
      const recovered = await freshRepo.getReceipt('folder-src', 'op-dup-folder');
      expect(recovered).toEqual(dupReceipt);
    });

    it('reads active working tree files cleanly via getSnapshot when .git/ exists on a feature branch', async () => {
      const scope = { projectId: 'folder-git', branchId: 'main' };
      await repo.applyPlan(createPlan({
        scope,
        baseRevision: 1,
        operationId: 'op-git-init',
        changes: [{ path: 'app/page.tsx', beforeHash: null, content: 'export default function Page() { return <div data-id="r">Main</div>; }' }],
      }));

      const projectDir = getProjectDir('folder-git', tmpDir);
      execFileSync('git', ['init', '-b', 'main'], { cwd: projectDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: projectDir, stdio: 'ignore' });
      execFileSync('git', ['add', '-A'], { cwd: projectDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: projectDir, stdio: 'ignore' });
      execFileSync('git', ['checkout', '-b', 'feature'], { cwd: projectDir, stdio: 'ignore' });

      const featureScope = { projectId: 'folder-git', branchId: 'feature' };
      const snap = await repo.getSnapshot(featureScope);
      expect(snap).not.toBeNull();
      expect(snap?.activeBranchId).toBe('feature');
      expect(snap?.files.get('app/page.tsx')).toContain('Main');

      const missingSnap = await repo.getSnapshot({ projectId: 'folder-git', branchId: 'nonexistent' });
      expect(missingSnap).toBeNull();
    });

    it('supports revyme-v2 branch.create, branch editing, and branch.apply over folder storage when .git/ is absent', async () => {
      const scope = { projectId: 'folder-branches', branchId: 'main' };
      const mainCode = `export default function Page() { return <div data-id="r">Main</div>; }`;
      await repo.applyPlan(createPlan({
        scope,
        baseRevision: 1,
        operationId: 'op-branch-init',
        changes: [{ path: 'app/page.tsx', beforeHash: null, content: mainCode }],
      }));

      await repo.applyPlan(createPlan({
        scope,
        baseRevision: 2,
        operationId: 'op-branch-create',
        changes: [],
        projectAction: { kind: 'branch.create', id: 'feature', from: 'main', createdAt: Date.now() },
      }));

      const featureCode = `export default function Page() { return <div data-id="r">Feature</div>; }`;
      const featureScope = { projectId: 'folder-branches', branchId: 'feature' };
      await repo.applyPlan(createPlan({
        scope: featureScope,
        baseRevision: 3,
        operationId: 'op-branch-edit',
        changes: [{
          path: 'app/page.tsx',
          beforeHash: createHash('sha256').update(mainCode).digest('hex'),
          content: featureCode,
        }],
      }));

      const branchSnap = await repo.getSnapshot(featureScope);
      expect(branchSnap?.files.get('app/page.tsx')).toBe(featureCode);
      const mainSnap = await repo.getSnapshot(scope);
      expect(mainSnap?.files.get('app/page.tsx')).toBe(mainCode);

      await repo.applyPlan(createPlan({
        scope: featureScope,
        baseRevision: 4,
        operationId: 'op-branch-apply',
        changes: [],
        projectAction: {
          kind: 'branch.apply',
          id: 'feature',
          appliedAt: Date.now(),
          mainChanges: [{
            path: 'app/page.tsx',
            beforeHash: createHash('sha256').update(mainCode).digest('hex'),
            content: featureCode,
          }],
        },
      }));

      const mergedMainSnap = await repo.getSnapshot(scope);
      expect(mergedMainSnap?.files.get('app/page.tsx')).toBe(featureCode);
      expect(fs.readFileSync(path.join(getProjectDir('folder-branches', tmpDir), 'app', 'page.tsx'), 'utf8')).toBe(featureCode);
    });
  });
});
