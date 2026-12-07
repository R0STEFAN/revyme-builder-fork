import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  listWorkspaceFolders,
  readFolderProject,
  saveWorkspaceFolder,
  writeFolderProject,
} from '../folder-storage';
import { commitProjectChanges, initProjectGit, pushProjectBranch } from './git-operations';
import { runGit } from './git-tools';
import { connectExistingGitHubRepo } from './github-repos';
import {
  connectWorkspaceRegistry,
  getWorkspaceSyncStatus,
  syncAllProjects,
  syncWorkspaceRegistry,
} from './workspace-registry';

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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('workspace-registry', () => {
  it('returns uninitialized status with counts before workspace git is set up', async () => {
    const dataRoot = makeTempDir('revyme-ws-status-');
    saveWorkspaceFolder('Marketing', dataRoot);
    writeFolderProject(
      {
        id: 'proj-status-1',
        name: 'Status Site',
        fileCount: 1,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        data: { format: 'revyme-v1', files: { 'app/page.tsx': 'export default () => null;' } },
      },
      dataRoot,
    );

    const status = await getWorkspaceSyncStatus(dataRoot);
    expect(status).toEqual({
      initialized: false,
      connected: false,
      repoUrl: null,
      githubAccount: null,
      branch: 'main',
      ahead: 0,
      behind: 0,
      projectsCount: 1,
      foldersCount: 1,
      dirty: false,
    });
  });

  it('connects a new workspace registry via gh repo create without storing tokens in git config', async () => {
    const dataRoot = makeTempDir('revyme-ws-gh-create-');
    saveWorkspaceFolder('Clients', dataRoot);

    const ghCalls: Array<{ args: readonly string[]; opts: any }> = [];
    const ghRunner = vi.fn(async (args: readonly string[], opts?: any) => {
      ghCalls.push({ args, opts });
      if (args[0] === 'auth' && args[1] === 'token') {
        return { stdout: 'gho_ws_secret_token\n', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'repo' && args[1] === 'create') {
        return { stdout: 'https://github.com/acme-org/revyme-workspace\n', stderr: '', exitCode: 0 };
      }
      throw new Error(`Unexpected gh args: ${args.join(' ')}`);
    });

    const gitCalls: Array<{ cwd: string; args: readonly string[]; opts: any }> = [];
    const gitRunner = vi.fn(async (cwd: string, args: readonly string[], opts?: any) => {
      gitCalls.push({ cwd, args, opts });
      const sub = args[0];
      if (sub === 'fetch' || sub === 'push') {
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      return runGit(cwd, args, opts);
    });

    const res = await connectWorkspaceRegistry({
      createName: 'revyme-workspace',
      owner: 'acme-org',
      account: 'alice',
      dataRoot,
      ghRunner: ghRunner as any,
      gitRunner: gitRunner as any,
    });

    expect(res.initialized).toBe(true);
    expect(res.connected).toBe(true);
    expect(res.repoUrl).toBe('https://github.com/acme-org/revyme-workspace.git');
    expect(res.githubAccount).toBe('alice');
    expect(res.foldersCount).toBe(1);

    const createCall = ghCalls.find((c) => c.args[0] === 'repo' && c.args[1] === 'create');
    expect(createCall).toBeDefined();
    expect(createCall!.args).toEqual(['repo', 'create', 'acme-org/revyme-workspace', '--private']);
    expect(createCall!.opts?.replaceEnv).toBe(true);
    expect(createCall!.opts?.env?.GH_TOKEN).toBe('gho_ws_secret_token');

    const pushCall = gitCalls.find((c) => c.args[0] === 'push');
    expect(pushCall).toBeDefined();
    expect(pushCall!.opts?.replaceEnv).toBe(true);
    expect(pushCall!.opts?.env?.GH_TOKEN).toBe('gho_ws_secret_token');

    const wsDir = path.join(dataRoot, 'projects', '.revyme-workspace');
    const gitConfigRaw = fs.readFileSync(path.join(wsDir, '.git', 'config'), 'utf8');
    expect(gitConfigRaw).not.toContain('gho_ws_secret_token');
    const localMetaRaw = fs.readFileSync(path.join(wsDir, '.revyme-registry.local.json'), 'utf8');
    expect(localMetaRaw).not.toContain('gho_ws_secret_token');
  });

  it('rejects unsafe file:// repoUrl in syncAllProjects unless explicitly allowed', async () => {
    const dataRoot = makeTempDir('revyme-ws-proto-');
    const wsBare = makeTempDir('revyme-ws-proto-bare-');
    const projBare = makeTempDir('revyme-proj-proto-bare-');
    await initBareRepo(wsBare, 'main');
    await initBareRepo(projBare, 'main');

    const wsDir = path.join(dataRoot, 'projects', '.revyme-workspace');
    fs.mkdirSync(path.join(wsDir, 'projects'), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, 'projects', 'unsafe-proj.json'),
      JSON.stringify({
        id: 'unsafe-proj',
        name: 'Unsafe',
        folderId: null,
        repoUrl: pathToFileURL(projBare).href,
        defaultBranch: 'main',
      }),
      'utf8',
    );

    await connectWorkspaceRegistry({
      remoteUrlOverride: pathToFileURL(wsBare).href,
      dataRoot,
    });

    const syncRes = await syncAllProjects({ dataRoot });
    expect(syncRes.registry.synced).toBe(true);
    expect(syncRes.results).toEqual([
      expect.objectContaining({
        projectId: 'unsafe-proj',
        action: 'error',
        error: expect.stringMatching(/protocol|file/i),
      }),
    ]);
    expect(fs.existsSync(path.join(dataRoot, 'projects', 'unsafe-proj'))).toBe(false);
  });

  it('runs a full 2-PC bare-repo sync: folders, project cloning, pulling updates, and conflict reporting', async () => {
    const pcARoot = makeTempDir('revyme-pc-a-');
    const pcBRoot = makeTempDir('revyme-pc-b-');
    const wsBareDir = makeTempDir('revyme-ws-bare-');
    const projBareDir = makeTempDir('revyme-proj-bare-');
    await initBareRepo(wsBareDir, 'main');
    await initBareRepo(projBareDir, 'main');

    const wsBareUrl = pathToFileURL(wsBareDir).href;
    const projBareUrl = pathToFileURL(projBareDir).href;

    // 1. PC-A creates a folder and a folder project
    const folderA = saveWorkspaceFolder('Client Sites', pcARoot);
    writeFolderProject(
      {
        id: 'site-alpha',
        name: 'Site Alpha',
        fileCount: 1,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        folderId: folderA.id,
        data: {
          format: 'revyme-v1',
          files: {
            'app/page.tsx': 'export default function Page() { return <main>v1</main>; }\n',
          },
        },
      },
      pcARoot,
    );

    // PC-A initializes project git, connects project to projBareUrl (recorded as repoUrl), commits & pushes
    await initProjectGit('site-alpha', pcARoot);
    await connectExistingGitHubRepo({
      projectId: 'site-alpha',
      repo: projBareUrl,
      remoteUrlOverride: projBareUrl,
      fetchAfterConnect: false,
      dataRoot: pcARoot,
      token: null,
    });
    await pushProjectBranch('site-alpha', undefined, pcARoot);

    // PC-A connects workspace registry and syncs
    const connectA = await connectWorkspaceRegistry({
      remoteUrlOverride: wsBareUrl,
      dataRoot: pcARoot,
      token: null,
    });
    expect(connectA.connected).toBe(true);
    expect(connectA.foldersCount).toBe(1);
    expect(connectA.projectsCount).toBe(1);

    const syncA = await syncWorkspaceRegistry({ dataRoot: pcARoot, token: null });
    expect(syncA.synced).toBe(true);

    // 2. PC-B connects to the same workspace bare repo and runs syncAllProjects
    const connectB = await connectWorkspaceRegistry({
      remoteUrlOverride: wsBareUrl,
      dataRoot: pcBRoot,
      token: null,
    });
    expect(connectB.connected).toBe(true);

    const syncAllB1 = await syncAllProjects({
      dataRoot: pcBRoot,
      allowedProtocols: 'file:https:ssh',
      token: null,
    });
    expect(syncAllB1.registry.synced).toBe(true);
    expect(syncAllB1.results).toEqual([
      {
        projectId: 'site-alpha',
        name: 'Site Alpha',
        action: 'cloned',
      },
    ]);

    // Verify PC-B received both the folder and the cloned project
    const foldersB = listWorkspaceFolders(pcBRoot);
    expect(foldersB).toHaveLength(1);
    expect(foldersB[0].id).toBe(folderA.id);
    expect(foldersB[0].name).toBe('Client Sites');

    const projB = readFolderProject('site-alpha', pcBRoot);
    expect(projB).not.toBeNull();
    expect(projB?.folderId).toBe(folderA.id);
    expect(projB?.data.files['app/page.tsx']).toContain('<main>v1</main>');

    // 3. PC-A edits the project, commits, and pushes; PC-B pulls cleanly via syncAllProjects
    const projAPage = path.join(pcARoot, 'projects', 'site-alpha', 'app', 'page.tsx');
    fs.writeFileSync(projAPage, 'export default function Page() { return <main>v2 from A</main>; }\n', 'utf8');
    await commitProjectChanges('site-alpha', { message: 'Update to v2', paths: ['app/page.tsx'] }, pcARoot);
    await pushProjectBranch('site-alpha', undefined, pcARoot);

    const syncAllB2 = await syncAllProjects({
      dataRoot: pcBRoot,
      allowedProtocols: 'file:https:ssh',
      token: null,
    });
    expect(syncAllB2.results).toEqual([
      {
        projectId: 'site-alpha',
        name: 'Site Alpha',
        action: 'pulled',
      },
    ]);
    const projBUpdated = readFolderProject('site-alpha', pcBRoot);
    expect(projBUpdated?.data.files['app/page.tsx']).toContain('v2 from A');

    // 4. Divergent edits on PC-A and PC-B -> syncAllProjects reports conflict with zero markers on disk
    fs.writeFileSync(projAPage, 'export default function Page() { return <main>v3 A</main>; }\n', 'utf8');
    await commitProjectChanges('site-alpha', { message: 'A v3', paths: ['app/page.tsx'] }, pcARoot);
    await pushProjectBranch('site-alpha', undefined, pcARoot);

    const projBPage = path.join(pcBRoot, 'projects', 'site-alpha', 'app', 'page.tsx');
    fs.writeFileSync(projBPage, 'export default function Page() { return <main>v3 B</main>; }\n', 'utf8');
    await commitProjectChanges('site-alpha', { message: 'B v3', paths: ['app/page.tsx'] }, pcBRoot);

    const syncAllBConflict = await syncAllProjects({
      dataRoot: pcBRoot,
      allowedProtocols: 'file:https:ssh',
      pushLocal: false,
      token: null,
    });
    expect(syncAllBConflict.results).toHaveLength(1);
    expect(syncAllBConflict.results[0].action).toBe('conflict');
    expect(syncAllBConflict.results[0].conflicts).toHaveLength(1);
    expect(syncAllBConflict.results[0].conflicts![0].path).toBe('app/page.tsx');

    // Zero conflict markers left on disk
    const diskContent = fs.readFileSync(projBPage, 'utf8');
    expect(diskContent).not.toContain('<<<<<<<');
    expect(diskContent).toContain('v3 B');
  }, 20_000);
});
