import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AutomationClient } from '../src/client';
import { createMcpServer, resolveCallScope, sanitizeWrapperArgs } from '../src/mcp';

function getTextContent(res: any, index = 0): string {
  const content = res.content as Array<{ type: string; text: string }>;
  return content[index]?.text ?? '';
}

describe('MCP dynamic ScopeGate & Zod v4 arg stripping', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('re-reads updated .revymelocal/automation.json projectId dynamically via resolveCallScope', () => {
    const dir = mkdtempSync(join(tmpdir(), 'revyme-scope-'));
    const prevProjectId = process.env.REVYME_PROJECT_ID;
    const prevBranchId = process.env.REVYME_BRANCH_ID;
    delete process.env.REVYME_PROJECT_ID;
    delete process.env.REVYME_BRANCH_ID;
    try {
      mkdirSync(join(dir, '.revymelocal'), { recursive: true });
      writeFileSync(
        join(dir, '.revymelocal', 'automation.json'),
        JSON.stringify({ projectId: 'proj-A', branchId: 'main' }),
      );
      expect(resolveCallScope({}, { category: 'pages', scopePolicy: 'branch-bound' }, dir).projectId).toBe('proj-A');
      writeFileSync(
        join(dir, '.revymelocal', 'automation.json'),
        JSON.stringify({ projectId: 'proj-B', branchId: 'feat' }),
      );
      const second = resolveCallScope({}, { category: 'pages', scopePolicy: 'branch-bound' }, dir);
      expect(second.projectId).toBe('proj-B');
      expect(second.branchId).toBe('feat');
    } finally {
      if (prevProjectId === undefined) delete process.env.REVYME_PROJECT_ID;
      else process.env.REVYME_PROJECT_ID = prevProjectId;
      if (prevBranchId === undefined) delete process.env.REVYME_BRANCH_ID;
      else process.env.REVYME_BRANCH_ID = prevBranchId;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces ScopePolicy semantics (global, project-bound, branch-bound)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'revyme-policy-'));
    const prevProjectId = process.env.REVYME_PROJECT_ID;
    const prevBranchId = process.env.REVYME_BRANCH_ID;
    delete process.env.REVYME_PROJECT_ID;
    delete process.env.REVYME_BRANCH_ID;
    try {
      // Without .revymelocal/automation.json: global succeeds, project/branch-bound require projectId
      const globalScope = resolveCallScope({}, { category: 'meta' }, dir);
      expect(globalScope.projectId).toBe('meta-project');
      expect(globalScope.branchId).toBe('main');

      expect(() => resolveCallScope({}, { category: 'pages' }, dir)).toThrow(/MISSING_PROJECT_ID/);
      expect(() =>
        resolveCallScope({}, { category: 'projects', scopePolicy: 'project-bound' }, dir),
      ).toThrow(/MISSING_PROJECT_ID/);

      mkdirSync(join(dir, '.revymelocal'), { recursive: true });
      writeFileSync(
        join(dir, '.revymelocal', 'automation.json'),
        JSON.stringify({ projectId: 'proj-1', branchId: 'feat-x' }),
      );

      // project-bound stays pinned to main even when config/rawArgs mention a branch
      const projectScope = resolveCallScope(
        { branchId: 'feat-y' },
        { category: 'projects', scopePolicy: 'project-bound' },
        dir,
      );
      expect(projectScope).toEqual({ projectId: 'proj-1', branchId: 'main' });
    } finally {
      if (prevProjectId === undefined) delete process.env.REVYME_PROJECT_ID;
      else process.env.REVYME_PROJECT_ID = prevProjectId;
      if (prevBranchId === undefined) delete process.env.REVYME_BRANCH_ID;
      else process.env.REVYME_BRANCH_ID = prevBranchId;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps declared wrapper keys in Zod v4 inputSchema.shape and strips undeclared wrapper keys', () => {
    const schema = z.object({ branchId: z.string(), target: z.string() });
    const cleaned = sanitizeWrapperArgs(
      { projectId: 'p1', branchId: 'feat', filePath: 'app/page.tsx', dryRun: true, headless: true, target: 'prod' },
      schema,
    );
    expect(cleaned).toEqual({ branchId: 'feat', target: 'prod' });

    const fileSchema = z.object({ filePath: z.string().optional(), nodeId: z.string() });
    expect(
      sanitizeWrapperArgs(
        { projectId: 'p1', branchId: 'main', filePath: 'app/page.client.tsx', dryRun: false, headless: true, nodeId: 'root' },
        fileSchema,
      ),
    ).toEqual({ filePath: 'app/page.client.tsx', nodeId: 'root' });
  });

  it('returns SCOPE_AMBIGUOUS when active canvas tabs belong solely to a different websiteId', async () => {
    const autoClient = new AutomationClient({ apiUrl: 'http://localhost:3000' });
    const executeSpy = vi.spyOn(autoClient, 'execute');
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/api/mcp/status')) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            activeTabs: 1,
            pendingRequests: 0,
            activeTabsInfo: [{ websiteId: 'other-proj', role: 'canvas' }],
          }),
        } as any;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const server = createMcpServer({
      client: autoClient,
      config: {
        projectId: 'target-proj',
        branchId: 'main',
        apiUrl: 'http://localhost:3000',
        projectDir: process.cwd(),
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'scope-gate-client', version: '2.0.0' }, { capabilities: {} });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const res = await client.callTool({
        name: 'observe.screenshot',
        arguments: { filePath: 'app/page.client.tsx', viewport: 'desktop' },
      });

      expect(res.isError).toBe(true);
      const payload = JSON.parse(getTextContent(res));
      expect(payload.ok).toBe(false);
      expect(payload.error.code).toBe('SCOPE_AMBIGUOUS');
      expect(payload.error.message).toContain('other-proj');
      expect(payload.error.message).toContain('target-proj');
      expect(executeSpy).not.toHaveBeenCalled();

      // Passing headless: true bypasses the active-tab gate
      executeSpy.mockResolvedValue({
        ok: true,
        data: {
          available: true,
          primary: { viewport: 'desktop', nodeId: 'root', available: true, status: 'ready', waitedMs: 0 },
          results: [],
        },
        meta: { commitStatus: 'not_committed', revision: 1 },
      } as any);
      const headlessRes = await client.callTool({
        name: 'observe.screenshot',
        arguments: { filePath: 'app/page.client.tsx', viewport: 'desktop', headless: true },
      });
      expect(headlessRes.isError).toBe(false);
      expect(executeSpy).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('dynamically reloads .revymelocal/automation.json across MCP calls when dynamicConfig is enabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'revyme-dyn-mcp-'));
    const prevProjectId = process.env.REVYME_PROJECT_ID;
    const prevBranchId = process.env.REVYME_BRANCH_ID;
    delete process.env.REVYME_PROJECT_ID;
    delete process.env.REVYME_BRANCH_ID;

    mkdirSync(join(dir, '.revymelocal'), { recursive: true });
    writeFileSync(
      join(dir, '.revymelocal', 'automation.json'),
      JSON.stringify({ projectId: 'proj-dyn-1', branchId: 'main' }),
    );

    const autoClient = new AutomationClient({ apiUrl: 'http://localhost:3000' });
    const executeSpy = vi.spyOn(autoClient, 'execute').mockResolvedValue({
      ok: true,
      data: { pages: [] },
      meta: { commitStatus: 'not_committed', revision: 1 },
    } as any);

    const server = createMcpServer({
      client: autoClient,
      config: {
        projectId: 'proj-dyn-1',
        branchId: 'main',
        apiUrl: 'http://localhost:3000',
        projectDir: dir,
      },
      cwd: dir,
      dynamicConfig: true,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'dyn-scope-client', version: '2.0.0' }, { capabilities: {} });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      await client.callTool({ name: 'pages.list', arguments: {} });
      expect(executeSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectId: 'proj-dyn-1', branchId: 'main' }),
        'pages.list',
        {},
        expect.any(Object),
      );

      writeFileSync(
        join(dir, '.revymelocal', 'automation.json'),
        JSON.stringify({ projectId: 'proj-dyn-2', branchId: 'feat-redesign' }),
      );

      await client.callTool({ name: 'pages.list', arguments: {} });
      expect(executeSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectId: 'proj-dyn-2', branchId: 'feat-redesign' }),
        'pages.list',
        {},
        expect.any(Object),
      );
    } finally {
      await client.close();
      await server.close();
      if (prevProjectId === undefined) delete process.env.REVYME_PROJECT_ID;
      else process.env.REVYME_PROJECT_ID = prevProjectId;
      if (prevBranchId === undefined) delete process.env.REVYME_BRANCH_ID;
      else process.env.REVYME_BRANCH_ID = prevBranchId;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
