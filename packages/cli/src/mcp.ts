// packages/cli/src/mcp.ts
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ErrorCode,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire as createNodeRequire } from 'node:module';
import { z } from 'zod';
import { defaultRegistry, createIdFactory } from '@revyme/automation-core';
import type { Operation, OperationContext, Scope, ScopePolicy } from '@revyme/automation-core';
import type { AutomationClient } from './client';
import { loadConfig } from './config';
import type { ProjectConfig } from './config';
import { findChromiumExecutable, launchCdpBrowser } from './headless-browser';

const DEFAULT_MCP_BRIDGE_URL = 'http://127.0.0.1:8082';
const DEFAULT_PREVIEW_URL = 'http://localhost:5175';
const DEFAULT_BUILDER_URL = 'http://localhost:3333';
const WRAPPER_ARG_KEYS = ['projectId', 'branchId', 'filePath', 'dryRun', 'headless'] as const;
const BRIDGE_BACKED_TOOLS = new Set([
  'observe.selection',
  'observe.layout',
  'observe.visuals',
  'observe.audit',
  'observe.viewportSummary',
  'observe.screenshot',
]);

export function resolveBridgeUrl(customUrl?: string): string {
  return (
    customUrl ||
    process.env.REVYME_MCP_BRIDGE_URL ||
    process.env.VITE_AI_SERVICE_URL ||
    DEFAULT_MCP_BRIDGE_URL
  ).replace(/\/+$/, '');
}

/**
 * Strip MCP wrapper fields from raw tool arguments unless the target
 * operation schema explicitly declares them on its Zod v4 `.shape`
 * (or declares `targetFile` / `path` for the `filePath` alias).
 */
export function sanitizeWrapperArgs(
  rawArgs: Record<string, unknown>,
  inputSchema: unknown
): Record<string, unknown> {
  const shape = (inputSchema as { shape?: Record<string, unknown> } | undefined)?.shape;
  const hasKey = (key: string) => Boolean(shape && Object.prototype.hasOwnProperty.call(shape, key));
  const cleaned = { ...rawArgs };
  for (const key of WRAPPER_ARG_KEYS) {
    if (key === 'filePath') {
      if (!hasKey('filePath') && !hasKey('targetFile') && !hasKey('path')) {
        delete cleaned.filePath;
      }
      continue;
    }
    if (!hasKey(key)) {
      delete cleaned[key];
    }
  }
  return cleaned;
}

/**
 * Resolve execution scope dynamically against `.revymelocal/automation.json`
 * (or an explicit static config override when provided without `dynamicConfig`).
 */
export function resolveCallScope(
  rawArgs: Record<string, unknown>,
  op: Pick<Operation, 'category' | 'scopePolicy'>,
  cwd: string,
  configOverride?: ProjectConfig
): Scope {
  const effectiveConfig = configOverride ?? loadConfig(cwd);
  const policy: ScopePolicy = op.scopePolicy ?? (op.category === 'meta' ? 'global' : 'branch-bound');

  const rawProjectId =
    typeof rawArgs.projectId === 'string' && rawArgs.projectId.trim()
      ? rawArgs.projectId.trim()
      : undefined;
  const rawBranchId =
    typeof rawArgs.branchId === 'string' && rawArgs.branchId.trim()
      ? rawArgs.branchId.trim()
      : undefined;

  const projectId =
    rawProjectId ||
    (configOverride
      ? configOverride.projectId || process.env.REVYME_PROJECT_ID
      : effectiveConfig.projectId) ||
    (policy === 'global' ? 'meta-project' : undefined);

  if (policy !== 'global' && !projectId) {
    throw new Error(
      'MISSING_PROJECT_ID: projectId is required. Provide it as an argument, in .revymelocal/automation.json, or via REVYME_PROJECT_ID.'
    );
  }

  const branchId =
    policy === 'project-bound'
      ? 'main'
      : rawBranchId ||
        (configOverride
          ? configOverride.branchId || process.env.REVYME_BRANCH_ID
          : effectiveConfig.branchId) ||
        'main';

  const scopeFilePath =
    (typeof rawArgs.filePath === 'string' && rawArgs.filePath) ||
    (typeof rawArgs.targetFile === 'string' && rawArgs.targetFile) ||
    (typeof rawArgs.componentFile === 'string' && rawArgs.componentFile) ||
    (typeof rawArgs.sourceFile === 'string' && rawArgs.sourceFile) ||
    undefined;

  return {
    projectId: projectId || 'meta-project',
    branchId,
    ...(scopeFilePath ? { filePath: scopeFilePath } : {}),
  };
}

function sanitizeFileSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'item';
}

async function probeReachableUrl(candidateUrls: string[]): Promise<string | null> {
  for (const candidate of candidateUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_500);
    try {
      const res = await fetch(candidate, { method: 'GET', signal: controller.signal });
      if (res.ok) return candidate;
    } catch {
      // Try next candidate URL
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

export function resolvePreviewRouteFromFiles(
  filePath?: string,
  files?: Map<string, string>,
): string {
  if (!filePath) return '/';
  const normalized = filePath.replace(/\\/g, '/');
  if (normalized === 'app/page.client.tsx' || normalized === 'app/page.tsx') return '/';

  const stripped = normalized
    .replace(/^app\//, '')
    .replace(/\/page(\.client)?\.tsx$/, '')
    .replace(/^page(\.client)?\.tsx$/, '');

  const segments = stripped
    .split('/')
    .filter((seg) => Boolean(seg) && !/^\([^)]+\)$/.test(seg));

  const resolvedSegments = segments.map((seg) => {
    if (!/^\[.+\]$/.test(seg)) return seg;
    // Pick first published CMS item slug when previewing a dynamic detail template
    const collectionHint = segments.find((s) => !/^\[.+\]$/.test(s));
    if (collectionHint && files) {
      const cmsRaw = files.get(`cms/${collectionHint}.json`);
      if (cmsRaw) {
        try {
          const items = JSON.parse(cmsRaw);
          const first = Array.isArray(items) ? items[0] : null;
          const slug = first?._slug || first?.slug;
          if (typeof slug === 'string' && slug) return slug;
        } catch {
          // Ignore malformed CMS JSON
        }
      }
    }
    return 'preview';
  });

  return resolvedSegments.length === 0 ? '/' : `/${resolvedSegments.join('/')}`;
}

async function defaultLaunchPlaywrightBrowser(): Promise<any | null> {
  const candidate = findChromiumExecutable();
  if (candidate) {
    try {
      return await launchCdpBrowser(candidate.path);
    } catch {
      // Fall back to Playwright package if native CDP launch fails
    }
  }

  const localRequire = createNodeRequire(import.meta.url);
  for (const modName of ['playwright', '@playwright/test']) {
    try {
      const pw = localRequire(modName);
      if (pw?.chromium) {
        return await pw.chromium.launch({ headless: true });
      }
    } catch {
      // Try next Playwright package
    }
  }
  return null;
}

export interface ScreenshotSliceOffset {
  index: number;
  y: number;
  height: number;
}

/**
 * Compute overlapping viewport-height vertical slice offsets down a page so
 * multi-fold captures cover the entire height (including the footer) while
 * staying within `maxSlices`.
 */
export function computeScreenshotSliceOffsets({
  scrollHeight,
  sliceHeight = 900,
  overlapPx = 60,
  maxSlices = 6,
}: {
  scrollHeight: number;
  sliceHeight?: number;
  overlapPx?: number;
  maxSlices?: number;
}): ScreenshotSliceOffset[] {
  const safeSliceHeight = Math.max(1, Math.round(sliceHeight));
  const safeMaxSlices = Math.max(1, Math.round(maxSlices));

  if (!Number.isFinite(scrollHeight) || scrollHeight <= 0) {
    return [{ index: 0, y: 0, height: safeSliceHeight }];
  }

  if (scrollHeight <= safeSliceHeight) {
    return [{ index: 0, y: 0, height: Math.round(scrollHeight) }];
  }

  const step = Math.max(200, safeSliceHeight - Math.max(0, overlapPx));
  const maxY = Math.max(0, Math.round(scrollHeight) - safeSliceHeight);
  const offsets: number[] = [];

  for (let y = 0; ; y += step) {
    const clampedY = Math.min(y, maxY);
    if (offsets.length === 0 || clampedY > offsets[offsets.length - 1]) {
      offsets.push(clampedY);
    }
    if (clampedY >= maxY) break;
  }

  if (offsets.length > safeMaxSlices) {
    if (safeMaxSlices === 1) {
      return [{ index: 0, y: 0, height: safeSliceHeight }];
    }
    return Array.from({ length: safeMaxSlices }, (_, index) => ({
      index,
      y: Math.round((maxY * index) / (safeMaxSlices - 1)),
      height: safeSliceHeight,
    }));
  }

  return offsets.map((y, index) => ({
    index,
    y,
    height: safeSliceHeight,
  }));
}

export async function captureHeadlessScreenshot({
  projectId,
  filePath,
  files,
  viewport,
  nodeId,
  format,
  pixelRatio,
  slices,
  sliceHeight,
  maxSlices,
  overlapPx,
  launchBrowser,
}: {
  projectId?: string;
  filePath?: string;
  files?: Map<string, string>;
  viewport?: string;
  nodeId?: string;
  format?: 'png' | 'jpeg';
  pixelRatio?: number;
  backgroundColor?: string;
  slices?: boolean;
  sliceHeight?: number;
  maxSlices?: number;
  overlapPx?: number;
  launchBrowser?: () => Promise<any>;
}): Promise<any> {
  const startTime = Date.now();
  if (!projectId) {
    return {
      available: false,
      status: 'unavailable',
      reason: 'HEADLESS_CAPTURE_FAILED',
      note: 'Project ID is required for headless screenshot capture.',
      waitedMs: 0,
    };
  }

  const vpName = viewport || 'desktop';
  const vpConfig: { width: number; height: number; prefix: string } = {
    mobile: { width: 390, height: 844, prefix: 'mobile-' },
    tablet: { width: 810, height: 1080, prefix: 'tablet-' },
    desktop: { width: 1200, height: 900, prefix: '' },
  }[vpName] || { width: 1200, height: 900, prefix: '' };

  const previewBase = (process.env.REVYME_PREVIEW_URL || DEFAULT_PREVIEW_URL).replace(/\/+$/, '');
  const builderBase = (process.env.REVYME_BUILDER_URL || DEFAULT_BUILDER_URL).replace(/\/+$/, '');
  const encodedId = encodeURIComponent(projectId);
  const targetUrl = await probeReachableUrl([
    `${previewBase}/preview/${encodedId}`,
    `${builderBase}/builder/${encodedId}`,
  ]);

  if (!targetUrl) {
    return {
      available: false,
      status: 'unavailable',
      reason: 'HEADLESS_CAPTURE_FAILED',
      note: 'No reachable preview or builder server found for headless capture.',
      waitedMs: Date.now() - startTime,
    };
  }

  let browser: any;
  try {
    browser = launchBrowser ? await launchBrowser() : await defaultLaunchPlaywrightBrowser();
    if (!browser) {
      return {
        available: false,
        status: 'unavailable',
        reason: 'HEADLESS_CAPTURE_FAILED',
        note: 'No Chromium/Chrome/Edge/Brave binary or Playwright runtime found for headless capture.',
        waitedMs: Date.now() - startTime,
      };
    }

    const page = await browser.newPage({
      viewport: { width: vpConfig.width, height: vpConfig.height },
      deviceScaleFactor: pixelRatio || 1,
    });
    if (typeof page.setViewportSize === 'function') {
      await page.setViewportSize({ width: vpConfig.width, height: vpConfig.height });
    }

    await page.goto(targetUrl, { waitUntil: 'networkidle', timeout: 15_000 });

    const targetNode = nodeId || 'root';
    if (targetUrl.startsWith(previewBase) && files && files.size > 0) {
      const filesPayload = Array.from(files.entries());
      const routeUrl = resolvePreviewRouteFromFiles(filePath, files);
      await page.evaluate(
        ({ filesList, route }: { filesList: Array<[string, string]>; route: string }) => {
          window.postMessage({ type: 'preview:force-theme', theme: 'light' }, '*');
          window.postMessage({ type: 'preview:project-files', files: filesList }, '*');
          window.postMessage({ type: 'preview:navigate', url: route }, '*');
        },
        { filesList: filesPayload, route: routeUrl },
      );
      if (typeof page.waitForFunction === 'function') {
        await page
          .waitForFunction(
            (sel: string) => Boolean(document.querySelector(sel)),
            targetNode === 'root' ? '[data-id="root"]' : `[data-id="${targetNode}"]`,
            { timeout: 6_000 },
          )
          .catch(() => {});
      }
      if (typeof page.waitForTimeout === 'function') {
        await page.waitForTimeout(350);
      }
    }

    await page.evaluate(() => (document as any).fonts?.ready).catch(() => {});
    if (typeof page.waitForFunction === 'function') {
      await page
        .waitForFunction(
          () => Array.from(document.querySelectorAll('img')).every((img: HTMLImageElement) => img.complete),
          { timeout: 4_000 }
        )
        .catch(() => {});
    }

    // Trigger IntersectionObserver (whileInView & SplitText view animations) across the full page
    // before capturing a full-page screenshot, then scroll back to top and let animations settle.
    await page.evaluate(async () => {
      const totalHeight = Math.max(document.documentElement?.scrollHeight || 0, document.body?.scrollHeight || 0);
      const step = Math.max(300, Math.floor((window.innerHeight || 900) * 0.65));
      for (let y = 0; y <= totalHeight; y += step) {
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 70));
      }
      window.scrollTo(0, 0);
    }).catch(() => {});
    if (typeof page.waitForTimeout === 'function') {
      await page.waitForTimeout(800);
    }

    const imgType = format === 'jpeg' ? 'jpeg' : 'png';
    const ext = imgType === 'jpeg' ? 'jpg' : 'png';
    const mime = imgType === 'jpeg' ? 'image/jpeg' : 'image/png';
    const screenshotDir = path.join(os.tmpdir(), 'revyme-screenshots');
    fs.mkdirSync(screenshotDir, { recursive: true });

    if (slices && targetNode === 'root') {
      const measuredHeight = await page
        .evaluate(() =>
          Math.max(document.documentElement?.scrollHeight || 0, document.body?.scrollHeight || 0),
        )
        .catch(() => 0);
      const effectiveScrollHeight =
        typeof measuredHeight === 'number' && Number.isFinite(measuredHeight) && measuredHeight > 0
          ? measuredHeight
          : vpConfig.height;
      const sliceOffsets = computeScreenshotSliceOffsets({
        scrollHeight: effectiveScrollHeight,
        sliceHeight: sliceHeight ?? 900,
        overlapPx: overlapPx ?? 60,
        maxSlices: maxSlices ?? 6,
      });

      const capturedSlices: Array<{ index: number; y: number; height: number; path: string }> = [];
      let firstBuffer: Buffer | null = null;
      let firstDataUrl = '';

      for (const slice of sliceOffsets) {
        if (typeof page.setViewportSize === 'function') {
          await page.setViewportSize({ width: vpConfig.width, height: slice.height });
        }
        await page.evaluate((y: number) => window.scrollTo(0, y), slice.y);
        if (typeof page.waitForTimeout === 'function') {
          await page.waitForTimeout(120);
        }
        const rawSliceShot = await page.screenshot({ type: imgType, fullPage: false });
        const sliceBuffer = Buffer.isBuffer(rawSliceShot) ? rawSliceShot : Buffer.from(rawSliceShot);
        const sliceLabel = String(slice.index + 1).padStart(2, '0');
        const slicePath = path.join(
          screenshotDir,
          `${sanitizeFileSegment(projectId)}-${sanitizeFileSegment(vpName)}-slice-${sliceLabel}.${ext}`,
        );
        fs.writeFileSync(slicePath, sliceBuffer);

        if (!firstBuffer) {
          firstBuffer = sliceBuffer;
          firstDataUrl = `data:${mime};base64,${sliceBuffer.toString('base64')}`;
        }
        capturedSlices.push({
          index: slice.index,
          y: slice.y,
          height: slice.height,
          path: slicePath,
        });
      }

      const primarySlice = capturedSlices[0];
      return {
        available: true,
        status: 'ready',
        path: primarySlice.path,
        filePath: primarySlice.path,
        dataUrl: firstDataUrl,
        bytes: firstBuffer?.length ?? 0,
        width: vpConfig.width,
        height: primarySlice.height,
        dimensions: { width: vpConfig.width, height: primarySlice.height },
        slices: capturedSlices,
        waitedMs: Date.now() - startTime,
        source: 'headless-chromium',
        note: `Captured ${capturedSlices.length} viewport slice(s) autonomously via headless Chromium engine`,
      };
    }

    const rawShot =
      targetNode === 'root'
        ? await page.screenshot({ type: imgType, fullPage: true })
        : await page.locator(`[data-id="${targetNode}"]`).first().screenshot({ type: imgType });

    const buffer = Buffer.isBuffer(rawShot) ? rawShot : Buffer.from(rawShot);
    const outPath = path.join(
      screenshotDir,
      `${sanitizeFileSegment(projectId)}-${sanitizeFileSegment(vpName)}-${sanitizeFileSegment(targetNode)}.${ext}`
    );
    fs.writeFileSync(outPath, buffer);

    const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`;
    return {
      available: true,
      status: 'ready',
      filePath: outPath,
      dataUrl,
      bytes: buffer.length,
      width: vpConfig.width,
      height: vpConfig.height,
      dimensions: { width: vpConfig.width, height: vpConfig.height },
      waitedMs: Date.now() - startTime,
      source: 'headless-chromium',
      note: 'Captured autonomously via headless Chromium engine',
    };
  } catch (err: any) {
    return {
      available: false,
      status: 'unavailable',
      reason: 'HEADLESS_CAPTURE_FAILED',
      note: err?.message || 'Headless capture failed',
      waitedMs: Date.now() - startTime,
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

export function createBridgeScreenshotService(
  customUrl?: string,
  deps?: { launchBrowser?: () => Promise<any>; headless?: boolean }
) {
  const bridgeUrl = resolveBridgeUrl(customUrl);

  return {
    async captureScreenshot({ snapshot, revision, filePath: requestedFilePath, viewport, nodeId, format, pixelRatio, backgroundColor, headless, slices, sliceHeight, maxSlices, overlapPx }: any) {
      const clientPage = [...snapshot.files.keys()].find((filePathKey: string) =>
        filePathKey.endsWith('/page.client.tsx') || filePathKey === 'page.client.tsx' || filePathKey.endsWith('page.client.tsx')
      );
      const filePath = requestedFilePath || clientPage || snapshot.scope.filePath;
      if (!filePath) {
        return {
          available: false,
          status: 'unavailable',
          reason: 'TARGET_FILE_NOT_FOUND',
          note: 'No canvas page is included in the automation snapshot.',
          waitedMs: 0,
        };
      }

      const explicitHeadless = Boolean(headless) || Boolean(deps?.headless);
      const preferHeadless =
        explicitHeadless ||
        Boolean(slices) ||
        process.env.REVYME_HEADLESS_SCREENSHOT === '1' ||
        process.env.REVYME_HEADLESS_SCREENSHOT === 'true';

      if (preferHeadless) {
        const headlessResult = await captureHeadlessScreenshot({
          projectId: snapshot.scope.projectId,
          filePath,
          files: snapshot.files,
          viewport,
          nodeId,
          format,
          pixelRatio,
          backgroundColor,
          slices,
          sliceHeight,
          maxSlices,
          overlapPx,
          launchBrowser: deps?.launchBrowser,
        });
        if (headlessResult?.available || explicitHeadless) {
          return headlessResult;
        }
      }

      const controller = new AbortController();
      // Bounded 5s timer: don't hang for 45s if browser tab is suspended in background
      const timer = setTimeout(() => controller.abort(), 5_000);
      try {
        const response = await fetch(`${bridgeUrl}/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            method: 'captureScreenshot',
            params: {
              projectId: snapshot.scope.projectId,
              branchId: snapshot.scope.branchId || 'main',
              filePath,
              revision: revision ?? snapshot.revision,
              viewport,
              nodeId,
              format,
              pixelRatio,
              backgroundColor,
            },
          }),
          signal: controller.signal,
        });
        if (!response.ok) {
          const payload = await response.json().catch(() => null) as { error?: string } | null;
          if (payload?.error?.startsWith('No editor tab connected')) {
            const headlessFallback = await captureHeadlessScreenshot({
              projectId: snapshot.scope.projectId,
              filePath,
              files: snapshot.files,
              viewport,
              nodeId,
              format,
              pixelRatio,
              backgroundColor,
              slices,
              sliceHeight,
              maxSlices,
              overlapPx,
              launchBrowser: deps?.launchBrowser,
            });
            if (headlessFallback?.available) {
              return headlessFallback;
            }
            return {
              available: false,
              status: 'unavailable',
              reason: 'EDITOR_NOT_CONNECTED',
              note: payload.error,
              waitedMs: 0,
            };
          }
          throw new Error(`Screenshot bridge returned HTTP ${response.status}`);
        }
        const payload = await response.json() as { ok?: boolean; result?: any; error?: string };
        if (!payload.ok) throw new Error(payload.error || 'Screenshot bridge returned an empty response');
        if (payload.result?.available === false) {
          const headlessFallback = await captureHeadlessScreenshot({
            projectId: snapshot.scope.projectId,
            filePath,
            files: snapshot.files,
            viewport,
            nodeId,
            format,
            pixelRatio,
            backgroundColor,
            slices,
            sliceHeight,
            maxSlices,
            overlapPx,
            launchBrowser: deps?.launchBrowser,
          });
          if (headlessFallback?.available) {
            return headlessFallback;
          }
        }
        return payload.result;
      } catch (err: any) {
        const errCode = err?.code || err?.cause?.code;
        if (
          err?.name === 'AbortError' ||
          err?.message?.includes('aborted') ||
          errCode === 'ECONNREFUSED' ||
          err?.message?.includes('ECONNREFUSED')
        ) {
          const headlessFallback = await captureHeadlessScreenshot({
            projectId: snapshot.scope.projectId,
            filePath,
            files: snapshot.files,
            viewport,
            nodeId,
            format,
            pixelRatio,
            backgroundColor,
            slices,
            sliceHeight,
            maxSlices,
            overlapPx,
            launchBrowser: deps?.launchBrowser,
          });

          if (headlessFallback?.available) {
            return headlessFallback;
          }
          return headlessFallback || {
            available: false,
            status: 'unavailable',
            reason: 'HEADLESS_CAPTURE_FAILED',
            note: err?.message || 'Headless capture failed',
            waitedMs: 0,
          };
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

async function postBridgeRpc(
  bridgeUrl: string,
  method: string,
  params: Record<string, unknown>,
  label: string,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(`${bridgeUrl}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, params }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`${label} returned HTTP ${response.status}`);
    const payload = await response.json() as { ok?: boolean; result?: unknown; error?: string };
    if (!payload.ok) throw new Error(payload.error || `${label} returned an empty response`);
    return payload.result;
  } finally {
    clearTimeout(timer);
  }
}

export function createBridgeAuditSnapshotService(customUrl?: string) {
  const bridgeUrl = resolveBridgeUrl(customUrl);

  return {
    async getSnapshot({ projectId, branchId, filePath, revision, viewport, properties, nodeIds }: {
      projectId: string;
      branchId: string;
      filePath: string;
      revision: number;
      viewport: string;
      properties?: string[];
      nodeIds?: string[];
    }) {
      return await postBridgeRpc(
        bridgeUrl,
        'observeAuditSnapshot',
        {
          projectId,
          branchId,
          filePath,
          revision,
          viewport,
          ...(properties ? { properties } : {}),
          ...(nodeIds ? { nodeIds } : {}),
        },
        'Audit snapshot bridge',
      );
    },
  };
}

export function createBridgeViewportSummaryService(customUrl?: string) {
  const bridgeUrl = resolveBridgeUrl(customUrl);

  return {
    async getViewportSummary({ projectId, branchId, filePath, revision, viewport, foldHeight }: {
      projectId: string;
      branchId: string;
      filePath: string;
      revision: number;
      viewport: string;
      foldHeight?: number;
    }) {
      return await postBridgeRpc(
        bridgeUrl,
        'observeViewportSummary',
        {
          projectId,
          branchId,
          filePath,
          revision,
          viewport,
          ...(foldHeight !== undefined ? { foldHeight } : {}),
        },
        'Viewport summary bridge',
      );
    },
  };
}

export interface McpServerOptions {
  client: AutomationClient;
  config?: ProjectConfig;
  cwd?: string;
  dynamicConfig?: boolean;
  bridgeUrl?: string;
  name?: string;
  version?: string;
}

function formatMcpError(
  code: string,
  message: string,
  issues: Array<{ code: string; path: Array<string | number>; message: string }>
): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          {
            ok: false,
            error: { code, message, issues },
            meta: { commitStatus: 'not_committed', revision: 0 },
          },
          null,
          2
        ),
      },
    ],
  };
}

export function toMcpToolName(opName: string): string {
  return opName.replace(/\./g, '_');
}

export function resolveMcpOperation(toolName: string): Operation | undefined {
  const direct = defaultRegistry.get(toolName);
  if (direct) return direct;
  const normalized = toolName.toLowerCase();
  for (const op of defaultRegistry.list()) {
    const mcpName = toMcpToolName(op.name);
    if (mcpName === toolName || mcpName.toLowerCase() === normalized) {
      return op;
    }
  }
  return undefined;
}

export function stripJsonSchemaMeta<T = unknown>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripJsonSchemaMeta(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '$schema') continue;
      out[k] = stripJsonSchemaMeta(v);
    }
    return out as T;
  }
  return value;
}

export function createMcpServer(options: McpServerOptions): Server {
  const { client, config } = options;
  const server = new Server(
    {
      name: options.name || 'revyme-automation',
      version: options.version || '2.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  // ListTools handler with cursor-based pagination
  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    const allOps = defaultRegistry.list();
    const cursorStr = request.params?.cursor;
    const startIndex = cursorStr ? parseInt(cursorStr, 10) : 0;
    const pageSize = 50;
    const pageOps = allOps.slice(startIndex, startIndex + pageSize);

    const tools = pageOps.map((op) => {
      let schemaObj: Record<string, unknown> = { type: 'object', properties: {} };
      try {
        const jsonSchema = stripJsonSchemaMeta(z.toJSONSchema(op.inputSchema)) as Record<string, unknown>;
        if (jsonSchema && jsonSchema.type === 'object') {
          schemaObj = jsonSchema;
        } else {
          schemaObj = {
            type: 'object',
            properties: {
              input: jsonSchema || {},
            },
          };
        }
      } catch {
        schemaObj = { type: 'object', properties: {} };
      }

      // Add optional projectId, branchId, and dryRun parameters to schema if not present
      const properties = { ...((schemaObj.properties as Record<string, unknown>) || {}) };
      if (!properties.projectId) {
        properties.projectId = {
          type: 'string',
          description: 'Project ID override (falls back to local configuration or REVYME_PROJECT_ID)',
        };
      }
      if (!properties.branchId) {
        properties.branchId = {
          type: 'string',
          description: 'Branch ID override (defaults to "main")',
        };
      }
      if (!properties.dryRun && op.kind === 'mutation') {
        properties.dryRun = {
          type: 'boolean',
          description: 'If true, generates and validates the plan without committing to storage',
        };
      }
      if (!properties.headless && (BRIDGE_BACKED_TOOLS.has(op.name) || op.environment === 'browser')) {
        properties.headless = {
          type: 'boolean',
          description: 'Bypass active browser tab and run autonomous headless capture (auto-fallback still runs when editor is closed)',
        };
      }

      return {
        name: toMcpToolName(op.name),
        description: `[${toMcpToolName(op.name)} / ${op.name}] ${op.description} [Category: ${op.category}, Kind: ${op.kind}, Task: ${op.ownerTask}]`,
        inputSchema: stripJsonSchemaMeta({
          ...schemaObj,
          properties,
        }) as Record<string, unknown>,
      };
    });

    const nextIndex = startIndex + pageSize;
    const nextCursor = nextIndex < allOps.length ? String(nextIndex) : undefined;

    return {
      tools,
      nextCursor,
    };
  });

  // CallTool handler
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const toolName = request.params.name;
    const rawArgs = (request.params.arguments || {}) as Record<string, unknown>;

    const op = resolveMcpOperation(toolName);
    if (!op) {
      const lookupName = toolName.includes('.') ? toolName : toolName.replace(/_/g, '.');
      const suggestions = defaultRegistry.findNearMatches(lookupName);
      return formatMcpError(
        'UNKNOWN_OPERATION',
        `Tool "${toolName}" is not registered. Did you mean: ${suggestions.join(', ')}?`,
        [{ code: 'UNKNOWN_OPERATION', path: [], message: `Unknown tool "${toolName}"` }],
      );
    }

    const useDynamicConfig = !options.config || options.dynamicConfig === true;
    const effectiveCwd = options.cwd || config?.projectDir || process.cwd();

    let scope: Scope;
    try {
      scope = resolveCallScope(rawArgs, op, effectiveCwd, useDynamicConfig ? undefined : config);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith('MISSING_PROJECT_ID')) {
        return formatMcpError(
          'MISSING_PROJECT_ID',
          `projectId is required to execute "${toolName}". Provide it as an argument, in .revymelocal/automation.json, or via REVYME_PROJECT_ID.`,
          [{ code: 'MISSING_PROJECT_ID', path: ['projectId'], message: 'Missing project ID' }],
        );
      }
      throw err;
    }

    const headless = Boolean(rawArgs.headless);

    if ((BRIDGE_BACKED_TOOLS.has(op.name) || op.environment === 'browser') && !headless) {
      const bridgeStatusUrl = resolveBridgeUrl(options.bridgeUrl);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1_500);
      try {
        const statusRes = await fetch(`${bridgeStatusUrl}/api/mcp/status`, {
          method: 'GET',
          signal: controller.signal,
        });
        if (statusRes.ok) {
          const statusJson = (await statusRes.json().catch(() => null)) as {
            activeTabsInfo?: Array<{ websiteId?: string; role?: string }>;
          } | null;
          const activeTabsInfo = Array.isArray(statusJson?.activeTabsInfo) ? statusJson.activeTabsInfo : [];
          if (activeTabsInfo.length > 0 && !activeTabsInfo.some((tab) => tab.websiteId === scope.projectId)) {
            const activeIds = activeTabsInfo.map((t) => t.websiteId).filter(Boolean).join(', ');
            return formatMcpError(
              'SCOPE_AMBIGUOUS',
              `Active browser canvas tab(s) belong to project [${activeIds}] while "${toolName}" targets "${scope.projectId}". Open the matching project tab or pass headless: true.`,
              [
                {
                  code: 'SCOPE_AMBIGUOUS',
                  path: ['projectId'],
                  message: `Active tabs (${activeIds}) do not match target project "${scope.projectId}"`,
                },
              ],
            );
          }
        }
      } catch {
        // Bridge unreachable — fall back to headless / downstream error handling
      } finally {
        clearTimeout(timer);
      }
    }

    const dryRun = Boolean(rawArgs.dryRun);
    const opInput = sanitizeWrapperArgs(rawArgs, op.inputSchema);

    // Progress reporting helper
    const progressToken = (extra as any)?._meta?.progressToken;
    const trace = (event: string, data: Record<string, unknown>) => {
      if (progressToken && typeof server.notification === 'function') {
        server.notification({
          method: 'notifications/progress',
          params: {
            progressToken,
            progress: 50,
            total: 100,
            message: `${event}: ${JSON.stringify(data)}`,
          },
        }).catch(() => {});
      }
    };

    const context: OperationContext = {
      createId: createIdFactory('mcp'),
      signal: extra.signal || new AbortController().signal,
      trace,
      adapters: {
        screenshotService: createBridgeScreenshotService(options.bridgeUrl, { headless }),
        ...(headless
          ? {}
          : {
              auditSnapshotService: createBridgeAuditSnapshotService(options.bridgeUrl),
              viewportSummaryService: createBridgeViewportSummaryService(options.bridgeUrl),
            }),
      },
    };

    const result = await client.execute(scope, op.name, opInput, {
      dryRun,
      context,
    });

    return formatMcpToolResult(op.name, result);
  });

  return server;
}

function extractImageBlocksFromEntry(entry: any, seenData: Set<string>): Array<{ type: 'image'; mimeType: string; data: string }> {
  const dataUrl = entry?.dataUrl;
  if (typeof dataUrl !== 'string') return [];
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl);
  if (!match) return [];
  const mimeType = match[1];
  const data = match[2];
  if (seenData.has(data)) return [];
  seenData.add(data);
  return [{ type: 'image', mimeType, data }];
}

function sanitizeScreenshotEntry(entry: any): any {
  if (!entry || typeof entry !== 'object') return entry;
  const shouldStrip = Boolean(entry.filePath) || (typeof entry.dataUrl === 'string' && entry.dataUrl.length > 512);
  if (!shouldStrip) return entry;
  const { dataUrl: _omitted, ...rest } = entry;
  return rest;
}

export function formatMcpToolResult(toolName: string, result: any): {
  isError: boolean;
  content: Array<{ type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string }>;
} {
  if (toolName === 'observe.screenshot' && result?.ok && result?.data) {
    const seenData = new Set<string>();
    const imageBlocks: Array<{ type: 'image'; mimeType: string; data: string }> = [];
    const data = result.data;

    if (data.primary) imageBlocks.push(...extractImageBlocksFromEntry(data.primary, seenData));
    if (Array.isArray(data.captures)) {
      for (const item of data.captures) imageBlocks.push(...extractImageBlocksFromEntry(item, seenData));
    }
    if (Array.isArray(data.results)) {
      for (const item of data.results) imageBlocks.push(...extractImageBlocksFromEntry(item, seenData));
    }

    const sanitizedResult = {
      ...result,
      data: {
        ...data,
        ...(data.primary ? { primary: sanitizeScreenshotEntry(data.primary) } : {}),
        ...(Array.isArray(data.captures) ? { captures: data.captures.map(sanitizeScreenshotEntry) } : {}),
        ...(Array.isArray(data.results) ? { results: data.results.map(sanitizeScreenshotEntry) } : {}),
      },
    };

    return {
      isError: !result.ok,
      content: [
        { type: 'text', text: JSON.stringify(sanitizedResult, null, 2) },
        ...imageBlocks,
      ],
    };
  }

  return {
    isError: !result?.ok,
    content: [
      {
        type: 'text',
        text: JSON.stringify(result, null, 2),
      },
    ],
  };
}

export async function startStdioServer(options: McpServerOptions): Promise<Server> {
  const server = createMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}
