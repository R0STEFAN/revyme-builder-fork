// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';
import sandboxConfig from '../../../vite.sandbox.config';
import previewConfig from '../../../vite.preview.config';
import { setContentRoot } from './sandbox-state';
import { captureElement } from './read-handlers';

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
});

