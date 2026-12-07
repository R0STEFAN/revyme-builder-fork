import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  GitApiError,
  getGitEnvironment,
  setGitIdentity,
  listGitHubAccounts,
  startGitHubAuth,
  getGitHubAuthStatus,
  cancelGitHubAuth,
  listGitHubRepos,
  listGitHubOwners,
  cloneGitHubRepo,
  getProjectGitStatus,
  initProjectGit,
  listProjectGitBranches,
  createProjectGitBranch,
  checkoutProjectGitBranch,
  deleteProjectGitBranch,
  commitProjectGitChanges,
  fetchProjectGitRemote,
  getIncomingProjectCommits,
  pushProjectGitBranch,
  pullProjectGitBranch,
  mergeProjectGitBranch,
  resolveProjectGitConflicts,
  publishProjectGitHubRepo,
  connectProjectGitHubRepo,
  getProjectGitHistory,
  getProjectGitCommitDiff,
  restoreProjectGitFile,
  restoreProjectGitCommit,
  getWorkspaceSyncStatus,
  connectWorkspaceSync,
  runWorkspaceSync,
  flushBeforeGitChange,
  reloadLocalProjectAfterGitChange,
} from './git-client';
import * as autosaveModule from './autosave';
import * as localBackendModule from './local-backend';
import * as saveRevisionModule from './save-revision';
import * as mutationQueueModule from '@/code/mutation/mutation-queue';

vi.mock('./autosave', () => ({
  flushSaveNow: vi.fn(async () => {}),
  invokeRegisteredSnapshotReinitializer: vi.fn(() => true),
}));

vi.mock('./local-backend', () => ({
  invalidateLocalProjectSyncCache: vi.fn(),
  clearPendingRecoverySnapshot: vi.fn(),
  markLocalProjectSynced: vi.fn(),
}));

vi.mock('./save-revision', () => ({
  setLoadedRevision: vi.fn(),
}));

vi.mock('@/code/mutation/mutation-queue', () => ({
  flushNow: vi.fn(),
}));

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('git-client', () => {
  const fetchSpy = vi.fn<typeof fetch>();
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchSpy.mockReset();
    globalThis.fetch = fetchSpy;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('fetches git environment and configures identity', async () => {
    fetchSpy.mockResolvedValueOnce(
      mockJsonResponse({
        ok: true,
        gitInstalled: true,
        gitVersion: '2.45.0',
        gitPath: 'git',
        ghInstalled: true,
        ghVersion: '2.46.0',
        ghPath: 'gh',
        ghSupported: true,
        minGhVersion: '2.40.0',
        gitUserName: 'Alice',
        gitUserEmail: 'alice@example.com',
        identityConfigured: true,
        issues: [],
      }),
    );

    const env = await getGitEnvironment();
    expect(env.gitInstalled).toBe(true);
    expect(env.ghSupported).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith('/api/git/environment', undefined);

    fetchSpy.mockResolvedValueOnce(
      mockJsonResponse({ ok: true, name: 'Alice', email: 'alice@example.com', scope: 'local' }),
    );
    const idRes = await setGitIdentity('Alice', 'alice@example.com', 'proj-1');
    expect(idRes.scope).toBe('local');
    expect(fetchSpy).toHaveBeenLastCalledWith(
      '/api/git/identity',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ name: 'Alice', email: 'alice@example.com', projectId: 'proj-1' }),
      }),
    );
  });

  it('handles GitHub accounts, device-code auth, repos, owners, and clone', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        mockJsonResponse({ ok: true, accounts: [{ login: 'octocat', active: true, host: 'github.com' }] }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse({
          ok: true,
          session: {
            id: 'sess-1',
            status: 'pending',
            deviceCode: 'ABCD-1234',
            verificationUrl: 'https://github.com/login/device',
            account: null,
            error: null,
            createdAt: 1000,
          },
        }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse({
          ok: true,
          session: {
            id: 'sess-1',
            status: 'authenticated',
            deviceCode: 'ABCD-1234',
            verificationUrl: 'https://github.com/login/device',
            account: 'octocat',
            error: null,
            createdAt: 1000,
          },
        }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse({
          ok: true,
          session: {
            id: 'sess-1',
            status: 'cancelled',
            deviceCode: 'ABCD-1234',
            verificationUrl: 'https://github.com/login/device',
            account: null,
            error: null,
            createdAt: 1000,
          },
        }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse({
          ok: true,
          repos: [{ name: 'site', nameWithOwner: 'octocat/site', owner: 'octocat', url: 'https://github.com/octocat/site', isPrivate: true, defaultBranch: 'main', updatedAt: null }],
        }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse({ ok: true, owners: [{ login: 'octocat', type: 'user' }] }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse({ ok: true, projectId: 'proj-cloned', projectDir: '/tmp/proj-cloned', repoUrl: 'https://github.com/octocat/site.git', branch: 'main', project: {} }, 201),
      );

    expect(await listGitHubAccounts()).toHaveLength(1);
    const started = await startGitHubAuth(['repo']);
    expect(started.deviceCode).toBe('ABCD-1234');
    expect((await getGitHubAuthStatus('sess-1')).status).toBe('authenticated');
    expect((await cancelGitHubAuth('sess-1')).status).toBe('cancelled');
    expect(await listGitHubRepos({ account: 'octocat', query: 'site', limit: 10 })).toHaveLength(1);
    expect(fetchSpy.mock.calls[4][0]).toBe('/api/github/repos?account=octocat&query=site&limit=10');
    expect(await listGitHubOwners('octocat')).toEqual([{ login: 'octocat', type: 'user' }]);
    const cloned = await cloneGitHubRepo({ repo: 'octocat/site', projectName: 'My Site' });
    expect(cloned.projectId).toBe('proj-cloned');
  });

  it('handles per-project status, init, branches, commit, fetch, incoming, push, pull, merge, and conflicts', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        mockJsonResponse({
          ok: true,
          initialized: true,
          branch: 'main',
          upstream: 'origin/main',
          ahead: 1,
          behind: 0,
          clean: false,
          changes: [{ path: 'app/page.client.tsx', status: 'modified', staged: false, unstaged: true }],
          parkedBranches: [],
          repoUrl: 'https://github.com/octocat/site.git',
          githubAccount: 'octocat',
        }),
      )
      .mockResolvedValueOnce(mockJsonResponse({ ok: true, initialized: true, branch: 'main', sha: 'abc1234' }))
      .mockResolvedValueOnce(
        mockJsonResponse({
          ok: true,
          branches: [{ name: 'main', current: true, upstream: 'origin/main', parked: false, ahead: 1, behind: 0 }],
        }),
      )
      .mockResolvedValueOnce(mockJsonResponse({ ok: true, branch: 'feat/ui', fromBranch: 'main', parkedPrevious: true }, 201))
      .mockResolvedValueOnce(mockJsonResponse({ ok: true, branch: 'main', parkedPrevious: false, unparkedTarget: true }))
      .mockResolvedValueOnce(mockJsonResponse({ ok: true, deleted: true, branch: 'feat/ui' }))
      .mockResolvedValueOnce(
        mockJsonResponse({ ok: true, sha: 'def5678', shortSha: 'def5678', message: 'Update hero', branch: 'main', filesCommitted: ['app/page.client.tsx'] }),
      )
      .mockResolvedValueOnce(mockJsonResponse({ ok: true, fetched: true, remote: 'origin' }))
      .mockResolvedValueOnce(
        mockJsonResponse({ ok: true, branch: 'main', upstream: 'origin/main', ahead: 0, behind: 1, commits: [] }),
      )
      .mockResolvedValueOnce(mockJsonResponse({ ok: true, pushed: true, branch: 'main', remote: 'origin' }))
      .mockResolvedValueOnce(
        mockJsonResponse({
          ok: true,
          updated: false,
          merged: false,
          conflicts: [{ path: 'app/page.client.tsx', base: 'a', ours: 'b', theirs: 'c', status: 'both-modified' }],
        }),
      )
      .mockResolvedValueOnce(mockJsonResponse({ ok: true, merged: true, fastForward: false, commitSha: '1112223' }))
      .mockResolvedValueOnce(mockJsonResponse({ ok: true, merged: true, commitSha: '4445556' }))
      .mockResolvedValueOnce(mockJsonResponse({ ok: true, projectId: 'p1', owner: 'octocat', name: 'site', repoUrl: 'https://github.com/octocat/site.git', branch: 'main', pushed: true }, 201))
      .mockResolvedValueOnce(mockJsonResponse({ ok: true, projectId: 'p1', owner: 'octocat', name: 'site', repoUrl: 'https://github.com/octocat/site.git', remoteUrl: 'https://github.com/octocat/site.git', branch: 'main', fetched: true }));

    expect((await getProjectGitStatus('p/1')).branch).toBe('main');
    expect((await initProjectGit('p/1')).initialized).toBe(true);
    expect(await listProjectGitBranches('p/1')).toHaveLength(1);
    expect((await createProjectGitBranch('p/1', 'feat/ui', 'main')).parkedPrevious).toBe(true);
    expect((await checkoutProjectGitBranch('p/1', 'main')).unparkedTarget).toBe(true);
    expect((await deleteProjectGitBranch('p/1', 'feat/ui', true)).deleted).toBe(true);
    expect(fetchSpy.mock.calls[5][0]).toBe('/api/projects/p%2F1/git/branches/feat%2Fui?force=true');
    expect((await commitProjectGitChanges('p/1', { message: 'Update hero', paths: ['app/page.client.tsx'] })).shortSha).toBe('def5678');
    expect((await fetchProjectGitRemote('p/1')).fetched).toBe(true);
    expect((await getIncomingProjectCommits('p/1')).behind).toBe(1);
    expect((await pushProjectGitBranch('p/1', { forceWithLease: true })).pushed).toBe(true);
    expect((await pullProjectGitBranch('p/1')).conflicts).toHaveLength(1);
    expect((await mergeProjectGitBranch('p/1', 'feat/ui')).merged).toBe(true);
    expect((await resolveProjectGitConflicts('p/1', 'feat/ui', [{ path: 'app/page.client.tsx', strategy: 'ours' }])).commitSha).toBe('4445556');
    expect((await publishProjectGitHubRepo('p/1', { name: 'site', visibility: 'private' })).pushed).toBe(true);
    expect((await connectProjectGitHubRepo('p/1', { repo: 'octocat/site', fetchAfterConnect: true })).fetched).toBe(true);
  });

  it('handles history, commit diff, restore, and workspace sync', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        mockJsonResponse({
          ok: true,
          commits: [{ sha: 'abc1234', shortSha: 'abc1234', message: 'Init', authorName: 'Alice', authorEmail: 'a@b.c', authoredAt: '2026-01-01T00:00:00Z', parents: [] }],
        }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse({
          ok: true,
          sha: 'abc1234',
          shortSha: 'abc1234',
          message: 'Init',
          authorName: 'Alice',
          authorEmail: 'a@b.c',
          authoredAt: '2026-01-01T00:00:00Z',
          files: [{ status: 'M', path: 'app/page.client.tsx' }],
          diff: '+<div>hi</div>',
        }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse({ ok: true, sha: 'abc1234', restoredFromSha: 'abc1234', shortSha: 'abc1234', path: 'app/page.client.tsx', committed: true, commitSha: '9998887' }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse({ ok: true, sha: 'abc1234', restoredFromSha: 'abc1234', shortSha: 'abc1234', committed: true, commitSha: '7776665', branch: 'main' }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse({ ok: true, initialized: true, connected: true, repoUrl: 'https://github.com/octocat/ws.git', githubAccount: 'octocat', branch: 'main', ahead: 0, behind: 0, projectsCount: 2, foldersCount: 1, dirty: false }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse({ ok: true, initialized: true, connected: true, repoUrl: 'https://github.com/octocat/ws.git', githubAccount: 'octocat', branch: 'main', ahead: 0, behind: 0, projectsCount: 2, foldersCount: 1, dirty: false, pulled: false, pushed: true }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse({
          ok: true,
          registry: { synced: true, branch: 'main', projectsCount: 2, foldersCount: 1, ahead: 0, behind: 0, pulled: true, pushed: false },
          results: [{ projectId: 'p1', name: 'Site', action: 'pulled' }],
        }),
      );

    expect(await getProjectGitHistory('p1', { limit: 20, branch: 'main' })).toHaveLength(1);
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/projects/p1/git/history?limit=20&branch=main');
    expect((await getProjectGitCommitDiff('p1', 'abc1234')).diff).toBe('+<div>hi</div>');
    expect((await restoreProjectGitFile('p1', 'abc1234', 'app/page.client.tsx')).committed).toBe(true);
    expect((await restoreProjectGitCommit('p1', 'abc1234')).branch).toBe('main');
    expect((await getWorkspaceSyncStatus()).projectsCount).toBe(2);
    expect((await connectWorkspaceSync({ repo: 'octocat/ws' })).pushed).toBe(true);
    expect((await runWorkspaceSync({ pushLocal: true })).results).toHaveLength(1);
  });

  it('throws structured GitApiError on non-ok responses', async () => {
    fetchSpy.mockResolvedValueOnce(
      mockJsonResponse({ ok: false, error: 'Branch "foo" does not exist.', code: 'BRANCH_NOT_FOUND' }, 404),
    );

    let caught: unknown;
    try {
      await checkoutProjectGitBranch('p1', 'foo');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GitApiError);
    expect((caught as GitApiError).code).toBe('BRANCH_NOT_FOUND');
    expect((caught as GitApiError).status).toBe(404);
    expect((caught as GitApiError).message).toBe('Branch "foo" does not exist.');
  });

  it('flushes mutations and autosave before Git changes and reloads project state after Git changes', async () => {
    await flushBeforeGitChange();
    expect(mutationQueueModule.flushNow).toHaveBeenCalledTimes(1);
    expect(autosaveModule.flushSaveNow).toHaveBeenCalledTimes(1);

    const freshData = {
      format: 'revyme-next-v2',
      files: { 'app/page.client.tsx': 'export default function Page() { return <main /> }' },
    };
    fetchSpy.mockResolvedValueOnce(
      mockJsonResponse({ id: 'proj-1', revision: 7, data: freshData }),
    );

    const reloaded = await reloadLocalProjectAfterGitChange('proj-1');
    expect(reloaded.revision).toBe(7);
    expect(localBackendModule.invalidateLocalProjectSyncCache).toHaveBeenCalledWith('proj-1');
    expect(localBackendModule.clearPendingRecoverySnapshot).toHaveBeenCalledWith('proj-1');
    expect(saveRevisionModule.setLoadedRevision).toHaveBeenCalledWith(7);
    expect(localBackendModule.markLocalProjectSynced).toHaveBeenCalledWith('proj-1', freshData, 7);
    expect(autosaveModule.invokeRegisteredSnapshotReinitializer).toHaveBeenCalledWith(
      'proj-1',
      freshData,
      7,
      { clearPendingAutosave: true },
    );
  });

  it('rejects invalid or empty project snapshots in reloadLocalProjectAfterGitChange', async () => {
    for (const badData of [null, { files: null }, { files: [] }, { files: {} }]) {
      fetchSpy.mockResolvedValueOnce(
        mockJsonResponse({ id: 'proj-bad', revision: 1, data: badData }),
      );
      await expect(reloadLocalProjectAfterGitChange('proj-bad')).rejects.toMatchObject({
        name: 'GitApiError',
        code: 'INVALID_PROJECT_SNAPSHOT',
      });
    }
    expect(localBackendModule.markLocalProjectSynced).not.toHaveBeenCalled();
    expect(autosaveModule.invokeRegisteredSnapshotReinitializer).not.toHaveBeenCalled();
  });
});
