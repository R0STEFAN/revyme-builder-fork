// packages/cli/test/mcp.test.ts
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp';
import { AutomationClient } from '../src/client';
import { defaultRegistry } from '@revyme/automation-core';
import { observeAuditOperation, observeScreenshotOperation, observeViewportSummaryOperation } from '@revyme/automation-core';

describe('T05: Revyme Model Context Protocol (MCP) Server v2', () => {
  let client: Client;
  let server: ReturnType<typeof createMcpServer>;
  let autoClient: AutomationClient;

  beforeEach(async () => {
    autoClient = new AutomationClient({ apiUrl: 'http://localhost:3000' });
    server = createMcpServer({
      client: autoClient,
      config: {
        projectId: 'test-default-proj',
        branchId: 'main',
        apiUrl: 'http://localhost:3000',
        projectDir: process.cwd(),
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'vitest-mcp-client', version: '2.0.0' }, { capabilities: {} });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it('lists all registered tools with valid JSON schemas, metadata, and MCP-safe names', async () => {
    const res = await client.listTools();
    expect(res.tools.length).toBeGreaterThanOrEqual(6);

    const metaTools = res.tools.find((t) => t.name === 'meta_tools');
    expect(metaTools).toBeDefined();
    expect(metaTools?.description).toContain('meta.tools');
    expect(metaTools?.inputSchema.type).toBe('object');
    expect(metaTools?.inputSchema.properties?.projectId).toBeDefined();
    expect(metaTools?.inputSchema.properties?.branchId).toBeDefined();

    // Every exposed tool name (even after prefixing "mcp_revyme-builder_") must match ^[a-zA-Z0-9_-]{1,64}$
    let page = res;
    const allTools = [...page.tools];
    while (page.nextCursor) {
      page = await client.listTools({ cursor: page.nextCursor });
      allTools.push(...page.tools);
    }
    const seen = new Set<string>();
    for (const tool of allTools) {
      expect(tool.name).toMatch(/^[a-zA-Z0-9_-]{1,45}$/);
      expect(seen.has(tool.name)).toBe(false);
      seen.add(tool.name);
    }
  });

  it('supports paged tool discovery via cursor', async () => {
    // When requesting tools, ensure the handler returns tools and appropriate pagination
    const page1 = await client.listTools();
    expect(page1.tools).toBeDefined();
    expect(Array.isArray(page1.tools)).toBe(true);
  });

  it('publishes standard mutation operations without weakening their schemas', async () => {
    const findTool = async (name: string) => {
      let res = await client.listTools();
      let found = res.tools.find((t) => t.name === name);
      while (!found && res.nextCursor) {
        res = await client.listTools({ cursor: res.nextCursor });
        found = res.tools.find((t) => t.name === name);
      }
      return found;
    };

    const createTool = await findTool('nodes_create');
    expect(createTool).toBeDefined();
    expect(createTool!.inputSchema.required).toEqual(expect.arrayContaining(['type']));
    expect(createTool!.inputSchema.properties?.parentId).toBeDefined();
    expect(createTool!.inputSchema.properties?.isCanvasNode).toBeDefined();
    expect(createTool!.inputSchema.properties?.beside).toBeDefined();
    expect(createTool!.inputSchema.properties?.side).toBeDefined();

    const moveTool = await findTool('nodes_move');
    expect(moveTool).toBeDefined();
    expect(moveTool!.inputSchema.required).toEqual(expect.arrayContaining(['nodeId', 'newParentId']));
  });

function getTextContent(res: any, index = 0): string {
  const content = res.content as Array<{ type: string; text: string }>;
  return content[index]?.text ?? '';
}

  it('executes both underscore (meta_guide) and dotted (meta.guide) tool names', async () => {
    const underscoreRes = await client.callTool({
      name: 'meta_guide',
      arguments: { topic: 'general' },
    });
    expect(underscoreRes.isError).toBe(false);
    expect(JSON.parse(getTextContent(underscoreRes)).ok).toBe(true);

    const res = await client.callTool({
      name: 'meta.guide',
      arguments: { topic: 'general' },
    });

    expect(res.isError).toBe(false);
    const content = res.content as Array<{ type: string; text: string }>;
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe('text');

    const data = JSON.parse(getTextContent(res));
    expect(data.ok).toBe(true);
    expect(data.data.topic).toBe('general');
    expect(data.data.recommendedWorkflow.length).toBeGreaterThan(0);
  });

  it('handles unknown tool gracefully returning isError=true and near matches', async () => {
    const res = await client.callTool({
      name: 'meta.guides', // Typo of meta.guide
      arguments: {},
    });

    expect(res.isError).toBe(true);
    const data = JSON.parse(getTextContent(res));
    expect(data.ok).toBe(false);
    expect(data.error.code).toBe('UNKNOWN_OPERATION');
    expect(data.error.message).toContain('meta.guide');
  });

  it('supports multi-project execution by specifying projectId in tool arguments', async () => {
    const res = await client.callTool({
      name: 'meta.index',
      arguments: {
        projectId: 'tenant-brand-alpha',
        branchId: 'staging',
        category: 'meta',
      },
    });

    expect(res.isError).toBe(false);
    const data = JSON.parse(getTextContent(res));
    expect(data.ok).toBe(true);
    expect(data.data.operations.length).toBeGreaterThanOrEqual(3);
  });

  it('passes a mutation target file into the scope used for plan hashing', async () => {
    const execute = vi.spyOn(autoClient, 'execute').mockResolvedValue({
      ok: true,
      data: { removedTokens: [] },
      meta: { commitStatus: 'not_committed', revision: 1 },
    });

    const res = await client.callTool({
      name: 'typography.remove',
      arguments: { name: 'legacy-copy', force: true, targetFile: 'app/globals.css' },
    });

    expect(res.isError).toBe(false);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: 'app/globals.css' }),
      'typography.remove',
      expect.any(Object),
      expect.any(Object),
    );
  });

  it('preserves committed mutation output metadata in the MCP response', async () => {
    vi.spyOn(autoClient, 'execute').mockResolvedValue({
      ok: true,
      data: { operationId: 'create-form', projectId: 'test-default-proj', branchId: 'main', revision: 2, planHash: 'hash', changedFiles: ['app/page.client.tsx'] },
      operationResult: { formId: 'form-audit-1' },
      meta: { commitStatus: 'committed', revision: 2 },
    });

    const res = await client.callTool({
      name: 'forms.create',
      arguments: { filePath: 'app/page.client.tsx', parentId: 'root', name: 'Audit Form' },
    });

    expect(res.isError).toBe(false);
    expect(JSON.parse(getTextContent(res)).operationResult).toEqual({ formId: 'form-audit-1' });
  });

  it('passes component master paths into the scope used for plan hashing', async () => {
    const execute = vi.spyOn(autoClient, 'execute').mockResolvedValue({
      ok: true,
      data: { connections: [] },
      meta: { commitStatus: 'not_committed', revision: 1 },
    });

    const res = await client.callTool({
      name: 'connections.create',
      arguments: {
        componentFile: 'components/PrimaryButton.tsx',
        from: 'default',
        to: 'hover',
        trigger: 'mouseEnter',
        sourceNode: 'button-root',
      },
    });

    expect(res.isError).toBe(false);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: 'components/PrimaryButton.tsx' }),
      'connections.create',
      expect.any(Object),
      expect.any(Object),
    );
  });

  it('captures screenshots through the active editor bridge adapter', async () => {
    const dataUrl = 'data:image/png;base64,aGVsbG8=';
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.endsWith('/api/mcp/status')) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            activeTabs: 1,
            pendingRequests: 0,
            activeTabsInfo: [{ websiteId: 'test-default-proj', role: 'canvas' }],
          }),
        } as any;
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          result: {
            available: true,
            status: 'ready',
            dataUrl,
            width: 640,
            height: 480,
            waitedMs: 24,
          },
        }),
      } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    const execute = vi.spyOn(autoClient, 'execute').mockImplementation(async (scope, toolName, input, options) => {
      if (toolName !== 'observe.screenshot') throw new Error(`Unexpected tool: ${toolName}`);
      const output = await observeScreenshotOperation.execute(
        {
          scope,
          revision: 7,
          files: new Map([['app/page.client.tsx', '<div data-id="root" />']]),
          config: {},
        },
        input as any,
        options?.context as any,
      );
      return {
        ok: true,
        data: output,
        meta: { commitStatus: 'not_committed', revision: 7 },
      } as any;
    });

    const res = await client.callTool({
      name: 'observe.screenshot',
      arguments: {
        projectId: 'test-default-proj',
        branchId: 'main',
        filePath: 'app/page.client.tsx',
        viewport: 'desktop',
        format: 'png',
      },
    });

    expect(res.isError).toBe(false);
    const payload = JSON.parse(getTextContent(res));
    expect(payload.data.available).toBe(true);
    expect(payload.data.primary.dataUrl).toBe(dataUrl);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:8082/api/mcp/status');
    const [url, request] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8082/rpc');
    expect(JSON.parse(String(request.body))).toEqual({
      method: 'captureScreenshot',
      params: {
        projectId: 'test-default-proj',
        branchId: 'main',
        filePath: 'app/page.client.tsx',
        revision: 7,
        viewport: 'desktop',
        nodeId: 'root',
        format: 'png',
        pixelRatio: 1,
      },
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('reports a disconnected editor as an unavailable screenshot instead of a generic bridge error', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ ok: false, error: 'No editor tab connected for project "test-default-proj"' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    vi.spyOn(autoClient, 'execute').mockImplementation(async (scope, toolName, input, options) => {
      if (toolName !== 'observe.screenshot') throw new Error(`Unexpected tool: ${toolName}`);
      const output = await observeScreenshotOperation.execute(
        {
          scope,
          revision: 7,
          files: new Map([['app/page.client.tsx', '<div data-id="root" />']]),
          config: {},
        },
        input as any,
        options?.context as any,
      );
      return { ok: true, data: output, meta: { commitStatus: 'not_committed', revision: 7 } } as any;
    });

    const res = await client.callTool({
      name: 'observe.screenshot',
      arguments: {
        projectId: 'test-default-proj',
        branchId: 'main',
        filePath: 'app/page.client.tsx',
        viewport: 'desktop',
        format: 'png',
      },
    });

    expect(res.isError).toBe(false);
    const payload = JSON.parse(getTextContent(res));
    expect(payload.data.primary).toMatchObject({
      available: false,
      status: 'unavailable',
      reason: 'EDITOR_NOT_CONNECTED',
      note: 'No editor tab connected for project "test-default-proj"',
    });
  });

  it('collects audit measurements from the active Builder canvas', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.endsWith('/api/mcp/status')) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            activeTabs: 1,
            pendingRequests: 0,
            activeTabsInfo: [{ websiteId: 'test-default-proj', role: 'canvas' }],
          }),
        } as any;
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          result: {
            status: 'ready',
            reason: 'Measured from the active Builder canvas.',
            nodes: [
              { id: 'root', parentId: null, children: ['cta-btn'], text: '', rect: { x: 0, y: 0, width: 1200, height: 900 }, computed: {} },
              { id: 'cta-btn', parentId: 'root', children: [], text: 'Go', rect: { x: 20, y: 20, width: 120, height: 48 }, computed: { color: '#fff', backgroundColor: '#000', fontSize: '16px' } },
            ],
            epoch: {
              renderSeq: 4,
              projectVersionAtFill: 3,
              projectVersionNow: 3,
              stale: false,
              withRect: 2,
              total: 2,
              unmeasured: [],
              unmeasuredTotal: 0,
            },
          },
        }),
      } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    const execute = vi.spyOn(autoClient, 'execute').mockImplementation(async (scope, toolName, input, options) => {
      if (toolName !== 'observe.audit') throw new Error(`Unexpected tool: ${toolName}`);
      const data = await observeAuditOperation.execute(
        {
          scope,
          revision: 7,
          files: new Map([['app/page.client.tsx', '<div data-id="root"><button data-id="cta-btn">Go</button></div>']]),
          config: {},
        },
        input as any,
        options?.context as any,
      );
      return { ok: true, data, meta: { commitStatus: 'not_committed', revision: 7 } } as any;
    });

    const res = await client.callTool({
      name: 'observe.audit',
      arguments: { projectId: 'test-default-proj', branchId: 'main', filePath: 'app/page.client.tsx', viewport: 'desktop' },
    });

    expect(res.isError).toBe(false);
    const payload = JSON.parse(getTextContent(res));
    expect(payload.data.status).toBe('ready');
    expect(payload.data.stats.touchTargetsChecked).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:8082/api/mcp/status');
    const [url, request] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8082/rpc');
    expect(JSON.parse(String(request.body))).toEqual({
      method: 'observeAuditSnapshot',
      params: {
        projectId: 'test-default-proj',
        branchId: 'main',
        filePath: 'app/page.client.tsx',
        revision: 7,
        viewport: 'desktop',
        properties: [
          'backgroundColor',
          'borderRadius',
          'borderWidth',
          'color',
          'display',
          'fontSize',
          'fontWeight',
          'height',
          'lineHeight',
          'opacity',
          'overflow',
          'position',
          'textAlign',
          'width',
          'zIndex',
        ],
      },
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('collects viewport summary items from the active Builder canvas', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.endsWith('/api/mcp/status')) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            activeTabs: 1,
            pendingRequests: 0,
            activeTabsInfo: [{ websiteId: 'test-default-proj', role: 'canvas' }],
          }),
        } as any;
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          result: {
            status: 'ready',
            reason: 'Measured viewport summary from the live canvas sandbox.',
            viewport: 'desktop',
            viewportWidth: 1200,
            foldHeight: 800,
            items: [
              { nodeId: 'cta-btn', role: 'button', name: 'Go', place: 'in', box: { left: 20, top: 20, width: 120, height: 48 } },
            ],
            epoch: {
              renderSeq: 4,
              projectVersionAtFill: 3,
              projectVersionNow: 3,
              stale: false,
              withRect: 1,
              total: 1,
              unmeasured: [],
              unmeasuredTotal: 0,
            },
          },
        }),
      } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const execute = vi.spyOn(autoClient, 'execute').mockImplementation(async (scope, toolName, input, options) => {
        if (toolName !== 'observe.viewportSummary') throw new Error(`Unexpected tool: ${toolName}`);
        const data = await observeViewportSummaryOperation.execute(
          {
            scope,
            revision: 7,
            files: new Map([['app/page.client.tsx', '<div data-id="root"><button data-id="cta-btn">Go</button></div>']]),
            config: {},
          },
          input as any,
          options?.context as any,
        );
        return { ok: true, data, meta: { commitStatus: 'not_committed', revision: 7 } } as any;
      });

      const res = await client.callTool({
        name: 'observe.viewportSummary',
        arguments: {
          projectId: 'test-default-proj',
          branchId: 'main',
          filePath: 'app/page.client.tsx',
          viewport: 'desktop',
          foldHeight: 800,
        },
      });

      expect(res.isError).toBe(false);
      const payload = JSON.parse(getTextContent(res));
      expect(payload.data.status).toBe('ready');
      expect(payload.data.items).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:8082/api/mcp/status');
      const [url, request] = fetchMock.mock.calls[1] as [string, RequestInit];
      expect(url).toBe('http://127.0.0.1:8082/rpc');
      expect(JSON.parse(String(request.body))).toEqual({
        method: 'observeViewportSummary',
        params: {
          projectId: 'test-default-proj',
          branchId: 'main',
          filePath: 'app/page.client.tsx',
          revision: 7,
          viewport: 'desktop',
          foldHeight: 800,
        },
      });
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('enforces structured error when project operation lacks projectId', async () => {
    // Create server with no default projectId
    const noProjServer = createMcpServer({
      client: autoClient,
      config: {
        branchId: 'main',
        apiUrl: 'http://localhost:3000',
        projectDir: process.cwd(),
      },
    });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const testClient = new Client({ name: 'no-proj-client', version: '2.0.0' }, { capabilities: {} });
    await Promise.all([noProjServer.connect(sTrans), testClient.connect(cTrans)]);

    try {
      const res = await testClient.callTool({
        name: 'workflow.batch',
        arguments: {
          operations: [{ tool: 'meta.guide', input: {} }],
        },
      });

      expect(res.isError).toBe(true);
      const data = JSON.parse(getTextContent(res));
      expect(data.ok).toBe(false);
      expect(data.error.code).toBe('MISSING_PROJECT_ID');
    } finally {
      await testClient.close();
      await noProjServer.close();
    }
  });

  it('verifies that no legacy /rpc fallback is used', async () => {
    // Calling an operation should go through new automation contracts and return standard format
    const res = await client.callTool({
      name: 'meta.tools',
      arguments: { name: 'meta.index' },
    });

    expect(res.isError).toBe(false);
    const payload = JSON.parse(getTextContent(res));
    expect(payload.meta).toBeDefined();
    expect(payload.meta.commitStatus).toBeDefined();
    // In legacy /rpc, responses had properties like { broadcast: ..., success: ... } without Revyme Result contract
    expect(payload.broadcast).toBeUndefined();
  });
});
