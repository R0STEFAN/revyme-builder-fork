import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { getProjectDir, writeFolderProject } from '../folder-storage';
import { runGit } from './git-tools';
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
} from './git-operations';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedFolderProject(projectId: string, files: Record<string, string>) {
  const dataRoot = makeTempDir('revyme-git-ops-');
  writeFolderProject(
    {
      id: projectId,
      name: `Project ${projectId}`,
      fileCount: Object.keys(files).length,
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      data: {
        format: 'revyme-v1',
        files,
        settings: {},
      },
    },
    dataRoot,
  );
  return { dataRoot, projectDir: getProjectDir(projectId, dataRoot) };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore transient Windows cleanup locks
    }
  }
});

describe('git-operations', () => {
  it('reports initialized: false before git init and handles unborn/initial commit cleanly', async () => {
    const { dataRoot, projectDir } = seedFolderProject('ops-init', {
      'app/page.tsx': 'export default function Page() { return <div>Hi</div>; }\n',
    });

    const before = await getProjectGitStatus('ops-init', dataRoot);
    expect(before.initialized).toBe(false);
    expect(before.branch).toBe('main');
    expect(before.clean).toBe(true);

    // Also test unborn repo status directly
    await runGit(projectDir, ['init', '-b', 'main']);
    const unborn = await getProjectGitStatus('ops-init', dataRoot);
    expect(unborn.initialized).toBe(true);
    expect(unborn.branch).toBe('main');
    expect(unborn.clean).toBe(false);
    expect(unborn.changes.some((c) => c.path === 'app/page.tsx')).toBe(true);

    const initRes = await initProjectGit('ops-init', dataRoot);
    expect(initRes.initialized).toBe(true);
    expect(initRes.branch).toBe('main');

    const after = await getProjectGitStatus('ops-init', dataRoot);
    expect(after.initialized).toBe(true);
    expect(after.clean).toBe(true);
    expect(after.changes).toEqual([]);
  });

  it('creates, lists, switches (with auto-park/unpark), and deletes branches while keeping .revyme/local untouched', async () => {
    const { dataRoot, projectDir } = seedFolderProject('ops-branches', {
      'app/page.tsx': 'export default function Page() { return <div>Main</div>; }\n',
    });
    await initProjectGit('ops-branches', dataRoot);

    const statePath = path.join(projectDir, '.revyme', 'local', 'state.json');
    const localStateBefore = fs.readFileSync(statePath, 'utf8');

    // Make uncommitted change on main
    fs.writeFileSync(
      path.join(projectDir, 'app', 'page.tsx'),
      'export default function Page() { return <div>Main WIP</div>; }\n',
      'utf8',
    );

    // Creating branch navbar should auto-park main WIP and start clean on navbar from main HEAD
    const created = await createProjectBranch('ops-branches', 'navbar', 'main', dataRoot);
    expect(created.branch).toBe('navbar');
    expect(created.parkedPrevious).toBe(true);
    expect(fs.readFileSync(path.join(projectDir, 'app', 'page.tsx'), 'utf8')).toContain('Main');

    // Edit navbar and commit
    fs.writeFileSync(
      path.join(projectDir, 'app', 'page.tsx'),
      'export default function Page() { return <div>Navbar</div>; }\n',
      'utf8',
    );
    const committed = await commitProjectChanges(
      'ops-branches',
      { message: 'Update navbar', paths: ['app/page.tsx'] },
      dataRoot,
    );
    expect(committed.branch).toBe('navbar');
    expect(committed.filesCommitted).toContain('app/page.tsx');

    // Make dirty change on navbar, switch back to main -> navbar parked, main unparked!
    fs.writeFileSync(path.join(projectDir, 'navbar-draft.txt'), 'draft\n', 'utf8');
    const switched = await switchProjectBranch('ops-branches', 'main', dataRoot);
    expect(switched).toEqual({ branch: 'main', parkedPrevious: true, unparkedTarget: true });
    expect(fs.readFileSync(path.join(projectDir, 'app', 'page.tsx'), 'utf8')).toContain('Main WIP');
    expect(fs.existsSync(path.join(projectDir, 'navbar-draft.txt'))).toBe(false);
    expect(fs.readFileSync(statePath, 'utf8')).toBe(localStateBefore);

    const branches = await listProjectBranches('ops-branches', dataRoot);
    const mainEntry = branches.find((b) => b.name === 'main');
    const navEntry = branches.find((b) => b.name === 'navbar');
    expect(mainEntry?.current).toBe(true);
    expect(mainEntry?.parked).toBe(false);
    expect(navEntry?.current).toBe(false);
    expect(navEntry?.parked).toBe(true);

    // Refuse deleting main or active branch
    await expect(deleteProjectBranch('ops-branches', 'main', true, dataRoot)).rejects.toThrow();

    // Delete navbar -> also cleans up navbar's parked stash
    await deleteProjectBranch('ops-branches', 'navbar', true, dataRoot);
    const branchesAfterDelete = await listProjectBranches('ops-branches', dataRoot);
    expect(branchesAfterDelete.map((b) => b.name)).toEqual(['main']);
    const statusAfterDelete = await getProjectGitStatus('ops-branches', dataRoot);
    expect(statusAfterDelete.parkedBranches).toEqual([]);
  }, 15_000);

  it('commits selective paths including deletions with --literal-pathspecs', async () => {
    const { dataRoot, projectDir } = seedFolderProject('ops-commit-del', {
      'a.txt': 'a\n',
      'b.txt': 'b\n',
      'c.txt': 'c\n',
    });
    await initProjectGit('ops-commit-del', dataRoot);

    fs.unlinkSync(path.join(projectDir, 'a.txt'));
    fs.writeFileSync(path.join(projectDir, 'b.txt'), 'b-updated\n', 'utf8');
    fs.writeFileSync(path.join(projectDir, 'c.txt'), 'c-unstaged\n', 'utf8');

    const res = await commitProjectChanges(
      'ops-commit-del',
      { message: 'Delete a and update b', paths: ['a.txt', 'b.txt'] },
      dataRoot,
    );
    expect(res.filesCommitted.sort()).toEqual(['a.txt', 'b.txt']);

    // c.txt should still be modified and unstaged
    const status = await getProjectGitStatus('ops-commit-del', dataRoot);
    expect(status.clean).toBe(false);
    expect(status.changes.map((c) => c.path)).toEqual(['c.txt']);
  });

  it('pushes, fetches, lists incoming commits, and pulls cleanly or reports conflicts with zero markers on disk', async () => {
    const bareDir = makeTempDir('revyme-bare-ops-');
    await runGit(bareDir, ['init', '--bare', '-b', 'main']);
    const bareUrl = pathToFileURL(bareDir).href;

    const { dataRoot, projectDir } = seedFolderProject('ops-remote', {
      'app/page.tsx': 'base\n',
    });
    await initProjectGit('ops-remote', dataRoot);
    await runGit(projectDir, ['remote', 'add', 'origin', bareUrl]);

    const pushed = await pushProjectBranch('ops-remote', undefined, dataRoot);
    expect(pushed.pushed).toBe(true);
    expect(pushed.branch).toBe('main');

    // Clone a second working copy to push an incoming commit to bare remote
    const peerDir = makeTempDir('revyme-peer-');
    await runGit(peerDir, ['clone', bareUrl, '.']);
    await runGit(peerDir, ['config', 'user.name', 'Peer']);
    await runGit(peerDir, ['config', 'user.email', 'peer@example.com']);
    fs.writeFileSync(path.join(peerDir, 'app', 'page.tsx'), 'remote-v2\n', 'utf8');
    await runGit(peerDir, ['add', 'app/page.tsx']);
    await runGit(peerDir, ['commit', '-m', 'Remote update']);
    await runGit(peerDir, ['push', 'origin', 'main']);

    await fetchProjectRemote('ops-remote', dataRoot);
    const incoming = await getIncomingCommits('ops-remote', dataRoot);
    expect(incoming.behind).toBe(1);
    expect(incoming.ahead).toBe(0);
    expect(incoming.commits).toHaveLength(1);
    expect(incoming.commits[0].message).toBe('Remote update');

    // Now make a conflicting local commit on ops-remote
    fs.writeFileSync(path.join(projectDir, 'app', 'page.tsx'), 'local-conflict\n', 'utf8');
    await commitProjectChanges('ops-remote', { message: 'Local conflict', all: true }, dataRoot);

    const pullConflict = await pullProjectBranch('ops-remote', undefined, dataRoot);
    expect(pullConflict.merged).toBe(false);
    expect(pullConflict.updated).toBe(false);
    expect(pullConflict.conflicts).toHaveLength(1);
    expect(pullConflict.conflicts![0].path).toBe('app/page.tsx');
    expect(pullConflict.conflicts![0].ours).toBe('local-conflict\n');
    expect(pullConflict.conflicts![0].theirs).toBe('remote-v2\n');

    // Zero conflict markers on disk!
    const onDisk = fs.readFileSync(path.join(projectDir, 'app', 'page.tsx'), 'utf8');
    expect(onDisk).toBe('local-conflict\n');
    expect(onDisk).not.toContain('<<<<<<<');
    expect(fs.existsSync(path.join(projectDir, '.git', 'MERGE_HEAD'))).toBe(false);
  }, 15_000);

  it('merges local branches and aborts on conflict with zero conflict markers on disk', async () => {
    const { dataRoot, projectDir } = seedFolderProject('ops-merge', {
      'page.tsx': 'base\n',
    });
    await initProjectGit('ops-merge', dataRoot);

    await createProjectBranch('ops-merge', 'feat-clean', 'main', dataRoot);
    fs.writeFileSync(path.join(projectDir, 'feat.tsx'), 'clean\n', 'utf8');
    await commitProjectChanges('ops-merge', { message: 'Add feat.tsx', all: true }, dataRoot);

    await switchProjectBranch('ops-merge', 'main', dataRoot);
    const cleanMerge = await mergeProjectBranch('ops-merge', 'feat-clean', dataRoot);
    expect(cleanMerge.merged).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'feat.tsx'))).toBe(true);

    // Now test conflict
    await createProjectBranch('ops-merge', 'feat-conflict', 'main', dataRoot);
    fs.writeFileSync(path.join(projectDir, 'page.tsx'), 'from-feat\n', 'utf8');
    await commitProjectChanges('ops-merge', { message: 'Feat change', all: true }, dataRoot);

    await switchProjectBranch('ops-merge', 'main', dataRoot);
    fs.writeFileSync(path.join(projectDir, 'page.tsx'), 'from-main\n', 'utf8');
    await commitProjectChanges('ops-merge', { message: 'Main change', all: true }, dataRoot);

    const conflictMerge = await mergeProjectBranch('ops-merge', 'feat-conflict', dataRoot);
    expect(conflictMerge.merged).toBe(false);
    expect(conflictMerge.conflicts).toHaveLength(1);
    expect(fs.readFileSync(path.join(projectDir, 'page.tsx'), 'utf8')).toBe('from-main\n');
    expect(fs.existsSync(path.join(projectDir, '.git', 'MERGE_HEAD'))).toBe(false);
  }, 15_000);

  it('propagates unparkHadConflicts when pullProjectBranch merges cleanly but unpark collides (tracked & untracked)', async () => {
    // 1. Tracked collision during unpark after clean pull
    const bare1 = makeTempDir('revyme-bare-unpark-tracked-');
    await runGit(bare1, ['init', '--bare', '-b', 'main']);
    const bareUrl1 = pathToFileURL(bare1).href;

    const { dataRoot: root1, projectDir: dir1 } = seedFolderProject('ops-pull-unpark-tracked', {
      'app/page.tsx': 'base\n',
    });
    await initProjectGit('ops-pull-unpark-tracked', root1);
    await runGit(dir1, ['remote', 'add', 'origin', bareUrl1]);
    await pushProjectBranch('ops-pull-unpark-tracked', undefined, root1);

    const peer1 = makeTempDir('revyme-peer-unpark-tracked-');
    await runGit(peer1, ['clone', bareUrl1, '.']);
    await runGit(peer1, ['config', 'user.name', 'Peer']);
    await runGit(peer1, ['config', 'user.email', 'peer@example.com']);
    fs.writeFileSync(path.join(peer1, 'app/page.tsx'), 'remote-updated\n', 'utf8');
    await runGit(peer1, ['add', 'app/page.tsx']);
    await runGit(peer1, ['commit', '-m', 'Remote update']);
    await runGit(peer1, ['push', 'origin', 'main']);

    // Local dirty edit on same file
    fs.writeFileSync(path.join(dir1, 'app/page.tsx'), 'local-dirty\n', 'utf8');
    const pullTrackedRes = await pullProjectBranch('ops-pull-unpark-tracked', undefined, root1);
    expect(pullTrackedRes.merged).toBe(true);
    expect(pullTrackedRes.updated).toBe(true);
    expect(pullTrackedRes.unparkHadConflicts).toBe(true);
    expect(fs.readFileSync(path.join(dir1, 'app/page.tsx'), 'utf8')).toBe('remote-updated\n');
    expect((await getProjectGitStatus('ops-pull-unpark-tracked', root1)).parkedBranches).toEqual(['main']);

    // 2. Untracked-file collision during unpark after clean pull
    const bare2 = makeTempDir('revyme-bare-unpark-untracked-');
    await runGit(bare2, ['init', '--bare', '-b', 'main']);
    const bareUrl2 = pathToFileURL(bare2).href;

    const { dataRoot: root2, projectDir: dir2 } = seedFolderProject('ops-pull-unpark-untracked', {
      'app/page.tsx': 'base\n',
    });
    await initProjectGit('ops-pull-unpark-untracked', root2);
    await runGit(dir2, ['remote', 'add', 'origin', bareUrl2]);
    await pushProjectBranch('ops-pull-unpark-untracked', undefined, root2);

    const peer2 = makeTempDir('revyme-peer-unpark-untracked-');
    await runGit(peer2, ['clone', bareUrl2, '.']);
    await runGit(peer2, ['config', 'user.name', 'Peer']);
    await runGit(peer2, ['config', 'user.email', 'peer@example.com']);
    fs.writeFileSync(path.join(peer2, 'draft.tsx'), 'remote-draft\n', 'utf8');
    await runGit(peer2, ['add', 'draft.tsx']);
    await runGit(peer2, ['commit', '-m', 'Remote adds draft.tsx']);
    await runGit(peer2, ['push', 'origin', 'main']);

    // Local dirty tracked edit + untracked draft.tsx
    fs.writeFileSync(path.join(dir2, 'app/page.tsx'), 'local-dirty\n', 'utf8');
    fs.writeFileSync(path.join(dir2, 'draft.tsx'), 'local-draft\n', 'utf8');
    const pullUntrackedRes = await pullProjectBranch('ops-pull-unpark-untracked', undefined, root2);
    expect(pullUntrackedRes.merged).toBe(true);
    expect(pullUntrackedRes.updated).toBe(true);
    expect(pullUntrackedRes.unparkHadConflicts).toBe(true);
    expect(fs.readFileSync(path.join(dir2, 'app/page.tsx'), 'utf8')).toBe('base\n');
    expect(fs.readFileSync(path.join(dir2, 'draft.tsx'), 'utf8')).toBe('remote-draft\n');
    const status2 = await getProjectGitStatus('ops-pull-unpark-untracked', root2);
    expect(status2.clean).toBe(true);
    expect(status2.parkedBranches).toEqual(['main']);
  }, 20_000);

  it('propagates unparkHadConflicts when mergeProjectBranch merges cleanly but unpark collides', async () => {
    const { dataRoot, projectDir } = seedFolderProject('ops-merge-unpark', {
      'page.tsx': 'base\n',
    });
    await initProjectGit('ops-merge-unpark', dataRoot);
    await createProjectBranch('ops-merge-unpark', 'feat', 'main', dataRoot);
    fs.writeFileSync(path.join(projectDir, 'page.tsx'), 'from-feat\n', 'utf8');
    await commitProjectChanges('ops-merge-unpark', { message: 'Feat change', all: true }, dataRoot);

    await switchProjectBranch('ops-merge-unpark', 'main', dataRoot);
    fs.writeFileSync(path.join(projectDir, 'page.tsx'), 'dirty-main\n', 'utf8');

    const res = await mergeProjectBranch('ops-merge-unpark', 'feat', dataRoot);
    expect(res.merged).toBe(true);
    expect(res.unparkHadConflicts).toBe(true);
    expect(fs.readFileSync(path.join(projectDir, 'page.tsx'), 'utf8')).toBe('from-feat\n');
    expect((await getProjectGitStatus('ops-merge-unpark', dataRoot)).parkedBranches).toEqual(['main']);
  }, 15_000);

  it('rejects invalid branch refs and path traversal', async () => {
    const { dataRoot } = seedFolderProject('ops-sec', { 'a.txt': 'a\n' });
    await initProjectGit('ops-sec', dataRoot);

    await expect(createProjectBranch('ops-sec', '--orphan', 'main', dataRoot)).rejects.toThrow();
    await expect(switchProjectBranch('ops-sec', '-b', dataRoot)).rejects.toThrow();
    await expect(
      commitProjectChanges('ops-sec', { message: 'bad', paths: ['../secret.txt'] }, dataRoot),
    ).rejects.toThrow();
  });
});
