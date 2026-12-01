// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';
import sandboxConfig from '../../../vite.sandbox.config';
import previewConfig from '../../../vite.preview.config';
import { setContentRoot, setCurrentSandboxTransform } from './sandbox-state';
import { captureElement, getViewportSummary, resolveCodeComponentLocAtPoint } from './read-handlers';
import { resetFontEmbedCache } from './font-embed';

const toPngMock = vi.fn().mockResolvedValue('data:image/png;base64,ok');
const toJpegMock = vi.fn().mockResolvedValue('data:image/jpeg;base64,ok');
const toSvgMock = vi.fn().mockResolvedValue('data:image/svg+xml;charset=utf-8,<svg/>');
let toCanvasImpl: ((...args: unknown[]) => Promise<unknown>) | undefined = undefined;

vi.mock('html-to-image', () => ({
  get toCanvas() {
    return toCanvasImpl;
  },
  toPng: (...args: unknown[]) => toPngMock(...args),
  toJpeg: (...args: unknown[]) => toJpegMock(...args),
  toSvg: (...args: unknown[]) => toSvgMock(...args),
}));

describe('vite sandbox & preview publicDir configuration', () => {
  const expectedPublicDir = path.resolve(__dirname, '../../../public');

  it('configures publicDir in vite.sandbox.config.ts to the root public directory', () => {
    expect(sandboxConfig.publicDir).toBe(expectedPublicDir);
  });

  it('configures publicDir in vite.preview.config.ts to the root public directory', () => {
    expect(previewConfig.publicDir).toBe(expectedPublicDir);
  });
});

describe('captureElement', () => {
  beforeEach(() => {
    toCanvasImpl = undefined;
    toPngMock.mockClear();
    toJpegMock.mockClear();
    toSvgMock.mockClear();
  });

  it('passes onImageErrorHandler returning true to html-to-image so broken image decodes resolve gracefully', async () => {
    const root = document.createElement('div');
    const target = document.createElement('div');
    target.setAttribute('data-node-id', 'vp1_node-1');
    root.appendChild(target);
    setContentRoot(root);

    const res = await captureElement('node-1', 'vp1_', { format: 'png', pixelRatio: 1 });
    expect(res).toBe('data:image/png;base64,ok');
    expect(toPngMock).toHaveBeenCalledTimes(1);

    const passedOptions = toPngMock.mock.calls[0][1] as { onImageErrorHandler?: () => boolean };
    expect(typeof passedOptions.onImageErrorHandler).toBe('function');
    expect(passedOptions.onImageErrorHandler!()).toBe(true);
  });

  it('keeps cross-origin images in captures so externally hosted project photography is visible', async () => {
    const root = document.createElement('div');
    const target = document.createElement('div');
    target.setAttribute('data-node-id', 'vp1_node-1');
    root.appendChild(target);
    setContentRoot(root);

    await captureElement('node-1', 'vp1_', { format: 'jpeg', pixelRatio: 1 });
    expect(toJpegMock).toHaveBeenCalledTimes(1);

    const passedOptions = toJpegMock.mock.calls[0][1] as {
      filter?: (node: Node) => boolean;
      onImageErrorHandler?: () => boolean;
    };
    // Do not drop remote project photography; html-to-image handles CORS
    // failures through its configured image-error placeholder instead.
    expect(passedOptions.filter).toBeUndefined();
    expect(passedOptions.onImageErrorHandler?.()).toBe(true);
  });

  it('temporarily restores display on culled elements (data-culled) during capture and restores display: none afterwards', async () => {
    const root = document.createElement('div');
    const target = document.createElement('div');
    target.setAttribute('data-node-id', 'vp1_node-culled');
    target.setAttribute('data-culled', 'true');
    target.style.display = 'none';
    root.appendChild(target);
    setContentRoot(root);

    let displayDuringCapture = '';
    toPngMock.mockImplementationOnce(async (el: HTMLElement) => {
      displayDuringCapture = el.style.display;
      return 'data:image/png;base64,ok-uncull';
    });

    const res = await captureElement('node-culled', 'vp1_', { format: 'png', pixelRatio: 1 });
    expect(res).toBe('data:image/png;base64,ok-uncull');
    expect(displayDuringCapture).toBe('');
    expect(target.style.display).toBe('none');
  });

  it('retries toCanvas once when first frame is monotone on an element with visible children', async () => {
    const root = document.createElement('div');
    const target = document.createElement('div');
    const child = document.createElement('p');
    target.setAttribute('data-node-id', 'vp1_node-retry');
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({ width: 320, height: 180 } as DOMRect);
    vi.spyOn(child, 'getBoundingClientRect').mockReturnValue({ width: 120, height: 24 } as DOMRect);
    target.appendChild(child);
    root.appendChild(target);
    setContentRoot(root);

    const blankCanvas = {
      width: 2,
      height: 1,
      getContext: () => ({
        getImageData: () => ({ data: new Uint8ClampedArray([255, 255, 255, 255, 255, 255, 255, 255]) }),
      }),
      toDataURL: vi.fn().mockReturnValue('data:image/png;base64,blank'),
    };
    const paintedCanvas = {
      width: 2,
      height: 1,
      getContext: () => ({
        getImageData: () => ({ data: new Uint8ClampedArray([255, 255, 255, 255, 17, 17, 17, 255]) }),
      }),
      toDataURL: vi.fn().mockReturnValue('data:image/png;base64,painted'),
    };
    const toCanvasMock = vi
      .fn()
      .mockResolvedValueOnce(blankCanvas)
      .mockResolvedValueOnce(paintedCanvas);
    toCanvasImpl = toCanvasMock;

    const res = await captureElement('node-retry', 'vp1_', { format: 'png', pixelRatio: 1 });
    expect(res).toBe('data:image/png;base64,painted');
    expect(toCanvasMock).toHaveBeenCalledTimes(2);
    expect(paintedCanvas.toDataURL).toHaveBeenCalledWith('image/png', 0.95);
    expect(toPngMock).not.toHaveBeenCalled();
  });

  it('retries toCanvas at most once when frame remains monotone, and skips retry on empty elements', async () => {
    const root = document.createElement('div');
    const targetWithChildren = document.createElement('div');
    const child = document.createElement('div');
    targetWithChildren.setAttribute('data-node-id', 'vp1_still-blank');
    vi.spyOn(targetWithChildren, 'getBoundingClientRect').mockReturnValue({ width: 200, height: 100 } as DOMRect);
    vi.spyOn(child, 'getBoundingClientRect').mockReturnValue({ width: 50, height: 50 } as DOMRect);
    targetWithChildren.appendChild(child);

    const emptyTarget = document.createElement('div');
    emptyTarget.setAttribute('data-node-id', 'vp1_empty');
    vi.spyOn(emptyTarget, 'getBoundingClientRect').mockReturnValue({ width: 200, height: 100 } as DOMRect);

    root.appendChild(targetWithChildren);
    root.appendChild(emptyTarget);
    setContentRoot(root);

    const alwaysBlankCanvas = {
      width: 2,
      height: 1,
      getContext: () => ({
        getImageData: () => ({ data: new Uint8ClampedArray([255, 255, 255, 255, 255, 255, 255, 255]) }),
      }),
      toDataURL: vi.fn().mockReturnValue('data:image/jpeg;base64,blank'),
    };
    const toCanvasMock = vi.fn().mockResolvedValue(alwaysBlankCanvas);
    toCanvasImpl = toCanvasMock;

    const res1 = await captureElement('still-blank', 'vp1_', { format: 'jpeg', pixelRatio: 1 });
    expect(res1).toBe('data:image/jpeg;base64,blank');
    expect(toCanvasMock).toHaveBeenCalledTimes(2);
    expect(alwaysBlankCanvas.toDataURL).toHaveBeenCalledWith('image/jpeg', 0.95);

    toCanvasMock.mockClear();
    const res2 = await captureElement('empty', 'vp1_', { format: 'png', pixelRatio: 1 });
    expect(res2).toBe('data:image/jpeg;base64,blank');
    expect(toCanvasMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to toPng/toJpeg when toCanvas getContext("2d") returns null', async () => {
    const root = document.createElement('div');
    const target = document.createElement('div');
    target.setAttribute('data-node-id', 'vp1_no-ctx');
    root.appendChild(target);
    setContentRoot(root);

    toCanvasImpl = vi.fn().mockResolvedValue({
      width: 100,
      height: 100,
      getContext: () => null,
      toDataURL: () => 'data:,',
    });

    const res = await captureElement('no-ctx', 'vp1_', { format: 'png', pixelRatio: 1 });
    expect(res).toBe('data:image/png;base64,ok');
    expect(toPngMock).toHaveBeenCalledTimes(1);
  });

  it('applies setupState atomically and restores scrollTop and data-variant in finally even on error', async () => {
    const root = document.createElement('div');
    const target = document.createElement('div');
    target.setAttribute('data-node-id', 'vp1_stateful');
    target.setAttribute('data-variant', 'default');
    target.scrollTop = 25;
    root.appendChild(target);
    setContentRoot(root);

    let scrollDuring = -1;
    let variantDuring: string | null = null;
    toPngMock.mockImplementationOnce(async (el: HTMLElement) => {
      scrollDuring = el.scrollTop;
      variantDuring = el.getAttribute('data-variant');
      throw new Error('capture-boom');
    });

    const res = await captureElement('stateful', 'vp1_', {
      format: 'png',
      pixelRatio: 1,
      setupState: { scrollToY: 320, forceVariant: 'hover', finishFiniteAnimations: true },
    });

    expect(res).toBeNull();
    expect(scrollDuring).toBe(320);
    expect(variantDuring).toBe('hover');
    expect(target.scrollTop).toBe(25);
    expect(target.getAttribute('data-variant')).toBe('default');

    // Also verify removal of data-variant when none existed before capture
    const plain = document.createElement('div');
    plain.setAttribute('data-node-id', 'vp1_plain');
    root.appendChild(plain);
    toPngMock.mockImplementationOnce(async (el: HTMLElement) => {
      expect(el.getAttribute('data-variant')).toBe('open');
      return 'data:image/png;base64,ok-variant';
    });
    const okRes = await captureElement('plain', 'vp1_', {
      format: 'png',
      pixelRatio: 1,
      setupState: { forceVariant: 'open' },
    });
    expect(okRes).toBe('data:image/png;base64,ok-variant');
    expect(plain.hasAttribute('data-variant')).toBe(false);
  });

  it('embeds matching custom @font-face CSS into fontEmbedCSS when skipFonts is not set', async () => {
    resetFontEmbedCache();
    const prevFetch = globalThis.fetch;
    const styleEl = document.createElement('style');
    styleEl.setAttribute('data-canvas-fonts', 'true');
    styleEl.textContent = `
      @font-face {
        font-family: 'Compacta Mobsters';
        src: url('/api/uploads/compacta.woff2') format('woff2');
      }
    `;
    document.head.appendChild(styleEl);

    const root = document.createElement('div');
    const target = document.createElement('h2');
    target.setAttribute('data-node-id', 'vp1_heading-1');
    target.style.fontFamily = 'var(--typo-h2-fluid-font)';
    root.appendChild(target);
    setContentRoot(root);

    const getCS = vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      fontFamily: '"Compacta Mobsters", sans-serif',
    } as CSSStyleDeclaration);
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'font/woff2' },
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    }) as unknown as typeof fetch;

    try {
      await captureElement('heading-1', 'vp1_', { format: 'png', pixelRatio: 1 });
      const opts = toPngMock.mock.calls[0][1] as { skipFonts?: boolean; fontEmbedCSS?: string };
      expect(opts.skipFonts).toBe(true);
      expect(opts.fontEmbedCSS).toContain("font-family: 'Compacta Mobsters'");
      expect(opts.fontEmbedCSS).toContain('data:font/woff2;base64,AQIDBA==');

      toPngMock.mockClear();
      await captureElement('heading-1', 'vp1_', { format: 'png', pixelRatio: 1, skipFonts: true });
      const skipOpts = toPngMock.mock.calls[0][1] as { skipFonts?: boolean; fontEmbedCSS?: string };
      expect(skipOpts.skipFonts).toBe(true);
      expect(skipOpts.fontEmbedCSS).toBeUndefined();
    } finally {
      globalThis.fetch = prevFetch;
      getCS.mockRestore();
      styleEl.remove();
      resetFontEmbedCache();
    }
  });
});

function mockRect(el: Element, rect: { left: number; top: number; width: number; height: number }) {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    x: rect.left,
    y: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    toJSON: () => ({}),
  } as DOMRect);
}

describe('getViewportSummary', () => {
  it('skips overlay portals, normalizes against vpRoot + scale, maps ARIA roles, and safely falls back when Range.getBoundingClientRect is absent in jsdom', async () => {
    const root = document.createElement('div');
    const portal = document.createElement('div');
    portal.setAttribute('data-viewport', 'desktop');
    portal.setAttribute('data-overlay-portal', 'desktop');
    const portalBtn = document.createElement('button');
    portalBtn.setAttribute('data-id', 'portal-btn');
    portalBtn.textContent = 'Portal Ghost';
    mockRect(portalBtn, { left: 100, top: 100, width: 100, height: 40 });
    portal.appendChild(portalBtn);

    const vpRoot = document.createElement('div');
    vpRoot.setAttribute('data-viewport', 'desktop');
    vpRoot.setAttribute('data-viewport-width', '1200');
    mockRect(vpRoot, { left: 100, top: 50, width: 600, height: 500 });

    const header = document.createElement('header');
    header.setAttribute('data-id', 'hdr');
    mockRect(header, { left: 100, top: 50, width: 600, height: 40 });

    const nav = document.createElement('nav');
    nav.setAttribute('data-id', 'nav');
    nav.setAttribute('aria-label', 'Primary');
    mockRect(nav, { left: 110, top: 55, width: 100, height: 30 });

    const link = document.createElement('a');
    link.setAttribute('data-id', 'docs-link');
    link.setAttribute('href', '/docs');
    link.textContent = 'Docs';
    mockRect(link, { left: 115, top: 60, width: 30, height: 15 });

    const heading = document.createElement('h1');
    heading.setAttribute('data-id', 'title');
    heading.textContent = 'Hero Title';
    mockRect(heading, { left: 110, top: 100, width: 200, height: 25 });

    const section = document.createElement('section');
    section.setAttribute('data-id', 'sec');
    section.setAttribute('aria-label', 'Pricing');
    mockRect(section, { left: 100, top: 440, width: 600, height: 50 });

    const footer = document.createElement('footer');
    footer.setAttribute('data-id', 'ftr');
    mockRect(footer, { left: 100, top: 500, width: 600, height: 40 });

    const embeddedBtn = document.createElement('button');
    embeddedBtn.textContent = 'Inside Code Component';
    mockRect(embeddedBtn, { left: 710, top: 100, width: 80, height: 20 });

    vpRoot.append(header, nav, link, heading, section, footer, embeddedBtn);
    root.append(portal, vpRoot);
    setContentRoot(root);
    setCurrentSandboxTransform({ x: 0, y: 0, scale: 0.5 });

    try {
      const items = await getViewportSummary('desktop', 800);
      expect(items.some((item) => item.nodeId === 'portal-btn')).toBe(false);

      expect(items.find((i) => i.nodeId === 'hdr')).toMatchObject({
        role: 'banner',
        place: 'in',
        box: { left: 0, top: 0, width: 1200, height: 80 },
      });
      expect(items.find((i) => i.nodeId === 'nav')).toMatchObject({
        role: 'navigation',
        name: 'Primary',
        place: 'in',
      });
      expect(items.find((i) => i.nodeId === 'docs-link')).toMatchObject({
        role: 'link',
        name: 'Docs',
        place: 'in',
      });
      expect(items.find((i) => i.nodeId === 'title')).toMatchObject({
        role: 'heading',
        name: 'Hero Title',
        place: 'in',
        box: { left: 20, top: 100, width: 400, height: 50 },
      });
      expect(items.find((i) => i.nodeId === 'sec')).toMatchObject({
        role: 'region',
        name: 'Pricing',
        place: 'partly',
        box: { left: 0, top: 780, width: 1200, height: 100 },
      });
      expect(items.find((i) => i.nodeId === 'ftr')).toMatchObject({
        role: 'contentinfo',
        place: 'below',
        box: { left: 0, top: 900, width: 1200, height: 80 },
      });
      expect(items.find((i) => i.nodeId === null && i.name === 'Inside Code Component')).toMatchObject({
        nodeId: null,
        role: 'button',
        place: 'aside',
        box: { left: 1220, top: 100, width: 160, height: 40 },
      });
    } finally {
      setCurrentSandboxTransform({ x: 0, y: 0, scale: 1 });
    }
  });

  it('uses Range.getBoundingClientRect on text-bearing leaf elements when supported', async () => {
    const root = document.createElement('div');
    const vpRoot = document.createElement('div');
    vpRoot.setAttribute('data-viewport', 'desktop');
    vpRoot.setAttribute('data-viewport-width', '1200');
    mockRect(vpRoot, { left: 0, top: 0, width: 1200, height: 800 });

    const p = document.createElement('p');
    p.setAttribute('data-id', 'copy');
    p.textContent = 'Tight text box';
    // Element box spans full width, while Range measures the tight glyph bounds
    mockRect(p, { left: 0, top: 20, width: 1200, height: 24 });

    vpRoot.appendChild(p);
    root.appendChild(vpRoot);
    setContentRoot(root);
    setCurrentSandboxTransform({ x: 0, y: 0, scale: 1 });

    const createRangeSpy = vi.spyOn(document, 'createRange').mockReturnValue({
      selectNodeContents: vi.fn(),
      getBoundingClientRect: () => ({
        left: 24,
        top: 22,
        width: 112,
        height: 18,
        x: 24,
        y: 22,
        right: 136,
        bottom: 40,
      }),
    } as unknown as Range);

    try {
      const items = await getViewportSummary('desktop', 800);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        nodeId: 'copy',
        role: 'paragraph',
        name: 'Tight text box',
        place: 'in',
        box: { left: 24, top: 22, width: 112, height: 18 },
      });
    } finally {
      createRangeSpy.mockRestore();
    }
  });
});

describe('resolveCodeComponentLocAtPoint', () => {
  it('resolves closest [data-revyme-loc] ancestor and parses paths containing colons from the right', async () => {
    const outer = document.createElement('div');
    outer.setAttribute('data-revyme-loc', 'C:\\repo:main\\Card.tsx:14:6');
    const inner = document.createElement('span');
    outer.appendChild(inner);
    document.body.appendChild(outer);

    const origElementsFromPoint = document.elementsFromPoint;
    (document as any).elementsFromPoint = vi.fn().mockReturnValue([inner, outer]);
    try {
      const loc = await resolveCodeComponentLocAtPoint(50, 80);
      expect(loc).toEqual({
        file: 'C:\\repo:main\\Card.tsx',
        line: 14,
        column: 6,
      });
    } finally {
      (document as any).elementsFromPoint = origElementsFromPoint;
      outer.remove();
    }
  });

  it('falls back to document.elementFromPoint when elementsFromPoint is unavailable', async () => {
    const card = document.createElement('section');
    card.setAttribute('data-revyme-loc', 'ns:Hero.tsx:7:4');
    const label = document.createElement('p');
    card.appendChild(label);
    document.body.appendChild(card);

    const origElementsFromPoint = document.elementsFromPoint;
    const origElementFromPoint = document.elementFromPoint;
    (document as any).elementsFromPoint = undefined;
    (document as any).elementFromPoint = vi.fn().mockReturnValue(label);
    try {
      const loc = await resolveCodeComponentLocAtPoint(12, 34);
      expect(loc).toEqual({ file: 'ns:Hero.tsx', line: 7, column: 4 });
    } finally {
      (document as any).elementsFromPoint = origElementsFromPoint;
      (document as any).elementFromPoint = origElementFromPoint;
      card.remove();
    }
  });

  it('returns null when no element matches or when data-revyme-loc is malformed', async () => {
    const plain = document.createElement('div');
    const malformed = document.createElement('span');
    malformed.setAttribute('data-revyme-loc', 'Card.tsx:notanumber:2');
    plain.appendChild(malformed);
    document.body.appendChild(plain);

    const origElementsFromPoint = document.elementsFromPoint;
    (document as any).elementsFromPoint = vi.fn().mockReturnValue([malformed, plain]);
    try {
      expect(await resolveCodeComponentLocAtPoint(0, 0)).toBeNull();
      (document as any).elementsFromPoint = vi.fn().mockReturnValue([]);
      expect(await resolveCodeComponentLocAtPoint(0, 0)).toBeNull();
    } finally {
      (document as any).elementsFromPoint = origElementsFromPoint;
      plain.remove();
    }
  });
});

