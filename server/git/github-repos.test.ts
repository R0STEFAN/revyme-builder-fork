import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFolderProject, writeFolderProject } from '../folder-storage';
import { runGit } from './git-tools';
import {
  cloneGitHubRepoAsProject,
  connectExistingGitHubRepo,
  createAndPublishGitHubRepo,
  listGitHubOwners,
  listGitHubRepositories,
  parseGitHubRepoSlug,
} from './github-repos';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initBareRepo(dir: string, defaultBranch = 'main'): Promise<void> {
  fs.mkdirSync(dir, { recursive: true });
  await runGit(dir, ['init', '--bare', '-b', defaultBranch]);
}

async function seedBareRepoWithCommit(
  bareDir: string,
  files: Record<string, string>,
  branch = 'main',
): Promise<void> {
  const workDir = makeTempDir('revyme-seed-work-');
  await runGit(workDir, ['init', '-b', branch]);
  await runGit(workDir, ['config', 'user.name', 'Test User']);
  await runGit(workDir, ['config', 'user.email', 'test@example.com']);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(workDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }
  await runGit(workDir, ['add', '-A']);
  await runGit(workDir, ['commit', '-m', 'Initial seed commit']);
  await runGit(workDir, ['remote', 'add', 'origin', pathToFileURL(bareDir).href]);
  await runGit(workDir, ['push', '-u', 'origin', branch]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('parseGitHubRepoSlug', () => {
  it('parses shorthand and all supported GitHub URL formats', () => {
    const expected = {
      owner: 'octocat',
      name: 'hello-world',
      fullName: 'octocat/hello-world',
      httpsUrl: 'https://github.com/octocat/hello-world.git',
    };

    expect(parseGitHubRepoSlug('octocat/hello-world')).toEqual(expected);
    expect(parseGitHubRepoSlug('https://github.com/octocat/hello-world')).toEqual(expected);
    expect(parseGitHubRepoSlug('https://github.com/octocat/hello-world.git')).toEqual(expected);
    expect(parseGitHubRepoSlug('http://github.com/octocat/hello-world')).toEqual(expected);
    expect(parseGitHubRepoSlug('git@github.com:octocat/hello-world.git')).toEqual(expected);
    expect(parseGitHubRepoSlug('git@github.com:octocat/hello-world')).toEqual(expected);
    expect(parseGitHubRepoSlug('ssh://git@github.com/octocat/hello-world.git')).toEqual(expected);
    expect(parseGitHubRepoSlug('  https://github.com/vercel/next.js.git  ')).toEqual({
      owner: 'vercel',
      name: 'next.js',
      fullName: 'vercel/next.js',
      httpsUrl: 'https://github.com/vercel/next.js.git',
    });
  });

  it('rejects malformed slugs, traversal, extra path segments, query/hash, non-github hosts, and embedded credentials', () => {
    const invalidInputs = [
      '',
      '   ',
      'octocat',
      'octocat/',
      '/octocat/repo',
      'octocat/repo/',
      'octocat/repo/extra',
      'https://github.com/octocat/repo/tree/main',
      '../octocat/repo',
      'octocat/../repo',
      'octocat/..',
      'octocat/.',
      'https://github.com/octocat/../repo',
      'https://github.com/octocat/repo?tab=readme',
      'https://github.com/octocat/repo#section',
      'octocat/repo?a=1',
      'octocat/repo#hash',
      'https://user:pass@github.com/octocat/repo',
      'https://ghp_secret@github.com/octocat/repo.git',
      'ssh://user:pass@github.com/octocat/repo.git',
      'ssh://other@github.com/octocat/repo.git',
      'https://gitlab.com/octocat/repo',
      'file:///tmp/octocat/repo',
      '-octocat/repo',
      'octocat/-repo',
      'octocat\\repo',
      'octocat/repo name',
    ];

    for (const input of invalidInputs) {
      expect(() => parseGitHubRepoSlug(input), `Expected "${input}" to throw`).toThrow();
    }
  });
});

describe('listGitHubRepositories & listGitHubOwners', () => {
  it('lists and normalizes repositories via gh repo list and filters by query', async () => {
    const calls: Array<{ args: readonly string[]; opts: any }> = [];
    const ghRunner = vi.fn(async (args: readonly string[], opts?: any) => {
      calls.push({ args, opts });
      if (args[0] === 'auth' && args[1] === 'token') {
        return { stdout: 'gho_test_token\n', stderr: '', exitCode: 0 };
      }
      return {
        stdout: JSON.stringify([
          {
            name: 'marketing-site',
            nameWithOwner: 'acme-org/marketing-site',
            url: 'https://github.com/acme-org/marketing-site',
            isPrivate: true,
            defaultBranchRef: { name: 'main' },
            updatedAt: '2026-12-01T10:00:00Z',
            owner: { login: 'acme-org' },
          },
          {
            name: 'empty-draft',
            nameWithOwner: 'acme-org/empty-draft',
            url: 'https://github.com/acme-org/empty-draft',
            isPrivate: false,
            defaultBranchRef: null,
            updatedAt: '2026-12-02T10:00:00Z',
            owner: { login: 'acme-org' },
          },
        ]),
        stderr: '',
        exitCode: 0,
      };
    });

    const repos = await listGitHubRepositories({
      account: 'alice',
      owner: 'acme-org',
      limit: 50,
      query: 'marketing',
      ghRunner: ghRunner as any,
    });

    const repoCall = calls.find((c) => c.args[0] === 'repo' && c.args[1] === 'list');
    expect(repoCall).toBeDefined();
    expect(repoCall!.args).toEqual([
      'repo',
      'list',
      'acme-org',
      '--limit',
      '50',
      '--json',
      'name,nameWithOwner,url,isPrivate,defaultBranchRef,updatedAt,owner',
    ]);
    expect(repoCall!.opts?.replaceEnv).toBe(true);
    expect(repoCall!.opts?.env?.GH_TOKEN).toBe('gho_test_token');

    expect(repos).toEqual([
      {
        name: 'marketing-site',
        nameWithOwner: 'acme-org/marketing-site',
        owner: 'acme-org',
        url: 'https://github.com/acme-org/marketing-site',
        isPrivate: true,
        defaultBranch: 'main',
        updatedAt: '2026-12-01T10:00:00Z',
      },
    ]);
  });

  it('lists authenticated user and organizations via gh api', async () => {
    const ghRunner = vi.fn(async (args: readonly string[], opts?: any) => {
      if (args[0] === 'auth' && args[1] === 'token') {
        return { stdout: 'gho_owner_tok\n', stderr: '', exitCode: 0 };
      }
      expect(opts?.replaceEnv).toBe(true);
      expect(opts?.env?.GH_TOKEN).toBe('gho_owner_tok');
      if (args[0] === 'api' && args[1] === 'user') {
        return { stdout: 'alice\n', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'api' && args[1] === 'user/orgs') {
        return { stdout: 'acme-org\ndesign-guild\n', stderr: '', exitCode: 0 };
      }
      throw new Error(`Unexpected gh args: ${args.join(' ')}`);
    });

    const owners = await listGitHubOwners({
      account: 'alice',
      ghRunner: ghRunner as any,
    });

    expect(owners).toEqual([
      { login: 'alice', type: 'user' },
      { login: 'acme-org', type: 'org' },
      { login: 'design-guild', type: 'org' },
    ]);
  });

  it('handles empty organizations list and JSON owner responses', async () => {
    const ghRunner = vi.fn(async (args: readonly string[]) => {
      if (args[0] === 'api' && args[1] === 'user') {
        return { stdout: '{"login":"solo-dev"}\n', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'api' && args[1] === 'user/orgs') {
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      throw new Error(`Unexpected gh args: ${args.join(' ')}`);
    });

    const owners = await listGitHubOwners({
      ghRunner: ghRunner as any,
      token: null,
    });

    expect(owners).toEqual([{ login: 'solo-dev', type: 'user' }]);
  });
});

describe('createAndPublishGitHubRepo', () => {
  it('initializes git, creates initial commit, pushes to bare remote, and updates project metadata', async () => {
    const dataRoot = makeTempDir('revyme-data-publish-');
    const bareDir = makeTempDir('revyme-bare-publish-');
    await initBareRepo(bareDir, 'main');

    writeFolderProject(
      {
        id: 'proj-publish-1',
        name: 'Studio Site',
        fileCount: 1,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        folderId: 'folder-abc',
        data: {
          format: 'revyme-v1',
          files: {
            'app/page.tsx': 'export default function Page() { return <main>Hello</main>; }\n',
          },
          settings: { theme: 'dark', customFlag: true },
        },
      },
      dataRoot,
    );

    const bareUrl = pathToFileURL(bareDir).href;
    const result = await createAndPublishGitHubRepo({
      projectId: 'proj-publish-1',
      name: 'studio-site',
      owner: 'acme-org',
      visibility: 'private',
      description: 'Studio website',
      account: 'alice',
      dataRoot,
      remoteUrlOverride: bareUrl,
      token: 'gho_never_stored_in_config',
    });

    expect(result).toEqual({
      projectId: 'proj-publish-1',
      owner: 'acme-org',
      name: 'studio-site',
      repoUrl: 'https://github.com/acme-org/studio-site.git',
      branch: 'main',
      pushed: true,
    });

    // Verify bare repo actually received the pushed commit
    const bareLog = await runGit(bareDir, ['log', '--oneline', 'main']);
    expect(bareLog.stdout).toContain('Initial commit');

    const projectDir = path.join(dataRoot, 'projects', 'proj-publish-1');
    const remoteRes = await runGit(projectDir, ['remote', 'get-url', 'origin']);
    expect(remoteRes.stdout.trim()).toBe(bareUrl);

    const gitConfigRaw = fs.readFileSync(path.join(projectDir, '.git', 'config'), 'utf8');
    expect(gitConfigRaw).not.toContain('gho_never_stored_in_config');

    const projectMeta = JSON.parse(
      fs.readFileSync(path.join(projectDir, '.revyme', 'project.json'), 'utf8'),
    );
    expect(projectMeta.name).toBe('Studio Site');
    expect(projectMeta.folderId).toBe('folder-abc');
    expect(projectMeta.settings).toEqual({ theme: 'dark', customFlag: true });
    expect(projectMeta.repoUrl).toBe('https://github.com/acme-org/studio-site.git');
    expect(projectMeta.defaultBranch).toBe('main');
    expect(projectMeta.githubAccount).toBe('alice');

    const workspaceMeta = JSON.parse(
      fs.readFileSync(
        path.join(dataRoot, 'projects', '.revyme-workspace', 'projects', 'proj-publish-1.json'),
        'utf8',
      ),
    );
    expect(workspaceMeta).toEqual({
      id: 'proj-publish-1',
      name: 'Studio Site',
      folderId: 'folder-abc',
      repoUrl: 'https://github.com/acme-org/studio-site.git',
      defaultBranch: 'main',
      githubAccount: 'alice',
    });
  });

  it('invokes gh repo create with clean origin URL and isolated child env when remoteUrlOverride is omitted', async () => {
    const dataRoot = makeTempDir('revyme-data-gh-create-');
    writeFolderProject(
      {
        id: 'proj-gh-1',
        name: 'GH Site',
        fileCount: 1,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        data: {
          format: 'revyme-v1',
          files: { 'app/page.tsx': 'export default function Page() { return null; }\n' },
          settings: {},
        },
      },
      dataRoot,
    );

    const ghCalls: Array<{ args: readonly string[]; opts: any }> = [];
    const ghRunner = vi.fn(async (args: readonly string[], opts?: any) => {
      ghCalls.push({ args, opts });
      if (args[0] === 'auth' && args[1] === 'token') {
        return { stdout: 'gho_push_secret\n', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'repo' && args[1] === 'create') {
        return { stdout: 'https://github.com/alice/gh-site\n', stderr: '', exitCode: 0 };
      }
      throw new Error(`Unexpected gh call: ${args.join(' ')}`);
    });

    const gitCalls: Array<{ cwd: string; args: readonly string[]; opts: any }> = [];
    const gitRunner = vi.fn(async (cwd: string, args: readonly string[], opts?: any) => {
      gitCalls.push({ cwd, args, opts });
      if (args[0] === 'push') {
        expect(opts?.replaceEnv).toBe(true);
        expect(opts?.env?.GH_TOKEN).toBe('gho_push_secret');
        expect(opts?.env?.GIT_CONFIG_COUNT).toBe('3');
        expect(opts?.env?.GIT_CONFIG_KEY_2).toBe('http.https://github.com/.extraheader');
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      return runGit(cwd, args, opts);
    });

    const result = await createAndPublishGitHubRepo({
      projectId: 'proj-gh-1',
      name: 'gh-site',
      visibility: 'public',
      description: 'Public landing',
      account: 'alice',
      dataRoot,
      ghRunner: ghRunner as any,
      gitRunner: gitRunner as any,
    });

    const createCall = ghCalls.find((c) => c.args[0] === 'repo' && c.args[1] === 'create');
    expect(createCall?.args).toEqual([
      'repo',
      'create',
      'gh-site',
      '--public',
      '--description',
      'Public landing',
    ]);
    expect(createCall?.opts?.replaceEnv).toBe(true);
    expect(createCall?.opts?.env?.GH_TOKEN).toBe('gho_push_secret');

    expect(result.owner).toBe('alice');
    expect(result.repoUrl).toBe('https://github.com/alice/gh-site.git');

    const projectDir = path.join(dataRoot, 'projects', 'proj-gh-1');
    const originUrl = (await runGit(projectDir, ['remote', 'get-url', 'origin'])).stdout.trim();
    expect(originUrl).toBe('https://github.com/alice/gh-site.git');
  });

  it('commits and publishes cleanly when global git user.name/user.email are unset', async () => {
    const dataRoot = makeTempDir('revyme-data-no-identity-');
    const bareDir = makeTempDir('revyme-bare-no-identity-');
    const emptyHome = makeTempDir('revyme-empty-home-');
    const emptyGitConfig = path.join(emptyHome, 'empty.gitconfig');
    fs.writeFileSync(emptyGitConfig, '', 'utf8');
    await initBareRepo(bareDir, 'main');

    writeFolderProject(
      {
        id: 'proj-no-identity',
        name: 'No Identity Site',
        fileCount: 1,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        data: {
          format: 'revyme-v1',
          files: { 'app/page.tsx': 'export default function Page() { return <main />; }\n' },
          settings: {},
        },
      },
      dataRoot,
    );

    const savedEnv = {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM,
      GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    };

    process.env.HOME = emptyHome;
    process.env.USERPROFILE = emptyHome;
    process.env.GIT_CONFIG_GLOBAL = emptyGitConfig;
    process.env.GIT_CONFIG_SYSTEM = emptyGitConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';

    try {
      const result = await createAndPublishGitHubRepo({
        projectId: 'proj-no-identity',
        name: 'no-identity-site',
        owner: 'acme-org',
        visibility: 'private',
        dataRoot,
        remoteUrlOverride: pathToFileURL(bareDir).href,
        token: null,
      });

      expect(result.pushed).toBe(true);
      expect(result.branch).toBe('main');
      const bareLog = await runGit(bareDir, ['log', '--oneline', 'main']);
      expect(bareLog.stdout).toContain('Initial commit');
    } finally {
      for (const [key, val] of Object.entries(savedEnv)) {
        if (val === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = val;
        }
      }
    }
  });

  it('publishes pre-existing master branch without forcing main', async () => {
    const dataRoot = makeTempDir('revyme-data-master-publish-');
    const bareDir = makeTempDir('revyme-bare-master-publish-');
    await initBareRepo(bareDir, 'master');

    writeFolderProject(
      {
        id: 'proj-master-publish',
        name: 'Master Branch Site',
        fileCount: 1,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        data: {
          format: 'revyme-v1',
          files: { 'app/page.tsx': 'export default function Page() { return <main>Master</main>; }\n' },
          settings: {},
        },
      },
      dataRoot,
    );

    const projectDir = path.join(dataRoot, 'projects', 'proj-master-publish');
    await runGit(projectDir, ['init', '-b', 'master']);
    await runGit(projectDir, ['config', 'user.name', 'Test User']);
    await runGit(projectDir, ['config', 'user.email', 'test@example.com']);
    await runGit(projectDir, ['add', '-A']);
    await runGit(projectDir, ['commit', '-m', 'Existing master commit']);

    const result = await createAndPublishGitHubRepo({
      projectId: 'proj-master-publish',
      name: 'master-site',
      owner: 'acme-org',
      visibility: 'private',
      dataRoot,
      remoteUrlOverride: pathToFileURL(bareDir).href,
      token: null,
    });

    expect(result.branch).toBe('master');
    expect(result.pushed).toBe(true);
    const bareLog = await runGit(bareDir, ['log', '--oneline', 'master']);
    expect(bareLog.stdout).toContain('Existing master commit');

    const projectMeta = JSON.parse(
      fs.readFileSync(path.join(projectDir, '.revyme', 'project.json'), 'utf8'),
    );
    expect(projectMeta.defaultBranch).toBe('master');
  });
});

describe('connectExistingGitHubRepo', () => {
  it('sets origin remote, fetches from bare remote, and updates project metadata', async () => {
    const dataRoot = makeTempDir('revyme-data-connect-');
    const bareDir = makeTempDir('revyme-bare-connect-');
    await initBareRepo(bareDir, 'main');
    await seedBareRepoWithCommit(bareDir, { 'README.md': '# Existing Remote\n' }, 'main');

    writeFolderProject(
      {
        id: 'proj-connect-1',
        name: 'Connected Site',
        fileCount: 1,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        data: {
          format: 'revyme-v1',
          files: { 'app/page.tsx': 'export default function Page() { return <div />; }\n' },
          settings: { brand: 'acme' },
        },
      },
      dataRoot,
    );

    const bareUrl = pathToFileURL(bareDir).href;
    const res = await connectExistingGitHubRepo({
      projectId: 'proj-connect-1',
      repo: 'https://github.com/acme-org/existing-site',
      account: 'bob',
      dataRoot,
      remoteUrlOverride: bareUrl,
      token: null,
    });

    expect(res.repoUrl).toBe('https://github.com/acme-org/existing-site.git');
    expect(res.fetched).toBe(true);

    const projectDir = path.join(dataRoot, 'projects', 'proj-connect-1');
    const remoteBranch = await runGit(projectDir, ['branch', '-r']);
    expect(remoteBranch.stdout).toContain('origin/main');

    const projectMeta = JSON.parse(
      fs.readFileSync(path.join(projectDir, '.revyme', 'project.json'), 'utf8'),
    );
    expect(projectMeta.repoUrl).toBe('https://github.com/acme-org/existing-site.git');
    expect(projectMeta.githubAccount).toBe('bob');
    expect(projectMeta.settings).toEqual({ brand: 'acme' });

    const workspaceMeta = JSON.parse(
      fs.readFileSync(
        path.join(dataRoot, 'projects', '.revyme-workspace', 'projects', 'proj-connect-1.json'),
        'utf8',
      ),
    );
    expect(workspaceMeta.repoUrl).toBe('https://github.com/acme-org/existing-site.git');
    expect(workspaceMeta.githubAccount).toBe('bob');
  });

  it('rejects invalid repo slugs when remoteUrlOverride is not given', async () => {
    const dataRoot = makeTempDir('revyme-data-connect-bad-');
    writeFolderProject(
      {
        id: 'proj-connect-bad',
        name: 'Bad Connect',
        fileCount: 1,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        data: { format: 'revyme-v1', files: {}, settings: {} },
      },
      dataRoot,
    );

    await expect(
      connectExistingGitHubRepo({
        projectId: 'proj-connect-bad',
        repo: 'https://user:pass@github.com/acme/repo',
        dataRoot,
        token: null,
      }),
    ).rejects.toThrow();
  });

  it('updates an existing origin remote and skips fetch when fetchAfterConnect is false', async () => {
    const dataRoot = makeTempDir('revyme-data-connect-nofetch-');
    writeFolderProject(
      {
        id: 'proj-connect-nofetch',
        name: 'No Fetch Site',
        fileCount: 1,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        data: { format: 'revyme-v1', files: {}, settings: {} },
      },
      dataRoot,
    );

    const projectDir = path.join(dataRoot, 'projects', 'proj-connect-nofetch');
    await runGit(projectDir, ['init', '-b', 'main']);
    await runGit(projectDir, ['remote', 'add', 'origin', 'https://github.com/old/repo.git']);

    const res = await connectExistingGitHubRepo({
      projectId: 'proj-connect-nofetch',
      repo: 'new-owner/new-repo',
      dataRoot,
      fetchAfterConnect: false,
      token: null,
    });

    expect(res.fetched).toBe(false);
    expect(res.repoUrl).toBe('https://github.com/new-owner/new-repo.git');
    const originUrl = (await runGit(projectDir, ['remote', 'get-url', 'origin'])).stdout.trim();
    expect(originUrl).toBe('https://github.com/new-owner/new-repo.git');
  });
});

describe('cloneGitHubRepoAsProject', () => {
  it('clones an external repo without .revyme/project.json, scaffolds metadata, and reads back cleanly', async () => {
    const dataRoot = makeTempDir('revyme-data-clone-');
    const bareDir = makeTempDir('revyme-bare-clone-');
    await initBareRepo(bareDir, 'main');
    await seedBareRepoWithCommit(
      bareDir,
      {
        'app/page.tsx': 'export default function Home() { return <h1>Cloned</h1>; }\n',
        'package.json': '{"name":"imported-site"}\n',
      },
      'main',
    );

    const cloned = await cloneGitHubRepoAsProject({
      repo: 'acme-org/imported-site',
      projectName: 'Imported Site',
      folderId: 'folder-99',
      account: 'alice',
      dataRoot,
      allowedProtocols: 'https:ssh:file',
      remoteUrlOverride: pathToFileURL(bareDir).href,
      token: null,
    });

    expect(cloned.projectId).toMatch(/^proj-/);
    expect(cloned.branch).toBe('main');
    expect(cloned.repoUrl).toBe('https://github.com/acme-org/imported-site.git');

    const loaded = readFolderProject(cloned.projectId, dataRoot);
    expect(loaded).not.toBeNull();
    expect(loaded!.name).toBe('Imported Site');
    expect(loaded!.folderId).toBe('folder-99');
    expect(loaded!.data.files['app/page.tsx']).toContain('Cloned');
    expect(loaded!.data.files['package.json']).toContain('imported-site');

    const projectDir = path.join(dataRoot, 'projects', cloned.projectId);
    expect(fs.existsSync(path.join(projectDir, '.gitignore'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, '.gitattributes'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, '.revyme', 'local', 'state.json'))).toBe(true);

    const workspaceMeta = JSON.parse(
      fs.readFileSync(
        path.join(dataRoot, 'projects', '.revyme-workspace', 'projects', `${cloned.projectId}.json`),
        'utf8',
      ),
    );
    expect(workspaceMeta).toEqual({
      id: cloned.projectId,
      name: 'Imported Site',
      folderId: 'folder-99',
      repoUrl: 'https://github.com/acme-org/imported-site.git',
      defaultBranch: 'main',
      githubAccount: 'alice',
    });
  });

  it('preserves existing tracked .revyme/project.json in cloned repo without dirtying git status', async () => {
    const dataRoot = makeTempDir('revyme-data-clone-existing-');
    const bareDir = makeTempDir('revyme-bare-clone-existing-');
    await initBareRepo(bareDir, 'main');
    await seedBareRepoWithCommit(
      bareDir,
      {
        '.gitignore': '.revyme/local/\n.revyme/tmp/\n',
        '.gitattributes': '* text=auto eol=lf\n',
        '.revyme/project.json': JSON.stringify(
          {
            id: 'proj-original',
            name: 'Tracked Revyme Site',
            folderId: null,
            format: 'revyme-v1',
            settings: { customAccent: '#ff0055' },
            createdAt: 1700000000000,
            mainBranchId: 'main',
          },
          null,
          2,
        ),
        'app/page.tsx': 'export default function Page() { return <main />; }\n',
      },
      'main',
    );

    const cloned = await cloneGitHubRepoAsProject({
      repo: 'acme-org/tracked-site',
      projectId: 'proj-cloned-copy',
      account: 'alice',
      dataRoot,
      allowedProtocols: 'https:ssh:file',
      remoteUrlOverride: pathToFileURL(bareDir).href,
      token: null,
    });

    expect(cloned.project.data.settings).toEqual({ customAccent: '#ff0055' });
    expect(cloned.project.name).toBe('Tracked Revyme Site');

    const status = await runGit(cloned.projectDir, ['status', '--porcelain']);
    expect(status.stdout.trim()).toBe('');
  });

  it('blocks file:// protocol by default via GIT_ALLOW_PROTOCOL=https:ssh and rolls back partial destDir', async () => {
    const dataRoot = makeTempDir('revyme-data-clone-blocked-');
    const bareDir = makeTempDir('revyme-bare-clone-blocked-');
    await initBareRepo(bareDir, 'main');
    await seedBareRepoWithCommit(bareDir, { 'README.md': 'blocked\n' }, 'main');

    await expect(
      cloneGitHubRepoAsProject({
        repo: 'acme-org/blocked-file',
        projectId: 'proj-blocked-file',
        dataRoot,
        remoteUrlOverride: pathToFileURL(bareDir).href,
        token: null,
      }),
    ).rejects.toThrow();

    const destDir = path.join(dataRoot, 'projects', 'proj-blocked-file');
    expect(fs.existsSync(destDir)).toBe(false);
  });

  it('passes hardened clone flags (--no-recurse-submodules, core.fsmonitor=false, --, GIT_ALLOW_PROTOCOL=https:ssh)', async () => {
    const dataRoot = makeTempDir('revyme-data-clone-flags-');
    const gitCalls: Array<{ cwd: string; args: readonly string[]; opts: any }> = [];
    const gitRunner = vi.fn(async (cwd: string, args: readonly string[], opts?: any) => {
      gitCalls.push({ cwd, args, opts });
      if (args[0] === 'clone') {
        const destDir = args[args.length - 1];
        fs.mkdirSync(path.join(destDir, '.git'), { recursive: true });
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      return { stdout: 'main\n', stderr: '', exitCode: 0 };
    });

    await cloneGitHubRepoAsProject({
      repo: 'octocat/hardened-site',
      projectId: 'proj-hardened',
      dataRoot,
      token: 'gho_clone_tok',
      gitRunner: gitRunner as any,
    });

    const cloneCall = gitCalls.find((c) => c.args[0] === 'clone');
    expect(cloneCall).toBeDefined();
    expect(cloneCall!.args).toEqual([
      'clone',
      '--no-recurse-submodules',
      '-c',
      'core.fsmonitor=false',
      '--',
      'https://github.com/octocat/hardened-site.git',
      path.join(dataRoot, 'projects', 'proj-hardened'),
    ]);
    expect(cloneCall!.opts?.replaceEnv).toBe(true);
    expect(cloneCall!.opts?.env?.GIT_ALLOW_PROTOCOL).toBe('https:ssh');
    expect(cloneCall!.opts?.env?.GH_TOKEN).toBe('gho_clone_tok');
    expect(cloneCall!.opts?.env?.GIT_CONFIG_KEY_2).toBe('http.https://github.com/.extraheader');
  });

  it('rejects invalid slugs and colliding projectId without removing existing directory', async () => {
    const dataRoot = makeTempDir('revyme-data-clone-collision-');
    const existingDir = path.join(dataRoot, 'projects', 'proj-existing');
    fs.mkdirSync(existingDir, { recursive: true });
    fs.writeFileSync(path.join(existingDir, 'keep.txt'), 'important', 'utf8');

    await expect(
      cloneGitHubRepoAsProject({
        repo: '../bad/slug',
        dataRoot,
        token: null,
      }),
    ).rejects.toThrow();

    await expect(
      cloneGitHubRepoAsProject({
        repo: 'octocat/valid-repo',
        projectId: 'proj-existing',
        dataRoot,
        token: null,
      }),
    ).rejects.toThrow(/already exists/i);

    expect(fs.readFileSync(path.join(existingDir, 'keep.txt'), 'utf8')).toBe('important');
  });

  it('prevents concurrent cloneGitHubRepoAsProject calls with same projectId from deleting the successful clone', async () => {
    const dataRoot = makeTempDir('revyme-data-clone-race-');
    const bareDir = makeTempDir('revyme-bare-clone-race-');
    await initBareRepo(bareDir, 'main');
    await seedBareRepoWithCommit(bareDir, { 'app/page.tsx': 'export default function Race() { return null; }\n' }, 'main');

    const bareUrl = pathToFileURL(bareDir).href;
    const results = await Promise.allSettled([
      cloneGitHubRepoAsProject({
        repo: 'acme-org/race-site',
        projectId: 'proj-race',
        dataRoot,
        allowedProtocols: 'https:ssh:file',
        remoteUrlOverride: bareUrl,
        token: null,
      }),
      cloneGitHubRepoAsProject({
        repo: 'acme-org/race-site',
        projectId: 'proj-race',
        dataRoot,
        allowedProtocols: 'https:ssh:file',
        remoteUrlOverride: bareUrl,
        token: null,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason.message).toMatch(/already exists/i);

    const loaded = readFolderProject('proj-race', dataRoot);
    expect(loaded).not.toBeNull();
    expect(loaded!.data.files['app/page.tsx']).toContain('Race');
  });

  it('cleans up destDir and writes no dangling workspace entry when post-clone readFolderProject fails', async () => {
    const dataRoot = makeTempDir('revyme-data-clone-corrupt-');
    const bareDir = makeTempDir('revyme-bare-clone-corrupt-');
    await initBareRepo(bareDir, 'main');
    await seedBareRepoWithCommit(
      bareDir,
      {
        '.revyme/project.json': '{not-valid-json',
        'README.md': 'corrupt project json\n',
      },
      'main',
    );

    await expect(
      cloneGitHubRepoAsProject({
        repo: 'acme-org/corrupt-site',
        projectId: 'proj-corrupt',
        dataRoot,
        allowedProtocols: 'https:ssh:file',
        remoteUrlOverride: pathToFileURL(bareDir).href,
        token: null,
      }),
    ).rejects.toThrow(/could not be loaded/i);

    expect(fs.existsSync(path.join(dataRoot, 'projects', 'proj-corrupt'))).toBe(false);
    expect(
      fs.existsSync(path.join(dataRoot, 'projects', '.revyme-workspace', 'projects', 'proj-corrupt.json')),
    ).toBe(false);
  });

  it('clones a repository whose default branch is master and preserves branch metadata', async () => {
    const dataRoot = makeTempDir('revyme-data-clone-master-');
    const bareDir = makeTempDir('revyme-bare-clone-master-');
    await initBareRepo(bareDir, 'master');
    await seedBareRepoWithCommit(
      bareDir,
      { 'app/page.tsx': 'export default function MasterPage() { return null; }\n' },
      'master',
    );

    const cloned = await cloneGitHubRepoAsProject({
      repo: 'acme-org/master-clone',
      projectId: 'proj-master-clone',
      dataRoot,
      allowedProtocols: 'https:ssh:file',
      remoteUrlOverride: pathToFileURL(bareDir).href,
      token: null,
    });

    expect(cloned.branch).toBe('master');
    expect(cloned.project.data.activeBranchId).toBe('master');

    const workspaceMeta = JSON.parse(
      fs.readFileSync(
        path.join(dataRoot, 'projects', '.revyme-workspace', 'projects', 'proj-master-clone.json'),
        'utf8',
      ),
    );
    expect(workspaceMeta.defaultBranch).toBe('master');
  });
});
