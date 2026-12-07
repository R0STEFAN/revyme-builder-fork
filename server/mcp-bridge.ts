import http from 'node:http';
import path from 'node:path';
import { exec, spawn } from 'node:child_process';
import fs from 'node:fs';
import { listProjects, getProject } from './storage';
import { writeJsonAtomicSync } from './fs-atomic';
import {
  buildGitCeilingDirectories,
  ensureGuardedGitShimDir,
  ensureProjectWorktree,
  resolveWorktreesRoot,
  sanitizePathSegment,
} from './git/worktree-manager';
import { SHARED_WRITER_DIRECTIVE, composeSystemInstructions } from '../src/ai/instructions/index';
import {
  detectLocalEngines,
  isLocalEngine,
  mcpCallHint,
  openCodeCatalog,
  openCodeRunArgs,
  readVibeCatalog,
  resolveCli,
  resolveRevymeCliEntry,
  translateAgentOutput,
  vibeRunArgs,
  writeOpenCodeProjectConfig,
  writeVibeProjectConfig,
  type AgentHarness,
  type BridgeEvent,
  type CliCommand,
  type EngineModel,
  type EngineVendor,
  type McpServerProcess,
} from './agent-engines';

export interface TurnFileChange {
  path: string;
  addedIds: string[];
  removedIds: string[];
  changedIds: string[];
}

function advancePastQuoted(code: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (quote === '`' && ch === '$' && code[i + 1] === '{') {
      i = advancePastBraced(code, i + 1);
      continue;
    }
    if (ch === quote) return i + 1;
    i++;
  }
  return code.length;
}

function advancePastBraced(code: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i = advancePastQuoted(code, i, ch);
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      const nl = code.indexOf('\n', i + 2);
      i = nl === -1 ? code.length : nl + 1;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      i = end === -1 ? code.length : end + 2;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth <= 0) return i + 1;
    }
    i++;
  }
  return code.length;
}

function bracedHasJsxTag(code: string, start: number, end: number): boolean {
  let i = start + 1;
  while (i < end - 1) {
    const ch = code[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i = advancePastQuoted(code, i, ch);
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      const nl = code.indexOf('\n', i + 2);
      i = nl === -1 ? end : nl + 1;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const close = code.indexOf('*/', i + 2);
      i = close === -1 ? end : close + 2;
      continue;
    }
    if (ch === '<' && /[A-Za-z/>]/.test(code[i + 1] ?? '')) {
      return true;
    }
    i++;
  }
  return false;
}

/**
 * Pure Node-safe extractor mapping JSX `data-id` attributes to a normalized
 * opening-tag + immediate-text signature. Never uses Babel or browser/Jotai code.
 */
function extractJsxDataIdSignatures(code: string | undefined): Map<string, string> {
  const result = new Map<string, string>();
  if (!code) return result;

  let i = 0;
  while (i < code.length) {
    const lt = code.indexOf('<', i);
    if (lt === -1) break;

    if (/^<style(?=[\s>])/i.test(code.slice(lt))) {
      const closeStyle = code.indexOf('</style>', lt + 6);
      i = closeStyle === -1 ? lt + 6 : closeStyle + 8;
      continue;
    }

    const tagMatch = /^<([A-Za-z][A-Za-z0-9_.:-]*)/.exec(code.slice(lt));
    if (!tagMatch) {
      i = lt + 1;
      continue;
    }

    let pos = lt + tagMatch[0].length;
    let foundDataId: string | null = null;
    let closed = false;

    while (pos < code.length) {
      const ch = code[pos];
      if (ch === "'" || ch === '"') {
        pos = advancePastQuoted(code, pos, ch);
        continue;
      }
      if (ch === '{') {
        pos = advancePastBraced(code, pos);
        continue;
      }
      if (ch === '>') {
        closed = true;
        break;
      }
      if (
        code.startsWith('data-id', pos) &&
        (pos === lt + tagMatch[0].length || /\s/.test(code[pos - 1]))
      ) {
        let p = pos + 'data-id'.length;
        while (p < code.length && /\s/.test(code[p])) p++;
        if (code[p] === '=') {
          p++;
          while (p < code.length && /\s/.test(code[p])) p++;
          const q = code[p];
          if (q === '"' || q === "'") {
            const endQ = advancePastQuoted(code, p, q);
            foundDataId = code.slice(p + 1, Math.max(p + 1, endQ - 1));
            pos = endQ;
            continue;
          }
        }
      }
      pos++;
    }

    if (!closed) {
      i = lt + 1;
      continue;
    }

    const tagSlice = code.slice(lt, pos + 1);
    const beforeGt = code.slice(lt, pos).trimEnd();
    const selfClosing = beforeGt.endsWith('/');

    if (foundDataId) {
      let immediateText = '';
      if (!selfClosing) {
        const chunks: string[] = [];
        let segStart = pos + 1;
        let tPos = pos + 1;
        while (tPos < code.length) {
          const ch = code[tPos];
          if (ch === '{') {
            const nextPos = advancePastBraced(code, tPos);
            if (bracedHasJsxTag(code, tPos, nextPos)) {
              chunks.push(code.slice(segStart, tPos));
              segStart = nextPos;
            }
            tPos = nextPos;
            continue;
          }
          if (ch === '<') break;
          tPos++;
        }
        chunks.push(code.slice(segStart, tPos));
        immediateText = chunks.join(' ');
      }
      const signature = `${tagSlice.replace(/\s+/g, ' ').trim()}|${immediateText.replace(/\s+/g, ' ').trim()}`;
      const prev = result.get(foundDataId);
      result.set(foundDataId, prev === undefined ? signature : `${prev}\n${signature}`);
    }

    i = pos + 1;
  }

  return result;
}

export function snapshotProjectFiles(projectId: string, branchId = 'main'): Map<string, string> {
  const files = new Map<string, string>();
  if (!projectId) return files;
  try {
    const record = getProject(projectId);
    const branchFiles = branchId && branchId !== 'main'
      ? record?.data?.branches?.[branchId]?.files
      : undefined;
    if (branchFiles && typeof branchFiles === 'object') {
      for (const [filePath, content] of Object.entries(branchFiles)) {
        if (!filePath.startsWith('_meta/') && typeof content === 'string') {
          files.set(filePath, content);
        }
      }
      const mainFiles = record?.data?.files;
      if (mainFiles && typeof mainFiles === 'object') {
        for (const [filePath, content] of Object.entries(mainFiles)) {
          if (filePath.startsWith('_meta/') && typeof content === 'string') {
            files.set(filePath, content);
          }
        }
      }
    } else {
      const rawFiles = record?.data?.files;
      if (rawFiles && typeof rawFiles === 'object') {
        for (const [filePath, content] of Object.entries(rawFiles)) {
          if (typeof content === 'string') {
            files.set(filePath, content);
          }
        }
      }
    }
  } catch {
    // Snapshot failure must never abort a turn
  }
  return files;
}

export function diffTurnChanges(
  before: Map<string, string>,
  after: Map<string, string>,
): TurnFileChange[] {
  const paths = new Set<string>([...before.keys(), ...after.keys()]);
  const changes: TurnFileChange[] = [];

  for (const filePath of [...paths].sort()) {
    const beforeCode = before.get(filePath);
    const afterCode = after.get(filePath);
    if (beforeCode === afterCode) continue;

    if (!/\.(tsx|jsx)$/i.test(filePath)) {
      changes.push({ path: filePath, addedIds: [], removedIds: [], changedIds: [] });
      continue;
    }

    const beforeIds = extractJsxDataIdSignatures(beforeCode);
    const afterIds = extractJsxDataIdSignatures(afterCode);
    const addedIds: string[] = [];
    const removedIds: string[] = [];
    const changedIds: string[] = [];

    for (const [id, sig] of afterIds) {
      const prevSig = beforeIds.get(id);
      if (prevSig === undefined) addedIds.push(id);
      else if (prevSig !== sig) changedIds.push(id);
    }
    for (const id of beforeIds.keys()) {
      if (!afterIds.has(id)) removedIds.push(id);
    }

    changes.push({ path: filePath, addedIds, removedIds, changedIds });
  }

  return changes;
}

export function assertProjectScopedPath(filePath: unknown): void {
  const p = String(filePath ?? '').trim();
  if (!p) throw new Error('Path cannot be empty.');
  if (p.startsWith('/') || p.startsWith('\\') || /^[a-zA-Z]:/.test(p) || p.includes('..') || p.includes('\0')) {
    throw new Error(`Access denied: Path "${p}" is outside the active project. MCP tools are strictly restricted to files within the active project.`);
  }
}

export function getRecentBuilderUrl(baseOrigin = 'http://localhost:3333'): string {
  try {
    const list = listProjects();
    const valid = (list || []).filter((p) => !p.id.startsWith('test-') && !p.id.includes('fifo'));
    if (valid.length > 0 && valid[0]?.id) {
      const prefix = baseOrigin ? `${baseOrigin.replace(/\/+$/, '')}` : '';
      return `${prefix}/builder/${encodeURIComponent(valid[0].id)}`;
    }
  } catch {
    // If data dir does not exist or storage cannot be read
  }
  const prefix = baseOrigin ? `${baseOrigin.replace(/\/+$/, '')}` : '';
  return prefix ? `${prefix}/dashboard` : '/dashboard';
}

export function openBrowserUrl(url: string): Promise<void> {
  return new Promise((resolve) => {
    let cmd = '';
    if (process.platform === 'win32') {
      cmd = `start "" "${url}"`;
    } else if (process.platform === 'darwin') {
      cmd = `open "${url}"`;
    } else {
      cmd = `xdg-open "${url}"`;
    }
    exec(cmd, (err) => {
      if (err) {
        console.warn(`[Revyme Bridge] Failed to launch browser: ${err.message}`);
      }
      resolve();
    });
  });
}

export interface PendingRequest {
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
  timer: NodeJS.Timeout;
}

export interface McpBridgeOptions {
  port?: number;
  host?: string;
  requestTimeoutMs?: number;
  spawn?: typeof spawn;
  /** Where a local engine's CLI is (agent-engines.ts resolveCli). */
  resolveCli?: (name: string) => CliCommand | null;
  /** The builder's CLI entry, which serves the MCP tools (resolveRevymeCliEntry). */
  resolveMcpCliEntry?: () => string | null;
}

export interface ActiveCanvasTab {
  websiteId: string;
  role: string;
}

export class McpBridge {
  private sseClients = new Set<http.ServerResponse>();
  private clientMeta = new Map<http.ServerResponse, { role: string; websiteId?: string }>();
  private pendingRequests = new Map<string | number, PendingRequest>();
  private reqSeq = 0;
  private httpServer: http.Server | null = null;
  private httpServerRetryTimer: NodeJS.Timeout | null = null;
  private httpServerRetryAttempts = 0;
  private port: number;
  private host: string;
  private requestTimeoutMs: number;
  private spawnFn: typeof spawn;
  private resolveCliFn: (name: string) => CliCommand | null;
  private resolveMcpCliEntryFn: () => string | null;

  private static readonly MAX_HTTP_SERVER_RETRIES = 10;
  private static readonly HTTP_SERVER_RETRY_DELAY_MS = 100;

  constructor(options?: McpBridgeOptions) {
    this.port = options?.port ?? 8082;
    this.host = options?.host ?? '127.0.0.1';
    this.requestTimeoutMs = options?.requestTimeoutMs ?? 45000;
    this.spawnFn = options?.spawn ?? spawn;
    this.resolveCliFn = options?.resolveCli ?? resolveCli;
    this.resolveMcpCliEntryFn = options?.resolveMcpCliEntry ?? resolveRevymeCliEntry;
  }

  public getActiveClientCount(): number {
    return this.sseClients.size;
  }

  public getPendingRequestCount(): number {
    return this.pendingRequests.size;
  }

  public getActiveCanvasTabs(): ActiveCanvasTab[] {
    const tabs: ActiveCanvasTab[] = [];
    for (const client of this.sseClients) {
      const meta = this.clientMeta.get(client);
      if (meta && meta.role !== 'dashboard' && meta.websiteId) {
        tabs.push({ websiteId: meta.websiteId, role: meta.role });
      }
    }
    return tabs;
  }

  /**
   * Dispatch an RPC method to the connected browser editor via SSE
   */
  public async sendToEditor(method: string, params: any = {}, timeoutMs?: number): Promise<any> {
    const targetWebsiteId = typeof params?.projectId === 'string' ? params.projectId : null;
    const matchingCanvasClients = () => Array.from(this.sseClients).filter((c) => {
      const meta = this.clientMeta.get(c);
      return meta?.role !== 'dashboard' && (!targetWebsiteId || meta?.websiteId === targetWebsiteId);
    });
    let canvasClients = matchingCanvasClients();
    const dashboardClients = Array.from(this.sseClients).filter(
      (c) => this.clientMeta.get(c)?.role === 'dashboard'
    );

    // If no canvas tab is connected but a dashboard tab is open, ask it to navigate to the builder
    if (!targetWebsiteId && canvasClients.length === 0 && dashboardClients.length > 0) {
      const recentUrl = getRecentBuilderUrl('');
      console.warn(`[Revyme Bridge] Browser tab is on dashboard. Auto-navigating to ${recentUrl}...`);
      const navPayload = JSON.stringify({
        id: 0,
        method: 'navigateToBuilder',
        params: { url: recentUrl },
      });
      for (const dc of dashboardClients) {
        try {
          dc.write(`data: ${navPayload}\n\n`);
        } catch {
          // ignore
        }
      }
      const navWaitStart = Date.now();
      while (Date.now() - navWaitStart < 8000) {
        canvasClients = matchingCanvasClients();
        if (canvasClients.length > 0) break;
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    if (canvasClients.length === 0) {
      if (targetWebsiteId) {
        throw new Error(`No editor tab connected for project "${targetWebsiteId}"`);
      }
      // If this process has no direct SSE clients connected, try forwarding to running bridge HTTP endpoint
      const endpoints = Array.from(new Set([
        `http://localhost:${this.port}/rpc`,
        `http://localhost:3333/rpc`,
      ]));

      for (const endpoint of endpoints) {
        try {
          const timeout = timeoutMs ?? this.requestTimeoutMs;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeout);
          const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ method, params }),
            signal: controller.signal,
          });
          clearTimeout(timer);
          if (res.ok) {
            const data: any = await res.json();
            if (data.ok) return data.result;
            if (data.error) throw new Error(data.error);
          }
        } catch (fetchErr: any) {
          if (fetchErr.name === 'AbortError') {
            throw new Error(`Timed out waiting for response from Revyme editor (method: ${method})`);
          }
          if (fetchErr.message && !fetchErr.message.includes('fetch failed') && !fetchErr.message.includes('ECONNREFUSED')) {
            throw fetchErr;
          }
        }
      }

      const recentUrl = getRecentBuilderUrl('http://localhost:3333');
      throw new Error(
        'Revyme editor is not connected (0 active canvas browser tabs). ' +
        `Open ${recentUrl} in your browser (not /dashboard). ` +
        'Or launch the editor automatically.'
      );
    }

    const id = ++this.reqSeq;
    const payload = JSON.stringify({ id, method, params });

    return new Promise((resolve, reject) => {
      const ms = timeoutMs ?? this.requestTimeoutMs;
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Timed out waiting for response from Revyme editor (method: ${method})`));
      }, ms);

      this.pendingRequests.set(id, { resolve, reject, timer });

      for (const client of canvasClients) {
        try {
          client.write(`data: ${payload}\n\n`);
        } catch {
          // Ignore closed write errors; client cleanup handles it on 'close'
        }
      }
    });
  }

  /**
   * Broadcast an idempotent project event and keep one acknowledgement per
   * matching editor. A shared request id would settle on whichever tab replied
   * first, hiding successful syncs behind another tab's dirty-state refusal.
   */
  public async sendToEditors(method: string, params: any = {}, timeoutMs?: number): Promise<Array<
    { ok: true; result: any } | { ok: false; error: string }
  >> {
    const targetWebsiteId = typeof params?.projectId === 'string' ? params.projectId : null;
    const clients = Array.from(this.sseClients).filter((client) => {
      const meta = this.clientMeta.get(client);
      return meta?.role !== 'dashboard' && (!targetWebsiteId || meta?.websiteId === targetWebsiteId);
    });

    if (clients.length === 0) {
      if (targetWebsiteId) {
        throw new Error(`No editor tab connected for project "${targetWebsiteId}"`);
      }
      throw new Error('No editor tabs connected');
    }

    return Promise.all(clients.map(async (client) => {
      try {
        return { ok: true as const, result: await this.sendToClient(client, method, params, timeoutMs) };
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
      }
    }));
  }

  /**
   * Best-effort broadcast of `projectSnapshotChanged` to any connected canvas tabs
   * for `params.projectId`. Returns `[]` without throwing when no tabs are attached.
   */
  public async notifyProjectSnapshotChanged(
    params: {
      projectId: string;
      branchId?: string;
      baseRevision: number;
      revision: number;
      changedFiles?: string[];
    },
    timeoutMs = 2500,
  ): Promise<Array<{ ok: true; result: any } | { ok: false; error: string }>> {
    const hasConnectedClient = Array.from(this.sseClients).some((client) => {
      const meta = this.clientMeta.get(client);
      return meta?.role !== 'dashboard' && (!params.projectId || meta?.websiteId === params.projectId);
    });
    if (!hasConnectedClient) {
      return [];
    }
    return this.sendToEditors('projectSnapshotChanged', params, timeoutMs);
  }

  /**
   * Fire-and-forget broadcast of a JSON-RPC 2.0 notification `{ jsonrpc: '2.0', method, params }`
   * to all connected `role === 'dashboard'` SSE clients. Never throws.
   */
  public notifyDashboards(method: string, params?: any): number {
    let payload: string;
    try {
      payload = JSON.stringify({ jsonrpc: '2.0', method, params });
    } catch {
      return 0;
    }

    let delivered = 0;
    for (const client of this.sseClients) {
      const meta = this.clientMeta.get(client);
      if (meta?.role !== 'dashboard') continue;
      try {
        client.write(`data: ${payload}\n\n`);
        delivered++;
      } catch {
        // Fire-and-forget: ignore closed or broken client streams
      }
    }
    return delivered;
  }

  private async sendRevisionMatchedObservationToEditor(
    method: string,
    params: any,
    emptyError: string,
  ): Promise<any> {
    const results = await this.sendToEditors(method, params);
    const successes = results.filter((result): result is { ok: true; result: any } => result.ok);
    if (successes.length === 0) {
      const errors = results.map((result) => result.ok ? '' : result.error).filter(Boolean);
      throw new Error(errors.join('; ') || emptyError);
    }

    // Multiple Builder tabs may be open on the same project at different saved
    // revisions. A shared request id made the first tab win nondeterministically,
    // even when it was stale. Prefer a ready snapshot from the requested source
    // revision, then an honest pending/unavailable result from that same revision.
    const matchingRevision = successes.filter((result) => result.result?.revision === params?.revision);
    return (
      matchingRevision.find((result) => result.result?.status === 'ready') ||
      matchingRevision[0] ||
      successes[0]
    ).result;
  }

  private async sendScreenshotToEditor(params: any): Promise<any> {
    const results = await this.sendToEditors('captureScreenshot', params);
    const successes = results.filter((result): result is { ok: true; result: any } => result.ok);
    if (successes.length === 0) {
      const errors = results.map((result) => result.ok ? '' : result.error).filter(Boolean);
      throw new Error(errors.join('; ') || 'No editor returned a screenshot');
    }

    // A project can be open in several tabs at different saved revisions. Keep
    // screenshot routing aligned with the requested ProjectFS snapshot instead
    // of accepting whichever tab happened to answer first.
    const matchingRevision = successes.filter((result) => result.result?.canvasRevision === params?.revision);
    return (
      matchingRevision.find((result) => result.result?.available === true && result.result?.status === 'ready') ||
      matchingRevision[0] ||
      successes[0]
    ).result;
  }

  private sendToClient(client: http.ServerResponse, method: string, params: any, timeoutMs?: number): Promise<any> {
    const id = ++this.reqSeq;
    const payload = JSON.stringify({ id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Timed out waiting for response from Revyme editor (method: ${method})`));
      }, timeoutMs ?? this.requestTimeoutMs);
      this.pendingRequests.set(id, { resolve, reject, timer });
      try {
        client.write(`data: ${payload}\n\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(error);
      }
    });
  }

  /**
   * SSE connection handler for browser editor
   */
  public handleEventsStream(req: any, res: any): void {
    const origin = req.headers?.origin || '*';
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });
    res.write(': ping\n\n');

    const url = new URL(req.url || '/', 'http://localhost');
    const role = url.searchParams.get('role') || 'canvas';
    const websiteId = url.searchParams.get('websiteId') || undefined;
    this.clientMeta.set(res, { role, ...(websiteId ? { websiteId } : {}) });
    this.sseClients.add(res);
    console.error(`[Revyme Bridge] Editor tab (${role}) connected via SSE. Active tabs: ${this.sseClients.size}`);

    const keepAlive = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        // Client gone
      }
    }, 15000);

    let disconnected = false;
    const cleanup = () => {
      if (disconnected) return;
      disconnected = true;
      clearInterval(keepAlive);
      this.sseClients.delete(res);
      this.clientMeta.delete(res);
      console.error(`[Revyme Bridge] Editor tab disconnected. Remaining: ${this.sseClients.size}`);
    };

    // IncomingMessage `close` also fires when the GET request body completes,
    // which is immediate for an SSE GET and incorrectly tears down a healthy
    // long-lived stream. The ServerResponse owns the stream lifetime.
    res.on('close', cleanup);
    req.on('aborted', cleanup);
  }

  /**
   * Handle result submission from browser editor
   */
  public handleResult(bodyStr: string, res: any): void {
    const origin = '*';
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    try {
      const data = JSON.parse(bodyStr || '{}');
      const { id, result, error } = data;
      const pending = this.pendingRequests.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(id);
        if (error) {
          pending.reject(new Error(String(error)));
        } else {
          pending.resolve(result);
        }
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    } catch (err: any) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: err.message }));
    }
  }

  /**
   * Direct RPC call handler
   */
  public async handleRpc(bodyStr: string, res: any): Promise<void> {
    const origin = '*';
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    try {
      const { method, params } = JSON.parse(bodyStr || '{}');
      if (!method) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: false, error: 'Method is required' }));
        return;
      }
      const rpcParams = params || {};
      const result = method === 'observeAuditSnapshot'
        ? await this.sendRevisionMatchedObservationToEditor(
            'observeAuditSnapshot',
            rpcParams,
            'No editor returned an audit snapshot',
          )
        : method === 'observeViewportSummary'
          ? await this.sendRevisionMatchedObservationToEditor(
              'observeViewportSummary',
              rpcParams,
              'No editor returned a viewport summary',
            )
          : method === 'captureScreenshot'
            ? await this.sendScreenshotToEditor(rpcParams)
            : await this.sendToEditor(method, rpcParams);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, result }));
    } catch (err: any) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  }

  /**
   * Status handler
   */
  public handleStatus(res: any): void {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      ok: true,
      activeTabs: this.sseClients.size,
      pendingRequests: this.pendingRequests.size,
      activeTabsInfo: this.getActiveCanvasTabs(),
    }));
  }

  /**
   * Connect middleware for Vite / Express / Connect
   */
  public middleware() {
    return async (req: any, res: any, next: any) => {
      const url = new URL(req.url || '/', 'http://localhost');
      const pathname = url.pathname;
      const method = req.method || 'GET';

      // Set CORS headers for all bridge / API endpoints
      const origin = req.headers?.origin || '*';
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');

      if (method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }

interface DiscoveredModel {
  id: string;
  label: string;
  vendor: EngineVendor;
  tier: 'fast' | 'standard' | 'best';
}

let cachedDynamicModels: DiscoveredModel[] | null = null;
let lastDynamicModelFetch = 0;

/** A local engine's model list, re-read at most once a minute. */
const engineCatalogCache = new Map<string, { at: number; catalog: Promise<{ models: EngineModel[]; defaultModel: string }> }>();

async function fetchEngineModels(engine: 'opencode' | 'vibe', spawnFn: typeof spawn, resolve: (name: string) => CliCommand | null): Promise<{ models: EngineModel[]; defaultModel: string }> {
  const hit = engineCatalogCache.get(engine);
  if (hit && Date.now() - hit.at < 60_000) return hit.catalog;
  // A failure is not cached: the next open of the model select asks again.
  const catalog = (async () => {
    const cmd = resolve(engine);
    if (!cmd) return { models: [], defaultModel: '' };
    if (engine === 'vibe') return readVibeCatalog();
    return openCodeCatalog(cmd, { spawnFn });
  })().catch(() => ({ models: [], defaultModel: '' }));
  const entry = { at: Date.now(), catalog };
  engineCatalogCache.set(engine, entry);
  // A failure is not remembered: the next open of the model select asks again.
  catalog.catch(() => { if (engineCatalogCache.get(engine) === entry) engineCatalogCache.delete(engine); });
  return catalog;
}

/** The MCP server process an agent's worktree is pointed at: the builder's
 *  own CLI, told which project and branch this turn edits. */
function revymeMcpServer(projectId: string, branchId: string, entry: string): McpServerProcess {
  return {
    command: [process.execPath, entry, 'mcp'],
    environment: {
      REVYME_PROJECT_ID: projectId,
      REVYME_API_URL: 'http://localhost:3333',
      REVYME_MCP_BRIDGE_URL: 'http://127.0.0.1:8082',
      REVYME_BRANCH_ID: branchId,
    },
  };
}

const SESSIONS_FILE_NAME = 'chat-sessions.json';

/** Where the chat → engine-session pairs are kept: with the rest of the
 *  data, wherever that is this run. */
function chatSessionsFile(): string {
  return path.resolve(process.env.REVYME_DATA_DIR || path.resolve(process.cwd(), 'data'), SESSIONS_FILE_NAME);
}

function loadChatSessions(): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const file = chatSessionsFile();
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
      for (const [k, v] of Object.entries(data)) {
        if (typeof v === 'string') map.set(k, v);
      }
    }
  } catch { /* ignore */ }
  return map;
}

function saveChatSessions(map: Map<string, string>): void {
  try {
    const obj: Record<string, string> = {};
    for (const [k, v] of map.entries()) {
      obj[k] = v;
    }
    writeJsonAtomicSync(chatSessionsFile(), obj);
  } catch { /* ignore */ }
}

const chatSessionMap = loadChatSessions();

/** A local engine's sessions are kept apart from the credits CLI's: the same
 *  chat has one session per engine it ran on. */
function engineChatKey(engine: string, chatId: string): string {
  return `${engine}:${chatId}`;
}

function resolveAgentBinary(preferred: string): string {
  if (preferred === 'agy' || preferred === 'revyme' || !preferred) {
    if (process.platform === 'win32') {
      const localAgy = path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe');
      if (fs.existsSync(localAgy)) return localAgy;
    }
    const home = process.env.HOME || '';
    if (home) {
      const localAgy = path.join(home, '.local', 'bin', 'agy');
      if (fs.existsSync(localAgy)) return localAgy;
    }
    if (fs.existsSync('/usr/local/bin/agy')) return '/usr/local/bin/agy';
    if (fs.existsSync('/usr/bin/agy')) return '/usr/bin/agy';
    return 'agy';
  }
  if (preferred === 'codex') {
    const home = process.env.HOME || '';
    if (home) {
      const localCodex = path.join(home, '.local', 'bin', 'codex');
      if (fs.existsSync(localCodex)) return localCodex;
    }
    if (fs.existsSync('/usr/local/bin/codex')) return '/usr/local/bin/codex';
    if (fs.existsSync('/usr/bin/codex')) return '/usr/bin/codex';
    return 'codex';
  }
  return preferred;
}

function fetchDynamicModels(): Promise<DiscoveredModel[]> {
  if (cachedDynamicModels && cachedDynamicModels.length > 0 && Date.now() - lastDynamicModelFetch < 60_000) {
    return Promise.resolve(cachedDynamicModels);
  }
  return new Promise((resolve) => {
    try {
      const bin = resolveAgentBinary('agy');
      const cp = spawn(bin, ['models'], { timeout: 10000, shell: process.platform === 'win32' });
      let out = '';
      cp.stdout.on('data', (d: Buffer | string) => { out += d.toString(); });
      cp.on('close', (code: number | null) => {
        if (code === 0 && out) {
          const lines = out.split('\n');
          const parsed: DiscoveredModel[] = [];
          for (const line of lines) {
            const parts = line.split('\t');
            if (parts.length >= 2) {
              const id = parts[0].trim();
              const label = parts[1].trim();
              if (id && label) {
                const vendor = id.startsWith('claude') ? 'anthropic' : (id.startsWith('gpt') ? 'openai' : 'google');
                const tier = id.includes('low') || id.includes('lite') ? 'fast' : (id.includes('high') || id.includes('opus') ? 'best' : 'standard');
                parsed.push({ id, label, vendor, tier });
              }
            }
          }
          if (parsed.length > 0) {
            cachedDynamicModels = parsed;
            lastDynamicModelFetch = Date.now();
            return resolve(parsed);
          }
        }
        resolve(cachedDynamicModels || []);
      });
      cp.on('error', () => { resolve(cachedDynamicModels || []); });
    } catch {
      resolve(cachedDynamicModels || []);
    }
  });
}

function refreshModelsInBackground(): void {
  void fetchDynamicModels();
}

      // Return available engines for AI agent. The local CLIs (OpenCode,
      // Mistral Vibe) are listed when they are installed.
      if (pathname === '/api/agent/engines') {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 200;
        res.end(JSON.stringify({ engines: ['revyme', ...detectLocalEngines(this.resolveCliFn), 'agy', 'claude-cli', 'codex'] }));
        return;
      }

      // Dynamic model catalog endpoint: GET /api/freeform/models or GET /api/agent/models
      if (pathname === '/api/freeform/models' || pathname === '/api/agent/models') {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 200;
        const agent = (url.searchParams.get('agent') || '').toLowerCase();

        // A local engine lists its own models — never the credit catalog.
        if (isLocalEngine(agent)) {
          const catalog = await fetchEngineModels(agent, this.spawnFn, this.resolveCliFn);
          res.end(JSON.stringify(catalog));
          return;
        }

        const dynamicModels = await fetchDynamicModels();

        const fallbackModels: DiscoveredModel[] = [
          { id: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)', vendor: 'google', tier: 'fast' },
          { id: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)', vendor: 'google', tier: 'standard' },
          { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)', vendor: 'google', tier: 'best' },
          { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (Thinking)', vendor: 'anthropic', tier: 'standard' },
          { id: 'claude-opus-4-6-thinking', label: 'Claude Opus 4.6 (Thinking)', vendor: 'anthropic', tier: 'best' },
          { id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)', vendor: 'openai', tier: 'standard' },
        ];

        let models = (dynamicModels && dynamicModels.length > 0)
          ? [...dynamicModels]
          : fallbackModels;

        if (agent === 'agy' || agent === 'google') {
          models = models.filter((m) => m.vendor === 'google');
        } else if (agent === 'claude' || agent === 'claude-code' || agent === 'claude-cli') {
          models = models.filter((m) => m.vendor === 'anthropic');
        } else if (agent === 'openai' || agent === 'codex') {
          models = models.filter((m) => m.vendor === 'openai');
        }

        const defaultModel = models.find((m) => m.id.includes('low') || m.id.includes('flash'))?.id || models[0]?.id || 'gemini-3.8-flash-low';
        res.end(JSON.stringify({ models, defaultModel }));
        return;
      }

      // Delete chat session endpoint: DELETE /api/agent/session/:chatId
      if (method === 'DELETE' && pathname.startsWith('/api/agent/session/')) {
        const targetChatId = decodeURIComponent(pathname.replace('/api/agent/session/', ''));
        chatSessionMap.delete(targetChatId);
        // …and the ones it has per local engine.
        for (const key of chatSessionMap.keys()) {
          if (key.endsWith(`:${targetChatId}`)) chatSessionMap.delete(key);
        }
        saveChatSessions(chatSessionMap);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      // Local agent turn endpoint: POST /api/agent/turn
      if (method === 'POST' && (pathname === '/api/agent/turn' || pathname === '/api/local-agent/turn')) {
        let body = '';
        req.on('data', (chunk: Buffer | string) => {
          body += chunk.toString();
        });
        req.on('end', async () => {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
          });

          let parsed: any = {};
          try {
            parsed = JSON.parse(body || '{}');
          } catch {
            parsed = {};
          }

          const provider = parsed.provider || 'revyme';
          const localEngine = isLocalEngine(provider) ? provider : null;
          const harness: AgentHarness = localEngine ?? 'agy';
          // A local engine with no model asked for runs on its own default.
          const model = parsed.model || (localEngine ? '' : 'google/gemini-3.8-flash');
          const reasoning = parsed.reasoning || 'low';
          const chatId = parsed.chatId || 'default';
          // Each engine has its own sessions: a Vibe or OpenCode session id is
          // meaningless to the credits CLI, and theirs to it. A local engine
          // resumes only what IT left with this chat — never the id the chat
          // carries from another engine.
          const existingSessionId = localEngine
            ? chatSessionMap.get(engineChatKey(localEngine, chatId))
            : (chatSessionMap.get(chatId) || parsed.conversationId);
          const rawWebsiteId = parsed.websiteId || '';
          const rawBranchId = typeof parsed.branchId === 'string' && parsed.branchId.trim()
            ? parsed.branchId.trim()
            : 'main';
          const branchId = sanitizePathSegment(rawBranchId, 'main');
          const hasUnsafeBranchTraversal =
            rawBranchId.includes('..') ||
            rawBranchId.includes('\0') ||
            rawBranchId.startsWith('/') ||
            rawBranchId.includes('\\') ||
            /^[a-zA-Z]:/.test(rawBranchId);
          const snapshotBranchKey = hasUnsafeBranchTraversal ? branchId : rawBranchId;
          const contextBlock = typeof parsed.contextBlock === 'string' ? parsed.contextBlock.trim() : '';

          let effectiveProjectId = rawWebsiteId;
          if (!effectiveProjectId || effectiveProjectId === 'local') {
            try {
              const projects = listProjects();
              const valid = (projects || []).filter((p) => !p.id.startsWith('test-') && !p.id.includes('fifo'));
              if (valid.length > 0 && valid[0]?.id) {
                effectiveProjectId = valid[0].id;
              }
            } catch { /* ignore */ }
          }
          if (!effectiveProjectId) effectiveProjectId = 'local';

          const userMsgs = (parsed.messages || []).filter((m: any) => m.role === 'user');
          const lastMsg = userMsgs[userMsgs.length - 1];
          const userPrompt = typeof lastMsg?.content === 'string'
            ? lastMsg.content
            : (Array.isArray(lastMsg?.content) ? lastMsg.content.find((c: any) => c.type === 'text')?.text || '' : '');

          const sendEvent = (obj: any) => {
            try {
              res.write(`data: ${JSON.stringify(obj)}\n\n`);
            } catch {
              // Client disconnected
            }
          };

          if (!userPrompt.trim()) {
            sendEvent({ type: 'text', text: 'Please enter a prompt or instruction.' });
            sendEvent({ type: 'done' });
            res.end();
            return;
          }

          sendEvent({
            type: 'reasoning',
            text: `[${model}] Effort: ${reasoning}. Project: ${effectiveProjectId}. Chat: ${chatId}${existingSessionId ? ' (resuming conversation)' : ''}.\n`,
          });

          if (userPrompt.includes('[Target Element]') || userPrompt.includes('[Staged Tasks')) {
            sendEvent({
              type: 'reasoning',
              text: `Canvas task context attached.\n`,
            });
          }

          let projectSummaryText = '';
          try {
            const pr = getProject(effectiveProjectId);
            const summaryFiles = snapshotBranchKey !== 'main' && pr?.data?.branches?.[snapshotBranchKey]?.files
              ? pr.data.branches[snapshotBranchKey].files
              : (branchId !== 'main' && pr?.data?.branches?.[branchId]?.files)
                ? pr.data.branches[branchId].files
                : pr?.data?.files;
            if (summaryFiles) {
              const fileKeys = Object.keys(summaryFiles);
              const pages = fileKeys.filter(k => k.startsWith('app/') && (k.endsWith('/page.client.tsx') || k.endsWith('/page.tsx') || k === 'app/page.tsx' || k === 'app/page.client.tsx'));
              const components = fileKeys.filter(k => k.startsWith('components/') && (k.endsWith('.tsx') || k.endsWith('.jsx')));
              projectSummaryText = [
                pages.length > 0 ? `- Existing Pages: ${pages.slice(0, 10).join(', ')}${pages.length > 10 ? ` (+${pages.length - 10} more)` : ''}` : null,
                components.length > 0 ? `- Existing Design Components: ${components.slice(0, 15).join(', ')}${components.length > 15 ? ` (+${components.length - 15} more)` : ''}` : null,
              ].filter(Boolean).join('\n');
            }
          } catch { /* ignore */ }

          // How THIS engine's model reaches the MCP server (agent-engines.ts).
          const mcp = mcpCallHint(harness);

          const revymeSystemPreamble = `${composeSystemInstructions({ harness: 'mcp-cli', mcpCall: mcp.directive })}

You are the Revyme Website Builder AI Assistant.
You are embedded directly inside Revyme Website Builder — a visual, code-first website builder where real Next.js and React code is the document.

[Active Project Details]
- Project ID: ${effectiveProjectId}
- Active Branch: ${snapshotBranchKey}
- Bridge URL: http://127.0.0.1:8082
- API URL: http://localhost:3333
${projectSummaryText ? `${projectSummaryText}\n` : ''}
[Available MCP Server: revyme-builder]
${mcp.intro}
- fragments_insert: PRIMARY TOOL to insert semantic UI subtrees, sections, or elements in 1 atomic operation (with automatic data-ids, inline style auto-healing, native ul/ol/li lists, and sequential flex order).
  Arguments: { parentId?: string, targetId?: string, where?: 'before' | 'after' | 'prepend' | 'append' | 'inside', fragment: string, targetFile?: string }
  (e.g. to add a button after an element: ${mcp.example('fragments_insert', { targetId: 'heading-1', where: 'after', fragment: '<button style={{ padding: "10px 18px", backgroundColor: "#2563eb", color: "#ffffff", borderRadius: "8px", border: "none" }}>Action</button>' })})
- fragments_replace: Atomically replace an existing node in place (preserving sibling order and stripping old styles/hooks). Arguments: { targetId: string, fragment: string, targetFile?: string }
- styles_set: Set or update CSS styles on an element. Arguments: { nodeId: string, styles: Record<string, string>, viewport?: string }
  (e.g. to set color or background: ${mcp.example('styles_set', { nodeId: '...', styles: { color: 'blue' } })})
- text_set: Update element text content. Arguments: { nodeId: string, text: string }
- meta_guide: Task-scope routing (taskScope: 'quick-ui-insert' | 'small-style-or-text-edit' | 'full-page-pipeline' | 'cms-and-dynamic-data' | 'motion-and-interactions' | 'read-only-audit') for concise workflow instructions.
- components_extract: Turn an element into a reusable Design Component in components/. Arguments: { nodeId: string, name: string }
- variants_create: Declare a variant for a component (e.g. hover). Arguments: { component: string, name: string, interaction?: 'hover' | 'pressed' }
- styles_set (hover / variant / breakpoint): Use variantName, pseudo: 'hover', or breakpoint on styles_set instead of legacy pseudo/variant helpers.
- motion_set: Set Framer Motion animation / transition props on an element. Arguments: { nodeId: string, motion: Record<string, any> }
- nodes_remove: Remove an element by data-id. Arguments: { nodeId: string }
- nodes_get: Retrieve node attributes and current styles. Arguments: { nodeId: string }
- meta_tools: Self-documentation / Help for ANY command schema and examples. Arguments: { name: string }
- meta_index: List registered operations and categories.
- pages_list / pages_create / pages_update: Query and manage site pages
- observe_selection: Get currently selected canvas element IDs
- observe_screenshot: Capture canvas screenshot for visual verification when needed
- codeFiles_read: Read raw source files for inspection.
- codeFiles_submit: ONLY for Code Components (components/*.tsx with /** @controls { ... } */) and non-canvas configs. STRICTLY FORBIDDEN for canvas pages or regular design components!

[Operating Rules]
1. FAST-PATH FOR SECTIONS / CARDS / BUTTONS / SCREENSHOTS: If the user asks for a single section, card, button, list, or screenshot UI block without asking for design tokens or reusable components, complete it in 2-3 MCP calls (observe_selection / pages_list -> fragments_insert or fragments_replace). Style with the design tokens the project already ships (var(--color-*), var(--space-*), var(--radius-*)); do NOT create new tokens or Design Components unnecessarily. Always write inline camelCase style={{ ... }} objects (native ul/ol/li lists and px/rem/em/%/clamp() units are supported and auto-healed). Put the tablet and mobile layout in the SAME call with responsive={{ tablet: { ... }, mobile: { ... } }} on every node whose layout changes (rows that become columns, grids, fixed widths, large paddings), using the matching token level (-md on tablet, -sm on mobile).
2. Never run bash/terminal search commands or read files from .agents/skills/ — call meta_guide({ taskScope }) or meta_tools if you need additional tool schemas.
3. Directly execute visual changes, insertions, styling, and component/variant updates using the "revyme-builder" MCP server via ${mcp.mention}.
4. Keep changes precise, high quality, and aligned with modern visual design standards.
5. STRICT INVARIANT: Never run bash / PowerShell terminal commands (like run_command) to inspect, edit, or search files in data/projects/ or the repository. Never create scripts to bypass the system.
6. NEVER USE codeFiles_submit FOR CANVAS PAGES: Direct creation or modification of canvas pages (page.client.tsx, LayoutClient.tsx) or design components via codeFiles_submit is strictly forbidden (throws CANVAS_PAGE_SUBMISSION_DISALLOWED / DESIGN_COMPONENT_SUBMISSION_DISALLOWED). Use fragments_insert, fragments_replace, sections_insert, nodes_create, styles_set, components_extract, or components_create instead.
7. IF PLAN_VALIDATION_FAILED OCCURS: If an MCP tool returns PLAN_VALIDATION_FAILED (e.g. FORBIDDEN_MIN_CONTENT_HEIGHT or FIXED_DEPTH), it indicates invalid layout styles on nodes in the page. You MUST resolve it directly using MCP tools — e.g. call styles_set({ nodeId: '<offending-node-id>', styles: { height: 'auto' } }). NEVER try to hack around validation with terminal scripts.
${contextBlock ? `\n[Editor Context]\n${contextBlock}\n` : ''}
User request:
`;

          const effectivePrompt = existingSessionId
            ? `${SHARED_WRITER_DIRECTIVE}

[Revyme Context: Project ID: ${effectiveProjectId} | Chat: ${chatId}]
[Revyme instruction: Directly execute visual changes through the revyme-builder MCP server (${mcp.mention}): fragments_insert, fragments_replace, styles_set, components_extract, text_set, meta_guide. For single sections/cards/buttons/screenshots use the 2-3 call Fast-Path via fragments_insert or fragments_replace without creating tokens or components. Never use run_command or terminal scripts. If PLAN_VALIDATION_FAILED occurs, resolve offending node styles directly using styles_set.]
${contextBlock ? `\n[Editor Context]\n${contextBlock}\n` : ''}
${userPrompt}`
            : `${revymeSystemPreamble}${userPrompt}`;

          // What to run. A local engine's CLI is spawned directly (its npm
          // shim resolved to the real executable); when it cannot be found the
          // turn says so before anything is spawned.
          const localCmd = localEngine ? this.resolveCliFn(localEngine) : null;
          let bin: string;
          let args: string[];
          if (localEngine === 'opencode') {
            bin = localCmd?.command ?? 'opencode';
            args = [...(localCmd?.args ?? []), ...openCodeRunArgs({ prompt: effectivePrompt, model, sessionId: existingSessionId }, `Revyme · ${snapshotBranchKey}`)];
          } else if (localEngine === 'vibe') {
            bin = localCmd?.command ?? 'vibe';
            args = [...(localCmd?.args ?? []), ...vibeRunArgs({ prompt: effectivePrompt, model, sessionId: existingSessionId })];
          } else {
            bin = resolveAgentBinary(provider);
            const cleanModel = model.replace(/^(google|anthropic|openai)\//, '');
            args = [
              '-p',
              effectivePrompt,
              '--output-format',
              'stream-json',
              '--dangerously-skip-permissions',
            ];
            if (cleanModel) {
              args.push('--model', cleanModel);
            }
            // Do not pass --effort to models that already have pinned effort or reject it
            const isFixedEffort = cleanModel.includes('-low') || cleanModel.includes('-medium') || cleanModel.includes('-high') || cleanModel.startsWith('claude-') || cleanModel.startsWith('gpt-oss-');
            if (reasoning && !isFixedEffort) {
              args.push('--effort', reasoning);
            }
            if (existingSessionId) {
              args.push('--conversation', existingSessionId);
            }
          }

          const beforeFiles = snapshotProjectFiles(effectiveProjectId, snapshotBranchKey);
          let childProcess: any = null;
          try {
            const worktreesRoot = resolveWorktreesRoot();
            const worktreeFiles = Object.fromEntries(beforeFiles);
            const worktreeDir = ensureProjectWorktree(effectiveProjectId, branchId, worktreeFiles, worktreesRoot);
            const { shimDir } = ensureGuardedGitShimDir(worktreesRoot);
            const currentPath = process.env.PATH || '';
            const guardedPath = currentPath.split(path.delimiter)[0] === shimDir
              ? currentPath
              : currentPath
                ? `${shimDir}${path.delimiter}${currentPath}`
                : shimDir;
            const childEnv: NodeJS.ProcessEnv = {
              ...process.env,
              PATH: guardedPath,
              GIT_CEILING_DIRECTORIES: buildGitCeilingDirectories(worktreesRoot),
              REVYME_PROJECT_ID: effectiveProjectId,
              REVYME_API_URL: 'http://localhost:3333',
              REVYME_MCP_BRIDGE_URL: 'http://127.0.0.1:8082',
              REVYME_BRANCH_ID: snapshotBranchKey,
            };
            delete childEnv.GIT_DIR;
            delete childEnv.GIT_WORK_TREE;
            delete childEnv.GIT_INDEX_FILE;
            delete childEnv.GIT_COMMON_DIR;
            delete childEnv.GIT_OBJECT_DIRECTORY;
            delete childEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES;
            delete childEnv.GIT_CONFIG;
            delete childEnv.GIT_CONFIG_COUNT;
            delete childEnv.GIT_CONFIG_PARAMETERS;
            delete childEnv.GIT_CONFIG_GLOBAL;
            delete childEnv.GIT_CONFIG_SYSTEM;

            // A local engine reaches the canvas through an MCP server its own
            // config points at, written into the worktree it runs in.
            if (localEngine) {
              if (!localCmd) {
                sendEvent({ type: 'error', message: `The ${localEngine} CLI is not on PATH — install it, then reopen the model select.` });
                sendEvent({ type: 'done' });
                res.end();
                return;
              }
              const mcpCliEntry = this.resolveMcpCliEntryFn();
              if (!mcpCliEntry) {
                sendEvent({ type: 'error', message: 'The Revyme MCP CLI is not built (packages/cli: `npm run build`) — the agent could not reach the canvas.' });
                sendEvent({ type: 'done' });
                res.end();
                return;
              }
              const server = revymeMcpServer(effectiveProjectId, snapshotBranchKey, mcpCliEntry);
              if (localEngine === 'opencode') writeOpenCodeProjectConfig(worktreeDir, server);
              else writeVibeProjectConfig(worktreeDir, server);
            }

            childProcess = this.spawnFn(bin, args, {
              cwd: worktreeDir,
              env: childEnv,
            });
            // OpenCode reads a piped stdin to the end before it starts a run;
            // the bridge never writes to it, so say it is over.
            if (localEngine) childProcess.stdin?.end();
          } catch (spawnErr: any) {
            sendEvent({ type: 'error', message: `Could not launch agent binary (${bin}): ${spawnErr.message}` });
            sendEvent({ type: 'done' });
            res.end();
            return;
          }

          /** A tool call the stream already announced: an engine may repeat
           *  a call's line when it settles. */
          const seenToolCalls = new Set<string>();
          let replied = false;
          const emit = (events: BridgeEvent[]) => {
            for (const ev of events) {
              if (ev.type === 'conversation_id') {
                // Remembered per chat, so the next turn resumes it — and said
                // once: every line of some engines' output carries it.
                const sessionKey = localEngine ? engineChatKey(localEngine, chatId) : chatId;
                if (chatSessionMap.get(sessionKey) === ev.conversationId) continue;
                chatSessionMap.set(sessionKey, ev.conversationId);
                saveChatSessions(chatSessionMap);
                sendEvent(ev);
              } else if (ev.type === 'tool_call') {
                if (seenToolCalls.has(ev.id)) continue;
                seenToolCalls.add(ev.id);
                sendEvent(ev);
              } else {
                if (ev.type === 'text' && ev.text.trim()) replied = true;
                sendEvent(ev);
              }
            }
          };

          let buffer = '';
          childProcess.stdout.on('data', (chunk: Buffer | string) => {
            buffer += chunk.toString();
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              try {
                emit(translateAgentOutput(harness, JSON.parse(trimmed)));
              } catch {
                // Non-JSON diagnostic or plain text line
                if (!trimmed.startsWith('Fetching')) {
                  sendEvent({ type: 'text', text: trimmed + '\n' });
                }
              }
            }
          });

          childProcess.stderr.on('data', (chunk: Buffer | string) => {
            const errText = chunk.toString();
            if (!errText.includes('Fetching available models') && !/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(errText.trim())) {
              sendEvent({ type: 'reasoning', text: `[agent notice] ${errText}\n` });
            }
          });

          childProcess.on('error', (err: any) => {
            sendEvent({ type: 'error', message: `Agent process error: ${err.message}` });
            sendEvent({ type: 'done' });
            res.end();
          });

          childProcess.on('close', (code: number | null) => {
            if (res.writableEnded) return;
            if (buffer.trim()) {
              try {
                emit(translateAgentOutput(harness, JSON.parse(buffer.trim())));
              } catch {
                sendEvent({ type: 'text', text: buffer.trim() });
              }
            }
            // An engine that died before answering says so itself — its
            // stderr only reached the chat as a notice.
            if (code !== 0 && !replied) {
              sendEvent({ type: 'error', message: `${localEngine ?? 'The agent'} exited with code ${code} before answering.` });
            }
            const afterFiles = snapshotProjectFiles(effectiveProjectId, snapshotBranchKey);
            const changes = diffTurnChanges(beforeFiles, afterFiles);
            if (changes.length > 0) {
              sendEvent({ type: 'turn_changes', changes });
            }
            sendEvent({ type: 'done' });
            res.end();
          });

          res.on('close', () => {
            if (!res.writableEnded && childProcess && !childProcess.killed) {
              try {
                childProcess.kill('SIGTERM');
              } catch {
                // Ignore kill errors
              }
            }
          });
        });
        return;
      }

      // SSE endpoint for editor: GET /bridge/events
      if (method === 'GET' && pathname === '/bridge/events') {
        this.handleEventsStream(req, res);
        return;
      }

      // Result endpoint: POST /bridge/result
      if (method === 'POST' && pathname === '/bridge/result') {
        let body = '';
        req.on('data', (chunk: Buffer | string) => {
          body += chunk.toString();
        });
        req.on('end', () => {
          this.handleResult(body, res);
        });
        return;
      }

      // RPC endpoint: POST /rpc or POST /api/mcp/rpc
      if (method === 'POST' && (pathname === '/rpc' || pathname === '/api/mcp/rpc')) {
        let body = '';
        req.on('data', (chunk: Buffer | string) => {
          body += chunk.toString();
        });
        req.on('end', async () => {
          await this.handleRpc(body, res);
        });
        return;
      }

      // Status endpoint: GET /api/mcp/status
      if (method === 'GET' && pathname === '/api/mcp/status') {
        this.handleStatus(res);
        return;
      }

      next();
    };
  }

  /**
   * Start standalone HTTP server
   */
  public startHttpServer(port?: number): http.Server {
    if (this.httpServer) return this.httpServer;

    const listenPort = port ?? this.port;
    const middleware = this.middleware();

    const server = http.createServer((req, res) => {
      middleware(req, res, () => {
        res.statusCode = 404;
        res.end('Not found');
      });
    });

    server.on('error', (err: any) => {
      if (err.code === 'EADDRINUSE') {
        if (this.httpServer === server) this.httpServer = null;

        if (this.httpServerRetryAttempts < McpBridge.MAX_HTTP_SERVER_RETRIES && !this.httpServerRetryTimer) {
          this.httpServerRetryAttempts += 1;
          if (this.httpServerRetryAttempts === 1) {
            console.warn(`[Revyme Bridge] Port ${listenPort} is busy; retrying MCP bridge startup.`);
          }
          this.httpServerRetryTimer = setTimeout(() => {
            this.httpServerRetryTimer = null;
            if (!this.httpServer) this.startHttpServer(listenPort);
          }, McpBridge.HTTP_SERVER_RETRY_DELAY_MS);
          return;
        }

        console.warn(`[Revyme Bridge] Port ${listenPort} is already in use after ${this.httpServerRetryAttempts} retries.`);
        this.httpServerRetryAttempts = 0;
      } else {
        console.error('[Revyme Bridge] HTTP server error:', err);
      }
    });

    this.port = listenPort;
    server.listen(listenPort, this.host, () => {
      this.httpServerRetryAttempts = 0;
      console.error(`[Revyme Bridge] Internal bridge listening on http://${this.host}:${listenPort}`);
    });

    this.httpServer = server;
    return server;
  }

  /**
   * Stop standalone HTTP server
   */
  public stopHttpServer(): Promise<void> {
    return new Promise((resolve) => {
      if (this.httpServerRetryTimer) {
        clearTimeout(this.httpServerRetryTimer);
        this.httpServerRetryTimer = null;
      }
      this.httpServerRetryAttempts = 0;

      if (!this.httpServer) {
        resolve();
        return;
      }
      this.httpServer.close(() => {
        this.httpServer = null;
        resolve();
      });
    });
  }
}

export const mcpBridge = new McpBridge();
