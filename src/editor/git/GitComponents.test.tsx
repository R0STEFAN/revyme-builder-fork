import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import GitChip from './GitChip';
import CommitModal from './CommitModal';
import GitHubConnectModal from './GitHubConnectModal';
import MergeConflictModal from './MergeConflictModal';
import BranchesPanel from '@/editor/left-toolbar/panels/BranchesPanel';
import HistoryDropdown from '@/editor/header/HistoryDropdown';
import * as gitClient from '@/backend/git-client';

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@/shared/cloud-flag', () => ({
  CLOUD_ENABLED: false,
}));

vi.mock('@/backend/project-id', () => ({
  getProjectId: vi.fn(() => 'proj-git-ui'),
}));

vi.mock('@/backend/git-client', async (importOriginal) => {
  const actual = await importOriginal<typeof gitClient>();
  return {
    ...actual,
    getGitEnvironment: vi.fn(),
    setGitIdentity: vi.fn(),
    listGitHubAccounts: vi.fn(),
    startGitHubAuth: vi.fn(),
    getGitHubAuthStatus: vi.fn(),
    cancelGitHubAuth: vi.fn(),
    listGitHubRepos: vi.fn(),
    listGitHubOwners: vi.fn(),
    getProjectGitStatus: vi.fn(),
    initProjectGit: vi.fn(),
    listProjectGitBranches: vi.fn(),
    createProjectGitBranch: vi.fn(),
    checkoutProjectGitBranch: vi.fn(),
    deleteProjectGitBranch: vi.fn(),
    commitProjectGitChanges: vi.fn(),
    fetchProjectGitRemote: vi.fn(),
    getIncomingProjectCommits: vi.fn(),
    pushProjectGitBranch: vi.fn(),
    pullProjectGitBranch: vi.fn(),
    mergeProjectGitBranch: vi.fn(),
    resolveProjectGitConflicts: vi.fn(),
    publishProjectGitHubRepo: vi.fn(),
    connectProjectGitHubRepo: vi.fn(),
    getProjectGitHistory: vi.fn(),
    getProjectGitCommitDiff: vi.fn(),
    restoreProjectGitFile: vi.fn(),
    restoreProjectGitCommit: vi.fn(),
    flushBeforeGitChange: vi.fn(async () => {}),
    reloadLocalProjectAfterGitChange: vi.fn(async () => ({
      data: { format: 'revyme-next-v2', files: { 'app/page.client.tsx': '<div />' } },
      revision: 2,
    })),
  };
});

describe('Git UI components', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  describe('GitChip', () => {
    it('shows Init Git when repository is uninitialized and initializes on click', async () => {
      vi.mocked(gitClient.getProjectGitStatus)
        .mockResolvedValueOnce({
          initialized: false,
          branch: 'main',
          upstream: null,
          ahead: 0,
          behind: 0,
          clean: true,
          changes: [],
          parkedBranches: [],
          repoUrl: null,
          githubAccount: null,
        })
        .mockResolvedValueOnce({
          initialized: true,
          branch: 'main',
          upstream: null,
          ahead: 0,
          behind: 0,
          clean: true,
          changes: [],
          parkedBranches: [],
          repoUrl: null,
          githubAccount: null,
        });
      vi.mocked(gitClient.initProjectGit).mockResolvedValueOnce({
        initialized: true,
        branch: 'main',
        sha: 'abc1234',
      });

      render(<GitChip />);

      const initBtn = await screen.findByTestId('git-chip-init-button');
      expect(initBtn.textContent).toContain('Init Git');

      await act(async () => {
        fireEvent.click(initBtn);
      });

      expect(gitClient.initProjectGit).toHaveBeenCalledWith('proj-git-ui');
      await waitFor(() => {
        expect(screen.getByTestId('git-chip-trigger').textContent).toContain('main');
      });
    });

    it('displays branch, dirty count, ahead/behind, parked badge, and opens MergeConflictModal on pull conflict', async () => {
      vi.mocked(gitClient.getProjectGitStatus).mockResolvedValue({
        initialized: true,
        branch: 'feature/hero',
        upstream: 'origin/feature/hero',
        ahead: 2,
        behind: 1,
        clean: false,
        changes: [
          { path: 'app/page.client.tsx', status: 'modified', staged: false, unstaged: true },
          { path: 'app/globals.css', status: 'added', staged: false, unstaged: true },
        ],
        parkedBranches: ['feature/hero'],
        repoUrl: 'https://github.com/octocat/site.git',
        githubAccount: 'octocat',
      });
      vi.mocked(gitClient.pullProjectGitBranch).mockResolvedValueOnce({
        updated: false,
        merged: false,
        conflicts: [
          {
            path: 'app/page.client.tsx',
            base: '<div />',
            ours: '<div>Ours</div>',
            theirs: '<div>Theirs</div>',
            status: 'both-modified',
          },
        ],
      });

      render(<GitChip />);

      const trigger = await screen.findByTestId('git-chip-trigger');
      expect(trigger.textContent).toContain('feature/hero');
      expect(screen.getByTestId('git-chip-dirty-count').textContent).toBe('2');
      expect(screen.getByTestId('git-chip-ahead-behind').textContent).toContain('↑2');
      expect(screen.getByTestId('git-chip-ahead-behind').textContent).toContain('↓1');
      expect(screen.getByTestId('git-chip-parked-badge')).toBeTruthy();

      await act(async () => {
        fireEvent.click(trigger);
      });

      const popover = screen.getByTestId('git-chip-popover');
      expect(popover.textContent).toContain('@octocat');

      await act(async () => {
        fireEvent.click(screen.getByText('Pull'));
      });

      expect(gitClient.flushBeforeGitChange).toHaveBeenCalled();
      expect(gitClient.pullProjectGitBranch).toHaveBeenCalledWith('proj-git-ui');
      await waitFor(() => {
        expect(screen.getByText('Resolve Merge Conflicts')).toBeTruthy();
      });
    });
  });

  describe('CommitModal', () => {
    it('supports selective file checkboxes, message validation, and Commit & Push', async () => {
      vi.mocked(gitClient.commitProjectGitChanges).mockResolvedValueOnce({
        sha: '1234567890',
        shortSha: '1234567',
        message: 'Fix hero spacing',
        branch: 'main',
        filesCommitted: ['app/page.client.tsx'],
      });
      vi.mocked(gitClient.pushProjectGitBranch).mockResolvedValueOnce({
        pushed: true,
        branch: 'main',
        remote: 'origin',
      });

      const onClose = vi.fn();
      const onCommitted = vi.fn();
      render(
        <CommitModal
          isOpen
          onClose={onClose}
          projectId="proj-git-ui"
          branch="main"
          hasRemote
          onCommitted={onCommitted}
          changes={[
            { path: 'app/page.client.tsx', status: 'modified', staged: false, unstaged: true },
            { path: 'app/globals.css', status: 'untracked', staged: false, unstaged: true },
          ]}
        />,
      );

      // Empty message validation
      await act(async () => {
        fireEvent.click(screen.getByText('Commit'));
      });
      expect(screen.getByText('Enter a commit message.')).toBeTruthy();
      expect(gitClient.commitProjectGitChanges).not.toHaveBeenCalled();

      // Uncheck second file
      const checkboxes = screen.getAllByRole('checkbox');
      fireEvent.click(checkboxes[1]);
      expect(screen.getByText('1 of 2 files selected')).toBeTruthy();

      // Enter message & click Commit & Push
      const textarea = screen.getByPlaceholderText('Describe what changed...');
      fireEvent.change(textarea, { target: { value: 'Fix hero spacing' } });

      await act(async () => {
        fireEvent.click(screen.getByText('Commit & Push'));
      });

      expect(gitClient.flushBeforeGitChange).toHaveBeenCalled();
      expect(gitClient.commitProjectGitChanges).toHaveBeenCalledWith('proj-git-ui', {
        message: 'Fix hero spacing',
        paths: ['app/page.client.tsx'],
      });
      expect(gitClient.pushProjectGitBranch).toHaveBeenCalledWith('proj-git-ui', { branch: 'main' });
      expect(onCommitted).toHaveBeenCalled();
      expect(onClose).toHaveBeenCalled();
    });

    it('preserves typed commit message and selection when changes prop reference updates while open', async () => {
      const initialChanges = [
        { path: 'app/page.client.tsx', status: 'modified', staged: false, unstaged: true },
        { path: 'app/globals.css', status: 'untracked', staged: false, unstaged: true },
      ];
      const { rerender } = render(
        <CommitModal
          isOpen
          onClose={vi.fn()}
          projectId="proj-git-ui"
          branch="main"
          changes={initialChanges}
        />,
      );

      const textarea = screen.getByPlaceholderText('Describe what changed...') as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: 'Work in progress commit' } });

      // Uncheck second file
      const checkboxes = screen.getAllByRole('checkbox');
      fireEvent.click(checkboxes[1]);
      expect(screen.getByText('1 of 2 files selected')).toBeTruthy();

      // Re-render with a fresh array reference (and one new file) while still open
      rerender(
        <CommitModal
          isOpen
          onClose={vi.fn()}
          projectId="proj-git-ui"
          branch="main"
          changes={[
            { path: 'app/page.client.tsx', status: 'modified', staged: false, unstaged: true },
            { path: 'app/globals.css', status: 'untracked', staged: false, unstaged: true },
            { path: 'app/layout.tsx', status: 'modified', staged: false, unstaged: true },
          ]}
        />,
      );

      expect((screen.getByPlaceholderText('Describe what changed...') as HTMLTextAreaElement).value).toBe(
        'Work in progress commit',
      );
      expect(screen.getByText('1 of 3 files selected')).toBeTruthy();
    });
  });

  describe('GitHubConnectModal', () => {
    it('walks through device-code auth polling and publishes a new repository', async () => {
      vi.useFakeTimers();

      vi.mocked(gitClient.getGitEnvironment).mockResolvedValue({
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
      });
      vi.mocked(gitClient.listGitHubAccounts)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ login: 'octocat', active: true, host: 'github.com' }]);
      vi.mocked(gitClient.startGitHubAuth).mockResolvedValueOnce({
        id: 'sess-auth-1',
        status: 'pending',
        deviceCode: 'WXYZ-5678',
        verificationUrl: 'https://github.com/login/device',
        account: null,
        error: null,
        createdAt: Date.now(),
      });
      vi.mocked(gitClient.getGitHubAuthStatus).mockResolvedValueOnce({
        id: 'sess-auth-1',
        status: 'authenticated',
        deviceCode: 'WXYZ-5678',
        verificationUrl: 'https://github.com/login/device',
        account: 'octocat',
        error: null,
        createdAt: Date.now(),
      });
      vi.mocked(gitClient.listGitHubOwners).mockResolvedValue([
        { login: 'octocat', type: 'user' },
      ]);
      vi.mocked(gitClient.listGitHubRepos).mockResolvedValue([]);
      vi.mocked(gitClient.publishProjectGitHubRepo).mockResolvedValueOnce({
        projectId: 'proj-git-ui',
        owner: 'octocat',
        name: 'proj-git-ui',
        repoUrl: 'https://github.com/octocat/proj-git-ui.git',
        branch: 'main',
        pushed: true,
      });

      const onConnected = vi.fn();
      const onClose = vi.fn();
      render(
        <GitHubConnectModal
          isOpen
          onClose={onClose}
          projectId="proj-git-ui"
          onConnected={onConnected}
        />,
      );

      await act(async () => {
        await Promise.resolve();
      });

      expect(screen.getByText('Add GitHub Account')).toBeTruthy();

      await act(async () => {
        fireEvent.click(screen.getByText('Add GitHub Account'));
      });

      expect(screen.getByText('WXYZ-5678')).toBeTruthy();

      // Advance interval timer to poll auth status
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1600);
      });

      expect(gitClient.getGitHubAuthStatus).toHaveBeenCalledWith('sess-auth-1');
      expect(screen.getByText('Create & Push Repository')).toBeTruthy();

      await act(async () => {
        fireEvent.click(screen.getByText('Create & Push Repository'));
      });

      expect(gitClient.publishProjectGitHubRepo).toHaveBeenCalledWith(
        'proj-git-ui',
        expect.objectContaining({
          name: 'proj-git-ui',
          owner: 'octocat',
          visibility: 'private',
        }),
      );
      expect(onConnected).toHaveBeenCalledWith('https://github.com/octocat/proj-git-ui.git');
      expect(onClose).toHaveBeenCalled();
    });

    it('cancels session and starts no poll timer if modal closes while startGitHubAuth is in flight', async () => {
      vi.useFakeTimers();

      vi.mocked(gitClient.getGitEnvironment).mockResolvedValue({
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
      });
      vi.mocked(gitClient.listGitHubAccounts).mockResolvedValue([]);
      vi.mocked(gitClient.cancelGitHubAuth).mockResolvedValue({
        id: 'sess-inflight',
        status: 'cancelled',
        deviceCode: 'ABCD-9999',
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

      const { rerender } = render(
        <GitHubConnectModal isOpen onClose={vi.fn()} projectId="proj-git-ui" />,
      );

      await act(async () => {
        await Promise.resolve();
      });

      await act(async () => {
        fireEvent.click(screen.getByText('Add GitHub Account'));
      });

      // Close modal before startGitHubAuth resolves
      rerender(<GitHubConnectModal isOpen={false} onClose={vi.fn()} projectId="proj-git-ui" />);

      await act(async () => {
        resolveStart({
          id: 'sess-inflight',
          status: 'pending',
          deviceCode: 'ABCD-9999',
          verificationUrl: 'https://github.com/login/device',
          account: null,
          error: null,
          createdAt: Date.now(),
        });
        await Promise.resolve();
      });

      expect(gitClient.cancelGitHubAuth).toHaveBeenCalledWith('sess-inflight');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(gitClient.getGitHubAuthStatus).not.toHaveBeenCalled();
    });

    it('cancels session on close during polling and ignores late getGitHubAuthStatus resolution', async () => {
      vi.useFakeTimers();

      vi.mocked(gitClient.getGitEnvironment).mockResolvedValue({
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
      });
      vi.mocked(gitClient.listGitHubAccounts).mockResolvedValue([]);
      vi.mocked(gitClient.startGitHubAuth).mockResolvedValueOnce({
        id: 'sess-poll-close',
        status: 'pending',
        deviceCode: 'POLL-1111',
        verificationUrl: 'https://github.com/login/device',
        account: null,
        error: null,
        createdAt: Date.now(),
      });
      vi.mocked(gitClient.cancelGitHubAuth).mockResolvedValue({
        id: 'sess-poll-close',
        status: 'cancelled',
        deviceCode: 'POLL-1111',
        verificationUrl: 'https://github.com/login/device',
        account: null,
        error: null,
        createdAt: Date.now(),
      });

      let resolvePoll!: (s: gitClient.GitHubAuthSession) => void;
      vi.mocked(gitClient.getGitHubAuthStatus).mockImplementationOnce(
        () =>
          new Promise<gitClient.GitHubAuthSession>((resolve) => {
            resolvePoll = resolve;
          }),
      );

      const { rerender } = render(
        <GitHubConnectModal isOpen onClose={vi.fn()} projectId="proj-git-ui" />,
      );

      await act(async () => {
        await Promise.resolve();
      });

      await act(async () => {
        fireEvent.click(screen.getByText('Add GitHub Account'));
      });

      // Fire first poll, leaving getGitHubAuthStatus in flight
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1600);
      });
      expect(gitClient.getGitHubAuthStatus).toHaveBeenCalledWith('sess-poll-close');

      // Close modal while poll request is still pending
      rerender(<GitHubConnectModal isOpen={false} onClose={vi.fn()} projectId="proj-git-ui" />);
      expect(gitClient.cancelGitHubAuth).toHaveBeenCalledWith('sess-poll-close');

      const accountsCallsBeforeLateResolve = vi.mocked(gitClient.listGitHubAccounts).mock.calls.length;

      // Resolve late poll response as authenticated — should be ignored completely
      await act(async () => {
        resolvePoll({
          id: 'sess-poll-close',
          status: 'authenticated',
          deviceCode: 'POLL-1111',
          verificationUrl: 'https://github.com/login/device',
          account: 'octocat',
          error: null,
          createdAt: Date.now(),
        });
        await Promise.resolve();
      });

      expect(vi.mocked(gitClient.listGitHubAccounts).mock.calls.length).toBe(accountsCallsBeforeLateResolve);
      expect(gitClient.listGitHubOwners).not.toHaveBeenCalled();
      expect(gitClient.listGitHubRepos).not.toHaveBeenCalled();
    });
  });

  describe('MergeConflictModal', () => {
    it('lets user choose resolution strategy (including manual edit) and completes merge', async () => {
      vi.mocked(gitClient.resolveProjectGitConflicts).mockResolvedValueOnce({
        merged: true,
        commitSha: '9988776655',
      });

      const onClose = vi.fn();
      const onResolved = vi.fn();
      render(
        <MergeConflictModal
          isOpen
          onClose={onClose}
          projectId="proj-git-ui"
          sourceRef="feature/pricing"
          onResolved={onResolved}
          conflicts={[
            {
              path: 'app/page.client.tsx',
              base: '<div>Base</div>',
              ours: '<div>Ours</div>',
              theirs: '<div>Theirs</div>',
              status: 'both-modified',
            },
            {
              path: 'app/styles.css',
              base: 'body {}',
              ours: 'body { color: red; }',
              theirs: 'body { color: blue; }',
              status: 'both-modified',
            },
          ]}
        />,
      );

      expect(screen.getByText('<div>Ours</div>')).toBeTruthy();
      expect(screen.getByText('<div>Theirs</div>')).toBeTruthy();

      // Switch first file to manual edit
      fireEvent.click(screen.getByText('Edit Manually'));
      const textareas = document.querySelectorAll('textarea');
      expect(textareas.length).toBe(1);
      fireEvent.change(textareas[0], { target: { value: '<div>Merged</div>' } });

      // Select second file and pick Use Theirs
      fireEvent.click(screen.getByText('app/styles.css'));
      fireEvent.click(screen.getByText('Use Theirs'));

      await act(async () => {
        fireEvent.click(screen.getByText('Apply Resolutions & Complete Merge'));
      });

      expect(gitClient.flushBeforeGitChange).toHaveBeenCalled();
      expect(gitClient.resolveProjectGitConflicts).toHaveBeenCalledWith(
        'proj-git-ui',
        'feature/pricing',
        [
          { path: 'app/page.client.tsx', strategy: 'manual', content: '<div>Merged</div>' },
          { path: 'app/styles.css', strategy: 'theirs' },
        ],
        undefined,
      );
      expect(gitClient.reloadLocalProjectAfterGitChange).toHaveBeenCalledWith('proj-git-ui');
      expect(onResolved).toHaveBeenCalled();
      expect(onClose).toHaveBeenCalled();
    });
  });

  describe('BranchesPanel & HistoryDropdown Git integrations', () => {
    it('switches Git branches with flush + checkout + reload in BranchesPanel', async () => {
      vi.mocked(gitClient.getProjectGitStatus).mockResolvedValue({
        initialized: true,
        branch: 'main',
        upstream: null,
        ahead: 0,
        behind: 0,
        clean: true,
        changes: [],
        parkedBranches: ['feature/nav'],
        repoUrl: null,
        githubAccount: null,
      });
      vi.mocked(gitClient.listProjectGitBranches).mockResolvedValue([
        { name: 'main', current: true, upstream: null, parked: false, ahead: 0, behind: 0 },
        { name: 'feature/nav', current: false, upstream: null, parked: true, ahead: 1, behind: 0 },
      ]);
      vi.mocked(gitClient.checkoutProjectGitBranch).mockResolvedValueOnce({
        branch: 'feature/nav',
        parkedPrevious: false,
        unparkedTarget: true,
      });

      render(<BranchesPanel />);

      const featRow = await screen.findByText('feature/nav');
      expect(screen.getByText('parked ↑1')).toBeTruthy();

      await act(async () => {
        fireEvent.click(featRow);
      });

      expect(gitClient.flushBeforeGitChange).toHaveBeenCalled();
      expect(gitClient.checkoutProjectGitBranch).toHaveBeenCalledWith('proj-git-ui', 'feature/nav');
      expect(gitClient.reloadLocalProjectAfterGitChange).toHaveBeenCalledWith('proj-git-ui');
    });

    it('lists Git commits, expands commit diff, and restores snapshot in HistoryDropdown', async () => {
      vi.mocked(gitClient.getProjectGitHistory).mockResolvedValueOnce([
        {
          sha: 'aaa111222333',
          shortSha: 'aaa1112',
          message: 'Add pricing section',
          authorName: 'Alice',
          authorEmail: 'alice@example.com',
          authoredAt: new Date().toISOString(),
          parents: [],
        },
      ]);
      vi.mocked(gitClient.getProjectGitCommitDiff).mockResolvedValueOnce({
        sha: 'aaa111222333',
        shortSha: 'aaa1112',
        message: 'Add pricing section',
        authorName: 'Alice',
        authorEmail: 'alice@example.com',
        authoredAt: new Date().toISOString(),
        files: [{ status: 'M', path: 'app/page.client.tsx' }],
        diff: '+<section>Pricing</section>',
      });
      vi.mocked(gitClient.restoreProjectGitCommit).mockResolvedValueOnce({
        sha: 'aaa111222333',
        restoredFromSha: 'aaa111222333',
        shortSha: 'aaa1112',
        committed: true,
        commitSha: 'bbb444555666',
        branch: 'main',
      });

      const onClose = vi.fn();
      render(
        <HistoryDropdown
          isOpen
          onClose={onClose}
          onOpenReview={vi.fn()}
          onRestore={vi.fn(async () => {})}
        />,
      );

      await act(async () => {
        fireEvent.click(screen.getByText('Git Commits'));
      });

      await waitFor(() => {
        expect(screen.getByText('Add pricing section')).toBeTruthy();
      });

      await act(async () => {
        fireEvent.click(screen.getByTitle('Inspect commit diff'));
      });

      await waitFor(() => {
        expect(screen.getByText('app/page.client.tsx')).toBeTruthy();
        expect(screen.getByText('+<section>Pricing</section>')).toBeTruthy();
      });

      await act(async () => {
        fireEvent.click(screen.getByText('Restore Snapshot'));
      });

      expect(gitClient.flushBeforeGitChange).toHaveBeenCalled();
      expect(gitClient.restoreProjectGitCommit).toHaveBeenCalledWith('proj-git-ui', 'aaa111222333');
      expect(gitClient.reloadLocalProjectAfterGitChange).toHaveBeenCalledWith('proj-git-ui');
      expect(onClose).toHaveBeenCalled();
    });
  });
});
