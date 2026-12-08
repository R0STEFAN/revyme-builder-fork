import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  observeScreenshotOperation,
  observeScreenshotOutputSchema,
  createOperationContext,
} from '@revyme/automation-core';
import { computeScreenshotSliceOffsets, captureHeadlessScreenshot } from '../src/mcp';

function makeFakeScreenshotBuffer(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
}

describe('computeScreenshotSliceOffsets', () => {
  it('splits tall page into overlapping viewport slices capped at maxSlices', () => {
    const slices = computeScreenshotSliceOffsets({
      scrollHeight: 4200,
      sliceHeight: 900,
      overlapPx: 60,
      maxSlices: 6,
    });
    expect(slices.length).toBeLessThanOrEqual(6);
    expect(slices[0]).toEqual({ index: 0, y: 0, height: 900 });
    expect(slices[1].y).toBe(840);
    expect(slices[slices.length - 1].y + slices[slices.length - 1].height).toBeGreaterThanOrEqual(4200);
  });

  it('returns 1 slice when page fits within a single viewport', () => {
    const slices = computeScreenshotSliceOffsets({
      scrollHeight: 720,
      sliceHeight: 900,
      overlapPx: 60,
      maxSlices: 6,
    });
    expect(slices).toEqual([{ index: 0, y: 0, height: 720 }]);
  });

  it('distributes offsets evenly when natural slices exceed maxSlices so the footer is captured', () => {
    const slices = computeScreenshotSliceOffsets({
      scrollHeight: 10000,
      sliceHeight: 900,
      overlapPx: 60,
      maxSlices: 6,
    });
    expect(slices).toHaveLength(6);
    expect(slices[0]).toEqual({ index: 0, y: 0, height: 900 });
    expect(slices[5]).toEqual({ index: 5, y: 9100, height: 900 });
    expect(slices[5].y + slices[5].height).toBeGreaterThanOrEqual(10000);
    for (let i = 1; i < slices.length; i++) {
      expect(slices[i].y).toBeGreaterThan(slices[i - 1].y);
    }
  });

  it('returns a single slice at y=0 when scrollHeight is zero or negative', () => {
    expect(
      computeScreenshotSliceOffsets({
        scrollHeight: 0,
        sliceHeight: 900,
        overlapPx: 60,
        maxSlices: 6,
      }),
    ).toEqual([{ index: 0, y: 0, height: 900 }]);
  });
});

describe('captureHeadlessScreenshot with slices', () => {
  const createdFiles: string[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const file of createdFiles.splice(0)) {
      try {
        fs.unlinkSync(file);
      } catch {
        // ignore cleanup errors
      }
    }
  });

  it('captures overlapping viewport slices, writes sequential files, and returns slice metadata', async () => {
    const fakePng = makeFakeScreenshotBuffer();
    const scrollPositions: number[] = [];
    const setViewportSize = vi.fn().mockResolvedValue(undefined);
    const waitForTimeout = vi.fn().mockResolvedValue(undefined);
    const pageScreenshot = vi.fn().mockResolvedValue(fakePng);

    const evaluate = vi.fn(async (fn: any, arg?: any) => {
      const fnSrc = String(fn);
      if (fnSrc.includes('window.scrollTo(0, y)') && typeof arg === 'number') {
        scrollPositions.push(arg);
        return undefined;
      }
      if (fnSrc.includes('scrollHeight') && !fnSrc.includes('postMessage') && !fnSrc.includes('for (let y')) {
        return 2400;
      }
      return undefined;
    });

    const page = {
      setViewportSize,
      goto: vi.fn().mockResolvedValue(undefined),
      waitForTimeout,
      evaluate,
      waitForFunction: vi.fn().mockResolvedValue(undefined),
      screenshot: pageScreenshot,
      locator: vi.fn(),
    };

    const launchBrowser = vi.fn().mockResolvedValue({
      newPage: vi.fn().mockResolvedValue(page),
      close: vi.fn().mockResolvedValue(undefined),
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes(':5175/preview/proj-sliced')) {
          return { ok: true, status: 200 } as any;
        }
        return { ok: false, status: 404 } as any;
      }),
    );

    const res = await captureHeadlessScreenshot({
      projectId: 'proj-sliced',
      filePath: 'app/page.client.tsx',
      files: new Map([['app/page.client.tsx', '<div data-id="root" />']]),
      viewport: 'desktop',
      nodeId: 'root',
      format: 'png',
      slices: true,
      sliceHeight: 900,
      maxSlices: 6,
      overlapPx: 60,
      launchBrowser,
    });

    expect(res.available).toBe(true);
    expect(res.status).toBe('ready');
    expect(res.slices).toHaveLength(3);
    expect(res.path).toBe(res.slices[0].path);
    expect(res.filePath).toBe(res.slices[0].path);
    expect(scrollPositions).toEqual([0, 840, 1500]);
    expect(pageScreenshot).toHaveBeenCalledTimes(3);
    expect(pageScreenshot).toHaveBeenCalledWith({ type: 'png', fullPage: false });
    expect(waitForTimeout).toHaveBeenCalledWith(120);
    expect(setViewportSize).toHaveBeenCalledWith({ width: 1200, height: 900 });

    for (const slice of res.slices) {
      createdFiles.push(slice.path);
      expect(slice.path).toContain(path.join(os.tmpdir(), 'revyme-screenshots'));
      expect(slice.path).toMatch(/proj-sliced-desktop-slice-0\d\.png$/);
      expect(fs.existsSync(slice.path)).toBe(true);
    }
  });
});

describe('observe.screenshot slice forwarding and schema', () => {
  it('forwards slices, sliceHeight, maxSlices, and overlapPx and preserves slices output', async () => {
    const captureScreenshot = vi.fn(async () => ({
      available: true,
      status: 'ready',
      filePath: '/tmp/revyme-screenshots/p-desktop-slice-01.png',
      dataUrl: 'data:image/png;base64,aGVsbG8=',
      bytes: 5,
      width: 1200,
      height: 800,
      waitedMs: 12,
      source: 'headless-chromium',
      slices: [
        { index: 0, y: 0, height: 800, path: '/tmp/revyme-screenshots/p-desktop-slice-01.png' },
        { index: 1, y: 740, height: 800, path: '/tmp/revyme-screenshots/p-desktop-slice-02.png' },
      ],
    }));

    const ctx = createOperationContext({
      adapters: { screenshotService: { captureScreenshot } },
    });

    const output = await observeScreenshotOperation.execute(
      {
        scope: { projectId: 'p', branchId: 'main', filePath: 'app/page.client.tsx' },
        revision: 1,
        files: new Map([['app/page.client.tsx', '<div data-id="root" />']]),
        config: {},
      },
      {
        viewport: 'desktop',
        slices: true,
        sliceHeight: 800,
        maxSlices: 4,
        overlapPx: 60,
      },
      ctx,
    );

    expect(captureScreenshot).toHaveBeenCalledWith(
      expect.objectContaining({
        viewport: 'desktop',
        slices: true,
        sliceHeight: 800,
        maxSlices: 4,
        overlapPx: 60,
      }),
    );

    const parsed = observeScreenshotOutputSchema.parse(output);
    expect(parsed.slices).toHaveLength(2);
    expect(parsed.primary.slices).toHaveLength(2);
    expect(parsed.results[0].slices?.[1]).toEqual({
      index: 1,
      y: 740,
      height: 800,
      path: '/tmp/revyme-screenshots/p-desktop-slice-02.png',
    });
  });
});
