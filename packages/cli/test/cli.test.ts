// packages/cli/test/cli.test.ts
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runCli } from '../src/main';
import { AutomationClient } from '../src/client';
import { loadConfig, saveConfig, sanitizeConfig } from '../src/config';
import { defaultRegistry } from '@revyme/automation-core';
import { z } from 'zod';

describe('T05: Revyme CLI Command Line Interface', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revyme-cli-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('prints version information on --version', async () => {
    const outputs: string[] = [];
    const code = await runCli({
      argv: ['--version'],
      stdout: (msg) => outputs.push(msg),
    });

    expect(code).toBe(0);
    const parsed = JSON.parse(outputs.join(''));
    expect(parsed.name).toBe('@revyme/cli');
    expect(parsed.version).toBe('2.0.0');
  });

  it('prints usage guide on --help', async () => {
    const outputs: string[] = [];
    const code = await runCli({
      argv: ['--help'],
      stdout: (msg) => outputs.push(msg),
    });

    expect(code).toBe(0);
    const text = outputs.join('');
    expect(text).toContain('Revyme Headless CLI & MCP v2');
    expect(text).toContain('doctor');
    expect(text).toContain('init');
  });

  it('initializes and links a project via init command', async () => {
    const outputs: string[] = [];
    const origCwd = process.cwd();
    try {
      process.chdir(tmpDir);
      const code = await runCli({
        argv: ['init', 'my-custom-project'],
        stdout: (msg) => outputs.push(msg),
      });

      expect(code).toBe(0);
      const parsed = JSON.parse(outputs.join(''));
      expect(parsed.ok).toBe(true);
      expect(parsed.config.projectId).toBe('my-custom-project');

      const saved = loadConfig(tmpDir);
      expect(saved.projectId).toBe('my-custom-project');
      expect(saved.branchId).toBe('main');
    } finally {
      process.chdir(origCwd);
    }
  });

  it('strips credentials and sensitive tokens from config files', () => {
    const dirty = {
      projectId: 'safe-proj',
      branchId: 'main',
      apiUrl: 'http://localhost:3000',
      authToken: 'secret_jwt_123',
      apiKey: 'xyz-secret-key',
      databasePassword: 'super_secret_pwd',
    };

    const clean = sanitizeConfig(dirty);
    expect(clean.projectId).toBe('safe-proj');
    expect(clean.apiUrl).toBe('http://localhost:3000');
    expect(clean.authToken).toBeUndefined();
    expect(clean.apiKey).toBeUndefined();
    expect(clean.databasePassword).toBeUndefined();

    saveConfig(tmpDir, dirty as any);
    const savedContent = fs.readFileSync(path.join(tmpDir, '.revymelocal', 'automation.json'), 'utf8');
    expect(savedContent).not.toContain('secret_jwt_123');
    expect(savedContent).not.toContain('xyz-secret-key');
    expect(savedContent).not.toContain('super_secret_pwd');
  });

  it('runs doctor and correctly validates unicode and space paths', async () => {
    const unicodeDir = path.join(tmpDir, 'Папка з Пробілами та Кирилицею');
    fs.mkdirSync(unicodeDir, { recursive: true });

    const origCwd = process.cwd();
    try {
      process.chdir(unicodeDir);
      const outputs: string[] = [];
      const code = await runCli({
        argv: ['doctor'],
        stdout: (msg) => outputs.push(msg),
      });

      expect(code).toBe(0);
      const report = JSON.parse(outputs.join(''));
      expect(report.doctorOk).toBe(true);
      expect(report.pathChecks.hasUnicode).toBe(true);
      expect(report.pathChecks.hasSpaces).toBe(true);
      expect(report.pathChecks.valid).toBe(true);
      expect(report.registry.registeredToolsCount).toBeGreaterThanOrEqual(6);
    } finally {
      process.chdir(origCwd);
    }
  });

  it('executes meta.index and returns registered tools list', async () => {
    const outputs: string[] = [];
    const code = await runCli({
      argv: ['meta.index', '--category', 'meta'],
      stdout: (msg) => outputs.push(msg),
    });

    expect(code).toBe(0);
    const result = JSON.parse(outputs.join(''));
    expect(result.ok).toBe(true);
    expect(result.data.operations.length).toBeGreaterThanOrEqual(3);
    expect(result.data.operations.every((op: any) => op.category === 'meta')).toBe(true);
  });

  it('accepts tool arguments via --input-file with Cyrillic path', async () => {
    const inputDir = path.join(tmpDir, 'Конфігурація');
    fs.mkdirSync(inputDir, { recursive: true });
    const inputFile = path.join(inputDir, 'параметри.json');
    fs.writeFileSync(inputFile, JSON.stringify({ topic: 'general' }), 'utf8');

    const outputs: string[] = [];
    const code = await runCli({
      argv: ['meta.guide', '--input-file', inputFile],
      stdout: (msg) => outputs.push(msg),
    });

    expect(code).toBe(0);
    const result = JSON.parse(outputs.join(''));
    expect(result.ok).toBe(true);
    expect(result.data.topic).toBe('general');
    expect(result.data.overview).toContain('Revyme Automation');
  });

  it('exposes the deterministic operation contract through CLI discovery', async () => {
    const outputs: string[] = [];
    expect(await runCli({ argv: ['meta.tools', '--name', 'nodes.create'], stdout: message => outputs.push(message) })).toBe(0);
    const tool = JSON.parse(outputs.join('')).data.tools[0];
    expect(tool.name).toBe('nodes.create');
    expect(tool.inputSchema.required).toEqual(expect.arrayContaining(['type']));
    expect(tool.inputSchema.properties.parentId).toBeDefined();
    expect(tool.inputSchema.properties.isCanvasNode).toBeDefined();
    expect(tool.inputSchema.properties.beside).toBeDefined();
    expect(tool.inputSchema.properties.side).toBeDefined();
  });

  it('accepts tool arguments via standard input', async () => {
    const outputs: string[] = [];
    const code = await runCli({
      argv: ['meta.guide', '--stdin'],
      stdinData: JSON.stringify({ topic: 'recipes' }),
      stdout: (msg) => outputs.push(msg),
    });

    expect(code).toBe(0);
    const result = JSON.parse(outputs.join(''));
    expect(result.ok).toBe(true);
    expect(result.data.topic).toBe('recipes');
  });

  it('coerces typed flags from the operation schema', async () => {
    const execute = vi.spyOn(AutomationClient.prototype, 'execute').mockResolvedValue({
      ok: true,
      data: {},
      meta: { commitStatus: 'not_committed', revision: 1 },
    } as any);
    const outputs: string[] = [];

    try {
      const code = await runCli({
        argv: [
          'diagnostics.projectCheck',
          '--project-id', 'test-project',
          '--branch-id', 'main',
          '--api', 'http://localhost:3333',
          '--strict', 'true',
          '--targetFile', 'components/SiteNavbar.tsx',
        ],
        stdout: (msg) => outputs.push(msg),
      });

      expect(code).toBe(0);
      expect(execute).toHaveBeenCalledWith(
        { projectId: 'test-project', branchId: 'main', filePath: 'components/SiteNavbar.tsx' },
        'diagnostics.projectCheck',
        { strict: true, targetFile: 'components/SiteNavbar.tsx' },
        expect.objectContaining({ dryRun: false, context: expect.any(Object) }),
      );

      execute.mockClear();
      await runCli({
        argv: [
          'codeFiles.read',
          '--project-id', 'test-project',
          '--branch-id', 'main',
          '--api', 'http://localhost:3333',
          '--path', 'components/SiteNavbar.tsx',
          '--toLine', '120',
        ],
        stdout: (msg) => outputs.push(msg),
      });
      expect(execute).toHaveBeenCalledWith(
        { projectId: 'test-project', branchId: 'main' },
        'codeFiles.read',
        { path: 'components/SiteNavbar.tsx', toLine: 120 },
        expect.objectContaining({ dryRun: false }),
      );
    } finally {
      execute.mockRestore();
    }
  });

  it('fails with nonzero exit code and structured error on unknown tool', async () => {
    const errors: string[] = [];
    const code = await runCli({
      argv: ['meta.unknown_tool'],
      stderr: (msg) => errors.push(msg),
    });

    expect(code).toBe(1);
    const errObj = JSON.parse(errors.join(''));
    expect(errObj.ok).toBe(false);
    expect(errObj.error.code).toBe('UNKNOWN_OPERATION');
    expect(errObj.error.message).toContain('meta.unknown_tool');
    expect(errObj.meta.commitStatus).toBe('not_committed');
  });

  it('fails with nonzero exit code when non-meta tool lacks projectId', async () => {
    const errors: string[] = [];
    const origCwd = process.cwd();
    try {
      process.chdir(tmpDir); // directory without config
      const code = await runCli({
        argv: ['workflow.batch'],
        stderr: (msg) => errors.push(msg),
      });

      expect(code).toBe(1);
      const errObj = JSON.parse(errors.join(''));
      expect(errObj.ok).toBe(false);
      expect(errObj.error.code).toBe('MISSING_PROJECT_ID');
    } finally {
      process.chdir(origCwd);
    }
  });

  it('correctly parses --input-file - and passes stdinData to operation execution', async () => {
    const outputs: string[] = [];
    const execute = vi.spyOn(AutomationClient.prototype, 'execute').mockResolvedValue({
      ok: true,
      data: { success: true },
      meta: { commitStatus: 'committed', revision: 5 },
    } as any);

    try {
      const code = await runCli({
        argv: [
          'assets.upload',
          '--project-id', 'test-project',
          '--branch-id', 'main',
          '--api', 'http://localhost:3333',
          '--input-file', '-',
        ],
        stdinData: JSON.stringify({
          fileName: 'grain.svg',
          content: '<svg></svg>',
          encoding: 'utf-8',
          folder: 'public/assets',
        }),
        stdout: (msg) => outputs.push(msg),
      });

      expect(code).toBe(0);
      expect(execute).toHaveBeenCalledWith(
        { projectId: 'test-project', branchId: 'main' },
        'assets.upload',
        {
          fileName: 'grain.svg',
          content: '<svg></svg>',
          encoding: 'utf-8',
          folder: 'public/assets',
        },
        expect.objectContaining({ dryRun: false }),
      );
    } finally {
      execute.mockRestore();
    }
  });

  it('maps kebab-case CLI flags to camelCase schema properties and coerces types', async () => {
    const outputs: string[] = [];
    const execute = vi.spyOn(AutomationClient.prototype, 'execute').mockResolvedValue({
      ok: true,
      data: { nodeId: 'hero-heading', viewport: 'tablet' },
      meta: { commitStatus: 'committed', revision: 33 },
    } as any);

    try {
      const code = await runCli({
        argv: [
          'viewports.setOverride',
          '--project-id', 'test-project',
          '--branch-id', 'main',
          '--api', 'http://localhost:3333',
          '--node-id', 'hero-heading',
          '--viewport', 'tablet',
          '--styles', '{"fontSize":"42px"}',
        ],
        stdout: (msg) => outputs.push(msg),
      });

      expect(code).toBe(0);
      expect(execute).toHaveBeenCalledWith(
        { projectId: 'test-project', branchId: 'main' },
        'viewports.setOverride',
        {
          nodeId: 'hero-heading',
          viewport: 'tablet',
          styles: { fontSize: '42px' },
        },
        expect.objectContaining({ dryRun: false }),
      );
    } finally {
      execute.mockRestore();
    }
  });

  it('accepts tool arguments via raw JSON positional argument', async () => {
    const outputs: string[] = [];
    const execute = vi.spyOn(AutomationClient.prototype, 'execute').mockResolvedValue({
      ok: true,
      data: { success: true },
      meta: { commitStatus: 'committed', revision: 5 },
    } as any);

    try {
      const code = await runCli({
        argv: [
          'assets.upload',
          '--project-id', 'test-project',
          '--branch-id', 'main',
          '--api', 'http://localhost:3333',
          JSON.stringify({
            fileName: 'positional.svg',
            content: '<svg></svg>',
            encoding: 'utf-8',
            folder: 'public/assets',
          }),
        ],
        stdout: (msg) => outputs.push(msg),
      });

      expect(code).toBe(0);
      expect(execute).toHaveBeenCalledWith(
        { projectId: 'test-project', branchId: 'main' },
        'assets.upload',
        {
          fileName: 'positional.svg',
          content: '<svg></svg>',
          encoding: 'utf-8',
          folder: 'public/assets',
        },
        expect.objectContaining({ dryRun: false }),
      );
    } finally {
      execute.mockRestore();
    }
  });

  it('wires bridge URL (not apiUrl) to screenshot, auditSnapshot, and viewportSummary adapters', async () => {
    const fetchUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      fetchUrls.push(String(input));
      return new Response(JSON.stringify({ ok: true, result: { status: 'ready', available: true } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    let capturedAdapters: any;
    const execute = vi.spyOn(AutomationClient.prototype, 'execute').mockImplementation(async (_scope, _name, _input, opts) => {
      capturedAdapters = opts?.context?.adapters;
      return {
        ok: true,
        data: {},
        meta: { commitStatus: 'not_committed', revision: 1 },
      } as any;
    });

    const prevBridge = process.env.REVYME_MCP_BRIDGE_URL;
    process.env.REVYME_MCP_BRIDGE_URL = 'http://127.0.0.1:9099';

    try {
      const code = await runCli({
        argv: [
          'observe.audit',
          '--project-id', 'test-project',
          '--branch-id', 'main',
          '--api', 'http://localhost:3333',
        ],
        stdout: () => {},
      });

      expect(code).toBe(0);
      expect(capturedAdapters?.screenshotService).toBeDefined();
      expect(capturedAdapters?.auditSnapshotService).toBeDefined();
      expect(capturedAdapters?.viewportSummaryService).toBeDefined();

      await capturedAdapters.screenshotService.captureScreenshot({
        snapshot: {
          scope: { projectId: 'test-project', branchId: 'main', filePath: 'app/page.client.tsx' },
          revision: 1,
          files: new Map([['app/page.client.tsx', 'export default function Page() { return null; }']]),
        },
        revision: 1,
        viewport: 'desktop',
      });
      await capturedAdapters.auditSnapshotService.getSnapshot({
        projectId: 'test-project',
        branchId: 'main',
        filePath: 'app/page.client.tsx',
        revision: 1,
        viewport: 'desktop',
      });
      await capturedAdapters.viewportSummaryService.getViewportSummary({
        projectId: 'test-project',
        branchId: 'main',
        filePath: 'app/page.client.tsx',
        revision: 1,
        viewport: 'desktop',
      });

      expect(fetchUrls).toEqual([
        'http://127.0.0.1:9099/rpc',
        'http://127.0.0.1:9099/rpc',
        'http://127.0.0.1:9099/rpc',
      ]);
      expect(fetchUrls.every((u) => !u.includes('3333'))).toBe(true);
    } finally {
      if (prevBridge === undefined) delete process.env.REVYME_MCP_BRIDGE_URL;
      else process.env.REVYME_MCP_BRIDGE_URL = prevBridge;
      execute.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('enforces operation scopePolicy (global vs project-bound vs branch-bound) in runCli', async () => {
    const projectBoundName = 'test.scopePolicyProjectBound';
    const globalNonMetaName = 'test.scopePolicyGlobalNonMeta';
    const branchBoundMetaName = 'meta.testScopePolicyBranchBound';

    const makeDummyOp = (name: string, category: string, scopePolicy?: 'global' | 'project-bound' | 'branch-bound') => ({
      name,
      description: 'Test op for scopePolicy',
      category,
      kind: 'observation' as const,
      permit: 'read' as const,
      environment: 'headless' as const,
      ownerTask: 'T05',
      ...(scopePolicy ? { scopePolicy } : {}),
      inputSchema: z.object({}),
      execute: async () => ({ ok: true }),
    });

    const getSpy = vi.spyOn(defaultRegistry, 'get').mockImplementation((name: string) => {
      if (name === projectBoundName) return makeDummyOp(projectBoundName, 'branches', 'project-bound') as any;
      if (name === globalNonMetaName) return makeDummyOp(globalNonMetaName, 'pages', 'global') as any;
      if (name === branchBoundMetaName) return makeDummyOp(branchBoundMetaName, 'meta', 'branch-bound') as any;
      return undefined;
    });
    const executeSpy = vi.spyOn(AutomationClient.prototype, 'execute').mockResolvedValue({
      ok: true,
      data: {},
      meta: { commitStatus: 'not_committed', revision: 1 },
    } as any);

    const origCwd = process.cwd();
    try {
      process.chdir(tmpDir);

      // 1. project-bound forces branchId to 'main' even when --branch-id is passed
      expect(
        await runCli({
          argv: [projectBoundName, '--project-id', 'proj-1', '--branch-id', 'feat-branch'],
          stdout: () => {},
        }),
      ).toBe(0);
      expect(executeSpy).toHaveBeenLastCalledWith(
        { projectId: 'proj-1', branchId: 'main' },
        projectBoundName,
        {},
        expect.any(Object),
      );

      // 2. global non-meta op succeeds without projectId
      expect(
        await runCli({
          argv: [globalNonMetaName],
          stdout: () => {},
        }),
      ).toBe(0);
      expect(executeSpy).toHaveBeenLastCalledWith(
        { projectId: 'meta-project', branchId: 'main' },
        globalNonMetaName,
        {},
        expect.any(Object),
      );

      // 3. branch-bound meta op requires projectId even though category === 'meta'
      const errors: string[] = [];
      expect(
        await runCli({
          argv: [branchBoundMetaName],
          stderr: (msg) => errors.push(msg),
        }),
      ).toBe(1);
      expect(JSON.parse(errors.join('')).error.code).toBe('MISSING_PROJECT_ID');
    } finally {
      process.chdir(origCwd);
      executeSpy.mockRestore();
      getSpy.mockRestore();
    }
  });
});
