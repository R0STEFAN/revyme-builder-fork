import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { extractCanvasGlobals, rewriteHoverPreviewSelectors } from './canvas-theme';
import { renderNodes, patchElement } from './Renderer';
import { refreshCanvasClasses, refreshCanvasTokens, setLiveSelectorCSS, clearLiveSelectorCSS, markLiveSelectorCSSCommitted } from './node-ops';
import { setActiveBridge, type CanvasBridge } from './canvas-bridge';
import { resetProjectFS } from '@/code/project/project-fs';
import { parseJSXToNodes } from '@/code/parsing/parser';
import { setContentRoot } from '@/canvas-sandbox/sandbox/sandbox-state';
import { setCanvasClassesCSS, setLiveSelectorCSS as sandboxSetLiveSelectorCSS } from '@/canvas-sandbox/sandbox/style-handlers';
import type { CanvasNode } from '@/code/parsing/parser';

describe('extractCanvasGlobals classesCSS', () => {
  it('lifts class rules and @media into @scope ([data-content-root]) while excluding raw resets', () => {
    const raw = `
      @import url('https://fonts.googleapis.com/css2?family=Manrope&display=swap');
      * { box-sizing: border-box; }
      body { margin: 0; background: red; }
      html, body { padding: 0; }
      a { color: inherit; }
      img { display: block; }
      :root { --bg: #faf7f2; }
      :root.dark { --bg: #111111; }
      @font-face { font-family: 'Custom'; src: url('/f.woff2') format('woff2'); }
      @keyframes fade { from { opacity: 0; } to { opacity: 1; } }
      .hero-card { padding: 32px; transition: transform 0.3s ease; }
      .hero-card:hover .card-img { transform: scale(1.05); }
      .hero-card a { color: blue; }
      @media (max-width: 810px) {
        .hero-card { padding: 20px; }
      }
      @media (max-width: 809px) {
        :root { --typo-size: 24px; }
      }
    `;
    const { tokensCSS, fontsCSS, classesCSS } = extractCanvasGlobals(raw, 'light') as any;
    expect(fontsCSS).toContain('@import');
    expect(fontsCSS).toContain('@font-face');
    expect(tokensCSS).toContain('[data-content-root]');
    expect(classesCSS).toContain('@scope ([data-content-root])');
    expect(classesCSS).toContain('.hero-card');
    expect(classesCSS).toContain('.hero-card a');
    expect(classesCSS).toContain('@media (max-width: 810px)');
    expect(classesCSS).not.toMatch(/(?:^|\n)\s*\*\s*\{/);
    expect(classesCSS).not.toMatch(/(?:^|\n)\s*body\s*\{/);
    expect(classesCSS).not.toMatch(/(?:^|\n)\s*html\b/);
    expect(classesCSS).not.toMatch(/(?:^|\n)\s*a\s*\{/);
    expect(classesCSS).not.toMatch(/(?:^|\n)\s*img\s*\{/);
    expect(classesCSS).not.toContain('--typo-size: 24px');
    expect(classesCSS).not.toContain('@keyframes');
    expect(classesCSS).not.toContain('!important');
    expect(classesCSS).not.toContain('@layer');
  });

  it('unwraps @layer blocks into unlayered CSS rules inside @scope', () => {
    const raw = `
      @layer components {
        .btn { padding: 12px 24px; border-radius: 9999px; }
      }
    `;
    const { classesCSS } = extractCanvasGlobals(raw, 'light') as any;
    expect(classesCSS).toContain('@scope ([data-content-root])');
    expect(classesCSS).toContain('.btn { padding: 12px 24px; border-radius: 9999px; }');
    expect(classesCSS).not.toContain('@layer');
    expect(classesCSS).not.toContain('!important');
  });

  it('returns empty classesCSS when globals.css contains only resets, tokens, fonts, and keyframes', () => {
    const raw = `
      *, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }
      body { font-family: sans-serif; }
      :root { --color-bg: #fff; }
      @keyframes pulse { 0% { opacity: 1; } 100% { opacity: 0.5; } }
    `;
    const { classesCSS } = extractCanvasGlobals(raw, 'light') as any;
    expect(classesCSS).toBe('');
  });
});

describe('rewriteHoverPreviewSelectors', () => {
  it('rewrites both terminal :hover and descendant :hover selectors, plus :active and :focus-visible', () => {
    const css = `.card:hover { opacity: 0.9; }\n.card:hover .card-img { transform: scale(1.05); }\n.card:hover > svg { color: red; }\n.btn:active { transform: scale(0.98); }\n.btn:focus-visible { outline: 2px solid blue; }`;
    const out = rewriteHoverPreviewSelectors(css);
    expect(out).toContain('.card[data-hover-preview] { opacity: 0.9; }');
    expect(out).toContain('.card[data-hover-preview] .card-img { transform: scale(1.05); }');
    expect(out).toContain('.card[data-hover-preview] > svg { color: red; }');
    expect(out).toContain('.btn[data-active-preview] { transform: scale(0.98); }');
    expect(out).toContain('.btn[data-focus-visible-preview] { outline: 2px solid blue; }');
  });
});

describe('Renderer scoped classes, transition gate, and className DOM sync', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    container.setAttribute('data-content-root', 'true');
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
    resetProjectFS(new Map());
  });

  it('renders canvas-classes-start/end block with @container and [data-hover-preview], and guards transition disable with :not([data-state-preview-active])', () => {
    const globalsCss = `
      :root { --color-bg: #ffffff; }
      .hero-card { padding: 32px; transition: transform 0.3s ease; }
      .hero-card:hover .card-img { transform: scale(1.04); }
      @media (max-width: 810px) {
        .hero-card { padding: 16px; }
      }
    `;
    const pageCode = `
      export default function Page() {
        return (
          <div data-id="root" style={{ width: '100%' }}>
            <div data-id="card-1" className="hero-card" style={{ display: 'flex' }}>
              <img data-id="img-1" className="card-img" src="/a.jpg" />
            </div>
          </div>
        );
      }
    `;
    resetProjectFS(new Map([
      ['app/globals.css', globalsCss],
      ['app/page.client.tsx', pageCode],
    ]));
    const nodes = parseJSXToNodes(pageCode);
    const viewports = [
      { id: 'desktop', label: 'Desktop', width: 1440, isPrimary: true, order: 0 },
      { id: 'mobile', label: 'Mobile', width: 390, isPrimary: false, order: 1 },
    ];
    renderNodes(
      container,
      nodes,
      null,
      () => {},
      viewports as any,
      pageCode,
    );

    const styleEl = container.querySelector('[data-canvas-styles]') as HTMLStyleElement;
    expect(styleEl).not.toBeNull();
    const cssText = styleEl.textContent || '';
    expect(cssText).toContain('/* canvas-classes-start */');
    expect(cssText).toContain('/* canvas-classes-end */');
    expect(cssText).toContain('@scope ([data-content-root])');
    expect(cssText).toContain('.hero-card[data-hover-preview] .card-img');
    expect(cssText).toContain('@container (max-width: 810px)');
    expect(cssText).toContain('[data-content-root]:not([data-state-preview-active]) *');

    const cardEl = container.querySelector('[data-id="card-1"]') as HTMLElement;
    expect(cardEl.getAttribute('class')).toBe('hero-card');
    const imgEl = container.querySelector('[data-id="img-1"]') as HTMLElement;
    expect(imgEl.getAttribute('class')).toBe('card-img');
  });

  it('patchElement syncs className updates and removals without clobbering classNameExpression', () => {
    const makeNode = (over: Partial<CanvasNode>): CanvasNode => ({
      id: 'card-1',
      type: 'div',
      name: 'card-1',
      parentId: null,
      children: [],
      styles: {},
      attrs: {},
      textContent: '',
      hasMixedContent: false,
      isCanvasNode: false,
      ...over,
    } as unknown as CanvasNode);

    const el = document.createElement('div');
    el.setAttribute('data-id', 'card-1');
    el.setAttribute('data-node-id', 'card-1');
    el.setAttribute('class', 'old-class');

    patchElement(
      el,
      makeNode({ className: 'new-class featured' }),
      new Map(),
      () => {},
      '',
    );
    expect(el.getAttribute('class')).toBe('new-class featured');

    patchElement(
      el,
      makeNode({}),
      new Map(),
      () => {},
      '',
    );
    expect(el.hasAttribute('class')).toBe(false);

    el.setAttribute('class', 'expr-applied');
    patchElement(
      el,
      makeNode({ classNameExpression: "active ? 'expr-applied' : 'base'" }),
      new Map(),
      () => {},
      '',
    );
    expect(el.getAttribute('class')).toBe('expr-applied');
  });
});

describe('node-ops refreshCanvasClasses, live selector CSS, and sandbox style-handlers RPC', () => {
  let contentRoot: HTMLDivElement;
  let styleEl: HTMLStyleElement;
  let bridgeStub: Partial<CanvasBridge> & { setCanvasClassesCSS?: any; setLiveSelectorCSS?: any; setCanvasTokensCSS?: any };

  beforeEach(() => {
    contentRoot = document.createElement('div');
    contentRoot.setAttribute('data-content-root', 'true');
    styleEl = document.createElement('style');
    styleEl.setAttribute('data-canvas-styles', 'true');
    styleEl.textContent = '/* canvas-tokens-start */\n[data-content-root] { --bg: #fff; }\n/* canvas-tokens-end */\n/* canvas-classes-start */\n@scope ([data-content-root]) {\n.old { color: red; }\n}\n/* canvas-classes-end */\n[data-id="x"] { color: black; }';
    contentRoot.appendChild(styleEl);
    document.body.appendChild(contentRoot);

    bridgeStub = {
      getRect: () => null,
      getChildRects: () => [],
      getComputedValue: () => '',
      getComputedValues: () => ({}),
      captureElement: async () => null,
      getViewportSummaryAsync: async () => [],
      getContainerRect: () => null,
      getElementIdsAtPoint: () => [],
      resolveCodeComponentLocAtPointAsync: async () => null,
      patchStyles: () => {},
      patchAttrsAndStyles: () => {},
      setInnerHTML: () => {},
      setAttribute: () => {},
      injectCSS: () => {},
      removeCSS: () => {},
      getIframeDocument: () => null,
      loadFontInIframe: () => {},
      setCanvasTokensCSS: vi.fn(),
      setCanvasClassesCSS: vi.fn(),
      setLiveSelectorCSS: vi.fn(),
    };
    setActiveBridge(bridgeStub as CanvasBridge);
    setContentRoot(contentRoot);
  });

  afterEach(() => {
    contentRoot.remove();
    resetProjectFS(new Map());
  });

  it('refreshCanvasClasses replaces canvas-classes block in-place and pushes via bridge', async () => {
    resetProjectFS(new Map([
      ['app/globals.css', ':root { --bg: #fff; }\n.updated { padding: 40px; }'],
    ]));
    refreshCanvasClasses();
    await new Promise((r) => requestAnimationFrame(() => r(null)));

    expect(styleEl.textContent).toContain('.updated { padding: 40px; }');
    expect(styleEl.textContent).not.toContain('.old');
    expect(styleEl.textContent).toContain('[data-id="x"] { color: black; }');
    expect(bridgeStub.setCanvasClassesCSS).toHaveBeenCalledWith(expect.stringContaining('.updated { padding: 40px; }'));
  });

  it('refreshCanvasTokens also refreshes canvas classes in the same frame', async () => {
    resetProjectFS(new Map([
      ['app/globals.css', ':root { --bg: #000; }\n.token-synced { opacity: 0.8; }'],
    ]));
    refreshCanvasTokens();
    await new Promise((r) => requestAnimationFrame(() => r(null)));

    expect(styleEl.textContent).toContain('--bg: #000;');
    expect(styleEl.textContent).toContain('.token-synced { opacity: 0.8; }');
    expect(bridgeStub.setCanvasClassesCSS).toHaveBeenCalled();
  });

  it('setLiveSelectorCSS and clearLiveSelectorCSS manage <style data-canvas-live-selector> and call bridge', () => {
    setLiveSelectorCSS('@scope ([data-content-root]) { .card { opacity: 0.5; } }');
    const liveEl = contentRoot.querySelector('[data-canvas-live-selector]') as HTMLStyleElement;
    expect(liveEl).not.toBeNull();
    expect(liveEl.textContent).toContain('.card { opacity: 0.5; }');
    expect(bridgeStub.setLiveSelectorCSS).toHaveBeenCalledWith('@scope ([data-content-root]) { .card { opacity: 0.5; } }');

    clearLiveSelectorCSS();
    expect(liveEl.textContent).toBe('');
    expect(bridgeStub.setLiveSelectorCSS).toHaveBeenCalledWith('');
  });

  it('markLiveSelectorCSSCommitted keeps the preview painted until the classes refresh lands, then clears it', async () => {
    resetProjectFS(new Map([
      ['app/globals.css', '.card { opacity: 0.9; }'],
    ]));
    setLiveSelectorCSS('@scope ([data-content-root]) { .card { opacity: 0.5; } }');
    const liveEl = contentRoot.querySelector('[data-canvas-live-selector]') as HTMLStyleElement;
    expect(liveEl.textContent).toContain('opacity: 0.5');

    // Commit marks instead of clearing: the preview stays up across the
    // queue-flush → refresh gap so the canvas never flashes the old value.
    markLiveSelectorCSSCommitted();
    expect(liveEl.textContent).toContain('opacity: 0.5');
    expect(bridgeStub.setLiveSelectorCSS).not.toHaveBeenCalledWith('');

    refreshCanvasClasses();
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(liveEl.textContent).toBe('');
    expect(bridgeStub.setLiveSelectorCSS).toHaveBeenCalledWith('');
  });

  it('sandbox style-handlers setCanvasClassesCSS and setLiveSelectorCSS update sandbox DOM', () => {
    setCanvasClassesCSS('@scope ([data-content-root]) {\n.sandbox-class { gap: 16px; }\n}');
    expect(styleEl.textContent).toContain('.sandbox-class { gap: 16px; }');
    expect(styleEl.textContent).not.toContain('.old');

    sandboxSetLiveSelectorCSS('@scope ([data-content-root]) { .sandbox-class { opacity: 0.7; } }');
    const liveEl = contentRoot.querySelector('[data-canvas-live-selector]') as HTMLStyleElement;
    expect(liveEl).not.toBeNull();
    expect(liveEl.textContent).toContain('.sandbox-class { opacity: 0.7; }');
  });
});
