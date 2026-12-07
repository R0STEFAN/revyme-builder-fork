import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { McpBridge, diffTurnChanges } from './mcp-bridge';
import type { CliCommand } from './agent-engines';
import { saveProject } from './storage';
import { SHARED_WRITER_DIRECTIVE } from '../src/ai/instructions/index';

function createMockReqRes(opts: {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: string | object;
}) {
  const req = new EventEmitter() as any;
  req.method = opts.method || 'GET';
  req.url = opts.url;
  req.headers = { ...(opts.headers || {}) };

  const bodyData =
    opts.body !== undefined
      ? typeof opts.body === 'string'
        ? opts.body
        : JSON.stringify(opts.body)
      : '';

  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    headers: {} as Record<string, string>,
    writtenData: [] as string[],
    setHeader(name: string, val: string) {
      this.headers[name.toLowerCase()] = val;
    },
    writeHead(code: number, headers?: Record<string, string>) {
      this.statusCode = code;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          this.headers[k.toLowerCase()] = v;
        }
      }
    },
    write(chunk: string) {
      this.writtenData.push(chunk);
    },
    end(chunk?: string) {
      if (chunk) this.writtenData.push(chunk);
      this.ended = true;
    },
    ended: false,
  });

  return { req, res, bodyData };
}

describe('McpBridge', () => {
  let bridge: McpBridge;
  let testDataDir: string;
  let prevDataDir: string | undefined;

  beforeEach(() => {
    prevDataDir = process.env.REVYME_DATA_DIR;
    testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revyme-mcp-bridge-test-'));
    process.env.REVYME_DATA_DIR = testDataDir;
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('fetch failed ECONNREFUSED')));
    bridge = new McpBridge({ requestTimeoutMs: 1000 });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await bridge.stopHttpServer();
    if (prevDataDir === undefined) delete process.env.REVYME_DATA_DIR;
    else process.env.REVYME_DATA_DIR = prevDataDir;
    fs.rmSync(testDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  describe('Basic Editor Communication', () => {
    it('rejects sendToEditor if no browser tabs are connected', async () => {
      await expect(bridge.sendToEditor('getContext', {})).rejects.toThrow(
        /Revyme editor is not connected/
      );
    });

    it('connects SSE client and receives ping', () => {
      const { req, res } = createMockReqRes({ method: 'GET', url: '/bridge/events' });
      bridge.handleEventsStream(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('text/event-stream');
      expect(res.writtenData[0]).toBe(': ping\n\n');
      expect(bridge.getActiveClientCount()).toBe(1);

      // Completing the GET request is not the same as closing its SSE response.
      req.emit('end');
      expect(bridge.getActiveClientCount()).toBe(1);

      // Disconnect
      res.emit('close');
      expect(bridge.getActiveClientCount()).toBe(0);
    });

    it('sends RPC to connected editor and resolves upon result', async () => {
      const { req, res } = createMockReqRes({ method: 'GET', url: '/bridge/events' });
      bridge.handleEventsStream(req, res);

      const sendPromise = bridge.sendToEditor('readFile', { path: 'app/page.tsx' });
      expect(bridge.getPendingRequestCount()).toBe(1);

      // Verify SSE payload sent
      expect(res.writtenData.length).toBeGreaterThan(1);
      const sseMsg = res.writtenData[1];
      expect(sseMsg).toContain('data: {"id":1,"method":"readFile","params":{"path":"app/page.tsx"}}\n\n');

      // Emulate editor returning result via handleResult
      const resultRes = {
        statusCode: 200,
        headers: {} as Record<string, string>,
        setHeader() {},
        end: vi.fn(),
      };
      bridge.handleResult(
        JSON.stringify({ id: 1, result: { code: 'export default function Page() {}' } }),
        resultRes
      );

      const response = await sendPromise;
      expect(response).toEqual({ code: 'export default function Page() {}' });
      expect(bridge.getPendingRequestCount()).toBe(0);
    });

    it('routes project-scoped RPC only to the editor tab for that website', async () => {
      const other = createMockReqRes({ method: 'GET', url: '/bridge/events?websiteId=other-site' });
      const target = createMockReqRes({ method: 'GET', url: '/bridge/events?websiteId=target-site' });
      bridge.handleEventsStream(other.req, other.res);
      bridge.handleEventsStream(target.req, target.res);

      const sendPromise = bridge.sendToEditor('project.snapshot.changed', {
        projectId: 'target-site',
        baseRevision: 10,
        revision: 11,
      });

      expect(other.res.writtenData).toHaveLength(1);
      expect(target.res.writtenData[1]).toContain('"method":"project.snapshot.changed"');
      expect(target.res.writtenData[1]).toContain('"projectId":"target-site"');

      bridge.handleResult(JSON.stringify({ id: 1, result: { applied: true } }), {
        statusCode: 200, headers: {}, setHeader() {}, end() {},
      });
      await expect(sendPromise).resolves.toEqual({ applied: true });

      other.res.emit('close');
      target.res.emit('close');
    });

    it('collects independent acknowledgements from every matching project tab', async () => {
      const first = createMockReqRes({ method: 'GET', url: '/bridge/events?websiteId=target-site' });
      const second = createMockReqRes({ method: 'GET', url: '/bridge/events?websiteId=target-site' });
      const other = createMockReqRes({ method: 'GET', url: '/bridge/events?websiteId=other-site' });
      bridge.handleEventsStream(first.req, first.res);
      bridge.handleEventsStream(second.req, second.res);
      bridge.handleEventsStream(other.req, other.res);

      const sendPromise = bridge.sendToEditors('projectSnapshotChanged', {
        projectId: 'target-site',
        revision: 12,
      });
      const firstRequest = JSON.parse(first.res.writtenData[1].slice('data: '.length));
      const secondRequest = JSON.parse(second.res.writtenData[1].slice('data: '.length));

      expect(firstRequest.method).toBe('projectSnapshotChanged');
      expect(secondRequest.method).toBe('projectSnapshotChanged');
      expect(firstRequest.id).not.toBe(secondRequest.id);
      expect(other.res.writtenData).toHaveLength(1);

      const resultResponse = () => ({ statusCode: 200, headers: {}, setHeader() {}, end() {} });
      bridge.handleResult(JSON.stringify({ id: firstRequest.id, result: { applied: false, reason: 'LOCAL_CHANGES_PENDING' } }), resultResponse());
      bridge.handleResult(JSON.stringify({ id: secondRequest.id, result: { applied: true, revision: 12 } }), resultResponse());

      await expect(sendPromise).resolves.toEqual([
        { ok: true, result: { applied: false, reason: 'LOCAL_CHANGES_PENDING' } },
        { ok: true, result: { applied: true, revision: 12 } },
      ]);
      first.res.emit('close');
      second.res.emit('close');
      other.res.emit('close');
    });

    it('chooses the audit snapshot from the tab matching the requested revision', async () => {
      const stale = createMockReqRes({ method: 'GET', url: '/bridge/events?websiteId=target-site' });
      const current = createMockReqRes({ method: 'GET', url: '/bridge/events?websiteId=target-site' });
      bridge.handleEventsStream(stale.req, stale.res);
      bridge.handleEventsStream(current.req, current.res);
      const { res } = createMockReqRes({ method: 'POST', url: '/rpc' });

      const rpcPromise = bridge.handleRpc(JSON.stringify({
        method: 'observeAuditSnapshot',
        params: { projectId: 'target-site', revision: 12, viewport: 'desktop' },
      }), res);
      const staleRequest = JSON.parse(stale.res.writtenData[1].slice('data: '.length));
      const currentRequest = JSON.parse(current.res.writtenData[1].slice('data: '.length));
      expect(staleRequest.id).not.toBe(currentRequest.id);

      const resultResponse = () => ({ statusCode: 200, headers: {}, setHeader() {}, end() {} });
      bridge.handleResult(JSON.stringify({ id: staleRequest.id, result: {
        status: 'unavailable', reason: 'REVISION_MISMATCH', revision: 11,
      } }), resultResponse());
      bridge.handleResult(JSON.stringify({ id: currentRequest.id, result: {
        status: 'ready', revision: 12, nodes: [{ id: 'root' }],
      } }), resultResponse());

      await rpcPromise;
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.writtenData.join(''))).toMatchObject({
        ok: true,
        result: { status: 'ready', revision: 12, nodes: [{ id: 'root' }] },
      });
      stale.res.emit('close');
      current.res.emit('close');
    });

    it('chooses the screenshot from the tab matching the requested revision', async () => {
      const stale = createMockReqRes({ method: 'GET', url: '/bridge/events?websiteId=target-site' });
      const current = createMockReqRes({ method: 'GET', url: '/bridge/events?websiteId=target-site' });
      bridge.handleEventsStream(stale.req, stale.res);
      bridge.handleEventsStream(current.req, current.res);
      const { res } = createMockReqRes({ method: 'POST', url: '/rpc' });

      const rpcPromise = bridge.handleRpc(JSON.stringify({
        method: 'captureScreenshot',
        params: {
          projectId: 'target-site',
          branchId: 'main',
          filePath: 'app/page.client.tsx',
          revision: 12,
          viewport: 'desktop',
          nodeId: 'root',
          format: 'png',
        },
      }), res);
      const staleRequest = JSON.parse(stale.res.writtenData[1].slice('data: '.length));
      const currentRequest = JSON.parse(current.res.writtenData[1].slice('data: '.length));
      expect(staleRequest.id).not.toBe(currentRequest.id);

      const resultResponse = () => ({ statusCode: 200, headers: {}, setHeader() {}, end() {} });
      bridge.handleResult(JSON.stringify({ id: staleRequest.id, result: {
        available: false,
        status: 'unavailable',
        reason: 'REVISION_MISMATCH',
        canvasRevision: 11,
      } }), resultResponse());
      bridge.handleResult(JSON.stringify({ id: currentRequest.id, result: {
        available: true,
        status: 'ready',
        dataUrl: 'data:image/png;base64,current',
        canvasRevision: 12,
      } }), resultResponse());

      await rpcPromise;
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.writtenData.join(''))).toMatchObject({
        ok: true,
        result: {
          available: true,
          status: 'ready',
          dataUrl: 'data:image/png;base64,current',
          canvasRevision: 12,
        },
      });
      stale.res.emit('close');
      current.res.emit('close');
    });

    it('chooses the viewport summary from the tab matching the requested revision', async () => {
      const stale = createMockReqRes({ method: 'GET', url: '/bridge/events?websiteId=target-site' });
      const current = createMockReqRes({ method: 'GET', url: '/bridge/events?websiteId=target-site' });
      bridge.handleEventsStream(stale.req, stale.res);
      bridge.handleEventsStream(current.req, current.res);
      const { res } = createMockReqRes({ method: 'POST', url: '/rpc' });

      const rpcPromise = bridge.handleRpc(JSON.stringify({
        method: 'observeViewportSummary',
        params: { projectId: 'target-site', revision: 12, viewport: 'desktop', foldHeight: 800 },
      }), res);
      const staleRequest = JSON.parse(stale.res.writtenData[1].slice('data: '.length));
      const currentRequest = JSON.parse(current.res.writtenData[1].slice('data: '.length));
      expect(staleRequest.id).not.toBe(currentRequest.id);

      const resultResponse = () => ({ statusCode: 200, headers: {}, setHeader() {}, end() {} });
      bridge.handleResult(JSON.stringify({ id: staleRequest.id, result: {
        status: 'unavailable', reason: 'REVISION_MISMATCH', revision: 11,
      } }), resultResponse());
      bridge.handleResult(JSON.stringify({ id: currentRequest.id, result: {
        status: 'ready',
        revision: 12,
        viewport: 'desktop',
        viewportWidth: 1200,
        foldHeight: 800,
        items: [{ nodeId: 'hero', role: 'heading', name: 'Hello', place: 'in', box: { left: 10, top: 20, width: 200, height: 40 } }],
      } }), resultResponse());

      await rpcPromise;
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.writtenData.join(''))).toMatchObject({
        ok: true,
        result: {
          status: 'ready',
          revision: 12,
          items: [{ nodeId: 'hero', role: 'heading', name: 'Hello', place: 'in' }],
        },
      });
      stale.res.emit('close');
      current.res.emit('close');
    });

    it('does not fall back to a different project tab for project-scoped RPC', async () => {
      const other = createMockReqRes({ method: 'GET', url: '/bridge/events?websiteId=other-site' });
      bridge.handleEventsStream(other.req, other.res);

      await expect(bridge.sendToEditor('project.snapshot.changed', { projectId: 'target-site' }))
        .rejects.toThrow(/No editor tab connected for project "target-site"/);
      expect(other.res.writtenData).toHaveLength(1);
      other.res.emit('close');
    });

    it('rejects sendToEditor if editor returns an error', async () => {
      const { req, res } = createMockReqRes({ method: 'GET', url: '/bridge/events' });
      bridge.handleEventsStream(req, res);

      const sendPromise = bridge.sendToEditor('readFile', { path: 'nonexistent.tsx' });

      const resultRes = {
        statusCode: 200,
        headers: {} as Record<string, string>,
        setHeader() {},
        end: vi.fn(),
      };
      bridge.handleResult(
        JSON.stringify({ id: 1, error: 'File not found: nonexistent.tsx' }),
        resultRes
      );

      await expect(sendPromise).rejects.toThrow('File not found: nonexistent.tsx');
    });

    it('times out if editor does not respond', async () => {
      const { req, res } = createMockReqRes({ method: 'GET', url: '/bridge/events' });
      bridge.handleEventsStream(req, res);

      const sendPromise = bridge.sendToEditor('longTask', {}, 50);
      await expect(sendPromise).rejects.toThrow(/Timed out waiting for response/);
      expect(bridge.getPendingRequestCount()).toBe(0);
    });
  });

  describe('HTTP & Middleware handling', () => {
    it('binds the standalone HTTP bridge to loopback only', async () => {
      const server = bridge.startHttpServer(0);
      await new Promise<void>((resolve) => server.once('listening', resolve));

      expect((server.address() as AddressInfo).address).toBe('127.0.0.1');
    });

    it('recovers after a transient EADDRINUSE during a Vite restart', async () => {
      const blocker = http.createServer();
      await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
      const port = (blocker.address() as AddressInfo).port;
      const recoveringBridge = new McpBridge();
      const failedAttempt = recoveringBridge.startHttpServer(port);

      try {
        const bindError = await new Promise<NodeJS.ErrnoException>((resolve) => {
          failedAttempt.once('error', resolve);
        });
        expect(bindError.code).toBe('EADDRINUSE');

        await new Promise<void>((resolve, reject) => {
          blocker.close((error) => error ? reject(error) : resolve());
        });

        const deadline = Date.now() + 1500;
        let status: number | undefined;
        while (Date.now() < deadline) {
          status = await new Promise<number | undefined>((resolve) => {
            const request = http.get({ host: '127.0.0.1', port, path: '/api/mcp/status' }, (response) => {
              response.resume();
              resolve(response.statusCode);
            });
            request.once('error', () => resolve(undefined));
          });
          if (status === 200) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }

        expect(status).toBe(200);
      } finally {
        await recoveringBridge.stopHttpServer();
        await new Promise<void>((resolve) => blocker.close(() => resolve()));
      }
    });

    it('handles CORS OPTIONS request', async () => {
      const middleware = bridge.middleware();
      const { req, res } = createMockReqRes({
        method: 'OPTIONS',
        url: '/rpc',
        headers: { origin: 'http://localhost:3000' },
      });

      const next = vi.fn();
      await middleware(req, res, next);

      expect(res.statusCode).toBe(200);
      expect(res.headers['access-control-allow-origin']).toBe('http://localhost:3000');
      expect(res.ended).toBe(true);
      expect(next).not.toHaveBeenCalled();
    });

    it('handles /api/mcp/status endpoint', async () => {
      const middleware = bridge.middleware();
      const { req, res } = createMockReqRes({ method: 'GET', url: '/api/mcp/status' });

      const next = vi.fn();
      await middleware(req, res, next);

      expect(res.statusCode).toBe(200);
      const parsed = JSON.parse(res.writtenData.join(''));
      expect(parsed).toEqual({ ok: true, activeTabs: 0, pendingRequests: 0, activeTabsInfo: [] });
    });

    it('tracks active canvas tabs in getActiveCanvasTabs() and /api/mcp/status while excluding dashboard and closed tabs', async () => {
      const canvasA = createMockReqRes({ method: 'GET', url: '/bridge/events?websiteId=site-a' });
      const dashboard = createMockReqRes({ method: 'GET', url: '/bridge/events?role=dashboard' });
      const canvasB = createMockReqRes({ method: 'GET', url: '/bridge/events?websiteId=site-b&role=canvas' });
      bridge.handleEventsStream(canvasA.req, canvasA.res);
      bridge.handleEventsStream(dashboard.req, dashboard.res);
      bridge.handleEventsStream(canvasB.req, canvasB.res);

      expect(bridge.getActiveCanvasTabs()).toEqual([
        { websiteId: 'site-a', role: 'canvas' },
        { websiteId: 'site-b', role: 'canvas' },
      ]);

      const middleware = bridge.middleware();
      const { req, res } = createMockReqRes({ method: 'GET', url: '/api/mcp/status' });
      await middleware(req, res, vi.fn());
      expect(JSON.parse(res.writtenData.join(''))).toEqual({
        ok: true,
        activeTabs: 3,
        pendingRequests: 0,
        activeTabsInfo: [
          { websiteId: 'site-a', role: 'canvas' },
          { websiteId: 'site-b', role: 'canvas' },
        ],
      });

      canvasA.res.emit('close');
      expect(bridge.getActiveCanvasTabs()).toEqual([{ websiteId: 'site-b', role: 'canvas' }]);
      dashboard.res.emit('close');
      canvasB.req.emit('aborted');
      expect(bridge.getActiveCanvasTabs()).toEqual([]);
    });

    it('handles /rpc endpoint dispatching to editor', async () => {
      const { req: sseReq, res: sseRes } = createMockReqRes({ method: 'GET', url: '/bridge/events' });
      bridge.handleEventsStream(sseReq, sseRes);

      const middleware = bridge.middleware();
      const { req: rpcReq, res: rpcRes, bodyData } = createMockReqRes({
        method: 'POST',
        url: '/rpc',
        body: { method: 'getContext', params: {} },
      });

      const next = vi.fn();
      const endPromise = new Promise<void>((resolve) => {
        const origEnd = rpcRes.end;
        rpcRes.end = function (chunk?: string) {
          origEnd.call(this, chunk);
          resolve();
        };
      });

      middleware(rpcReq, rpcRes, next);

      // Emit data and end
      rpcReq.emit('data', Buffer.from(bodyData));
      rpcReq.emit('end');

      // Resolve from browser
      bridge.handleResult(
        JSON.stringify({ id: 1, result: { activeFilePath: 'app/page.client.tsx' } }),
        { statusCode: 200, headers: {}, setHeader() {}, end() {} }
      );

      await endPromise;
      expect(rpcRes.statusCode).toBe(200);
      const parsed = JSON.parse(rpcRes.writtenData.join(''));
      expect(parsed).toEqual({
        ok: true,
        result: { activeFilePath: 'app/page.client.tsx' },
      });
    });

    it('handles /rpc missing method error', async () => {
      const middleware = bridge.middleware();
      const { req, res, bodyData } = createMockReqRes({
        method: 'POST',
        url: '/rpc',
        body: {},
      });

      const next = vi.fn();
      const endPromise = new Promise<void>((resolve) => {
        const origEnd = res.end;
        res.end = function (chunk?: string) {
          origEnd.call(this, chunk);
          resolve();
        };
      });

      middleware(req, res, next);
      req.emit('data', Buffer.from(bodyData));
      req.emit('end');
      await endPromise;

      expect(res.statusCode).toBe(400);
      const parsed = JSON.parse(res.writtenData.join(''));
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toContain('Method is required');
    });

    it('passes unhandled routes through next()', async () => {
      const middleware = bridge.middleware();
      const { req, res } = createMockReqRes({ method: 'GET', url: '/api/projects' });

      const next = vi.fn();
      await middleware(req, res, next);

      expect(next).toHaveBeenCalled();
    });
  });

  describe('Legacy External MCP Removal Assertions', () => {
    it('verifies old stdio launcher and public tools dispatcher are removed', () => {
      expect((bridge as any).createMcpServer).toBeUndefined();
      expect((bridge as any).startStdio).toBeUndefined();
      expect((bridge as any).mcpServer).toBeUndefined();
    });

    it('ensures internal editor bridge communication remains operational', async () => {
      const { req, res } = createMockReqRes({ method: 'GET', url: '/bridge/events' });
      bridge.handleEventsStream(req, res);
      expect(bridge.getActiveClientCount()).toBe(1);

      const sendPromise = bridge.sendToEditor('testMethod', { foo: 'bar' });
      expect(bridge.getPendingRequestCount()).toBe(1);

      const resultRes = {
        statusCode: 200,
        headers: {} as Record<string, string>,
        setHeader() {},
        end() {},
      };
      bridge.handleResult(
        JSON.stringify({ id: 1, result: { success: true } }),
        resultRes
      );

      const result = await sendPromise;
      expect(result).toEqual({ success: true });
    });
  });

  describe('diffTurnChanges (pure Node-safe diff)', () => {
    const page = (inner: string) => `'use client';
export default function Page() {
  return (
    <div data-id="root" style={{ position: 'relative' }}>
      <style>{\`[data-id="css-only"] { color: red; }\`}</style>
      ${inner}
    </div>
  );
}`;

    it('detects added, removed, and changed JSX data-ids while ignoring <style> selectors', () => {
      const before = new Map([
        ['app/page.client.tsx', page('<h1 data-id="title" style={{ color: "black" }}>Hello</h1><p data-id="old">Bye</p>')],
        ['app/globals.css', ':root { --bg: #fff; }'],
      ]);
      const after = new Map([
        ['app/page.client.tsx', page('<h1 data-id="title" style={{ color: "blue" }}>Hello</h1><button data-id="cta">Go</button>')],
        ['app/globals.css', ':root { --bg: #000; }'],
      ]);

      const changes = diffTurnChanges(before, after);
      expect(changes).toEqual([
        { path: 'app/globals.css', addedIds: [], removedIds: [], changedIds: [] },
        { path: 'app/page.client.tsx', addedIds: ['cta'], removedIds: ['old'], changedIds: ['title'] },
      ]);
      expect(JSON.stringify(changes)).not.toContain('css-only');
    });

    it('detects text content changes on existing nodes and treats whitespace-only reformat as zero node changes', () => {
      const before = new Map([
        ['app/page.client.tsx', page('<h1 data-id="title">Old</h1><div data-id="box"></div>')],
      ]);
      const textEdited = new Map([
        ['app/page.client.tsx', page('<h1 data-id="title">New</h1><div data-id="box"></div>')],
      ]);
      expect(diffTurnChanges(before, textEdited)).toEqual([
        { path: 'app/page.client.tsx', addedIds: [], removedIds: [], changedIds: ['title'] },
      ]);

      const reformatted = new Map([
        ['app/page.client.tsx', page('<h1 data-id="title">Old</h1>\n<div data-id="box">\n</div>')],
      ]);
      expect(diffTurnChanges(before, reformatted)).toEqual([
        { path: 'app/page.client.tsx', addedIds: [], removedIds: [], changedIds: [] },
      ]);
    });

    it('excludes wrapper nodes from changedIds when editing JSX inside braced expressions while still detecting {title} and literal text edits', () => {
      const before = new Map([
        [
          'app/page.client.tsx',
          page(
            `<section data-id="cond-wrap">{cond && <Modal data-id="m" style={{ color: 'red' }} />}</section>` +
            `<ul data-id="list-wrap">{items.map((item) => <li data-id="item" style={{ fontSize: '14px' }}>{item.name}</li>)}</ul>` +
            `<h2 data-id="expr-title">{title}</h2>` +
            `<p data-id="lit-text">Initial copy</p>`,
          ),
        ],
      ]);
      const after = new Map([
        [
          'app/page.client.tsx',
          page(
            `<section data-id="cond-wrap">{cond && <Modal data-id="m" style={{ color: 'blue' }} />}</section>` +
            `<ul data-id="list-wrap">{items.map((item) => <li data-id="item" style={{ fontSize: '18px' }}>{item.name}</li>)}</ul>` +
            `<h2 data-id="expr-title">{subtitle}</h2>` +
            `<p data-id="lit-text">Updated copy</p>`,
          ),
        ],
      ]);

      const [change] = diffTurnChanges(before, after);
      expect(change).toEqual({
        path: 'app/page.client.tsx',
        addedIds: [],
        removedIds: [],
        changedIds: ['m', 'item', 'expr-title', 'lit-text'],
      });
      expect(change.changedIds).not.toContain('cond-wrap');
      expect(change.changedIds).not.toContain('list-wrap');
      expect(change.changedIds).not.toContain('root');
    });
  });

  describe('/api/agent/turn CLI prompt & turn_changes', () => {
    let tempDataDir: string;
    let prevDataDir: string | undefined;

    beforeEach(() => {
      prevDataDir = process.env.REVYME_DATA_DIR;
      tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revyme-mcp-bridge-turn-'));
      process.env.REVYME_DATA_DIR = tempDataDir;
    });

    afterEach(() => {
      if (prevDataDir === undefined) delete process.env.REVYME_DATA_DIR;
      else process.env.REVYME_DATA_DIR = prevDataDir;
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    });

    function parseSseFrames(chunks: string[]): any[] {
      return chunks
        .join('')
        .split('\n\n')
        .map((frame) => frame.split('\n').find((line) => line.startsWith('data: ')))
        .filter((line): line is string => Boolean(line))
        .map((line) => JSON.parse(line.slice('data: '.length)));
    }

    it('prepends SHARED_WRITER_DIRECTIVE and emits turn_changes before done when project files change', async () => {
      const projectId = 'proj-turn-changes';
      const beforePage = `<div data-id="root" style={{ position: 'relative' }}><h1 data-id="hero-title">Before</h1></div>`;
      const afterPage = `<div data-id="root" style={{ position: 'relative' }}><h1 data-id="hero-title">After</h1><button data-id="hero-cta">Click</button></div>`;
      saveProject(projectId, { files: { 'app/page.client.tsx': beforePage } }, 'Turn Test');

      let capturedArgs: string[] = [];
      const mockSpawn = vi.fn((_bin: string, args: string[]) => {
        capturedArgs = args;
        const cp = new EventEmitter() as any;
        cp.stdout = new EventEmitter();
        cp.stderr = new EventEmitter();
        cp.killed = false;
        cp.kill = vi.fn();

        queueMicrotask(() => {
          cp.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Updated hero.' } })}\n`));
          saveProject(projectId, { files: { 'app/page.client.tsx': afterPage } }, 'Turn Test', undefined, undefined, undefined, 2);
          cp.emit('close', 0);
        });
        return cp;
      });

      const turnBridge = new McpBridge({ requestTimeoutMs: 1000, spawn: mockSpawn as any });
      const middleware = turnBridge.middleware();
      const { req, res, bodyData } = createMockReqRes({
        method: 'POST',
        url: '/api/agent/turn',
        body: {
          websiteId: projectId,
          chatId: 'chat-turn-test-1',
          messages: [{ role: 'user', content: 'Update hero title and add CTA button' }],
        },
      });

      const ended = new Promise<void>((resolve) => {
        const origEnd = res.end;
        res.end = function (chunk?: string) {
          origEnd.call(this, chunk);
          resolve();
        };
      });

      middleware(req, res, vi.fn());
      req.emit('data', Buffer.from(bodyData));
      req.emit('end');
      await ended;

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      const promptArgIndex = capturedArgs.indexOf('-p');
      expect(promptArgIndex).toBeGreaterThanOrEqual(0);
      const effectivePrompt = capturedArgs[promptArgIndex + 1];
      expect(effectivePrompt).toContain(SHARED_WRITER_DIRECTIVE);
      expect(effectivePrompt).toContain('Update hero title and add CTA button');

      const events = parseSseFrames(res.writtenData);
      const turnChangesIdx = events.findIndex((ev) => ev.type === 'turn_changes');
      const doneIdx = events.findIndex((ev) => ev.type === 'done');
      expect(turnChangesIdx).toBeGreaterThanOrEqual(0);
      expect(doneIdx).toBeGreaterThan(turnChangesIdx);
      expect(events[turnChangesIdx].changes).toEqual([
        { path: 'app/page.client.tsx', addedIds: ['hero-cta'], removedIds: [], changedIds: ['hero-title'] },
      ]);
    });

    it('prepends SHARED_WRITER_DIRECTIVE on resumed turns and omits turn_changes when files are unchanged', async () => {
      const projectId = 'proj-turn-unchanged';
      const pageCode = `<div data-id="root" style={{ position: 'relative' }}><h1 data-id="hero-title">Same</h1></div>`;
      saveProject(projectId, { files: { 'app/page.client.tsx': pageCode } }, 'Unchanged Test');

      let capturedArgs: string[] = [];
      const mockSpawn = vi.fn((_bin: string, args: string[]) => {
        capturedArgs = args;
        const cp = new EventEmitter() as any;
        cp.stdout = new EventEmitter();
        cp.stderr = new EventEmitter();
        cp.killed = false;
        cp.kill = vi.fn();

        queueMicrotask(() => {
          cp.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Checked.' } })}\n`));
          cp.emit('close', 0);
        });
        return cp;
      });

      const turnBridge = new McpBridge({ requestTimeoutMs: 1000, spawn: mockSpawn as any });
      const middleware = turnBridge.middleware();
      const { req, res, bodyData } = createMockReqRes({
        method: 'POST',
        url: '/api/agent/turn',
        body: {
          websiteId: projectId,
          chatId: 'chat-turn-test-resumed',
          conversationId: 'existing-conv-123',
          messages: [{ role: 'user', content: 'Inspect the hero' }],
        },
      });

      const ended = new Promise<void>((resolve) => {
        const origEnd = res.end;
        res.end = function (chunk?: string) {
          origEnd.call(this, chunk);
          resolve();
        };
      });

      middleware(req, res, vi.fn());
      req.emit('data', Buffer.from(bodyData));
      req.emit('end');
      await ended;

      const promptArgIndex = capturedArgs.indexOf('-p');
      const effectivePrompt = capturedArgs[promptArgIndex + 1];
      expect(effectivePrompt).toContain(SHARED_WRITER_DIRECTIVE);
      expect(effectivePrompt).toContain('Inspect the hero');
      expect(capturedArgs).toContain('--conversation');
      expect(capturedArgs).toContain('existing-conv-123');

      const events = parseSseFrames(res.writtenData);
      expect(events.some((ev) => ev.type === 'turn_changes')).toBe(false);
      expect(events.some((ev) => ev.type === 'done')).toBe(true);
    });

    it('spawns agent inside isolated REVYME_DATA_DIR/worktrees cwd with guarded git shim on PATH and dynamic REVYME_BRANCH_ID', async () => {
      const projectId = 'proj-worktree-isolation';
      const mainPage = `<div data-id="root"><h1 data-id="title">Main</h1></div>`;
      const branchPage = `<div data-id="root"><h1 data-id="title">Feature Branch</h1></div>`;
      const slashBranchPage = `<div data-id="root"><h1 data-id="title">Slash Feature</h1></div>`;
      saveProject(
        projectId,
        {
          files: { 'app/page.client.tsx': mainPage },
          branches: {
            'feat-hero': { files: { 'app/page.client.tsx': branchPage } },
            'feat/hero': { files: { 'app/page.client.tsx': slashBranchPage } },
          },
        },
        'Worktree Isolation Test',
      );

      const capturedCalls: Array<{ args: string[]; opts: any }> = [];
      const mockSpawn = vi.fn((_bin: string, args: string[], opts: any) => {
        capturedCalls.push({ args, opts });
        const cp = new EventEmitter() as any;
        cp.stdout = new EventEmitter();
        cp.stderr = new EventEmitter();
        cp.killed = false;
        cp.kill = vi.fn();

        queueMicrotask(() => {
          cp.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Done.' } })}\n`));
          cp.emit('close', 0);
        });
        return cp;
      });

      const turnBridge = new McpBridge({ requestTimeoutMs: 1000, spawn: mockSpawn as any });
      const middleware = turnBridge.middleware();

      const runTurn = async (body: Record<string, any>) => {
        const { req, res, bodyData } = createMockReqRes({
          method: 'POST',
          url: '/api/agent/turn',
          body,
        });
        const ended = new Promise<void>((resolve) => {
          const origEnd = res.end;
          res.end = function (chunk?: string) {
            origEnd.call(this, chunk);
            resolve();
          };
        });
        middleware(req, res, vi.fn());
        req.emit('data', Buffer.from(bodyData));
        req.emit('end');
        await ended;
      };

      // 1. Default branchId -> 'main' (also verifies GIT_CONFIG_GLOBAL / GIT_CONFIG_SYSTEM are stripped)
      const prevGlobalCfg = process.env.GIT_CONFIG_GLOBAL;
      const prevSystemCfg = process.env.GIT_CONFIG_SYSTEM;
      process.env.GIT_CONFIG_GLOBAL = '/tmp/evil-global.gitconfig';
      process.env.GIT_CONFIG_SYSTEM = '/tmp/evil-system.gitconfig';
      try {
        await runTurn({
          websiteId: projectId,
          chatId: 'chat-wt-main',
          messages: [{ role: 'user', content: 'Check main' }],
        });
      } finally {
        if (prevGlobalCfg === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = prevGlobalCfg;
        if (prevSystemCfg === undefined) delete process.env.GIT_CONFIG_SYSTEM;
        else process.env.GIT_CONFIG_SYSTEM = prevSystemCfg;
      }

      // 2. Explicit branchId -> 'feat-hero'
      await runTurn({
        websiteId: projectId,
        branchId: 'feat-hero',
        chatId: 'chat-wt-feat',
        messages: [{ role: 'user', content: 'Check feat-hero' }],
      });

      expect(capturedCalls).toHaveLength(2);
      const expectedWorktreesRoot = path.resolve(tempDataDir, 'worktrees');
      const expectedShimDir = path.join(expectedWorktreesRoot, '.git-shim');

      const [mainCall, featCall] = capturedCalls;
      expect(mainCall.opts.cwd).toBe(path.join(expectedWorktreesRoot, projectId, 'main'));
      expect(mainCall.opts.cwd).not.toBe(process.cwd());
      expect(fs.existsSync(path.join(mainCall.opts.cwd, '.git'))).toBe(true);
      expect(fs.readFileSync(path.join(mainCall.opts.cwd, 'app/page.client.tsx'), 'utf8')).toBe(mainPage);
      expect(mainCall.opts.env.REVYME_BRANCH_ID).toBe('main');
      expect(mainCall.opts.env.GIT_CONFIG_GLOBAL).toBeUndefined();
      expect(mainCall.opts.env.GIT_CONFIG_SYSTEM).toBeUndefined();
      expect(mainCall.opts.env.PATH.split(path.delimiter)[0]).toBe(expectedShimDir);
      expect(fs.existsSync(path.join(expectedShimDir, 'git'))).toBe(true);

      expect(featCall.opts.cwd).toBe(path.join(expectedWorktreesRoot, projectId, 'feat-hero'));
      expect(featCall.opts.cwd).not.toBe(process.cwd());
      expect(fs.readFileSync(path.join(featCall.opts.cwd, 'app/page.client.tsx'), 'utf8')).toBe(branchPage);
      expect(featCall.opts.env.REVYME_BRANCH_ID).toBe('feat-hero');
      expect(featCall.opts.env.PATH.split(path.delimiter)[0]).toBe(expectedShimDir);
      expect(featCall.opts.env.GIT_CEILING_DIRECTORIES).toContain(expectedWorktreesRoot);
      const featPrompt = featCall.args[featCall.args.indexOf('-p') + 1];
      expect(featPrompt).toContain('- Active Branch: feat-hero');

      // 3. Slash branchId ('feat/hero') preserves logical REVYME_BRANCH_ID & prompt while sanitizing cwd folder
      await runTurn({
        websiteId: projectId,
        branchId: 'feat/hero',
        chatId: 'chat-wt-slash-feat',
        messages: [{ role: 'user', content: 'Check feat/hero' }],
      });

      expect(capturedCalls).toHaveLength(3);
      const slashCall = capturedCalls[2];
      expect(slashCall.opts.cwd).toBe(path.join(expectedWorktreesRoot, projectId, 'feat_hero'));
      expect(fs.readFileSync(path.join(slashCall.opts.cwd, 'app/page.client.tsx'), 'utf8')).toBe(slashBranchPage);
      expect(slashCall.opts.env.REVYME_BRANCH_ID).toBe('feat/hero');
      expect(slashCall.opts.env.GIT_CEILING_DIRECTORIES).toContain(expectedWorktreesRoot);
      const slashPrompt = slashCall.args[slashCall.args.indexOf('-p') + 1];
      expect(slashPrompt).toContain('- Active Branch: feat/hero');
    });

    it('unwraps call_mcp_tool JSON-string parameters and propagates ERROR / ok:false tool_result failures', async () => {
      const projectId = 'proj-tool-err';
      saveProject(projectId, { files: { 'app/page.client.tsx': `<div data-id="root" />` } }, 'Err Test');

      const mockSpawn = vi.fn((_bin: string, _args: string[]) => {
        const cp = new EventEmitter() as any;
        cp.stdout = new EventEmitter();
        cp.stderr = new EventEmitter();
        cp.killed = false;
        cp.kill = vi.fn();

        queueMicrotask(() => {
          cp.stdout.emit('data', Buffer.from(`${JSON.stringify({
            event: 'step_update',
            step_update: {
              step_index: 1,
              step_type: 'tool',
              state: 'ACTIVE',
              tool_name: 'call_mcp_tool',
              tool_info: {
                name: 'call_mcp_tool',
                parameters: {
                  ServerName: '"revyme-builder"',
                  ToolName: '"fragments_insert"',
                  Arguments: JSON.stringify({ targetId: 'p-1', fragment: '<button />' }),
                },
              },
            },
          })}\n`));
          cp.stdout.emit('data', Buffer.from(`${JSON.stringify({
            event: 'step_update',
            step_update: {
              step_index: 1,
              step_type: 'tool',
              state: 'ERROR',
              error: 'tool execution failed',
              tool_name: 'call_mcp_tool',
              tool_info: {
                name: 'call_mcp_tool',
                parameters: { ToolName: 'fragments_insert', Arguments: {} },
                output: JSON.stringify({ ok: false, error: { message: 'boom' } }),
              },
            },
          })}\n`));
          cp.emit('close', 0);
        });
        return cp;
      });

      const turnBridge = new McpBridge({ requestTimeoutMs: 1000, spawn: mockSpawn as any });
      const middleware = turnBridge.middleware();
      const { req, res, bodyData } = createMockReqRes({
        method: 'POST',
        url: '/api/agent/turn',
        body: { websiteId: projectId, chatId: 'chat-tool-err', messages: [{ role: 'user', content: 'Add button' }] },
      });

      const ended = new Promise<void>((resolve) => {
        const origEnd = res.end;
        res.end = function (chunk?: string) {
          origEnd.call(this, chunk);
          resolve();
        };
      });
      middleware(req, res, vi.fn());
      req.emit('data', Buffer.from(bodyData));
      req.emit('end');
      await ended;

      const events = parseSseFrames(res.writtenData);
      const toolCall = events.find((e) => e.type === 'tool_call');
      const toolResult = events.find((e) => e.type === 'tool_result');
      expect(toolCall?.name).toBe('fragments_insert');
      expect(toolCall?.input).toEqual({ targetId: 'p-1', fragment: '<button />' });
      expect(toolResult?.ok).toBe(false);
    });

    describe('local engines (OpenCode, Mistral Vibe)', () => {
      let tempDataDir: string;
      let prevDataDir: string | undefined;

      beforeEach(() => {
        prevDataDir = process.env.REVYME_DATA_DIR;
        tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revyme-mcp-bridge-engine-'));
        process.env.REVYME_DATA_DIR = tempDataDir;
      });

      afterEach(() => {
        if (prevDataDir === undefined) delete process.env.REVYME_DATA_DIR;
        else process.env.REVYME_DATA_DIR = prevDataDir;
        fs.rmSync(tempDataDir, { recursive: true, force: true });
      });

      /** The CLI the builder serves MCP from — absent on a machine that has
       *  not built it, so the test points the bridge at one it wrote. */
      function fakeCliEntry() {
        const entry = path.join(tempDataDir, 'cli', 'main.js');
        fs.mkdirSync(path.dirname(entry), { recursive: true });
        fs.writeFileSync(entry, '');
        return entry;
      }

      const engines = (names: string[]) => (name: string) => (names.includes(name) ? { command: `C:\\cli\\${name}.exe`, args: [] } : null);

      async function runTurn(spawnFn: any, resolve: (name: string) => CliCommand | null, body: Record<string, unknown>) {
        const turnBridge = new McpBridge({ requestTimeoutMs: 1000, spawn: spawnFn, resolveCli: resolve, resolveMcpCliEntry: fakeCliEntry });
        const middleware = turnBridge.middleware();
        const { req, res, bodyData } = createMockReqRes({ method: 'POST', url: '/api/agent/turn', body });
        const ended = new Promise<void>((resolve) => {
          const origEnd = res.end;
          res.end = function (chunk?: string) {
            origEnd.call(this, chunk);
            resolve();
          };
        });
        middleware(req, res, vi.fn());
        req.emit('data', Buffer.from(bodyData));
        req.emit('end');
        await ended;
        return parseSseFrames(res.writtenData);
      }

      it('lists the engines whose CLI is installed, next to the credits service', () => {
        const turnBridge = new McpBridge({ requestTimeoutMs: 1000, resolveCli: engines(['opencode']) });
        const { req, res } = createMockReqRes({ method: 'GET', url: '/api/agent/engines' });
        turnBridge.middleware()(req, res, vi.fn());
        expect(JSON.parse(res.writtenData.join('')).engines).toEqual(['revyme', 'opencode', 'agy', 'claude-cli', 'codex']);
      });

      it('OpenCode: runs `opencode run --format json` on the chosen model, in a worktree whose config points at the MCP server', async () => {
        const projectId = 'proj-opencode';
        saveProject(projectId, { files: { 'app/page.client.tsx': `<div data-id="root" />` } }, 'OpenCode Test');
        let call: { bin: string; args: string[]; opts: any } | undefined;
        const mockSpawn = vi.fn((bin: string, args: string[], opts: any) => {
          call = { bin, args, opts };
          const cp = new EventEmitter() as any;
          cp.stdout = new EventEmitter();
          cp.stderr = new EventEmitter();
          cp.killed = false;
          cp.kill = vi.fn();
          queueMicrotask(() => {
            const line = (ev: unknown) => `${JSON.stringify(ev)}\n`;
            cp.stdout.emit('data', Buffer.from(
              line({ type: 'step_start', sessionID: 'ses_oc_1', part: { type: 'step-start' } })
              + line({ type: 'text', sessionID: 'ses_oc_1', part: { type: 'text', text: 'Hero updated.' } })
              + line({ type: 'tool_use', sessionID: 'ses_oc_1', part: { type: 'tool', id: 'call_1', tool: 'execute', state: { status: 'completed', input: { code: 'tools["revyme-builder"].styles_set({nodeId:"hero"})' }, output: '{"ok":true}' } } }),
            ));
            cp.emit('close', 0);
          });
          return cp;
        });

        const events = await runTurn(
          mockSpawn as any,
          engines(['opencode']),
          { websiteId: projectId, chatId: 'chat-oc', provider: 'opencode', model: 'mistral/zai-glm-5-4', messages: [{ role: 'user', content: 'Make the hero blue' }] },
        );

        expect(call!.bin).toBe('C:\\cli\\opencode.exe');
        expect(call!.args.slice(0, 6)).toEqual(['run', '--format', 'json', '--auto', '--model', 'mistral/zai-glm-5-4']);
        // The message is last and is the whole prompt, with the engine's own form of an MCP call in it.
        const prompt = call!.args[call!.args.length - 1];
        expect(prompt).toContain('Make the hero blue');
        expect(prompt).toContain('tools["revyme-builder"].fragments_insert(');
        expect(prompt).not.toContain('call_mcp_tool');
        expect(call!.args).not.toContain('--effort');

        // The worktree the agent runs in is pointed at this project's MCP server.
        const config = JSON.parse(fs.readFileSync(path.join(call!.opts.cwd, '.opencode', 'opencode.json'), 'utf8'));
        expect(config.mcp.servers['revyme-builder'].command[0]).toBe(process.execPath);
        expect(config.mcp.servers['revyme-builder'].environment).toMatchObject({ REVYME_PROJECT_ID: projectId, REVYME_BRANCH_ID: 'main' });

        expect(events.filter((e) => e.type === 'text').map((e) => e.text)).toEqual(['Hero updated.']);
        const tool = events.find((e) => e.type === 'tool_call');
        expect(tool?.name).toBe('revyme-builder.styles_set');
        expect(events.find((e) => e.type === 'tool_result')).toMatchObject({ id: 'call_1', ok: true });
        // The session is remembered for the chat, and said once.
        expect(events.filter((e) => e.type === 'conversation_id')).toEqual([{ type: 'conversation_id', conversationId: 'ses_oc_1' }]);
        expect(events[events.length - 1].type).toBe('done');
      });

      it('Vibe: runs `vibe --prompt --output streaming` with the model asked for, and reads its history entries', async () => {
        const projectId = 'proj-vibe';
        saveProject(projectId, { files: { 'app/page.client.tsx': `<div data-id="root" />` } }, 'Vibe Test');
        let call: { bin: string; args: string[]; opts: any } | undefined;
        const mockSpawn = vi.fn((bin: string, args: string[], opts: any) => {
          call = { bin, args, opts };
          const cp = new EventEmitter() as any;
          cp.stdout = new EventEmitter();
          cp.stderr = new EventEmitter();
          cp.killed = false;
          cp.kill = vi.fn();
          queueMicrotask(() => {
            const entry = { sessionId: 'vibe-s-1', generationStatus: 'completed', outcome: { type: 'committed' } };
            cp.stdout.emit('data', Buffer.from(
              `${JSON.stringify({ ...entry, type: 'message', role: 'user', content: [{ type: 'text', text: 'Hi' }] })}\n`
              + `${JSON.stringify({ ...entry, type: 'reasoning', text: 'Thinking.' })}\n`,
            ));
            cp.emit('close', 0);
          });
          return cp;
        });

        const events = await runTurn(
          mockSpawn as any,
          engines(['vibe']),
          { websiteId: projectId, chatId: 'chat-vibe', provider: 'vibe', model: 'mistral-large-4-0', messages: [{ role: 'user', content: 'Say hi' }] },
        );

        expect(call!.bin).toBe('C:\\cli\\vibe.exe');
        expect(call!.args.slice(0, 6)).toEqual(['--prompt', expect.stringContaining('Say hi'), '--output', 'streaming', '--auto-approve', '--trust']);
        expect(call!.args[call!.args.indexOf('--model') + 1]).toBe('mistral-large-4-0');
        const prompt = call!.args[call!.args.indexOf('--prompt') + 1];
        expect(prompt).toContain('Say hi');
        expect(prompt).toContain('tools.mcp_revyme_builder.fragments_insert(');
        expect(prompt).not.toContain('call_mcp_tool');
        expect(fs.readFileSync(path.join(call!.opts.cwd, '.vibe', 'config.toml'), 'utf8')).toContain('name = "revyme-builder"');
        // The prompt is not echoed back as the reply.
        expect(events.filter((e) => e.type === 'text')).toEqual([]);
        expect(events.find((e) => e.type === 'reasoning' && e.text === 'Thinking.')).toBeTruthy();
        expect(events.filter((e) => e.type === 'conversation_id')).toEqual([{ type: 'conversation_id', conversationId: 'vibe-s-1' }]);
      });

      it('the second turn of a chat resumes the session ITS engine left — never an id the chat carries from another engine', async () => {
        const projectId = 'proj-resume';
        saveProject(projectId, { files: { 'app/page.client.tsx': `<div data-id="root" />` } }, 'Resume Test');
        const calls: string[][] = [];
        const mockSpawn = vi.fn((_bin: string, a: string[]) => {
          calls.push(a);
          const cp = new EventEmitter() as any;
          cp.stdout = new EventEmitter();
          cp.stderr = new EventEmitter();
          cp.killed = false;
          cp.kill = vi.fn();
          queueMicrotask(() => {
            cp.stdout.emit('data', Buffer.from(`${JSON.stringify({ type: 'step_start', sessionID: 'ses_mine', part: { type: 'step-start' } })}\n`));
            cp.emit('close', 0);
          });
          return cp;
        });
        const chatId = `chat-resume-${Date.now()}`;
        // The chat still carries a session id from a turn on another engine.
        const first = await runTurn(mockSpawn as any, engines(['opencode']), {
          websiteId: projectId, chatId, provider: 'opencode', model: 'mistral/x', conversationId: 'foreign-session', messages: [{ role: 'user', content: 'Again' }],
        });
        expect(calls[0]).not.toContain('--session');
        expect(first.find((e) => e.type === 'conversation_id')?.conversationId).toBe('ses_mine');
        // The same chat on Vibe has no session of its own yet.
        const vibe = vi.fn((_bin: string, a: string[]) => {
          calls.push(a);
          const cp = new EventEmitter() as any;
          cp.stdout = new EventEmitter();
          cp.stderr = new EventEmitter();
          cp.killed = false;
          cp.kill = vi.fn();
          queueMicrotask(() => { cp.emit('close', 0); });
          return cp;
        });
        await runTurn(vibe as any, engines(['opencode', 'vibe']), {
          websiteId: projectId, chatId, provider: 'vibe', model: 'mistral-large-4-0', messages: [{ role: 'user', content: 'Again' }],
        });
        expect(calls[1]).not.toContain('--resume');
        expect(calls[1]).toContain('--model'); // a new session takes the model
        // Back on OpenCode: its own session resumes.
        await runTurn(mockSpawn as any, engines(['opencode']), {
          websiteId: projectId, chatId, provider: 'opencode', model: 'mistral/x', messages: [{ role: 'user', content: 'Again' }],
        });
        expect(calls[2][calls[2].indexOf('--session') + 1]).toBe('ses_mine');
        // A piped stdin is closed: OpenCode reads one to the end before it starts.
        expect(mockSpawn.mock.results.every((r) => (r.value as any).stdin === undefined)).toBe(true);
      });

      it('an engine that dies before answering reports it; one whose CLI is missing says so without spawning', async () => {
        const projectId = 'proj-died';
        saveProject(projectId, { files: { 'app/page.client.tsx': `<div data-id="root" />` } }, 'Died Test');
        const dying = vi.fn(() => {
          const cp = new EventEmitter() as any;
          cp.stdout = new EventEmitter();
          cp.stderr = new EventEmitter();
          cp.killed = false;
          cp.kill = vi.fn();
          queueMicrotask(() => { cp.emit('close', 2); });
          return cp;
        });
        const died = await runTurn(dying as any, engines(['vibe']), {
          websiteId: projectId, chatId: 'chat-died', provider: 'vibe', messages: [{ role: 'user', content: 'Hi' }],
        });
        expect(died.find((e) => e.type === 'error')).toMatchObject({ message: 'vibe exited with code 2 before answering.' });
        expect(died[died.length - 1].type).toBe('done');

        const missing = vi.fn();
        const notInstalled = await runTurn(missing as any, engines([]), {
          websiteId: projectId, chatId: 'chat-missing', provider: 'opencode', messages: [{ role: 'user', content: 'Hi' }],
        });
        expect(missing).not.toHaveBeenCalled();
        expect(notInstalled.find((e) => e.type === 'error')?.message).toContain('opencode CLI is not on PATH');
      });
    });
  });

  describe('notifyDashboards', () => {
    it('broadcasts JSON-RPC 2.0 SSE events only to role=dashboard clients and never throws on broken writes', () => {
      const dash1 = createMockReqRes({ method: 'GET', url: '/bridge/events?role=dashboard' });
      const dashBroken = createMockReqRes({ method: 'GET', url: '/bridge/events?role=dashboard' });
      const canvas = createMockReqRes({ method: 'GET', url: '/bridge/events?role=canvas&websiteId=site-1' });

      bridge.handleEventsStream(dash1.req, dash1.res);
      bridge.handleEventsStream(dashBroken.req, dashBroken.res);
      bridge.handleEventsStream(canvas.req, canvas.res);

      dashBroken.res.write = () => {
        throw new Error('stream destroyed');
      };

      const sent = bridge.notifyDashboards('workspaceSynced', { synced: true, projectsCount: 3 });
      expect(sent).toBe(1);

      expect(dash1.res.writtenData).toHaveLength(2);
      expect(dash1.res.writtenData[1]).toBe(
        `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'workspaceSynced', params: { synced: true, projectsCount: 3 } })}\n\n`
      );
      expect(canvas.res.writtenData).toHaveLength(1);

      dash1.res.emit('close');
      dashBroken.res.emit('close');
      canvas.res.emit('close');
    });
  });
});
