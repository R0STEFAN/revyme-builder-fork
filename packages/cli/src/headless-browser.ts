// packages/cli/src/headless-browser.ts
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire as createNodeRequire } from 'node:module';

export type BrowserEngineKind = 'chromium' | 'chrome' | 'edge' | 'brave';

export interface BrowserCandidate {
  path: string;
  source: 'env' | 'path' | 'platform' | 'playwright' | 'chrome-launcher';
  browser: BrowserEngineKind;
}

export interface DiscoverBrowserDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  exists?: (filePath: string) => boolean;
  isExecutable?: (filePath: string) => boolean;
  readdir?: (dirPath: string) => string[];
  getChromeLauncherPaths?: () => string[];
}

export interface HeadlessPageLike {
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<void>;
  evaluate<T = any>(fn: ((arg?: any) => T) | string, arg?: any): Promise<T>;
  waitForFunction(fn: (...args: any[]) => any, argOrOpts?: any, maybeOpts?: { timeout?: number }): Promise<void>;
  waitForTimeout?(ms: number): Promise<void>;
  screenshot(opts?: { type?: 'png' | 'jpeg'; fullPage?: boolean; quality?: number }): Promise<Buffer>;
  locator(selector: string): {
    first(): {
      screenshot(opts?: { type?: 'png' | 'jpeg'; quality?: number }): Promise<Buffer>;
    };
  };
}

export interface HeadlessBrowserLike {
  newPage(opts?: {
    viewport?: { width: number; height: number };
    deviceScaleFactor?: number;
  }): Promise<HeadlessPageLike>;
  close(): Promise<void>;
}

const PATH_COMMANDS: ReadonlyArray<{ command: string; browser: BrowserEngineKind }> = [
  { command: 'chromium', browser: 'chromium' },
  { command: 'chromium-browser', browser: 'chromium' },
  { command: 'google-chrome', browser: 'chrome' },
  { command: 'google-chrome-stable', browser: 'chrome' },
  { command: 'brave', browser: 'brave' },
  { command: 'brave-browser', browser: 'brave' },
  { command: 'msedge', browser: 'edge' },
  { command: 'microsoft-edge', browser: 'edge' },
];

const BROWSER_PREFERENCE: Record<BrowserEngineKind, number> = {
  chromium: 0,
  chrome: 1,
  brave: 2,
  edge: 3,
};

function inferBrowserKind(binPath: string): BrowserEngineKind {
  const lower = binPath.toLowerCase();
  if (lower.includes('chromium')) return 'chromium';
  if (lower.includes('edge') || lower.includes('msedge')) return 'edge';
  if (lower.includes('brave')) return 'brave';
  return 'chrome';
}

function defaultIsExecutable(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getPlatformCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): BrowserCandidate[] {
  if (platform === 'win32') {
    const pf = env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA || path.win32.join(homeDir, 'AppData', 'Local');
    return [
      { path: path.win32.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), source: 'platform', browser: 'chrome' },
      { path: path.win32.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), source: 'platform', browser: 'chrome' },
      { path: path.win32.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'), source: 'platform', browser: 'chrome' },
      { path: path.win32.join(pf, 'Chromium', 'Application', 'chrome.exe'), source: 'platform', browser: 'chromium' },
      { path: path.win32.join(localAppData, 'Chromium', 'Application', 'chrome.exe'), source: 'platform', browser: 'chromium' },
      { path: path.win32.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'), source: 'platform', browser: 'brave' },
      { path: path.win32.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'), source: 'platform', browser: 'brave' },
      { path: path.win32.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), source: 'platform', browser: 'edge' },
      { path: path.win32.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), source: 'platform', browser: 'edge' },
    ];
  }

  if (platform === 'darwin') {
    return [
      { path: '/Applications/Chromium.app/Contents/MacOS/Chromium', source: 'platform', browser: 'chromium' },
      { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', source: 'platform', browser: 'chrome' },
      { path: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', source: 'platform', browser: 'brave' },
      { path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', source: 'platform', browser: 'edge' },
    ];
  }

  if (platform === 'linux') {
    return [
      { path: '/usr/bin/chromium', source: 'platform', browser: 'chromium' },
      { path: '/usr/bin/chromium-browser', source: 'platform', browser: 'chromium' },
      { path: '/usr/bin/google-chrome', source: 'platform', browser: 'chrome' },
      { path: '/usr/bin/google-chrome-stable', source: 'platform', browser: 'chrome' },
      { path: '/usr/bin/brave', source: 'platform', browser: 'brave' },
      { path: '/usr/bin/brave-browser', source: 'platform', browser: 'brave' },
      { path: '/usr/bin/microsoft-edge', source: 'platform', browser: 'edge' },
      { path: '/usr/bin/msedge', source: 'platform', browser: 'edge' },
      { path: '/snap/bin/chromium', source: 'platform', browser: 'chromium' },
    ];
  }

  return [];
}

function getPlaywrightCacheCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  readdirSyncFn: (dir: string) => string[],
): BrowserCandidate[] {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const configured = env.PLAYWRIGHT_BROWSERS_PATH;
  if (configured === '0') return [];

  const cacheDir = configured && configured.trim()
    ? configured.trim()
    : platform === 'darwin'
      ? pathImpl.join(homeDir, 'Library', 'Caches', 'ms-playwright')
      : platform === 'win32'
        ? pathImpl.join(env.LOCALAPPDATA || pathImpl.join(homeDir, 'AppData', 'Local'), 'ms-playwright')
        : pathImpl.join(env.XDG_CACHE_HOME || pathImpl.join(homeDir, '.cache'), 'ms-playwright');

  const entries = readdirSyncFn(cacheDir);
  if (entries.length === 0) return [];

  const relExecutables: Record<'full' | 'shell', string[][]> = platform === 'win32'
    ? {
        full: [['chrome-win', 'chrome.exe'], ['chrome-win64', 'chrome.exe']],
        shell: [['chrome-headless-shell-win64', 'chrome-headless-shell.exe'], ['chrome-win', 'headless_shell.exe']],
      }
    : platform === 'darwin'
      ? {
          full: [
            ['chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
            ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
          ],
          shell: [
            ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell'],
            ['chrome-headless-shell-mac', 'chrome-headless-shell'],
          ],
        }
      : {
          full: [['chrome-linux64', 'chrome'], ['chrome-linux', 'chrome']],
          shell: [['chrome-headless-shell-linux64', 'chrome-headless-shell'], ['chrome-linux', 'headless_shell']],
        };

  const out: BrowserCandidate[] = [];
  // Prefer newest revision folders first
  const sorted = [...entries].sort().reverse();
  for (const entry of sorted) {
    if (entry.startsWith('chromium-')) {
      for (const segs of relExecutables.full) {
        out.push({ path: pathImpl.join(cacheDir, entry, ...segs), source: 'playwright', browser: 'chromium' });
      }
    } else if (entry.startsWith('chromium_headless_shell-')) {
      for (const segs of relExecutables.shell) {
        out.push({ path: pathImpl.join(cacheDir, entry, ...segs), source: 'playwright', browser: 'chromium' });
      }
    }
  }
  return out;
}

function getPathEnvCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): BrowserCandidate[] {
  const rawPath = env.PATH || env.Path || '';
  if (!rawPath) return [];
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = rawPath.split(sep).map((d) => d.trim()).filter(Boolean);
  const out: BrowserCandidate[] = [];

  for (const { command, browser } of PATH_COMMANDS) {
    const names = platform === 'win32' ? [`${command}.exe`, command] : [command];
    for (const dir of dirs) {
      for (const name of names) {
        out.push({ path: pathImpl.join(dir, name), source: 'path', browser });
      }
    }
  }
  return out;
}

function defaultGetChromeLauncherPaths(): string[] {
  try {
    const localRequire = createNodeRequire(import.meta.url);
    const mod = localRequire('chrome-launcher');
    const Launcher = mod?.Launcher || mod?.default?.Launcher;
    if (typeof Launcher?.getInstallations === 'function') {
      const list = Launcher.getInstallations();
      return Array.isArray(list) ? list : [];
    }
  } catch {
    // Optional dependency in workspace root
  }
  return [];
}

/** Discover installed Chromium-family browser executables across Windows, Linux (including Arch), and macOS. */
export function getChromiumCandidates(deps: DiscoverBrowserDeps = {}): BrowserCandidate[] {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const homeDir = deps.homeDirectory ?? os.homedir();
  const readdirFn = deps.readdir ?? ((dir: string) => {
    try { return fs.readdirSync(dir); } catch { return []; }
  });
  const getLauncher = deps.getChromeLauncherPaths ?? defaultGetChromeLauncherPaths;

  const raw: BrowserCandidate[] = [];

  const envExplicit = env.REVYME_BROWSER_PATH || env.WEBSTUDIO_BROWSER_PATH || env.CHROME_PATH;
  if (envExplicit && envExplicit.trim()) {
    const trimmed = envExplicit.trim();
    raw.push({ path: trimmed, source: 'env', browser: inferBrowserKind(trimmed) });
  }

  raw.push(...getPathEnvCandidates(platform, env));
  raw.push(...getPlatformCandidates(platform, env, homeDir));
  raw.push(...getPlaywrightCacheCandidates(platform, env, homeDir, readdirFn));

  const launcherPaths = getLauncher()
    .map((p) => ({ path: p, source: 'chrome-launcher' as const, browser: inferBrowserKind(p) }))
    .sort((a, b) => BROWSER_PREFERENCE[a.browser] - BROWSER_PREFERENCE[b.browser]);
  raw.push(...launcherPaths);

  const seen = new Set<string>();
  return raw.filter((c) => {
    const key = platform === 'win32' ? c.path.toLowerCase() : c.path;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function findChromiumExecutable(deps: DiscoverBrowserDeps = {}): BrowserCandidate | null {
  const platform = deps.platform ?? process.platform;
  const checkExec = deps.isExecutable ?? deps.exists ?? ((p: string) => defaultIsExecutable(p, platform));
  for (const candidate of getChromiumCandidates(deps)) {
    if (checkExec(candidate.path)) {
      return candidate;
    }
  }
  return null;
}

export function createBrowserLaunchArgs(opts: {
  userDataDir: string;
  platform?: NodeJS.Platform;
  uid?: number;
  disableSandbox?: boolean;
}): string[] {
  const platform = opts.platform ?? process.platform;
  const needNoSandbox = opts.disableSandbox === true || opts.uid === 0 || process.env.REVYME_BROWSER_NO_SANDBOX === '1';
  return [
    '--headless=new',
    '--disable-gpu',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--hide-scrollbars',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--user-data-dir=${opts.userDataDir}`,
    ...(platform === 'linux' ? ['--disable-dev-shm-usage'] : []),
    ...(needNoSandbox ? ['--no-sandbox'] : []),
    'about:blank',
  ];
}

// ─── Minimal Native WebSocket CDP Client (Zero Playwright Dependency) ───────

class CdpConnection {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (val: any) => void; reject: (err: Error) => void }>();
  private eventListeners = new Map<string, Set<(params: any) => void>>();
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || 'CDP command failed'));
          } else {
            entry.resolve(msg.result);
          }
        } else if (typeof msg.method === 'string') {
          const listeners = this.eventListeners.get(msg.method);
          if (listeners) {
            for (const cb of listeners) cb(msg.params);
          }
        }
      } catch {
        // Ignore malformed frame
      }
    });

    ws.addEventListener('close', () => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        entry.reject(new Error('CDP WebSocket closed'));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string, timeoutMs = 8_000): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error(`Timed out connecting to CDP WebSocket within ${timeoutMs}ms`));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new CdpConnection(ws));
      }, { once: true });

      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('Failed to open CDP WebSocket connection'));
      }, { once: true });
    });
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`Cannot send CDP "${method}": connection is closed`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  onceEvent(method: string, timeoutMs = 15_000): Promise<any> {
    return new Promise((resolve, reject) => {
      let set = this.eventListeners.get(method);
      if (!set) {
        set = new Set();
        this.eventListeners.set(method, set);
      }
      const timer = setTimeout(() => {
        set!.delete(handler);
        reject(new Error(`Timed out waiting for CDP event "${method}"`));
      }, timeoutMs);

      const handler = (params: any) => {
        clearTimeout(timer);
        set!.delete(handler);
        resolve(params);
      };
      set.add(handler);
    });
  }

  close(): void {
    this.closed = true;
    try { this.ws.close(); } catch {}
  }
}

async function spawnChromiumWithDevTools(
  executablePath: string,
  userDataDir: string,
  disableSandbox: boolean,
  startupTimeoutMs = 10_000,
): Promise<{ child: ChildProcess; port: number }> {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const args = createBrowserLaunchArgs({ userDataDir, uid, disableSandbox });
  const child = spawn(executablePath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });

  return new Promise((resolve, reject) => {
    let stderrText = '';
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      clearInterval(portFilePoll);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child.kill(); } catch {}
      reject(err);
    };

    const succeed = (port: number) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ child, port });
    };

    const timer = setTimeout(() => {
      fail(new Error(`Chromium DevTools endpoint did not start within ${startupTimeoutMs}ms. ${stderrText.slice(-300)}`));
    }, startupTimeoutMs);

    child.stderr?.on('data', (chunk) => {
      stderrText += String(chunk);
      const match = stderrText.match(/DevTools listening on ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)\//i);
      if (match) {
        succeed(Number(match[1]));
      }
    });

    const activePortPath = path.join(userDataDir, 'DevToolsActivePort');
    const portFilePoll = setInterval(() => {
      try {
        if (!fs.existsSync(activePortPath)) return;
        const lines = fs.readFileSync(activePortPath, 'utf8').trim().split(/\r?\n/);
        const parsed = Number(lines[0]);
        if (Number.isInteger(parsed) && parsed > 0) {
          succeed(parsed);
        }
      } catch {
        // Ignore transient read race
      }
    }, 50);

    child.once('error', (err) => fail(err));
    child.once('exit', (code, signal) => {
      fail(new Error(`Chromium exited before ready (code=${code ?? 'null'}, signal=${signal ?? 'null'}): ${stderrText.slice(-300)}`));
    });
  });
}

async function openCdpPageTarget(port: number): Promise<string> {
  const endpoints = [
    { url: `http://127.0.0.1:${port}/json/new?about:blank`, method: 'PUT' },
    { url: `http://127.0.0.1:${port}/json/new?about:blank`, method: 'GET' },
    { url: `http://127.0.0.1:${port}/json/list`, method: 'GET' },
  ];

  for (const ep of endpoints) {
    try {
      const res = await fetch(ep.url, { method: ep.method });
      if (!res.ok) continue;
      const body = await res.json() as any;
      const target = Array.isArray(body) ? body.find((t) => t?.type === 'page' && t?.webSocketDebuggerUrl) ?? body[0] : body;
      if (target?.webSocketDebuggerUrl) {
        return String(target.webSocketDebuggerUrl);
      }
    } catch {
      // Try next endpoint
    }
  }
  throw new Error(`Could not resolve CDP page target on port ${port}`);
}

/**
 * Launch an OS-installed Chromium/Chrome/Edge/Brave binary directly via Chrome DevTools Protocol.
 * Returns a Playwright-compatible browser facade so captureHeadlessScreenshot stays engine-agnostic.
 */
export async function launchCdpBrowser(executablePath: string): Promise<HeadlessBrowserLike> {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revyme-cdp-'));
  let child: ChildProcess | null = null;
  let port = 0;

  try {
    const started = await spawnChromiumWithDevTools(executablePath, userDataDir, false);
    child = started.child;
    port = started.port;
  } catch (err) {
    if (process.platform === 'linux' && process.env.REVYME_BROWSER_NO_SANDBOX !== '1') {
      const started = await spawnChromiumWithDevTools(executablePath, userDataDir, true);
      child = started.child;
      port = started.port;
    } else {
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
      throw err;
    }
  }

  const cdpConnections: CdpConnection[] = [];

  return {
    async newPage(opts) {
      const wsUrl = await openCdpPageTarget(port);
      const cdp = await CdpConnection.connect(wsUrl);
      cdpConnections.push(cdp);
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');

      let viewportWidth = opts?.viewport?.width ?? 1200;
      let viewportHeight = opts?.viewport?.height ?? 900;
      const deviceScaleFactor = opts?.deviceScaleFactor ?? 1;

      const applyViewport = async (w: number, h: number) => {
        viewportWidth = w;
        viewportHeight = h;
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: w,
          height: h,
          deviceScaleFactor,
          mobile: w <= 480,
          screenWidth: w,
          screenHeight: h,
        });
      };
      await applyViewport(viewportWidth, viewportHeight);

      const evaluate = async <T = any>(fn: ((arg?: any) => T) | string, arg?: any): Promise<T> => {
        const expr = typeof fn === 'string'
          ? fn
          : arg === undefined
            ? `(${fn.toString()})()`
            : `(${fn.toString()})(${JSON.stringify(arg)})`;
        const res = await cdp.send<{
          result?: { value?: T };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }>('Runtime.evaluate', {
          expression: expr,
          awaitPromise: true,
          returnByValue: true,
        });
        if (res.exceptionDetails) {
          throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed');
        }
        return res.result?.value as T;
      };

      return {
        async setViewportSize(size) {
          await applyViewport(size.width, size.height);
        },

        async goto(url, gotoOpts) {
          const timeout = gotoOpts?.timeout ?? 15_000;
          const loadWait = cdp.onceEvent('Page.loadEventFired', timeout).catch(() => {});
          const nav = await cdp.send<{ errorText?: string }>('Page.navigate', { url }, timeout);
          if (nav?.errorText) {
            throw new Error(`Navigation to ${url} failed: ${nav.errorText}`);
          }
          await loadWait;
          await new Promise((r) => setTimeout(r, 150));
        },

        evaluate,

        async waitForFunction(fn, argOrOpts, maybeOpts) {
          const hasThird = maybeOpts !== undefined;
          const isTimeoutObj = !hasThird && argOrOpts && typeof argOrOpts === 'object' && 'timeout' in argOrOpts && Object.keys(argOrOpts).length === 1;
          const arg = hasThird || !isTimeoutObj ? argOrOpts : undefined;
          const timeout = (hasThird ? maybeOpts?.timeout : isTimeoutObj ? argOrOpts.timeout : undefined) ?? 5_000;
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            try {
              const ok = await evaluate(fn, arg);
              if (ok) return;
            } catch {
              // Retry until timeout
            }
            await new Promise((r) => setTimeout(r, 100));
          }
          throw new Error(`waitForFunction timed out after ${timeout}ms`);
        },

        async waitForTimeout(ms) {
          await new Promise((r) => setTimeout(r, ms));
        },

        async screenshot(shotOpts) {
          const format = shotOpts?.type === 'jpeg' ? 'jpeg' : 'png';
          const quality = format === 'jpeg' ? (shotOpts?.quality ?? 92) : undefined;
          let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;

          if (shotOpts?.fullPage) {
            const metrics = await cdp.send<{ cssContentSize?: { width?: number; height?: number } }>('Page.getLayoutMetrics');
            const w = Math.max(1, Math.ceil(metrics.cssContentSize?.width || viewportWidth));
            const h = Math.max(1, Math.min(16_384, Math.ceil(metrics.cssContentSize?.height || viewportHeight)));
            clip = { x: 0, y: 0, width: w, height: h, scale: 1 };
          }

          const captured = await cdp.send<{ data: string }>('Page.captureScreenshot', {
            format,
            ...(quality !== undefined ? { quality } : {}),
            fromSurface: true,
            captureBeyondViewport: true,
            ...(clip ? { clip } : {}),
          });
          return Buffer.from(captured.data, 'base64');
        },

        locator(selector) {
          return {
            first() {
              return {
                async screenshot(shotOpts) {
                  const deadline = Date.now() + 6_000;
                  let rect: { x: number; y: number; width: number; height: number } | null = null;
                  while (Date.now() < deadline) {
                    rect = await evaluate(
                      (sel: string) => {
                        const el = document.querySelector(sel) as HTMLElement | null;
                        if (!el) return null;
                        const r = el.getBoundingClientRect();
                        if (r.width <= 0 || r.height <= 0) return null;
                        return {
                          x: Math.max(0, r.left + window.scrollX),
                          y: Math.max(0, r.top + window.scrollY),
                          width: r.width,
                          height: r.height,
                        };
                      },
                      selector,
                    );
                    if (rect) break;
                    await new Promise((r) => setTimeout(r, 100));
                  }
                  if (!rect) {
                    throw new Error(`Element "${selector}" not found or has zero dimensions`);
                  }
                  const format = shotOpts?.type === 'jpeg' ? 'jpeg' : 'png';
                  const quality = format === 'jpeg' ? (shotOpts?.quality ?? 92) : undefined;
                  const captured = await cdp.send<{ data: string }>('Page.captureScreenshot', {
                    format,
                    ...(quality !== undefined ? { quality } : {}),
                    fromSurface: true,
                    captureBeyondViewport: true,
                    clip: {
                      x: Math.floor(rect.x),
                      y: Math.floor(rect.y),
                      width: Math.max(1, Math.ceil(rect.width)),
                      height: Math.max(1, Math.min(16_384, Math.ceil(rect.height))),
                      scale: 1,
                    },
                  });
                  return Buffer.from(captured.data, 'base64');
                },
              };
            },
          };
        },
      };
    },

    async close() {
      for (const c of cdpConnections) c.close();
      if (child && !child.killed) {
        try { child.kill(); } catch {}
      }
      // Give Windows file handles a brief tick to release before removing profile dir
      await new Promise((r) => setTimeout(r, 80));
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
    },
  };
}
