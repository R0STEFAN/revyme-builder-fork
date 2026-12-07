import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPlan } from '../../packages/automation-core/src/plan';
import { getProjectDir } from '../folder-storage';
import { commitProjectChanges, initProjectGit } from '../git/git-operations';
import { runGit } from '../git/git-tools';
import { LocalProjectRepository } from './project-repository';

describe('LocalProjectRepository Git-backed branches', () => {
  let tmpDir: string;
  let repo: LocalProjectRepository;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revyme-auto-git-'));
    repo = new LocalProjectRepository(tmpDir);
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore transient Windows cleanup locks
    }
  });

  it('creates, edits, snapshots non-active branches, switches, applies, and deletes real Git branches', async () => {
    const projectId = 'git-auto-1';
    const mainCode = `export default function Page() { return <div data-id="r">Main</div>; }`;

    await repo.applyPlan(
      createPlan({
        scope: { projectId, branchId: 'main' },
        baseRevision: 1,
        operationId: 'op-init',
        changes: [{ path: 'app/page.tsx', beforeHash: null, content: mainCode }],
      }),
    );

    await initProjectGit(projectId, tmpDir);
    const projectDir = getProjectDir(projectId, tmpDir);

    // Create branch 'navbar' via plan.projectAction
    const createReceipt = await repo.applyPlan(
      createPlan({
        scope: { projectId, branchId: 'main' },
        baseRevision: 2,
        operationId: 'op-create-nav',
        changes: [],
        projectAction: {
          kind: 'branch.create',
          id: 'navbar',
          from: 'main',
          createdAt: Date.now(),
        },
      }),
    );
    expect(createReceipt.revision).toBe(3);

    // Git HEAD must now be on 'navbar'
    const headBranch = (await runGit(projectDir, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim();
    expect(headBranch).toBe('navbar');

    // Editing 'navbar' must update working tree without BRANCH_MISMATCH
    const navCode = `export default function Page() { return <div data-id="r">Navbar</div>; }`;
    await repo.applyPlan(
      createPlan({
        scope: { projectId, branchId: 'navbar' },
        baseRevision: 3,
        operationId: 'op-edit-nav',
        changes: [
          {
            path: 'app/page.tsx',
            beforeHash: createHash('sha256').update(mainCode).digest('hex'),
            content: navCode,
          },
        ],
      }),
    );
    expect(fs.readFileSync(path.join(projectDir, 'app', 'page.tsx'), 'utf8')).toBe(navCode);

    // Attempting to write to 'main' while 'navbar' is checked out must fail with BRANCH_MISMATCH
    await expect(
      repo.applyPlan(
        createPlan({
          scope: { projectId, branchId: 'main' },
          baseRevision: 4,
          operationId: 'op-wrong-branch',
          changes: [{ path: 'app/page.tsx', beforeHash: null, content: 'stale' }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'BRANCH_MISMATCH' });

    // Commit navbar change so git tree on navbar differs from main
    await commitProjectChanges(projectId, { message: 'Navbar change', all: true }, tmpDir);

    // Snapshot for 'main' while 'navbar' is checked out must return 'main' committed content!
    const mainSnapWhileOnNav = await repo.getSnapshot({ projectId, branchId: 'main' });
    expect(mainSnapWhileOnNav).not.toBeNull();
    expect(mainSnapWhileOnNav?.activeBranchId).toBe('navbar');
    expect(mainSnapWhileOnNav?.files.get('app/page.tsx')).toBe(mainCode);
    expect(mainSnapWhileOnNav?.mainFiles?.['app/page.tsx']).toBe(mainCode);

    const navSnap = await repo.getSnapshot({ projectId, branchId: 'navbar' });
    expect(navSnap?.files.get('app/page.tsx')).toBe(navCode);

    // Switch back to 'main'
    await repo.applyPlan(
      createPlan({
        scope: { projectId, branchId: 'navbar' },
        baseRevision: 4,
        operationId: 'op-switch-main',
        changes: [],
        projectAction: { kind: 'branch.switch', id: 'main' },
      }),
    );
    expect((await runGit(projectDir, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim()).toBe('main');
    expect(fs.readFileSync(path.join(projectDir, 'app', 'page.tsx'), 'utf8')).toBe(mainCode);

    // Apply 'navbar' mainChanges to 'main'
    await repo.applyPlan(
      createPlan({
        scope: { projectId, branchId: 'navbar' },
        baseRevision: 5,
        operationId: 'op-apply-nav',
        changes: [],
        projectAction: {
          kind: 'branch.apply',
          id: 'navbar',
          appliedAt: Date.now(),
          mainChanges: [
            {
              path: 'app/page.tsx',
              beforeHash: createHash('sha256').update(mainCode).digest('hex'),
              content: navCode,
            },
          ],
        },
      }),
    );
    expect((await runGit(projectDir, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim()).toBe('main');
    expect(fs.readFileSync(path.join(projectDir, 'app', 'page.tsx'), 'utf8')).toBe(navCode);

    // Delete 'navbar'
    await repo.applyPlan(
      createPlan({
        scope: { projectId, branchId: 'main' },
        baseRevision: 6,
        operationId: 'op-delete-nav',
        changes: [],
        projectAction: { kind: 'branch.delete', id: 'navbar' },
      }),
    );
    const branchesOut = (await runGit(projectDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).stdout;
    expect(branchesOut.split(/\r?\n/).filter(Boolean)).toEqual(['main']);
  }, 15_000);
});
