// WorkspaceSyncBar.test.tsx — Unit tests for WorkspaceSyncBar multi-PC sync & clone workflows.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import WorkspaceSyncBar from './WorkspaceSyncBar';
import * as gitClient from '@/backend/git-client';

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('@/backend/git-client', async (importOriginal) => {
  const actual = await importOriginal<typeof gitClient>();
  return {
    ...actual,
    getWorkspaceSyncStatus: vi.fn(),
    connectWorkspaceSync: vi.fn(),
    runWorkspaceSync: vi.fn(),
    cloneGitHubRepo: vi.fn(),
    getGitEnvironment: vi.fn(),
    setGitIdentity: vi.fn(),
    listGitHubAccounts: vi.fn(),
    startGitHubAuth: vi.fn(),
    getGitHubAuthStatus: vi.fn(),
    cancelGitHubAuth: vi.fn(),
    listGitHubRepos: vi.fn(),
    listGitHubOwners: vi.fn(),
    getProjectGitStatus: vi.fn(),
    resolveProjectGitConflicts: vi.fn(),
    flushBeforeGitChange: vi.fn(async () => {}),
    reloadLocalProjectAfterGitChange: vi.fn(async () => ({
      data: { format: 'revyme-next-v2', files: { 'app/page.client.tsx': '<div />' } },
      revision: 2,
    })),
  };
});

const READY_ENV: gitClient.GitEnvironmentStatus = {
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
};

describe('WorkspaceSyncBar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it('renders disconnected state with Connect Workspace and Clone from GitHub buttons even if status fetch fails', async () => {
    vi.mocked(gitClient.getWorkspaceSyncStatus).mockRejectedValueOnce(new Error('Network unavailable'));

    render(<WorkspaceSyncBar />);

    await waitFor(() => {
      expect(screen.getByText('Multi-PC GitHub Sync not connected')).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: 'Connect GitHub Workspace' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Clone from GitHub' })).toBeTruthy();
  });

  it('connects a new registry repository and an existing repository via Connect Workspace modal', async () => {
    vi.mocked(gitClient.getWorkspaceSyncStatus)
      .mockResolvedValueOnce({
        initialized: false,
        connected: false,
        repoUrl: null,
        githubAccount: null,
        branch: 'main',
        ahead: 0,
        behind: 0,
        projectsCount: 0,
        foldersCount: 0,
        dirty: false,
      })
      .mockResolvedValueOnce({
        initialized: true,
        connected: true,
        repoUrl: 'https://github.com/octocat/revyme-workspace.git',
        githubAccount: 'octocat',
        branch: 'main',
        ahead: 0,
        behind: 0,
        projectsCount: 2,
        foldersCount: 1,
        dirty: false,
      })
      .mockResolvedValueOnce({
        initialized: true,
        connected: true,
        repoUrl: 'https://github.com/octocat/existing-ws.git',
        githubAccount: 'octocat',
        branch: 'main',
        ahead: 0,
        behind: 0,
        projectsCount: 3,
        foldersCount: 2,
        dirty: false,
      });

    vi.mocked(gitClient.getGitEnvironment).mockResolvedValue(READY_ENV);
    vi.mocked(gitClient.listGitHubAccounts).mockResolvedValue([
      { login: 'octocat', active: true, host: 'github.com' },
    ]);
    vi.mocked(gitClient.listGitHubOwners).mockResolvedValue([
      { login: 'octocat', type: 'user' },
    ]);
    vi.mocked(gitClient.listGitHubRepos).mockResolvedValue([
      {
        name: 'existing-ws',
        nameWithOwner: 'octocat/existing-ws',
        owner: 'octocat',
        url: 'https://github.com/octocat/existing-ws.git',
        isPrivate: true,
        defaultBranch: 'main',
        updatedAt: '2026-12-01T00:00:00Z',
      },
    ]);
    vi.mocked(gitClient.connectWorkspaceSync)
      .mockResolvedValueOnce({
        initialized: true,
        connected: true,
        repoUrl: 'https://github.com/octocat/revyme-workspace.git',
        githubAccount: 'octocat',
        branch: 'main',
        ahead: 0,
        behind: 0,
        projectsCount: 2,
        foldersCount: 1,
        dirty: false,
        pulled: false,
        pushed: true,
      })
      .mockResolvedValueOnce({
        initialized: true,
        connected: true,
        repoUrl: 'https://github.com/octocat/existing-ws.git',
        githubAccount: 'octocat',
        branch: 'main',
        ahead: 0,
        behind: 0,
        projectsCount: 3,
        foldersCount: 2,
        dirty: false,
        pulled: true,
        pushed: false,
      });

    const onSynced = vi.fn();
    render(<WorkspaceSyncBar onSynced={onSynced} />);

    const connectBtn = await screen.findByRole('button', { name: 'Connect GitHub Workspace' });
    fireEvent.click(connectBtn);

    // Wait for modal to finish environment/account check and render Create mode
    const createSubmitBtn = await screen.findByRole('button', { name: 'Create & Connect Workspace' });
    const repoInput = screen.getByLabelText('Registry repository name') as HTMLInputElement;
    expect(repoInput.value).toBe('revyme-workspace');

    await act(async () => {
      fireEvent.click(createSubmitBtn);
    });

    expect(gitClient.connectWorkspaceSync).toHaveBeenCalledWith(
      expect.objectContaining({
        createName: 'revyme-workspace',
        owner: 'octocat',
        visibility: 'private',
        account: 'octocat',
      }),
    );
    expect(onSynced).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(screen.getByText(/revyme-workspace/)).toBeTruthy();
    });

    // Re-open Connect modal (via settings/reconnect or re-render disconnected) — test existing repo tab
    const switchBtn = screen.getByTestId('workspace-sync-configure-btn');
    fireEvent.click(switchBtn);

    const existingTab = await screen.findByRole('button', { name: 'Connect Existing Repo' });
    fireEvent.click(existingTab);

    // Pick repo from listGitHubRepos list
    const repoOption = await screen.findByText('octocat/existing-ws');
    fireEvent.click(repoOption);

    const connectExistingSubmit = screen.getByRole('button', { name: 'Connect Workspace' });
    await act(async () => {
      fireEvent.click(connectExistingSubmit);
    });

    expect(gitClient.connectWorkspaceSync).toHaveBeenLastCalledWith(
      expect.objectContaining({
        repo: 'octocat/existing-ws',
        account: 'octocat',
      }),
    );
    expect(onSynced).toHaveBeenCalledTimes(2);
  });

  it('displays connected status, runs sync all projects, shows per-project summary and conflict resolution', async () => {
    vi.mocked(gitClient.getWorkspaceSyncStatus).mockResolvedValue({
      initialized: true,
      connected: true,
      repoUrl: 'https://github.com/octocat/revyme-workspace.git',
      githubAccount: 'octocat',
      branch: 'main',
      ahead: 1,
      behind: 2,
      projectsCount: 4,
      foldersCount: 2,
      dirty: false,
    });

    vi.mocked(gitClient.runWorkspaceSync).mockResolvedValueOnce({
      registry: {
        synced: true,
        branch: 'main',
        projectsCount: 4,
        foldersCount: 2,
        ahead: 0,
        behind: 0,
        pulled: true,
        pushed: false,
      },
      results: [
        { projectId: 'p1', name: 'Marketing Site', action: 'cloned' },
        { projectId: 'p2', name: 'Agency Landing', action: 'pulled' },
        {
          projectId: 'p3',
          name: 'Docs Portal',
          action: 'conflict',
          conflicts: [
            {
              path: 'app/page.client.tsx',
              base: '<div />',
              ours: '<div>Local</div>',
              theirs: '<div>Remote</div>',
              status: 'both-modified',
            },
          ],
        },
      ],
    });

    const onSynced = vi.fn();
    render(<WorkspaceSyncBar onSynced={onSynced} />);

    await waitFor(() => {
      expect(screen.getByText(/octocat\/revyme-workspace/)).toBeTruthy();
    });
    expect(screen.getByText('4 project(s) · 2 folder(s)')).toBeTruthy();
    const aheadBehind = screen.getByTestId('workspace-sync-ahead-behind');
    expect(aheadBehind.textContent).toContain('↑1');
    expect(aheadBehind.textContent).toContain('↓2');

    const syncBtn = screen.getByRole('button', { name: 'Sync All Projects' });
    await act(async () => {
      fireEvent.click(syncBtn);
    });

    expect(gitClient.runWorkspaceSync).toHaveBeenCalledTimes(1);
    expect(onSynced).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(screen.getByText('Marketing Site')).toBeTruthy();
      expect(screen.getByText('cloned')).toBeTruthy();
      expect(screen.getByText('Agency Landing')).toBeTruthy();
      expect(screen.getByText('pulled')).toBeTruthy();
      expect(screen.getByText('Docs Portal')).toBeTruthy();
      expect(screen.getByText('conflict')).toBeTruthy();
    });

    vi.mocked(gitClient.flushBeforeGitChange).mockRejectedValue(
      new Error('Cannot save an empty project'),
    );
    vi.mocked(gitClient.getProjectGitStatus).mockResolvedValueOnce({
      initialized: true,
      branch: 'feature',
      upstream: 'origin/feature',
      ahead: 0,
      behind: 1,
      clean: false,
      changes: [],
      parkedBranches: [],
      repoUrl: 'https://github.com/octocat/docs-portal.git',
      githubAccount: 'octocat',
    });
    vi.mocked(gitClient.resolveProjectGitConflicts).mockResolvedValueOnce({
      merged: true,
      commitSha: 'deadbeef1234',
    });

    // Clicking Resolve looks up project's upstream ref and opens MergeConflictModal for Docs Portal
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    });
    expect(gitClient.getProjectGitStatus).toHaveBeenCalledWith('p3');
    await waitFor(() => {
      expect(screen.getByText('Resolve Merge Conflicts')).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Apply Resolutions & Complete Merge' }));
    });

    expect(gitClient.resolveProjectGitConflicts).toHaveBeenCalledWith(
      'p3',
      'origin/feature',
      [{ path: 'app/page.client.tsx', strategy: 'ours' }],
      undefined,
    );
    expect(gitClient.flushBeforeGitChange).not.toHaveBeenCalled();
    expect(gitClient.reloadLocalProjectAfterGitChange).not.toHaveBeenCalled();
    expect(onSynced).toHaveBeenCalledTimes(2);
  });

  it('clones a repository from GitHub with optional project name and target folder and calls onCloned', async () => {
    vi.mocked(gitClient.getWorkspaceSyncStatus).mockResolvedValue({
      initialized: false,
      connected: false,
      repoUrl: null,
      githubAccount: null,
      branch: 'main',
      ahead: 0,
      behind: 0,
      projectsCount: 0,
      foldersCount: 0,
      dirty: false,
    });
    vi.mocked(gitClient.listGitHubAccounts).mockResolvedValue([
      { login: 'octocat', active: true, host: 'github.com' },
    ]);
    vi.mocked(gitClient.listGitHubRepos).mockResolvedValue([
      {
        name: 'client-site',
        nameWithOwner: 'octocat/client-site',
        owner: 'octocat',
        url: 'https://github.com/octocat/client-site.git',
        isPrivate: true,
        defaultBranch: 'main',
        updatedAt: null,
      },
    ]);
    vi.mocked(gitClient.cloneGitHubRepo).mockResolvedValueOnce({
      projectId: 'cloned-proj-42',
      projectDir: '/tmp/cloned-proj-42',
      repoUrl: 'https://github.com/octocat/client-site.git',
      branch: 'main',
      project: { id: 'cloned-proj-42', name: 'Custom Client Site' },
    });

    const onCloned = vi.fn();
    render(
      <WorkspaceSyncBar
        onCloned={onCloned}
        folders={[
          { id: 'folder-1', name: 'Clients' },
          { id: 'folder-2', name: 'Templates' },
        ]}
      />,
    );

    const cloneBtn = await screen.findByRole('button', { name: 'Clone from GitHub' });
    fireEvent.click(cloneBtn);

    const repoSuggestion = await screen.findByText('octocat/client-site');
    fireEvent.click(repoSuggestion);

    const projectNameInput = screen.getByLabelText('Project name (optional)');
    fireEvent.change(projectNameInput, { target: { value: 'Custom Client Site' } });

    const folderSelect = screen.getByLabelText('Target folder');
    fireEvent.change(folderSelect, { target: { value: 'folder-1' } });

    const submitBtn = screen.getByRole('button', { name: 'Clone Repository' });
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    expect(gitClient.cloneGitHubRepo).toHaveBeenCalledWith({
      repo: 'octocat/client-site',
      projectName: 'Custom Client Site',
      folderId: 'folder-1',
      account: 'octocat',
    });
    expect(onCloned).toHaveBeenCalledWith('cloned-proj-42');
  });

  it('cleans up device-code polling and cancels pending auth if Connect modal closes or unmounts mid-auth', async () => {
    vi.useFakeTimers();

    vi.mocked(gitClient.getWorkspaceSyncStatus).mockResolvedValue({
      initialized: false,
      connected: false,
      repoUrl: null,
      githubAccount: null,
      branch: 'main',
      ahead: 0,
      behind: 0,
      projectsCount: 0,
      foldersCount: 0,
      dirty: false,
    });
    vi.mocked(gitClient.getGitEnvironment).mockResolvedValue(READY_ENV);
    vi.mocked(gitClient.listGitHubAccounts).mockResolvedValue([]);
    vi.mocked(gitClient.startGitHubAuth).mockResolvedValueOnce({
      id: 'ws-auth-1',
      status: 'pending',
      deviceCode: '1234-ABCD',
      verificationUrl: 'https://github.com/login/device',
      account: null,
      error: null,
      createdAt: Date.now(),
    });
    vi.mocked(gitClient.getGitHubAuthStatus).mockResolvedValue({
      id: 'ws-auth-1',
      status: 'pending',
      deviceCode: '1234-ABCD',
      verificationUrl: 'https://github.com/login/device',
      account: null,
      error: null,
      createdAt: Date.now(),
    });
    vi.mocked(gitClient.cancelGitHubAuth).mockResolvedValue({
      id: 'ws-auth-1',
      status: 'cancelled',
      deviceCode: '1234-ABCD',
      verificationUrl: 'https://github.com/login/device',
      account: null,
      error: null,
      createdAt: Date.now(),
    });

    const { unmount } = render(<WorkspaceSyncBar />);

    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub Workspace' }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByRole('button', { name: 'Add GitHub Account' })).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add GitHub Account' }));
    });

    expect(screen.getByText('1234-ABCD')).toBeTruthy();

    // Unmount mid-auth
    unmount();

    expect(gitClient.cancelGitHubAuth).toHaveBeenCalledWith('ws-auth-1');

    // Advancing timers should NOT trigger further polling after unmount
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(gitClient.getGitHubAuthStatus).not.toHaveBeenCalled();
  });

  it('cancels in-flight startGitHubAuth and starts no poll timer if Connect modal closes before auth starts', async () => {
    vi.useFakeTimers();

    vi.mocked(gitClient.getWorkspaceSyncStatus).mockResolvedValue({
      initialized: false,
      connected: false,
      repoUrl: null,
      githubAccount: null,
      branch: 'main',
      ahead: 0,
      behind: 0,
      projectsCount: 0,
      foldersCount: 0,
      dirty: false,
    });
    vi.mocked(gitClient.getGitEnvironment).mockResolvedValue(READY_ENV);
    vi.mocked(gitClient.listGitHubAccounts).mockResolvedValue([]);
    vi.mocked(gitClient.cancelGitHubAuth).mockResolvedValue({
      id: 'ws-auth-inflight',
      status: 'cancelled',
      deviceCode: '9999-ZZZZ',
      verificationUrl: 'https://github.com/login/device',
      account: null,
      error: null,
      createdAt: Date.now(),
    });

    let resolveStart!: (s: gitClient.GitHubAuthSession) => void;
    vi.mocked(gitClient.startGitHubAuth).mockImplementationOnce(
      () =>
        new Promise<gitClient.GitHubAuthSession>((resolve) => {
          resolveStart = resolve;
        }),
    );

    render(<WorkspaceSyncBar />);

    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub Workspace' }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add GitHub Account' }));
    });

    // Close modal via Escape before startGitHubAuth resolves
    await act(async () => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });

    await act(async () => {
      resolveStart({
        id: 'ws-auth-inflight',
        status: 'pending',
        deviceCode: '9999-ZZZZ',
        verificationUrl: 'https://github.com/login/device',
        account: null,
        error: null,
        createdAt: Date.now(),
      });
      await Promise.resolve();
    });

    expect(gitClient.cancelGitHubAuth).toHaveBeenCalledWith('ws-auth-inflight');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(gitClient.getGitHubAuthStatus).not.toHaveBeenCalled();

    // Reopening Connect modal must show Add GitHub Account enabled (startingAuth was reset)
    fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub Workspace' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const addAccountBtn = screen.getByRole('button', { name: 'Add GitHub Account' }) as HTMLButtonElement;
    expect(addAccountBtn.disabled).toBe(false);
  });
});
