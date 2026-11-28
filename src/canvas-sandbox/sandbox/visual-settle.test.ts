// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from 'vitest';
import { hasVisibleChildren, isMonotoneRgbaBuffer, settleSandboxDom } from './visual-settle';

describe('visual-settle (MCP-004)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('detects monotone blank RGBA buffers and rejects non-uniform content', () => {
    const empty = new Uint8ClampedArray(0);
    const single = new Uint8ClampedArray([12, 34, 56, 255]);
    const blank = new Uint8ClampedArray([255, 255, 255, 255, 255, 255, 255, 255]);
    const transparent = new Uint8ClampedArray([0, 0, 0, 0, 0, 0, 0, 0]);
    const content = new Uint8ClampedArray([255, 255, 255, 255, 17, 17, 17, 255]);

    expect(isMonotoneRgbaBuffer(empty)).toBe(true);
    expect(isMonotoneRgbaBuffer(single)).toBe(true);
    expect(isMonotoneRgbaBuffer(blank)).toBe(true);
    expect(isMonotoneRgbaBuffer(transparent)).toBe(true);
    expect(isMonotoneRgbaBuffer(content)).toBe(false);
  });

  it('finishes finite animations while leaving infinite ambient animations untouched', async () => {
    const finite = { effect: { getTiming: () => ({ iterations: 1 }) }, finish: vi.fn() };
    const ambient = { effect: { getTiming: () => ({ iterations: Infinity }) }, finish: vi.fn() };
    const root = document.createElement('div');
    const origGetAnimations = (document as unknown as { getAnimations?: unknown }).getAnimations;
    (document as unknown as { getAnimations: () => unknown[] }).getAnimations = vi
      .fn()
      .mockReturnValue([finite, ambient]);
    try {
      await settleSandboxDom(root, { finishFiniteAnimations: true, timeoutMs: 50 });
      expect(finite.finish).toHaveBeenCalledTimes(1);
      expect(ambient.finish).not.toHaveBeenCalled();
    } finally {
      if (origGetAnimations === undefined) {
        delete (document as unknown as { getAnimations?: unknown }).getAnimations;
      } else {
        (document as unknown as { getAnimations?: unknown }).getAnimations = origGetAnimations;
      }
    }
  });

  it('bounds waiting by timeoutMs when fonts or images never settle', async () => {
    const root = document.createElement('div');
    const img = document.createElement('img');
    img.setAttribute('src', 'https://example.com/slow.png');
    Object.defineProperty(img, 'complete', { value: false, configurable: true });
    root.appendChild(img);

    const origFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    Object.defineProperty(document, 'fonts', {
      value: { ready: new Promise<void>(() => {}) },
      configurable: true,
    });

    try {
      const started = Date.now();
      await settleSandboxDom(root, { timeoutMs: 30 });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(300);
    } finally {
      if (origFonts) {
        Object.defineProperty(document, 'fonts', origFonts);
      } else {
        delete (document as unknown as { fonts?: unknown }).fonts;
      }
    }
  });

  it('detects visible children only when both root and at least one descendant have positive bounds', () => {
    const emptyRoot = document.createElement('div');
    vi.spyOn(emptyRoot, 'getBoundingClientRect').mockReturnValue({ width: 100, height: 100 } as DOMRect);
    expect(hasVisibleChildren(emptyRoot)).toBe(false);

    const collapsedRoot = document.createElement('div');
    const visibleChild = document.createElement('p');
    vi.spyOn(collapsedRoot, 'getBoundingClientRect').mockReturnValue({ width: 0, height: 0 } as DOMRect);
    vi.spyOn(visibleChild, 'getBoundingClientRect').mockReturnValue({ width: 80, height: 20 } as DOMRect);
    collapsedRoot.appendChild(visibleChild);
    expect(hasVisibleChildren(collapsedRoot)).toBe(false);

    const root = document.createElement('div');
    const child = document.createElement('div');
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({ width: 200, height: 200 } as DOMRect);
    vi.spyOn(child, 'getBoundingClientRect').mockReturnValue({ width: 50, height: 20 } as DOMRect);
    root.appendChild(child);
    expect(hasVisibleChildren(root)).toBe(true);
  });
});
