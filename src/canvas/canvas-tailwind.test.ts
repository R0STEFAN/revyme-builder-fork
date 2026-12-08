import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { hasTailwindImport, scopeTailwindCSS } from './canvas-tailwind';
import { refreshCanvasClasses, setCompiledTailwindCSS } from './node-ops';
import { setActiveBridge, type CanvasBridge } from './canvas-bridge';
import { resetProjectFS } from '@/code/project/project-fs';
import { setContentRoot } from '@/canvas-sandbox/sandbox/sandbox-state';

describe('canvas-tailwind', () => {
  it('detects Tailwind v4 @import and v3 @tailwind directives', () => {
    expect(hasTailwindImport('@import "tailwindcss";')).toBe(true);
    expect(hasTailwindImport("@import 'tailwindcss';")).toBe(true);
    expect(hasTailwindImport('@import "tailwindcss/utilities";')).toBe(true);
    expect(hasTailwindImport('@tailwind base;')).toBe(true);
    expect(hasTailwindImport('@tailwind components;')).toBe(true);
    expect(hasTailwindImport('@tailwind utilities;')).toBe(true);
    expect(hasTailwindImport(':root { --bg: #fff; }')).toBe(false);
    expect(hasTailwindImport('')).toBe(false);
  });

  it('scopes compiled Tailwind utility CSS under [data-content-root]', () => {
    const scoped = scopeTailwindCSS('.p-6 { padding: 1.5rem; }\n.rounded-xl { border-radius: 0.75rem; }');
    expect(scoped).toContain('@scope ([data-content-root])');
    expect(scoped).toContain('.p-6');
    expect(scoped).toContain('.rounded-xl');
  });

  it('strips global *, html, body, and :root/:host preflight resets including inside @layer base', () => {
    const compiled = `
      @layer base {
        *, ::before, ::after { box-sizing: border-box; border: 0 solid; }
        html, :host { line-height: 1.5; }
        body { margin: 0; }
        :root { --tw-bg: #fff; }
      }
      @layer utilities {
        .p-6 { padding: 1.5rem; }
        .hover\\:opacity-80:hover { opacity: 0.8; }
      }
      @media (min-width: 768px) {
        body { font-size: 16px; }
        .md\\:p-8 { padding: 2rem; }
      }
      @media (min-width: 1024px) {
        html { font-size: 18px; }
      }
    `;
    const scoped = scopeTailwindCSS(compiled);
    expect(scoped).toContain('@scope ([data-content-root])');
    expect(scoped).toContain('.p-6 { padding: 1.5rem; }');
    expect(scoped).toContain('.hover\\:opacity-80:hover { opacity: 0.8; }');
    expect(scoped).toContain('.md\\:p-8 { padding: 2rem; }');
    expect(scoped).not.toContain('box-sizing');
    expect(scoped).not.toContain('line-height: 1.5');
    expect(scoped).not.toContain('margin: 0');
    expect(scoped).not.toContain('--tw-bg');
    expect(scoped).not.toContain('min-width: 1024px');
    expect(scoped).not.toContain('@layer');
  });

  it('returns empty string when compiled CSS is empty or contains only global resets', () => {
    expect(scopeTailwindCSS('')).toBe('');
    expect(scopeTailwindCSS('   \n  ')).toBe('');
    expect(scopeTailwindCSS('* { margin: 0; } html, body { padding: 0; }')).toBe('');
  });
});

describe('node-ops refreshCanvasClasses with Tailwind bridge', () => {
  let contentRoot: HTMLDivElement;
  let styleEl: HTMLStyleElement;
  let bridgeStub: Partial<CanvasBridge> & { setCanvasClassesCSS?: ReturnType<typeof vi.fn<(classesCSS: string) => void>> };

  beforeEach(() => {
    contentRoot = document.createElement('div');
    contentRoot.setAttribute('data-content-root', 'true');
    styleEl = document.createElement('style');
    styleEl.setAttribute('data-canvas-styles', 'true');
    styleEl.textContent = '/* canvas-tokens-start */\n[data-content-root] { --bg: #fff; }\n/* canvas-tokens-end */';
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
      setCanvasClassesCSS: vi.fn<(classesCSS: string) => void>(),
    };
    setActiveBridge(bridgeStub as CanvasBridge);
    setContentRoot(contentRoot);
  });

  afterEach(() => {
    setCompiledTailwindCSS('');
    contentRoot.remove();
    resetProjectFS(new Map());
  });

  it('injects scoped compiled Tailwind CSS when app/globals.css imports tailwindcss', async () => {
    resetProjectFS(new Map([
      ['app/globals.css', '@import "tailwindcss";\n.custom-card { padding: 24px; }'],
    ]));
    setCompiledTailwindCSS('*, ::before, ::after { box-sizing: border-box; }\n.p-6 { padding: 1.5rem; }\n.btn:hover { opacity: 0.9; }');
    await new Promise((r) => requestAnimationFrame(() => r(null)));

    expect(styleEl.textContent).toContain('@scope ([data-content-root])');
    expect(styleEl.textContent).toContain('.p-6 { padding: 1.5rem; }');
    expect(styleEl.textContent).toContain('.btn[data-hover-preview] { opacity: 0.9; }');
    expect(styleEl.textContent).toContain('.custom-card { padding: 24px; }');
    expect(styleEl.textContent).not.toContain('box-sizing: border-box');
    expect(bridgeStub.setCanvasClassesCSS).toHaveBeenCalledWith(expect.stringContaining('.p-6 { padding: 1.5rem; }'));
  });

  it('ignores compiled Tailwind CSS when app/globals.css has no Tailwind directive', async () => {
    resetProjectFS(new Map([
      ['app/globals.css', ':root { --bg: #fff; }\n.plain { color: red; }'],
    ]));
    setCompiledTailwindCSS('.p-6 { padding: 1.5rem; }');
    refreshCanvasClasses();
    await new Promise((r) => requestAnimationFrame(() => r(null)));

    expect(styleEl.textContent).toContain('.plain { color: red; }');
    expect(styleEl.textContent).not.toContain('.p-6');
  });
});
