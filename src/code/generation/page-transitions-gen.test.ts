import { describe, it, expect } from 'vitest';
import { transform } from '@babel/standalone';
import {
  injectPageTransitionsInCode,
  PAGE_EFFECTS_RUNTIME_SOURCE,
  PAGE_TRANSITIONS_SOURCE,
  pageEffectsDataPath,
  pageTransitionsPath,
} from './page-transitions-gen';
import { buildViewTransitionCSS, PRESETS, applyPreset } from './view-transition-css';
import { createDefaultSide } from '../project/page-effects-config';

const parsesTsx = (code: string) =>
  expect(() => transform(code, { presets: ['react', 'typescript'], filename: 'f.tsx' })).not.toThrow();
const parsesTs = (code: string) =>
  expect(() => transform(code, { presets: ['typescript'], filename: 'f.ts' })).not.toThrow();

const LAYOUT_CLIENT = `'use client';
import React from 'react';
export default function LayoutClient({ children }: { children: React.ReactNode }) {
  return (
    <div data-id="root" data-name="Layout" style={{ position: 'relative' }}>
      {children}
    </div>
  );
}
`;

const TEMPLATE_LAYOUT_CLIENT = `'use client';

/* @canvas { single: true } */

import React from 'react';
import SiteNavbar from '@/components/SiteNavbar';
import SiteFooter from '@/components/SiteFooter';

export default function LayoutClient({ children }: { children: React.ReactNode }) {
  return (
    <div data-id="root" data-name="Template site-shell" style={{
      position: 'relative', width: '100%', backgroundColor: '#FFFFFF', overflowX: 'hidden'
    }}>
      <SiteNavbar data-id="template-navbar" data-name="Site Navigation" logoText="IMPCT.DIGITAL" menuTitle="Сайти та ШІ для бізнесу" menuLabel="+ МЕНЮ" contactLabel="Обговорити проєкт ↗" style={{ position: "fixed", top: "0px", left: "0px", right: "0px", zIndex: "100" }} />
      {children}
      <SiteFooter data-id="template-footer" data-name="Site Footer" email="HELLO@IMPCT.DIGITAL" about="Незалежна студія цифрових продуктів і ШІ-рішень для бізнесу." brand="IMPCT.DIGITAL" style={{ position: "relative", width: "100%" }} />
    </div>
  );
}
`;

describe('page-transitions-gen: injectPageTransitionsInCode', () => {
  it('wraps {children} + adds the import', () => {
    const out = injectPageTransitionsInCode(LAYOUT_CLIENT);
    expect(out).toContain('<PageTransitions>{children}</PageTransitions>');
    expect(out).toContain("import { PageTransitions } from './page-transitions';");
    parsesTsx(out);
  });
  it('is idempotent', () => {
    const once = injectPageTransitionsInCode(LAYOUT_CLIENT);
    expect(injectPageTransitionsInCode(once)).toBe(once);
  });
  it('injects into a template shell with imported components before and after the slot', () => {
    const out = injectPageTransitionsInCode(TEMPLATE_LAYOUT_CLIENT);
    expect(out).toContain('<SiteNavbar');
    expect(out).toContain('<PageTransitions>{children}</PageTransitions>');
    expect(out).toContain('<SiteFooter');
    expect(out).toContain("import { PageTransitions } from './page-transitions';");
    parsesTsx(out);
  });
  it('no-op when there is no {children}', () => {
    const noKids = `export default function L() { return <div/>; }`;
    expect(injectPageTransitionsInCode(noKids)).toBe(noKids);
  });
});

describe('page-transitions-gen: generated source files', () => {
  it('the controller component is valid TSX and renders scoped in-DOM stage with height tracking', () => {
    parsesTsx(PAGE_TRANSITIONS_SOURCE);
    expect(PAGE_TRANSITIONS_SOURCE).toContain("import { PAGE_EFFECTS } from './page-effects'");
    expect(PAGE_TRANSITIONS_SOURCE).toContain('data-revyme-pt-stage');
    expect(PAGE_TRANSITIONS_SOURCE).toContain('revyme-pt-enter');
    expect(PAGE_TRANSITIONS_SOURCE).toContain('revyme-pt-exit');
    expect(PAGE_TRANSITIONS_SOURCE).toContain('ResizeObserver');
    expect(PAGE_TRANSITIONS_SOURCE).toContain('isEnterReady');
    expect(PAGE_TRANSITIONS_SOURCE).toContain('preloadAnchorImages');
    expect(PAGE_TRANSITIONS_SOURCE).toContain('imageSrcset');
    expect(PAGE_TRANSITIONS_SOURCE).toContain('addEventListener(\'click\', onClick, true)'); // capture phase
    expect(PAGE_TRANSITIONS_SOURCE).toContain('scheduleHashScroll');
    expect(PAGE_TRANSITIONS_SOURCE).toContain('pendingHashRef');
    expect(PAGE_TRANSITIONS_SOURCE).toContain('__revymeLenis');
  });
  it('the runtime helpers module is valid TS with @rt-v8 marker', () => {
    parsesTs(PAGE_EFFECTS_RUNTIME_SOURCE);
    expect(PAGE_EFFECTS_RUNTIME_SOURCE).toContain('@rt-v8');
    expect(PAGE_TRANSITIONS_SOURCE).toContain('@rt-v13');
  });
  it('path helpers sit next to the LayoutClient', () => {
    expect(pageEffectsDataPath('app/(Body)/LayoutClient.tsx')).toBe('app/(Body)/page-effects.ts');
    expect(pageTransitionsPath('app/(Body)/LayoutClient.tsx')).toBe('app/(Body)/page-transitions.tsx');
  });
});

describe('page-transitions-gen: deployed runtime matches the editor builder (no drift)', () => {
  // eval the generated standalone helpers and compare buildViewTransitionCSS output.
  function loadRuntime(): { buildViewTransitionCSS: (e?: any, n?: any) => string } {
    const src = PAGE_EFFECTS_RUNTIME_SOURCE.replace(/export function/g, 'function');
     
    const factory = new Function(src + '\nreturn { buildViewTransitionCSS };');
    return factory();
  }
  const rt = loadRuntime();
  const cases = [
    [createDefaultSide(), { ...createDefaultSide(), opacity: 0 }],
    [undefined, { ...createDefaultSide(), offsetX: 100 }],
    [{ ...createDefaultSide(), opacity: 0 }, undefined],
    [undefined, { ...createDefaultSide(), mask: { type: 'circle', originX: 50, originXUnit: 'rel', originY: 50, originYUnit: 'rel' } }],
    [undefined, { ...createDefaultSide(), transition: { kind: 'spring', stiffness: 200, damping: 12, mass: 1, duration: 0, delay: 0 } }],
  ] as const;
  cases.forEach(([exit, enter], i) => {
    it(`case ${i}: deployed CSS === editor CSS`, () => {
      expect(rt.buildViewTransitionCSS(exit as any, enter as any)).toBe(buildViewTransitionCSS(exit as any, enter as any));
    });
  });
  for (const presetName of Object.keys(PRESETS)) {
    it(`preset "${presetName}": deployed CSS === editor CSS`, () => {
      const { exit, enter } = applyPreset(presetName);
      expect(rt.buildViewTransitionCSS(exit as any, enter as any)).toBe(buildViewTransitionCSS(exit as any, enter as any));
    });
  }
});

describe('page-transitions-gen: runtime hash scroll after transition', () => {
  it('scrolls to #id with sticky header offset via __revymeLenis after finish()', async () => {
    const React = await import('react');
    const { render, act, cleanup } = await import('@testing-library/react');
    const { vi } = await import('vitest');

    vi.useFakeTimers();
    const compiled = transform(PAGE_TRANSITIONS_SOURCE, {
      presets: ['react', 'typescript', ['env', { modules: 'commonjs' }]],
      filename: 'page-transitions.tsx',
    }).code!;

    let currentPathname = '/about';
    const listeners = new Set<() => void>();
    const pushMock = vi.fn((url: string) => {
      const parsed = new URL(url, 'https://example.com');
      window.history.pushState({}, '', parsed.pathname + parsed.search + parsed.hash);
      currentPathname = parsed.pathname;
      listeners.forEach((fn) => fn());
    });

    const pageEffectsMock = {
      PAGE_EFFECTS: {
        pages: {
          '/about': {
            all: {
              enter: { opacity: 0, transition: { kind: 'tween', duration: 0.4, delay: 0, ease: 'easeInOut' } },
              exit: { opacity: 0, transition: { kind: 'tween', duration: 0.4, delay: 0, ease: 'easeInOut' } },
            },
          },
        },
      },
    };

    const runtimeHelpers = (() => {
      const mod = { exports: {} as any };
      const fn = new Function('exports', 'module', PAGE_EFFECTS_RUNTIME_SOURCE.replace(/export function /g, 'function ') + '\nmodule.exports = { resolvePageEffect, buildViewTransitionCSS, resolveTiming };');
      fn(mod.exports, mod);
      return mod.exports;
    })();

    const req = (id: string) => {
      if (id === 'react') return React;
      if (id === 'next/navigation') {
        return {
          usePathname: () => {
            const [, force] = React.useState(0);
            React.useEffect(() => {
              const fn = () => force((x) => x + 1);
              listeners.add(fn);
              return () => { listeners.delete(fn); };
            }, []);
            return currentPathname;
          },
          useRouter: () => ({ push: pushMock, prefetch: vi.fn() }),
        };
      }
      if (id === './page-effects') return pageEffectsMock;
      if (id === './page-effects-runtime') return runtimeHelpers;
      throw new Error('Unexpected import: ' + id);
    };

    const mod = { exports: {} as any };
    new Function('require', 'exports', 'module', compiled)(req, mod.exports, mod);
    const { PageTransitions } = mod.exports;

    window.history.pushState({}, '', '/about');
    const lenisMock = { scrollTo: vi.fn(), resize: vi.fn() };
    (window as any).__revymeLenis = lenisMock;

    const header = document.createElement('header');
    header.style.position = 'fixed';
    header.style.top = '0px';
    header.getBoundingClientRect = () => ({ top: 0, bottom: 64, height: 64, left: 0, right: 1200, width: 1200, x: 0, y: 0, toJSON: () => {} });
    document.body.appendChild(header);

    const faqEl = document.createElement('section');
    faqEl.id = 'faq';
    faqEl.getClientRects = () => [{ top: 900, bottom: 1100, height: 200, left: 0, right: 1200, width: 1200, x: 0, y: 900, toJSON: () => {} }] as any;
    faqEl.getBoundingClientRect = () => ({ top: 900, bottom: 1100, height: 200, left: 0, right: 1200, width: 1200, x: 0, y: 900, toJSON: () => {} });

    function App() {
      const [path, setPath] = React.useState(currentPathname);
      React.useEffect(() => {
        const fn = () => setPath(currentPathname);
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      }, []);
      return React.createElement(
        PageTransitions,
        null,
        path === '/about'
          ? React.createElement('a', { href: '/#faq', 'data-testid': 'faq-link' }, 'FAQ')
          : React.createElement('div', { ref: (node: HTMLDivElement | null) => { if (node && !node.contains(faqEl)) node.appendChild(faqEl); } }),
      );
    }

    try {
      const { getByTestId, container } = render(React.createElement(App));
      const stage = container.querySelector('[data-revyme-pt-stage]') as HTMLElement;
      Object.defineProperty(stage, 'offsetHeight', { value: 600, configurable: true });
      const enterEl = container.querySelector('.revyme-pt-enter') as HTMLElement;
      Object.defineProperty(enterEl, 'offsetHeight', { value: 600, configurable: true });

      act(() => {
        getByTestId('faq-link').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      });

      expect(pushMock).toHaveBeenCalledWith('/#faq', { scroll: false });
      expect(lenisMock.scrollTo).not.toHaveBeenCalled();

      // Advance past transition duration + RAF so finish() clears stage height and schedules hash scroll
      await act(async () => {
        vi.advanceTimersByTime(600);
      });

      expect(stage.style.height).toBe('');
      expect(lenisMock.resize).toHaveBeenCalled();
      expect(lenisMock.scrollTo).toHaveBeenCalledWith(faqEl, { offset: -72, immediate: false });
    } finally {
      cleanup();
      header.remove();
      delete (window as any).__revymeLenis;
      vi.useRealTimers();
    }
  });

  it('defers shrinking and clamps floor above footer bounce when entering dynamic page starts tiny', async () => {
    const React = await import('react');
    const { render, act, cleanup } = await import('@testing-library/react');
    const { vi } = await import('vitest');

    vi.useFakeTimers();
    const compiled = transform(PAGE_TRANSITIONS_SOURCE, {
      presets: ['react', 'typescript', ['env', { modules: 'commonjs' }]],
      filename: 'page-transitions.tsx',
    }).code!;

    let currentPathname = '/';
    const listeners = new Set<() => void>();
    const pushMock = vi.fn((url: string) => {
      const parsed = new URL(url, 'https://example.com');
      window.history.pushState({}, '', parsed.pathname);
      currentPathname = parsed.pathname;
      listeners.forEach((fn) => fn());
    });

    const pageEffectsMock = {
      PAGE_EFFECTS: {
        pages: {
          '/': {
            all: {
              enter: { opacity: 0, transition: { kind: 'tween', duration: 0.4, delay: 0, ease: 'easeInOut' } },
              exit: { opacity: 0, transition: { kind: 'tween', duration: 0.4, delay: 0, ease: 'easeInOut' } },
            },
          },
        },
      },
    };

    const runtimeHelpers = (() => {
      const mod = { exports: {} as any };
      const fn = new Function('exports', 'module', PAGE_EFFECTS_RUNTIME_SOURCE.replace(/export function /g, 'function ') + '\nmodule.exports = { resolvePageEffect, buildViewTransitionCSS, resolveTiming };');
      fn(mod.exports, mod);
      return mod.exports;
    })();

    const req = (id: string) => {
      if (id === 'react') return React;
      if (id === 'next/navigation') {
        return {
          usePathname: () => {
            const [, force] = React.useState(0);
            React.useEffect(() => {
              const fn = () => force((x) => x + 1);
              listeners.add(fn);
              return () => { listeners.delete(fn); };
            }, []);
            return currentPathname;
          },
          useRouter: () => ({ push: pushMock, prefetch: vi.fn() }),
        };
      }
      if (id === './page-effects') return pageEffectsMock;
      if (id === './page-effects-runtime') return runtimeHelpers;
      throw new Error('Unexpected import: ' + id);
    };

    const mod = { exports: {} as any };
    new Function('require', 'exports', 'module', compiled)(req, mod.exports, mod);
    const { PageTransitions } = mod.exports;

    window.history.pushState({}, '', '/');

    function App() {
      const [path, setPath] = React.useState(currentPathname);
      React.useEffect(() => {
        const fn = () => setPath(currentPathname);
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      }, []);
      return React.createElement(
        PageTransitions,
        null,
        path === '/'
          ? React.createElement('a', { href: '/tattoo/work-1', 'data-testid': 'dyn-link' }, 'Work')
          : React.createElement('div', null, 'Loading...'),
      );
    }

    try {
      const { getByTestId, container } = render(React.createElement(App));
      const stage = container.querySelector('[data-revyme-pt-stage]') as HTMLElement;
      Object.defineProperty(stage, 'offsetHeight', { value: 2400, configurable: true });
      const enterEl = container.querySelector('.revyme-pt-enter') as HTMLElement;
      let enterH = 2400;
      Object.defineProperty(enterEl, 'offsetHeight', { get: () => enterH, configurable: true });

      const animateSpy = vi.fn(() => ({ cancel: vi.fn() }));
      (stage as any).animate = animateSpy;

      act(() => {
        enterH = 160; // dynamic page initially renders tiny loading state
        getByTestId('dyn-link').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      });

      // Immediately after navigation starts, stage height must NOT animate down to 160px
      expect(animateSpy).not.toHaveBeenCalled();

      // Advance past shrinkDelay (220ms): clamps to viewportFloor (>= 360), never 160px
      await act(async () => {
        vi.advanceTimersByTime(240);
      });
      if (animateSpy.mock.calls.length > 0) {
        const keyframes = (animateSpy.mock.calls[0] as any)[0];
        expect(parseFloat(keyframes[1].height)).toBeGreaterThanOrEqual(360);
      }
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });
});
