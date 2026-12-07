import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureProjectScaffold, getProjectDir, writeFolderProject } from '../folder-storage';
import { runGit } from './git-tools';
import {
  getCommitDiff,
  getProjectGitHistory,
  restoreFileFromCommit,
  restoreProjectFromCommit,
  validateCommitRef,
} from './git-history';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createFolderGitProject(
  projectId: string,
  files: Record<string, string>,
  opts?: { skipCommit?: boolean; initialBranch?: string },
): Promise<{ dataRoot: string; projectDir: string; initialSha: string | null }> {
  const dataRoot = makeTempDir('revyme-git-history-');
  writeFolderProject(
    {
      id: projectId,
      name: `Test ${projectId}`,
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

  const projectDir = getProjectDir(projectId, dataRoot);
  ensureProjectScaffold(projectDir);

  await runGit(projectDir, ['init', '-b', opts?.initialBranch ?? 'main']);
  await runGit(projectDir, ['config', '--local', 'user.name', 'Test Author']);
  await runGit(projectDir, ['config', '--local', 'user.email', 'tester@revyme.dev']);

  if (opts?.skipCommit) {
    return { dataRoot, projectDir, initialSha: null };
  }

  await runGit(projectDir, ['add', '-A']);
  await runGit(projectDir, ['commit', '-m', 'Initial commit']);
  const headRes = await runGit(projectDir, ['rev-parse', 'HEAD']);
  return { dataRoot, projectDir, initialSha: headRes.stdout.trim() };
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('validateCommitRef', () => {
  it('accepts 4..64 character hex SHAs and rejects flags/refs', () => {
    expect(validateCommitRef('abcd')).toBe('abcd');
    expect(validateCommitRef('0123456789abcdef0123456789abcdef01234567')).toBe(
      '0123456789abcdef0123456789abcdef01234567',
    );
    expect(() => validateCommitRef('')).toThrow();
    expect(() => validateCommitRef('abc')).toThrow();
    expect(() => validateCommitRef('--patch')).toThrow();
    expect(() => validateCommitRef('HEAD~1')).toThrow();
    expect(() => validateCommitRef('main')).toThrow();
    expect(() => validateCommitRef('abcd1234 ')).toThrow();
    expect(() => validateCommitRef('zzzz1234')).toThrow();
  });
});

describe('getProjectGitHistory', () => {
  it('throws clear errors for missing projects and non-git project folders', async () => {
    const dataRoot = makeTempDir('revyme-history-missing-');
    await expect(getProjectGitHistory('nonexistent', undefined, dataRoot)).rejects.toMatchObject({
      code: 'PROJECT_NOT_FOUND',
    });

    writeFolderProject(
      {
        id: 'plain-folder',
        name: 'Plain',
        fileCount: 1,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        data: { format: 'revyme-v1', files: { 'app/page.tsx': 'export default function Page() {}' } },
      },
      dataRoot,
    );

    await expect(getProjectGitHistory('plain-folder', undefined, dataRoot)).rejects.toMatchObject({
      code: 'GIT_NOT_INITIALIZED',
    });
  });

  it('returns empty array on unborn git repository', async () => {
    const { dataRoot } = await createFolderGitProject(
      'unborn-site',
      { 'app/page.tsx': 'export default function Page() { return null; }' },
      { skipCommit: true },
    );

    const history = await getProjectGitHistory('unborn-site', undefined, dataRoot);
    expect(history).toEqual([]);
  });

  it('parses commit entries with special characters, branch filter, file filter, and clamped limit', async () => {
    const { dataRoot, projectDir, initialSha } = await createFolderGitProject('history-site', {
      'app/page.tsx': 'export const v = 1;\n',
      'components/Hero.tsx': 'export const hero = 1;\n',
    });

    const specialMsg = `feat: update "hero" | colons: ok & unicode Привіт 🚀 — café`;
    fs.writeFileSync(path.join(projectDir, 'components', 'Hero.tsx'), 'export const hero = 2;\n', 'utf8');
    await runGit(projectDir, ['add', 'components/Hero.tsx']);
    await runGit(projectDir, ['commit', '-m', specialMsg]);
    const secondSha = (await runGit(projectDir, ['rev-parse', 'HEAD'])).stdout.trim();

    fs.writeFileSync(path.join(projectDir, 'app', 'page.tsx'), 'export const v = 2;\n', 'utf8');
    await runGit(projectDir, ['add', 'app/page.tsx']);
    await runGit(projectDir, ['commit', '-m', 'chore: bump page']);
    const thirdSha = (await runGit(projectDir, ['rev-parse', 'HEAD'])).stdout.trim();

    // Create a feature branch with its own commit
    await runGit(projectDir, ['checkout', '-b', 'feature/banner']);
    fs.writeFileSync(path.join(projectDir, 'components', 'Banner.tsx'), 'export const b = 1;\n', 'utf8');
    await runGit(projectDir, ['add', 'components/Banner.tsx']);
    await runGit(projectDir, ['commit', '-m', 'feat: add banner']);
    const branchSha = (await runGit(projectDir, ['rev-parse', 'HEAD'])).stdout.trim();

    // Switch back to main
    await runGit(projectDir, ['checkout', 'main']);

    const mainHistory = await getProjectGitHistory('history-site', undefined, dataRoot);
    expect(mainHistory).toHaveLength(3);
    expect(mainHistory[0]).toMatchObject({
      sha: thirdSha,
      message: 'chore: bump page',
      authorName: 'Test Author',
      authorEmail: 'tester@revyme.dev',
      parents: [secondSha],
    });
    expect(mainHistory[0].shortSha.length).toBeGreaterThanOrEqual(4);
    expect(Number.isNaN(Date.parse(mainHistory[0].authoredAt))).toBe(false);

    expect(mainHistory[1]).toMatchObject({
      sha: secondSha,
      message: specialMsg,
      parents: [initialSha!],
    });
    expect(mainHistory[2]).toMatchObject({
      sha: initialSha,
      message: 'Initial commit',
      parents: [],
    });

    // Branch filter
    const branchHistory = await getProjectGitHistory('history-site', { branch: 'feature/banner' }, dataRoot);
    expect(branchHistory).toHaveLength(4);
    expect(branchHistory[0].sha).toBe(branchSha);

    // Limit clamp (0 -> 1)
    const limited = await getProjectGitHistory('history-site', { limit: 0 }, dataRoot);
    expect(limited).toHaveLength(1);
    expect(limited[0].sha).toBe(thirdSha);

    // File filter
    const heroHistory = await getProjectGitHistory(
      'history-site',
      { filePath: 'components/Hero.tsx' },
      dataRoot,
    );
    expect(heroHistory.map((c) => c.sha)).toEqual([secondSha, initialSha]);

    // Reject invalid branch & reserved filePath
    await expect(
      getProjectGitHistory('history-site', { branch: '--exec=evil' }, dataRoot),
    ).rejects.toThrow();
    await expect(
      getProjectGitHistory('history-site', { filePath: '.revyme/local/state.json' }, dataRoot),
    ).rejects.toThrow();
  });
});

describe('getCommitDiff', () => {
  it('inspects root commits, modifications, and renames, and rejects invalid/missing SHAs', async () => {
    const { dataRoot, projectDir, initialSha } = await createFolderGitProject('diff-site', {
      'app/page.tsx': 'line 1\n',
      'components/OldName.tsx': 'export const x = "same content across rename";\n',
    });

    await expect(getCommitDiff('diff-site', '--patch', dataRoot)).rejects.toMatchObject({
      code: 'INVALID_SHA',
    });
    await expect(getCommitDiff('diff-site', 'deadbeefdeadbeef', dataRoot)).rejects.toMatchObject({
      code: 'COMMIT_NOT_FOUND',
    });

    // Root commit diff
    const rootDiff = await getCommitDiff('diff-site', initialSha!, dataRoot);
    expect(rootDiff.sha).toBe(initialSha);
    expect(rootDiff.message).toBe('Initial commit');
    expect(rootDiff.files.some((f) => f.status === 'A' && f.path === 'app/page.tsx')).toBe(true);
    expect(rootDiff.diff).toContain('+line 1');

    // Rename + modify commit
    fs.writeFileSync(path.join(projectDir, 'app', 'page.tsx'), 'line 1\nline 2\n', 'utf8');
    fs.renameSync(
      path.join(projectDir, 'components', 'OldName.tsx'),
      path.join(projectDir, 'components', 'NewName.tsx'),
    );
    await runGit(projectDir, ['add', '-A']);
    await runGit(projectDir, ['commit', '-m', 'Rename and edit']);
    const secondSha = (await runGit(projectDir, ['rev-parse', 'HEAD'])).stdout.trim();

    const secondDiff = await getCommitDiff('diff-site', secondSha, dataRoot);
    expect(secondDiff.sha).toBe(secondSha);
    expect(secondDiff.files).toEqual(
      expect.arrayContaining([
        { status: 'M', path: 'app/page.tsx' },
        { status: 'R', oldPath: 'components/OldName.tsx', path: 'components/NewName.tsx' },
      ]),
    );
    expect(secondDiff.diff).toContain('+line 2');
  });
});

describe('restoreFileFromCommit', () => {
  it('restores a single file non-destructively via a forward commit and preserves prior history', async () => {
    const { dataRoot, projectDir, initialSha } = await createFolderGitProject('restore-file-site', {
      'app/page.tsx': 'export const page = "v1";\n',
      'components/Card.tsx': 'export const card = "v1";\n',
    });

    fs.writeFileSync(path.join(projectDir, 'app', 'page.tsx'), 'export const page = "v2";\n', 'utf8');
    fs.writeFileSync(path.join(projectDir, 'components', 'Card.tsx'), 'export const card = "v2";\n', 'utf8');
    fs.writeFileSync(path.join(projectDir, 'components', 'AddedLater.tsx'), 'export const added = true;\n', 'utf8');
    await runGit(projectDir, ['add', '-A']);
    await runGit(projectDir, ['commit', '-m', 'Update to v2']);
    const secondSha = (await runGit(projectDir, ['rev-parse', 'HEAD'])).stdout.trim();

    // Nonexistent file in target commit fails with FILE_NOT_IN_COMMIT
    await expect(
      restoreFileFromCommit('restore-file-site', initialSha!, 'components/AddedLater.tsx', dataRoot),
    ).rejects.toMatchObject({ code: 'FILE_NOT_IN_COMMIT' });

    // Security path checks
    await expect(
      restoreFileFromCommit('restore-file-site', initialSha!, '../secret.txt', dataRoot),
    ).rejects.toThrow();
    await expect(
      restoreFileFromCommit('restore-file-site', initialSha!, '.revyme/local/state.json', dataRoot),
    ).rejects.toThrow();

    // Restore app/page.tsx from initialSha
    const res = await restoreFileFromCommit('restore-file-site', initialSha!, 'app/page.tsx', dataRoot);
    expect(res.committed).toBe(true);
    expect(res.restoredFromSha).toBe(initialSha);
    expect(res.sha).toBe(initialSha);
    expect(res.path).toBe('app/page.tsx');
    expect(res.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(res.commitSha).not.toBe(initialSha);
    expect(res.commitSha).not.toBe(secondSha);

    // Restored file matches v1; other v2 files untouched
    expect(fs.readFileSync(path.join(projectDir, 'app', 'page.tsx'), 'utf8')).toBe(
      'export const page = "v1";\n',
    );
    expect(fs.readFileSync(path.join(projectDir, 'components', 'Card.tsx'), 'utf8')).toBe(
      'export const card = "v2";\n',
    );

    // History preserves all commits intact
    const history = await getProjectGitHistory('restore-file-site', undefined, dataRoot);
    expect(history).toHaveLength(3);
    expect(history[0].sha).toBe(res.commitSha);
    expect(history[0].message).toBe(`Restore app/page.tsx from ${res.shortSha}`);
    expect(history[1].sha).toBe(secondSha);
    expect(history[2].sha).toBe(initialSha);

    // Restoring again when unchanged is a clean no-op
    const noopRes = await restoreFileFromCommit('restore-file-site', initialSha!, 'app/page.tsx', dataRoot);
    expect(noopRes.committed).toBe(false);
    expect(noopRes.commitSha).toBeNull();
  });

  it('uses fallback git identity when user.name and user.email are unset', async () => {
    const { dataRoot, projectDir, initialSha } = await createFolderGitProject('fallback-id-site', {
      'app/page.tsx': 'v1\n',
    });

    await runGit(projectDir, ['config', '--local', '--unset', 'user.name']);
    await runGit(projectDir, ['config', '--local', '--unset', 'user.email']);

    const emptyGlobalConfig = path.join(makeTempDir('empty-gitconfig-'), 'gitconfig');
    fs.writeFileSync(emptyGlobalConfig, '', 'utf8');
    vi.stubEnv('GIT_CONFIG_GLOBAL', emptyGlobalConfig);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');

    fs.writeFileSync(path.join(projectDir, 'app', 'page.tsx'), 'v2\n', 'utf8');
    await runGit(projectDir, ['add', 'app/page.tsx'], {
      extraConfig: [
        ['user.name', 'Original'],
        ['user.email', 'orig@example.com'],
      ],
    });
    await runGit(projectDir, ['commit', '-m', 'Update v2'], {
      extraConfig: [
        ['user.name', 'Original'],
        ['user.email', 'orig@example.com'],
      ],
    });

    const res = await restoreFileFromCommit('fallback-id-site', initialSha!, 'app/page.tsx', dataRoot);
    expect(res.committed).toBe(true);
    const history = await getProjectGitHistory('fallback-id-site', { limit: 1 }, dataRoot);
    expect(history[0].authorName).toBe('Revyme');
    expect(history[0].authorEmail).toBe('revyme@local');
  });
});

describe('restoreProjectFromCommit', () => {
  it('restores full tree non-destructively, removing added files, restoring deleted files, preserving .revyme/local and uploads, and staying on branch', async () => {
    const { dataRoot, projectDir, initialSha } = await createFolderGitProject('restore-project-site', {
      'app/page.tsx': 'page-v1\n',
      'components/RemovedLater.tsx': 'removed-later\n',
    });

    // Write local state & untracked upload
    const localDir = path.join(projectDir, '.revyme', 'local');
    fs.mkdirSync(localDir, { recursive: true });
    fs.writeFileSync(path.join(localDir, 'history.json'), '{"entries":[1,2,3]}', 'utf8');
    fs.writeFileSync(path.join(localDir, 'state.json'), '{"revision":42,"updatedAt":12345}', 'utf8');

    const uploadsDir = path.join(projectDir, 'public', 'uploads');
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, 'logo.png'), 'png-bytes', 'utf8');

    // Commit 2: modify page, delete RemovedLater.tsx, add AddedLater.tsx
    fs.writeFileSync(path.join(projectDir, 'app', 'page.tsx'), 'page-v2\n', 'utf8');
    fs.unlinkSync(path.join(projectDir, 'components', 'RemovedLater.tsx'));
    fs.writeFileSync(path.join(projectDir, 'components', 'AddedLater.tsx'), 'added-later\n', 'utf8');
    await runGit(projectDir, ['add', '-A']);
    await runGit(projectDir, ['commit', '-m', 'Modify, delete, and add']);
    const secondSha = (await runGit(projectDir, ['rev-parse', 'HEAD'])).stdout.trim();

    // Invalid SHA checks
    await expect(restoreProjectFromCommit('restore-project-site', 'bad-ref!', dataRoot)).rejects.toMatchObject({
      code: 'INVALID_SHA',
    });
    await expect(
      restoreProjectFromCommit('restore-project-site', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', dataRoot),
    ).rejects.toMatchObject({
      code: 'COMMIT_NOT_FOUND',
    });

    // Restore project back to initialSha
    const res = await restoreProjectFromCommit('restore-project-site', initialSha!, dataRoot);
    expect(res.committed).toBe(true);
    expect(res.restoredFromSha).toBe(initialSha);
    expect(res.sha).toBe(initialSha);
    expect(res.branch).toBe('main');
    expect(res.commitSha).toMatch(/^[0-9a-f]{40}$/);

    // Files match initialSha exactly
    expect(fs.readFileSync(path.join(projectDir, 'app', 'page.tsx'), 'utf8')).toBe('page-v1\n');
    expect(fs.readFileSync(path.join(projectDir, 'components', 'RemovedLater.tsx'), 'utf8')).toBe(
      'removed-later\n',
    );
    expect(fs.existsSync(path.join(projectDir, 'components', 'AddedLater.tsx'))).toBe(false);

    // Local state & untracked uploads remain untouched
    expect(fs.readFileSync(path.join(localDir, 'history.json'), 'utf8')).toBe('{"entries":[1,2,3]}');
    expect(fs.readFileSync(path.join(localDir, 'state.json'), 'utf8')).toBe('{"revision":42,"updatedAt":12345}');
    expect(fs.readFileSync(path.join(uploadsDir, 'logo.png'), 'utf8')).toBe('png-bytes');

    // HEAD is NOT detached; still on main
    const branchRef = (await runGit(projectDir, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim();
    expect(branchRef).toBe('main');

    // Forward restore commit added; prior commits preserved
    const history = await getProjectGitHistory('restore-project-site', undefined, dataRoot);
    expect(history).toHaveLength(3);
    expect(history[0].sha).toBe(res.commitSha);
    expect(history[0].message).toBe(`Restore project state from ${res.shortSha}`);
    expect(history[1].sha).toBe(secondSha);
    expect(history[2].sha).toBe(initialSha);

    // Restoring to current HEAD is a clean no-op
    const noop = await restoreProjectFromCommit('restore-project-site', res.commitSha!, dataRoot);
    expect(noop.committed).toBe(false);
    expect(noop.commitSha).toBeNull();
  });

  it('handles branch names matching top-level directories, bracket/space paths, and protected upload/local paths', async () => {
    const { dataRoot, projectDir, initialSha } = await createFolderGitProject('edge-cases-site', {
      'app/blog/[slug]/page.tsx': 'export const slug = "v1";\n',
      'components/My Card (v1).tsx': 'export const card = "v1";\n',
    });

    // Commit a historical file under public/uploads/ inside <sha1> to verify restore never overwrites current uploads
    const uploadsDir = path.join(projectDir, 'public', 'uploads');
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, 'logo.png'), 'old-upload-in-history', 'utf8');
    await runGit(projectDir, ['add', '-f', 'public/uploads/logo.png']);
    await runGit(projectDir, ['commit', '-m', 'Add historical upload']);
    const shaWithHistoricalUpload = (await runGit(projectDir, ['rev-parse', 'HEAD'])).stdout.trim();

    // Create a branch named "app" (collides with top-level app/ directory on disk)
    await runGit(projectDir, ['checkout', '-b', 'app']);
    fs.writeFileSync(path.join(projectDir, 'app', 'blog', '[slug]', 'page.tsx'), 'export const slug = "app-branch";\n', 'utf8');
    await runGit(projectDir, ['add', 'app/blog/[slug]/page.tsx']);
    await runGit(projectDir, ['commit', '-m', 'Update bracket route on app branch']);
    const appBranchSha = (await runGit(projectDir, ['rev-parse', 'HEAD'])).stdout.trim();

    await runGit(projectDir, ['checkout', 'main']);

    // Branch matching top-level directory "app/" must disambiguate via `--`
    const appBranchHistory = await getProjectGitHistory('edge-cases-site', { branch: 'app' }, dataRoot);
    expect(appBranchHistory).toHaveLength(3);
    expect(appBranchHistory[0].sha).toBe(appBranchSha);
    await expect(
      getProjectGitHistory('edge-cases-site', { branch: '-n1' }, dataRoot),
    ).rejects.toMatchObject({ code: 'INVALID_BRANCH' });

    // Commit on main modifying bracket path, deleting space path, and adding another bracket+space path
    fs.writeFileSync(path.join(projectDir, 'app', 'blog', '[slug]', 'page.tsx'), 'export const slug = "v2";\n', 'utf8');
    fs.unlinkSync(path.join(projectDir, 'components', 'My Card (v1).tsx'));
    fs.mkdirSync(path.join(projectDir, 'app', 'shop', '[...ids]'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'app', 'shop', '[...ids]', 'My Page (v2).tsx'), 'export const shop = "v2";\n', 'utf8');
    await runGit(projectDir, ['add', '-A']);
    await runGit(projectDir, ['commit', '-m', 'Update dynamic and space paths']);
    const secondMainSha = (await runGit(projectDir, ['rev-parse', 'HEAD'])).stdout.trim();

    // Filter history by bracket & space paths
    const bracketHistory = await getProjectGitHistory(
      'edge-cases-site',
      { filePath: 'app/blog/[slug]/page.tsx' },
      dataRoot,
    );
    expect(bracketHistory.map((c) => c.sha)).toEqual([secondMainSha, initialSha]);

    const spaceHistory = await getProjectGitHistory(
      'edge-cases-site',
      { filePath: 'components/My Card (v1).tsx' },
      dataRoot,
    );
    expect(spaceHistory.map((c) => c.sha)).toEqual([secondMainSha, initialSha]);

    // Diff on bracket & space paths
    const secondDiff = await getCommitDiff('edge-cases-site', secondMainSha, dataRoot);
    expect(secondDiff.files).toEqual(
      expect.arrayContaining([
        { status: 'M', path: 'app/blog/[slug]/page.tsx' },
        { status: 'D', path: 'components/My Card (v1).tsx' },
        { status: 'A', path: 'app/shop/[...ids]/My Page (v2).tsx' },
      ]),
    );

    // Single-file restore with bracket & space paths
    const restoreBracket = await restoreFileFromCommit(
      'edge-cases-site',
      initialSha!,
      'app/blog/[slug]/page.tsx',
      dataRoot,
    );
    expect(restoreBracket.committed).toBe(true);
    expect(fs.readFileSync(path.join(projectDir, 'app', 'blog', '[slug]', 'page.tsx'), 'utf8')).toBe(
      'export const slug = "v1";\n',
    );

    const restoreSpace = await restoreFileFromCommit(
      'edge-cases-site',
      initialSha!,
      'components/My Card (v1).tsx',
      dataRoot,
    );
    expect(restoreSpace.committed).toBe(true);
    expect(fs.readFileSync(path.join(projectDir, 'components', 'My Card (v1).tsx'), 'utf8')).toBe(
      'export const card = "v1";\n',
    );

    // Prepare current local state & uploads on disk BEFORE full-project restore to shaWithHistoricalUpload
    const localDir = path.join(projectDir, '.revyme', 'local');
    fs.mkdirSync(localDir, { recursive: true });
    fs.writeFileSync(path.join(localDir, 'state.json'), '{"revision":99}', 'utf8');
    fs.writeFileSync(path.join(localDir, 'history.json'), '{"entries":["keep"]}', 'utf8');
    fs.writeFileSync(path.join(uploadsDir, 'logo.png'), 'current-upload-bytes', 'utf8');
    fs.writeFileSync(path.join(uploadsDir, 'extra.png'), 'extra-upload-bytes', 'utf8');

    // Full-project restore via --pathspec-file-nul: removes added bracket+space file, preserves current uploads & .revyme/local
    const projectRestore = await restoreProjectFromCommit(
      'edge-cases-site',
      shaWithHistoricalUpload,
      dataRoot,
    );
    expect(projectRestore.committed).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'app', 'shop', '[...ids]', 'My Page (v2).tsx'))).toBe(false);
    expect(fs.readFileSync(path.join(projectDir, 'app', 'blog', '[slug]', 'page.tsx'), 'utf8')).toBe(
      'export const slug = "v1";\n',
    );
    expect(fs.readFileSync(path.join(projectDir, 'components', 'My Card (v1).tsx'), 'utf8')).toBe(
      'export const card = "v1";\n',
    );
    expect(fs.readFileSync(path.join(uploadsDir, 'logo.png'), 'utf8')).toBe('current-upload-bytes');
    expect(fs.readFileSync(path.join(uploadsDir, 'extra.png'), 'utf8')).toBe('extra-upload-bytes');
    expect(fs.readFileSync(path.join(localDir, 'state.json'), 'utf8')).toBe('{"revision":99}');
    expect(fs.readFileSync(path.join(localDir, 'history.json'), 'utf8')).toBe('{"entries":["keep"]}');
  });
});
