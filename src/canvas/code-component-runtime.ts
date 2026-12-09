// code-component-runtime.ts — Compile Code component TSX code to executable React components.
// Uses @babel/standalone for TSX → JS, then new Function for execution.

import { transform } from '@babel/standalone';
import { simpleHash } from '@/shared/hash-utils';
import React, { useState, useEffect, useRef, useCallback, useMemo, useLayoutEffect, useReducer, useContext, createContext, forwardRef, memo, lazy, Suspense, Fragment, Children, cloneElement, isValidElement } from 'react';
import * as motionRuntime from 'framer-motion';
import * as revymeRuntime from '@revyme/runtime';
import * as ReactJSXRuntime from 'react/jsx-runtime';
import * as motionOne from '@motionone/dom';
import EmblaCarousel from 'embla-carousel';
import useEmblaCarousel from 'embla-carousel-react';
import Autoplay from 'embla-carousel-autoplay';
import AutoScroll from 'embla-carousel-auto-scroll';
import Fade from 'embla-carousel-fade';
import AutoHeight from 'embla-carousel-auto-height';
import WheelGesturesPlugin from 'embla-carousel-wheel-gestures';
const wheelGestures = WheelGesturesPlugin;
import { trace } from '@/shared/debug-trace';
import { upgradeVectorSetInstanceBranch } from '@/code/icons/icon-set-template';
import { projectFS } from '@/code/project/project-fs';

// ─── Unified withResponsiveProps HOC ────────────────────────────────────────
// Single implementation used by both canvas (via MODULE_MAP) and production
// (via lib/withResponsiveProps.tsx — same logic). Reads `data-responsive` JSON
// and merges per-viewport overrides. On canvas, CodeComponentHost injects
// `__canvasViewportWidth`; in production, uses `window.innerWidth`.

function withResponsiveProps(Component: any) {
  // forwardRef so a `forwardRef` inner (icon-set / vector-set instances, which
  // need the ref for hover/in-view effects + motion-value styles) still receives
  // it. The ref is passed through ONLY when one is actually provided — handing a
  // ref to a plain function component (design components) would warn, and those
  // are never given a ref.
  return React.forwardRef(function ResponsiveCodeComponent(props: any, ref: any) {
    const canvasVpWidth = props['__canvasViewportWidth'] as number | undefined;

    const [windowWidth, setWindowWidth] = React.useState(
      typeof window !== 'undefined' ? window.innerWidth : 1440
    );

    React.useEffect(() => {
      if (canvasVpWidth !== undefined) return;
      const handler = () => setWindowWidth(window.innerWidth);
      window.addEventListener('resize', handler);
      return () => window.removeEventListener('resize', handler);
    }, [canvasVpWidth]);

    const vpWidth = canvasVpWidth ?? windowWidth;
    const responsiveStr = props['data-responsive'];
    let mergedProps = { ...props };

    if (responsiveStr) {
      try {
        const overrides = typeof responsiveStr === 'string'
          ? JSON.parse(responsiveStr) : responsiveStr;
        // _bp contains all viewport breakpoint widths for range computation.
        // Each breakpoint's range is (prev_bp, bp]. This prevents cascade
        // (e.g. tablet override doesn't leak to mobile).
        const allBp: number[] = Array.isArray(overrides._bp)
          ? overrides._bp : Object.keys(overrides).filter(k => k !== '_bp').map(Number);
        const sortedBp = [...allBp].sort((a, b) => a - b);

        // Find which range vpWidth falls into
        let matchedBp: number | undefined;
        for (let i = 0; i < sortedBp.length; i++) {
          const lower = i > 0 ? sortedBp[i - 1] : 0;
          if (vpWidth > lower && vpWidth <= sortedBp[i]) {
            matchedBp = sortedBp[i];
            break;
          }
        }
        if (matchedBp !== undefined && overrides[matchedBp]) {
          const ov = overrides[matchedBp];
          // A Scroll Variant binds `initialVariant={…Sv}` and OWNS it at runtime (morphs on
          // scroll). Don't let the per-viewport data-responsive entry freeze it on replicas —
          // skip ONLY `initialVariant` from the merge when a scroll variant is present. The
          // per-viewport CHOICE still drives the canvas + the Sv resting. (Mirrors @revyme/runtime.)
          if (props['data-scroll-variant'] && ov && typeof ov === 'object' && 'initialVariant' in ov) {
            const { initialVariant: _skip, ...rest } = ov as Record<string, unknown>;
            mergedProps = { ...mergedProps, ...rest };
          } else {
            mergedProps = { ...mergedProps, ...ov };
          }
        }
      } catch { /* invalid JSON — ignore */ }
    }

    delete mergedProps['data-responsive'];
    delete mergedProps['__canvasViewportWidth'];
    return React.createElement(Component, ref ? { ...mergedProps, ref } : mergedProps);
  });
}

// ─── Canvas renderer detection hook ─────────────────────────────────────────
// Returns true when running inside the canvas editor (CodeComponentHost), false in production.
// Code components use this to skip heavy effects (SVG filters, rAF loops, WebGL) on the canvas.
function useIsCanvasRenderer(): boolean {
  return true; // Always true in code-component-runtime (canvas context)
}

// next-themes stub — code components like ThemeToggle import `useTheme` from
// 'next-themes', which on the live Next.js site flips `<html class="dark">`
// and persists the choice. On the canvas the real package isn't bundled and
// the editor has its own theme switcher anyway, so we stub `useTheme`. The
// theme it reports is the one the canvas is painting — the sandbox document
// carries the editor's `.dark` class (SandboxApi.setThemeMode) — so a switch
// that draws its own state shows the right one; `setTheme` is a no-op.
const readCanvasTheme = () =>
  typeof document !== 'undefined' && document.documentElement.classList.contains('dark') ? 'dark' : 'light';
const stubUseTheme = () => {
  // A hook, like the real one: the editor toggle flips the class on this
  // document (setThemeMode) without re-rendering a mounted component, so the
  // value is state that follows the class — or the switch's knob stays where
  // the last render left it while the tokens around it change.
  const [theme, setTheme] = React.useState<'light' | 'dark'>(readCanvasTheme);
  React.useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const sync = () => setTheme(readCanvasTheme());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return {
    theme,
    resolvedTheme: theme,
    systemTheme: theme,
    themes: ['light', 'dark'],
    setTheme: (_nextTheme: string | ((previousTheme: string) => string)) => {},
  };
};
const nextThemesStub = {
  useTheme: stubUseTheme,
  ThemeProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
};

type PreviewThemeValue = ReturnType<typeof stubUseTheme>;
const PreviewThemeContext = React.createContext<PreviewThemeValue | null>(null);

function PreviewThemeProvider({ children, defaultTheme }: { children: React.ReactNode; defaultTheme?: string }) {
  const [theme, setTheme] = React.useState<'light' | 'dark'>(
    () => defaultTheme === 'light' || defaultTheme === 'dark' ? defaultTheme : readCanvasTheme(),
  );
  const updateTheme = (nextTheme: string | ((previousTheme: string) => string)) => {
    setTheme((previousTheme) => {
      const requested = typeof nextTheme === 'function' ? nextTheme(previousTheme) : nextTheme;
      const resolved = requested === 'dark' ? 'dark' : 'light';
      trace.action('code-component-runtime:preview-theme-change', { theme: resolved });
      return resolved;
    });
  };
  const value: PreviewThemeValue = {
    theme,
    resolvedTheme: theme,
    systemTheme: theme,
    themes: ['light', 'dark'],
    setTheme: updateTheme,
  };
  return React.createElement(PreviewThemeContext.Provider, { value }, children);
}

function PreviewThemeBoundary({ children }: { children: React.ReactNode }) {
  const parent = React.useContext(PreviewThemeContext);
  return parent ? children : React.createElement(PreviewThemeProvider, null, children);
}

function previewUseTheme() {
  const context = React.useContext(PreviewThemeContext);
  // Every compiled preview root gets a boundary. A direct provider-less call
  // still has a stable hook shape and can read the current editor theme.
  if (context) return context;
  const theme = readCanvasTheme();
  return {
    theme, resolvedTheme: theme, systemTheme: theme,
    themes: ['light', 'dark'], setTheme: (_nextTheme: string | ((previousTheme: string) => string)) => {},
  };
}

const previewNextThemes = {
  useTheme: previewUseTheme,
  ThemeProvider: PreviewThemeProvider,
};

// ─── Runtime Locale, Messages & CMS Context (pushed across bridge / tests) ──
let _runtimeLocale = 'en';
let _runtimeMessages: Record<string, any> = {};
let _runtimeCmsCollections: Record<string, any[]> = {};
let _runtimeComponentFiles: Record<string, string> = {};

export interface CanvasRuntimeContext {
  locale?: string;
  messages?: Record<string, any>;
  cmsCollections?: Record<string, any[]>;
  componentFiles?: Record<string, string>;
}

export function setCanvasRuntimeLocale(locale: string, messages: Record<string, any> = {}): void {
  _runtimeLocale = locale || 'en';
  _runtimeMessages = messages && typeof messages === 'object' ? messages : {};
  trace.action('code-component-runtime:set-locale', {
    locale: _runtimeLocale,
    namespaceCount: Object.keys(_runtimeMessages).length,
  });
}

export function setCanvasCmsData(collections: Record<string, any[]>): void {
  const next = collections && typeof collections === 'object' ? collections : {};
  const prevKeys = Object.keys(_runtimeCmsCollections).join(',');
  const nextKeys = Object.keys(next).join(',');
  _runtimeCmsCollections = next;
  // Compiled components capture imported @/cms/*.json arrays in module scope;
  // invalidate the compile cache so re-mounts receive updated CMS rows.
  if (prevKeys !== nextKeys || nextKeys.length > 0) {
    codeComponentCache.clear();
  }
  trace.action('code-component-runtime:set-cms', { collections: Object.keys(_runtimeCmsCollections).length });
}

export function setCanvasRuntimeContext(ctx: CanvasRuntimeContext): void {
  if (ctx.locale !== undefined || ctx.messages !== undefined) {
    setCanvasRuntimeLocale(ctx.locale ?? _runtimeLocale, ctx.messages ?? _runtimeMessages);
  }
  if (ctx.cmsCollections !== undefined) {
    setCanvasCmsData(ctx.cmsCollections);
  }
  if (ctx.componentFiles !== undefined) {
    _runtimeComponentFiles = ctx.componentFiles && typeof ctx.componentFiles === 'object' ? ctx.componentFiles : {};
    codeComponentCache.clear();
  }
}

function resolveMessagePath(messages: Record<string, any>, path: string): unknown {
  if (!messages || typeof messages !== 'object' || !path) return undefined;
  let cur: any = messages;
  for (const part of path.split('.')) {
    if (cur == null || typeof cur !== 'object' || !(part in cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function formatMessageValues(template: string, values?: Record<string, any>): string {
  if (!values || typeof values !== 'object') return template;
  return template.replace(/\{(\w+)\}/g, (m, k) => (k in values ? String(values[k]) : m));
}

// next-intl runtime — reads `_runtimeLocale` and `_runtimeMessages` pushed from
// the parent via setRuntimeContext (or setCanvasRuntimeLocale in tests).
const stubUseTranslations = (namespace?: string) => {
  const resolve = (key: string): unknown => {
    const fullKey = namespace ? `${namespace}.${key}` : key;
    return resolveMessagePath(_runtimeMessages, fullKey);
  };
  const t = (key: string, values?: any): string => {
    const raw = resolve(key);
    if (typeof raw === 'string') return formatMessageValues(raw, values);
    if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
    return key;
  };
  (t as any).rich = (key: string, values?: any) => t(key, values);
  (t as any).raw = (key: string) => {
    const raw = resolve(key);
    return raw !== undefined ? raw : key;
  };
  (t as any).markup = (key: string, values?: any) => t(key, values);
  (t as any).has = (key: string) => resolve(key) !== undefined;
  return t;
};
const nextIntlStub = {
  useTranslations: stubUseTranslations,
  useLocale: () => _runtimeLocale,
  useMessages: () => _runtimeMessages,
  useFormatter: () => ({
    dateTime: (d: any) => String(d),
    number: (n: any) => String(n),
    relativeTime: (d: any) => String(d),
    list: (l: any[]) => l.join(', '),
  }),
  NextIntlClientProvider: ({ children }: { children: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
};

function clsxImpl(...args: any[]): string {
  const classes: string[] = [];
  for (const arg of args) {
    if (!arg) continue;
    const argType = typeof arg;
    if (argType === 'string' || argType === 'number') {
      classes.push(String(arg));
    } else if (Array.isArray(arg)) {
      const nested = clsxImpl(...arg);
      if (nested) classes.push(nested);
    } else if (argType === 'object') {
      for (const [k, v] of Object.entries(arg)) {
        if (v) classes.push(k);
      }
    }
  }
  return classes.join(' ');
}

const LUCIDE_ICON_PATHS: Record<string, string[]> = {
  ArrowRight: ['M5 12h14', 'm12 5 7 7-7 7'],
  ArrowLeft: ['m12 19-7-7 7-7', 'M19 12H5'],
  ArrowUpRight: ['M7 7h10v10', 'M7 17 17 7'],
  ChevronDown: ['m6 9 6 6 6-6'],
  ChevronUp: ['m18 15-6-6-6 6'],
  ChevronRight: ['m9 18 6-6-6-6'],
  ChevronLeft: ['m15 18-6-6 6-6'],
  Check: ['M20 6 9 17l-5-5'],
  X: ['M18 6 6 18', 'm6 6 12 12'],
  Plus: ['M5 12h14', 'M12 5v14'],
  Minus: ['M5 12h14'],
  Menu: ['M4 12h16', 'M4 6h16', 'M4 18h16'],
  Search: ['m21 21-4.3-4.3', 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z'],
  Sparkles: ['M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z'],
  Star: ['M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z'],
  Play: ['m6 3 14 9-14 9V3z'],
  Pause: ['M14 4h4v16h-4z', 'M6 4h4v16H6z'],
  Globe: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20z', 'M2 12h20'],
};
const _lucideIconCache = new Map<string, React.ComponentType<any>>();
function getLucideIconProxy(name: string): React.ComponentType<any> {
  let Icon = _lucideIconCache.get(name);
  if (!Icon) {
    const paths = LUCIDE_ICON_PATHS[name] ?? ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z'];
    Icon = React.forwardRef(function LucideIconFallback(
      { size = 24, color = 'currentColor', strokeWidth = 2, className, style, ...rest }: any,
      ref: any,
    ) {
      return React.createElement(
        'svg',
        {
          ref,
          xmlns: 'http://www.w3.org/2000/svg',
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: color,
          strokeWidth,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          className,
          style,
          'data-lucide': name,
          ...rest,
        },
        ...paths.map((d, i) => React.createElement('path', { key: i, d })),
      );
    });
    _lucideIconCache.set(name, Icon);
  }
  return Icon;
}
const lucideReactFallback = new Proxy({ __esModule: true }, {
  get(target, prop) {
    if (prop === '__esModule') return true;
    if (prop === 'default') return target;
    if (typeof prop !== 'string') return undefined;
    return getLucideIconProxy(prop);
  },
});

const nextNavigationStub = {
  useRouter: () => ({
    push: () => {},
    replace: () => {},
    prefetch: () => {},
    back: () => {},
    forward: () => {},
    refresh: () => {},
  }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
  notFound: () => {},
  redirect: () => {},
};

const nextLinkStub = {
  default: React.forwardRef(function NextLinkStub({ href, children, ...props }: any, ref: any) {
    return React.createElement('a', { ref, href: href || '#', ...props }, children);
  }),
};

// Module scope for Code component code execution — pre-loaded ES modules
const MODULE_MAP: Record<string, any> = {
  'react': { ...React, default: React, Children, cloneElement, isValidElement, useState, useEffect, useRef, useCallback, useMemo, useLayoutEffect, useReducer, useContext, createContext, forwardRef, memo, lazy, Suspense, Fragment, createElement: React.createElement },
  'framer-motion': motionRuntime,
  // `@revyme/runtime` is the new home for `withResponsiveProps`, `withCursor`,
  // `CursorPortal`, `useStaticCanvas`, etc. Generated user code (post-2026-05-06)
  // imports from here as a normal package; the canvas iframe has it pre-loaded
  // so the dynamic `import` resolves without a network roundtrip. Keeps the
  // same shape as the npm package once we publish.
  //
  // `useStaticCanvas` is OVERRIDDEN here to return `true`: the package's own
  // implementation defaults to `false` (production assumption), but on canvas
  // we want code components to take their static branch. Preview mode flips it back to
  // `false` lower in compileCodeComponent (see `previewOverrides` block).
  // `withResponsiveProps` is OVERRIDDEN with the LOCAL canvas copy: it is
  // identical to the package's responsive logic BUT forwards a `ref` (only when
  // one is passed) so a `forwardRef` inner — icon-set / vector-set instances,
  // which need the ref for hover/in-view effects + motion-value styles — still
  // receives it. The package version drops the ref. No-op for the plain-function
  // design components (never handed a ref). Live preview / export use the
  // package version directly (this MODULE_MAP only feeds the canvas sandbox).
  '@revyme/runtime': { ...revymeRuntime, useStaticCanvas: () => true, withResponsiveProps },
  // Legacy entries — older user projects still have `import withResponsiveProps
  // from '@/lib/withResponsiveProps'`. Resolve these to the same function so
  // they keep working without a project codemod. Old projects can migrate
  // lazily; new projects don't generate these imports.
  '@/lib/withResponsiveProps': { default: withResponsiveProps },
  'lib/withResponsiveProps': { default: withResponsiveProps },
  '@/lib/cursor-runtime': revymeRuntime,
  'lib/cursor-runtime': revymeRuntime,
  '@/lib/useIsCanvasRenderer': { default: useIsCanvasRenderer, useIsCanvasRenderer },
  'lib/useIsCanvasRenderer': { default: useIsCanvasRenderer, useIsCanvasRenderer },
  '@/lib/image-utils': { getUploadSrcSet: () => undefined, inferImageSizes: () => '100vw', default: { getUploadSrcSet: () => undefined, inferImageSizes: () => '100vw' } },
  'lib/image-utils': { getUploadSrcSet: () => undefined, inferImageSizes: () => '100vw', default: { getUploadSrcSet: () => undefined, inferImageSizes: () => '100vw' } },
  // Both spellings a published code component may use, plus the `dist/` paths
  // some of them import directly.
  // published modules are compiled with the automatic JSX runtime, so they all
  // import `jsx`/`jsxs` from here rather than using JSX syntax.
  'react/jsx-runtime': ReactJSXRuntime,
  'react/jsx-dev-runtime': ReactJSXRuntime,
  // Motion One — the other animation library published code components reach for.
  '@motionone/dom': motionOne,
  'motion': motionOne,
  'next-themes': nextThemesStub,
  'next-intl': nextIntlStub,
  'next/navigation': nextNavigationStub,
  'next/link': nextLinkStub,
  'next/font/google': new Proxy({ __esModule: true }, {
    get(_target, prop) {
      if (prop === '__esModule') return true;
      if (prop === 'default') return {};
      const family = String(prop).replace(/_/g, ' ');
      return (opts?: { variable?: string }) => ({
        className: opts?.variable ? `next-font-${opts.variable.replace(/^--/, '')}` : '',
        variable: opts?.variable ? `next-font-${opts.variable.replace(/^--/, '')}` : '',
        style: { fontFamily: `'${family}', sans-serif` },
      });
    },
  }),
  'next/font/local': { __esModule: true, default: () => ({ className: '', variable: '', style: {} }) },
  'clsx': { default: clsxImpl, clsx: clsxImpl },
  'lucide-react': lucideReactFallback,
  'embla-carousel': { default: EmblaCarousel, EmblaCarousel },
  'embla-carousel-react': { default: useEmblaCarousel, useEmblaCarousel },
  'embla-carousel-autoplay': { default: Autoplay, Autoplay },
  'embla-carousel-auto-scroll': { default: AutoScroll, AutoScroll },
  'embla-carousel-fade': { default: Fade, Fade },
  'embla-carousel-auto-height': { default: AutoHeight, AutoHeight },
  'embla-carousel-wheel-gestures': { default: wheelGestures, wheelGestures, WheelGesturesPlugin: wheelGestures },
};

import {
  loadOptionalModule,
  preloadOptionalModules,
  isOptionalModuleLoaded,
  getLoadedOptionalModule,
  detectRequiredOptionalModules,
} from './optional-modules-registry';

// Cache compiled components by content hash
const codeComponentCache = new Map<string, React.ComponentType<any>>();

/** Cheap content hash — covers the WHOLE source so edits anywhere
 *  invalidate the cache. The previous `code.slice(0, 100)` cache key
 *  missed every edit past byte 100 (which is where the actual JSX
 *  lives in a typical icon-set/component file — past the imports +
 *  annotation comments). Result: editing a vector's color in the
 *  master never invalidated the compiled component, so instances
 *  rendered the stale version forever. */
const fastContentHash = simpleHash;

/**
 * Compile a Code component TSX file to an executable React component.
 * Uses @babel/standalone for TSX → JS, then new Function for execution.
 *
 * If the Component source wraps its export with withResponsiveProps, the compiled
 * component is already responsive-aware (reads __canvasViewportWidth from CodeComponentHost).
 * For legacy Code components without the wrapper, we apply it as a fallback.
 */
// Canvas-only restrictions run in Babel's existing TSX pass, where braces in
// quoted strings, comments, and templates have already been parsed correctly.
const CANVAS_JSX_HANDLER_RE = /^on(?:Mouse(?:Move|Enter|Leave|Down|Up|Over|Out)|Pointer(?:Move|Enter|Leave|Down|Up|Over|Out)|Click|DoubleClick|ContextMenu|Wheel)$/;
const CANVAS_LISTENER_RE = /^(?:mouse\w+|pointer\w+|click|dblclick|contextmenu|wheel)$/;
function canvasInteractionPlugin({ types: t }: any) {
  return {
    visitor: {
      JSXAttribute(path: any) {
        if (t.isJSXIdentifier(path.node.name) && CANVAS_JSX_HANDLER_RE.test(path.node.name.name)) {
          path.remove();
        }
      },
      CallExpression(path: any) {
        const { callee, arguments: args } = path.node;
        if (!t.isMemberExpression(callee) || !t.isIdentifier(callee.object)) return;
        if (callee.object.name !== 'window' && callee.object.name !== 'document') return;
        const method = t.isIdentifier(callee.property) && !callee.computed
          ? callee.property.name
          : t.isStringLiteral(callee.property) && callee.computed ? callee.property.value : null;
        if (method !== 'addEventListener' && method !== 'removeEventListener') return;
        if (!t.isStringLiteral(args[0]) || !CANVAS_LISTENER_RE.test(args[0].value)) return;
        path.replaceWith(t.unaryExpression('void', t.numericLiteral(0)));
      },
    },
  };
}

export interface CodeComponentSourceLoc {
  file: string;
  line: number;
  column: number;
}

/**
 * Babel plugin that stamps `data-revyme-loc="<file>:<line>:<column>"` on every
 * JSX opening element so React 19 inner elements map back to source lines
 * without relying on removed `_debugSource` / `_debugOwner` fiber fields.
 */
export function createStampSourceLocPlugin(filePath: string, lineOffset: number) {
  return function stampSourceLocPlugin({ types: t }: any) {
    return {
      visitor: {
        JSXOpeningElement(path: any) {
          const { node } = path;
          // React.Fragment / Fragment reject arbitrary DOM props in React 19 dev mode.
          if (t.isJSXIdentifier(node.name) && node.name.name === 'Fragment') return;
          if (
            t.isJSXMemberExpression(node.name) &&
            t.isJSXIdentifier(node.name.object) &&
            node.name.object.name === 'React' &&
            t.isJSXIdentifier(node.name.property) &&
            node.name.property.name === 'Fragment'
          ) {
            return;
          }
          const hasLoc = node.attributes.some(
            (attr: any) =>
              t.isJSXAttribute(attr) &&
              t.isJSXIdentifier(attr.name) &&
              attr.name.name === 'data-revyme-loc',
          );
          if (hasLoc) return;
          const start = node.loc?.start;
          if (!start) return;
          const line = start.line + lineOffset;
          if (line < 1) return;
          const column = start.column;
          node.attributes.push(
            t.jsxAttribute(
              t.jsxIdentifier('data-revyme-loc'),
              t.stringLiteral(`${filePath}:${line}:${column}`),
            ),
          );
        },
      },
    };
  };
}

function preserveNewlines(match: string): string {
  const nlCount = (match.match(/\n/g) ?? []).length;
  return nlCount > 0 ? '\n'.repeat(nlCount) : '';
}

function transformCodeComponentImports(rawCode: string): string {
  let out = rawCode.replace(/import\s*\{([^}]+)\}\s*from/g, (_m, inner: string) =>
    `import {${inner.replace(/([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)/g, '$1: $2')}} from`);

  return out
    .replace(/import\s*React\s*,\s*\{([^}]+)\}\s*from\s*['"]react['"]/g,
      'const {$1} = __require("react")')
    .replace(/import\s+React\s*from\s*['"]react['"]/g,
      (m) => '/* React provided by runtime */' + preserveNewlines(m))
    .replace(/import\s*\*\s*as\s+React\s*from\s*['"]react['"]\s*;?/g,
      (m) => '/* React provided by runtime */' + preserveNewlines(m))
    .replace(/import\s*\*\s*as\s+(\w+)\s*from\s*['"]([^'"]+)['"]/g,
      'const $1 = __require("$2")')
    .replace(/import\s+(\w+)\s*,\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g,
      'const $1 = __require("$3").default || __require("$3"); const {$2} = __require("$3")')
    .replace(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g, 'const {$1} = __require("$2")')
    .replace(/import\s+(\w+)\s*from\s*['"]([^'"]+)['"]/g, 'const $1 = __require("$2").default || __require("$2")')
    .replace(/import\s*['"][^'"]+['"]\s*;?/g, preserveNewlines);
}

function stripCodeComponentMeta(code: string): string {
  let cleanCode = code
    .replace(/\/\*\*?\s*@canvas\s*\{[\s\S]*?\}\s*\*\/\s*\n?/g, preserveNewlines)
    .replace(/\/\*\*?\s*@label\s*"[^"]*"\s*\*\//g, preserveNewlines)
    .replace(/\/\*\*?\s*@comment\s*"[^"]*"\s*\*\//g, preserveNewlines)
    .replace(/\/\*\*?\s*@controls\s*\{[\s\S]*?\}\s*\*\//g, preserveNewlines);
  cleanCode = cleanCode.replace(/^['"]use client['"];?\s*\n?/gm, preserveNewlines);
  return cleanCode;
}

function readRuntimeComponentFile(path: string): string | null {
  if (Object.prototype.hasOwnProperty.call(_runtimeComponentFiles, path)) {
    return _runtimeComponentFiles[path];
  }
  return projectFS.readFile(path);
}

function resolveRelativeComponentPath(spec: string, baseDir: string): string | null {
  const normalizedBase = baseDir.replace(/\/+$/, '');
  const parts = normalizedBase ? normalizedBase.split('/') : [];
  for (const seg of spec.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  const base = parts.join('/');
  const candidates = /\.(tsx|ts|jsx|js)$/.test(base)
    ? [base]
    : [base, `${base}.tsx`, `${base}.ts`, `${base}.jsx`, `${base}.js`, `${base}/index.tsx`, `${base}/index.ts`];
  for (const cand of candidates) {
    if (readRuntimeComponentFile(cand) != null) return cand;
  }
  return null;
}

function compileSiblingModule(
  siblingCode: string,
  siblingPath: string,
  opts: { previewMode?: boolean; extraModules?: Record<string, any> } | undefined,
  visited: Set<string>,
): Record<string, any> {
  if (visited.has(siblingPath)) return {};
  visited.add(siblingPath);
  try {
    let clean = stripCodeComponentMeta(siblingCode);
    clean = transformCodeComponentImports(clean);

    const namedExports: Array<{ local: string; exported: string }> = [];
    clean = clean.replace(/export\s+async\s+function\s+([A-Za-z_$][\w$]*)/g, (_m, n) => {
      namedExports.push({ local: n, exported: n });
      return `async function ${n}`;
    });
    clean = clean.replace(/export\s+function\s+([A-Za-z_$][\w$]*)/g, (_m, n) => {
      namedExports.push({ local: n, exported: n });
      return `function ${n}`;
    });
    clean = clean.replace(/export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/g, (_m, kw, n) => {
      namedExports.push({ local: n, exported: n });
      return `${kw} ${n}`;
    });
    clean = clean.replace(/export\s+class\s+([A-Za-z_$][\w$]*)/g, (_m, n) => {
      namedExports.push({ local: n, exported: n });
      return `class ${n}`;
    });
    clean = clean.replace(/export\s+(interface|type)\b/g, '$1');
    clean = clean.replace(/export\s*\{([^}]*)\}\s*;?/g, (_m, inner: string) => {
      for (const item of inner.split(',')) {
        const trimmed = item.trim();
        if (!trimmed) continue;
        const asMatch = trimmed.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
        if (asMatch) namedExports.push({ local: asMatch[1], exported: asMatch[2] });
        else namedExports.push({ local: trimmed, exported: trimmed });
      }
      return '';
    });
    clean = clean.replace(/export\s+default\s+/, '__exports.default = ');
    clean = clean.replace(/\bimport\s*\(([^)]+)\)/g, '__import($1)');

    const exportLines = namedExports
      .map((e) => `if (typeof ${e.local} !== 'undefined') __exports[${JSON.stringify(e.exported)}] = ${e.local};`)
      .join('\n');
    const wrapped = `(function(__require, __import, React) {\nvar __exports = {};\n${clean}\n${exportLines}\nreturn __exports;\n})`;
    const result = transform(wrapped, {
      presets: ['react', 'typescript'],
      filename: siblingPath,
      plugins: opts?.previewMode ? [] : [canvasInteractionPlugin],
    });
    if (!result.code) return {};
    const parentDir = siblingPath.includes('/') ? siblingPath.slice(0, siblingPath.lastIndexOf('/')) : 'components';
    const siblingRequire = createModuleRequire(opts, parentDir, visited);
    const factory = eval(result.code);
    return factory(siblingRequire, (typeof window !== 'undefined' ? (window as any).__import : async () => ({})), React) || {};
  } catch (err: any) {
    trace.error('code-component-runtime:sibling-compile-failed', { siblingPath, error: err?.message });
    return {};
  } finally {
    visited.delete(siblingPath);
  }
}

function createModuleRequire(
  opts: { previewMode?: boolean; extraModules?: Record<string, any> } | undefined,
  baseDir: string,
  visited: Set<string>,
) {
  const useIsCanvasRendererOverride = opts?.previewMode ? () => false : useIsCanvasRenderer;
  const previewOverrides: Record<string, any> = opts?.previewMode ? {
    '@/lib/useIsCanvasRenderer': { default: useIsCanvasRendererOverride, useIsCanvasRenderer: useIsCanvasRendererOverride },
    'lib/useIsCanvasRenderer': { default: useIsCanvasRendererOverride, useIsCanvasRenderer: useIsCanvasRendererOverride },
    '@revyme/runtime': { ...revymeRuntime, useStaticCanvas: () => false },
  } : {};
  const extraModules = opts?.extraModules || {};

  return function __require(mod: string): any {
    if (previewOverrides[mod]) return previewOverrides[mod];
    if (extraModules[mod]) return extraModules[mod];
    if (opts?.previewMode && mod === 'next-themes') return previewNextThemes;

    // 1. Live CMS JSON collection imports: '@/cms/<slug>.json' (or 'cms/<slug>.json')
    const cmsMatch = mod.match(/^(?:@\/)?cms\/([a-zA-Z0-9_-]+)\.json$/);
    if (cmsMatch) {
      const slug = cmsMatch[1];
      if (Object.prototype.hasOwnProperty.call(_runtimeCmsCollections, slug)) {
        return _runtimeCmsCollections[slug];
      }
      try {
        const raw = projectFS.readFile(`cms/${slug}.json`);
        if (raw) return JSON.parse(raw);
      } catch { /* fall through */ }
      return [];
    }

    // 2. Relative sibling helper/component imports inside components/ (e.g. './BadgePill')
    if (mod.startsWith('./') || mod.startsWith('../')) {
      const resolvedPath = resolveRelativeComponentPath(mod, baseDir);
      if (resolvedPath) {
        const siblingCode = readRuntimeComponentFile(resolvedPath);
        if (siblingCode != null) {
          return compileSiblingModule(siblingCode, resolvedPath, opts, visited);
        }
      }
    }

    const resolved = MODULE_MAP[mod];
    if (resolved) return resolved;
    const shortMod = mod.replace(/^@\//, '');
    if (previewOverrides[shortMod]) return previewOverrides[shortMod];
    if (extraModules[shortMod]) return extraModules[shortMod];
    if (MODULE_MAP[shortMod]) return MODULE_MAP[shortMod];

    // 3. Fallback local component import '@/components/Foo'
    if (shortMod.startsWith('components/')) {
      const resolvedPath = resolveRelativeComponentPath(shortMod.slice('components/'.length), 'components');
      if (resolvedPath) {
        const siblingCode = readRuntimeComponentFile(resolvedPath);
        if (siblingCode != null) {
          return compileSiblingModule(siblingCode, resolvedPath, opts, visited);
        }
      }
    }

    trace.error('code-component-runtime:module-not-found', { module: mod, baseDir });
    return {};
  };
}

export function compileCodeComponent(
  code: string,
  componentName: string = 'Component',
  opts?: { previewMode?: boolean; extraModules?: Record<string, any>; skipCache?: boolean },
): React.ComponentType<any> | null {
  // Upgrade legacy VECTOR SET files so an instance SCALES its vector with the box
  // (older files left the inner <svg> at a fixed px size → the vector didn't grow
  // when you resized the instance). Idempotent no-op for everything else.
  code = upgradeVectorSetInstanceBranch(code);
  // Check cache — preview mode and componentName get separate cache keys so
  // identically-coded components with different names never share stale
  // `data-revyme-loc` filenames.
  // Hash the WHOLE source so edits past the file header invalidate.
  const cacheKey = (opts?.previewMode ? 'preview:' : 'canvas:') + componentName + ':' + code.length + ':' + fastContentHash(code);
  if (opts?.skipCache) {
    codeComponentCache.delete(cacheKey);
  }
  const cached = codeComponentCache.get(cacheKey);
  if (cached) {
    trace.fn('code-component-runtime:cache-hit', { componentName });
    return cached;
  }

  try {
    const neededOptional = detectRequiredOptionalModules(code);
    neededOptional.forEach((spec) => {
      if (isOptionalModuleLoaded(spec)) {
        MODULE_MAP[spec] = getLoadedOptionalModule(spec);
      }
    });

    // Check if the source already wraps with withResponsiveProps
    const hasNativeResponsive = code.includes('withResponsiveProps');

    // 1. Strip @canvas and @controls comment blocks (not needed at runtime)
    // Preserve newline count 1:1 so Babel JSX line numbers match the original file.
    // 2. Strip 'use client' directive while preserving newline count
    let cleanCode = stripCodeComponentMeta(code);

    // 2d. Auto-inject missing framer-motion import.
    let prependedLines = 1; // Leading IIFE wrapper line `(function(__require, __import, React) {\n`
    if (/\bmotion\./.test(cleanCode) &&
        !/from\s*['"]framer-motion['"]/.test(cleanCode)) {
      trace.action('code-component-runtime:auto-inject-motion-import', { componentName });
      cleanCode = `import { motion } from 'framer-motion';\n` + cleanCode;
      prependedLines += 1;
    }

    // Auto-inject missing Children import if code component references Children.<method>
    if (/\bChildren\./.test(cleanCode) &&
        !/import\s+[^;]*\bChildren\b[^;]*from\s*['"]react['"]/.test(cleanCode)) {
      cleanCode = `import { Children } from 'react';\n` + cleanCode;
      prependedLines += 1;
    }

    // 3. Convert imports to require calls for our module scope
    cleanCode = transformCodeComponentImports(cleanCode);

    // Strip named export keywords for top-level script execution
    cleanCode = cleanCode
      .replace(/export\s+(const|let|var|function|class|async|interface|type)\b/g, '$1')
      .replace(/export\s*\{[^}]*\}\s*;?/g, preserveNewlines);

    // 4. Convert export default → variable assignment
    cleanCode = cleanCode.replace(/export\s+default\s+function\s+(\w+)/, 'var __CODE_COMPONENT__ = function $1');
    cleanCode = cleanCode.replace(/export\s+default\s+/, (m) => 'var __CODE_COMPONENT__ = ' + preserveNewlines(m));

    // 4b. Rewrite dynamic import('...') calls to use our injected __import resolver
    cleanCode = cleanCode.replace(/\bimport\s*\(([^)]+)\)/g, '__import($1)');

    // 5. Wrap in IIFE so Babel treats it as a script (not module) and return works
    const wrapped = `(function(__require, __import, React) {\n${cleanCode}\nreturn __CODE_COMPONENT__;\n})`;
    const lineOffset = -prependedLines;

    const result = transform(wrapped, {
      presets: ['react', 'typescript'],
      filename: `${componentName}.tsx`,
      plugins: opts?.previewMode
        ? []
        : [canvasInteractionPlugin, createStampSourceLocPlugin(`${componentName}.tsx`, lineOffset)],
    });

    if (!result.code) throw new Error('Babel transform returned empty code');

    // 6. Create the require function for module resolution
    const __require = createModuleRequire(opts, 'components', new Set());

    const __import = async (spec: string) => {
      if (MODULE_MAP[spec]) return MODULE_MAP[spec];
      try {
        return await loadOptionalModule(spec);
      } catch {
        return await import(/* @vite-ignore */ spec);
      }
    };
    if (typeof window !== 'undefined') {
      (window as any).__import = __import;
    }

    // 7. Execute — the IIFE returns the component function
    const factory = eval(result.code);

    const instantiateComponent = () => {
      neededOptional.forEach((spec) => {
        MODULE_MAP[spec] = getLoadedOptionalModule(spec);
      });
      let Inner = factory(__require, __import, React);
      const isRenderable = typeof Inner === 'function'
        || (typeof Inner === 'object' && Inner !== null && (Inner as any).$$typeof != null);
      if (!isRenderable) {
        trace.error('code-component-runtime:not-a-component', { componentName, type: typeof Inner });
        return null;
      }
      if (!hasNativeResponsive) {
        Inner = withResponsiveProps(Inner);
        trace.action('code-component-runtime:legacy-wrap', { componentName });
      }
      return Inner;
    };

    let Component: React.ComponentType<any> | null = null;

    if (neededOptional.length > 0 && !neededOptional.every(isOptionalModuleLoaded)) {
      Component = function OptionalDependencyReadinessWrapper(props: any) {
        const [isReady, setIsReady] = React.useState(() => neededOptional.every(isOptionalModuleLoaded));
        const [loadError, setLoadError] = React.useState<string | null>(null);
        const [retryNonce, setRetryNonce] = React.useState(0);
        const compRef = React.useRef<any>(null);

        React.useEffect(() => {
          if (neededOptional.every(isOptionalModuleLoaded)) {
            compRef.current = instantiateComponent();
            setIsReady(true);
            return;
          }
          let cancelled = false;
          setIsReady(false);
          setLoadError(null);

          preloadOptionalModules(neededOptional)
            .then(() => {
              if (cancelled) return;
              compRef.current = instantiateComponent();
              setIsReady(true);
            })
            .catch((err) => {
              if (!cancelled) {
                setLoadError(err?.message || 'Failed to load optional module');
              }
            });

          return () => {
            cancelled = true;
          };
        }, [retryNonce]);

        if (loadError) {
          return React.createElement(
            'div',
            {
              'data-id': props['data-id'],
              'data-name': props['data-name'],
              style: {
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                padding: 16,
                color: '#f87171',
                fontSize: 12,
                gap: 8,
                ...props.style,
              },
            },
            React.createElement('span', null, `Error loading 3D library: ${loadError}`),
            React.createElement(
              'button',
              {
                onClick: () => setRetryNonce((n) => n + 1),
                style: {
                  padding: '4px 10px',
                  fontSize: 11,
                  borderRadius: 4,
                  backgroundColor: 'rgba(255, 255, 255, 0.1)',
                  border: '1px solid rgba(255, 255, 255, 0.2)',
                  color: '#fff',
                  cursor: 'pointer',
                },
              },
              'Retry'
            )
          );
        }

        if (!isReady || !compRef.current) {
          return React.createElement(
            'div',
            {
              'data-id': props['data-id'],
              'data-name': props['data-name'],
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: 16,
                color: '#888',
                fontSize: 12,
                ...props.style,
              },
            },
            'Loading 3D engine...'
          );
        }

        return React.createElement(compRef.current, props);
      };
    } else {
      Component = instantiateComponent();
    }

    if (!Component) return null;

    if (opts?.previewMode) {
      const PreviewComponent = Component;
      Component = function InteractiveCodeComponent(props: any) {
        return React.createElement(PreviewThemeBoundary, null, React.createElement(PreviewComponent, props));
      };
    }

    trace.action('code-component-runtime:compiled', { componentName, codeLength: code.length, nativeResponsive: hasNativeResponsive });
    codeComponentCache.set(cacheKey, Component);
    return Component;
  } catch (err: any) {
    trace.error('code-component-runtime:compile-failed', { componentName, error: err.message });
    return null;
  }
}

/** Clear the code component compilation cache (call when component source changes) */
export function clearCodeComponentCache(): void {
  codeComponentCache.clear();
  trace.action('code-component-runtime:cache-cleared');
}
