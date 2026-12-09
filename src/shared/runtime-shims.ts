// Shared lightweight browser-safe module shims used by both the Canvas runtime
// (`src/canvas/code-component-runtime.ts`) and the Preview runtime (`src/preview-sandbox/main.tsx`).
import React from 'react';

export function clsxImpl(...args: any[]): string {
  const classes: string[] = [];
  for (const arg of args) {
    if (!arg) continue;
    if (typeof arg === 'string' || typeof arg === 'number') {
      classes.push(String(arg));
    } else if (Array.isArray(arg)) {
      const nested = clsxImpl(...arg);
      if (nested) classes.push(nested);
    } else if (typeof arg === 'object') {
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

export const lucideReactFallback = new Proxy(
  { __esModule: true },
  {
    get(target, prop) {
      if (prop === '__esModule') return true;
      if (prop === 'default') return target;
      if (typeof prop !== 'string') return undefined;
      return getLucideIconProxy(prop);
    },
  },
);

const GOOGLE_FONT_LOAD_CACHE = new Set<string>();

function ensureBrowserGoogleFontLoaded(family: string, weight?: string | string[]): void {
  if (typeof document === 'undefined' || !family) return;
  const weightSpec = Array.isArray(weight)
    ? weight.join(';')
    : typeof weight === 'string' && weight !== 'variable'
      ? weight
      : '300;400;500;600;700';
  const cacheKey = `${family}:${weightSpec}`;
  if (GOOGLE_FONT_LOAD_CACHE.has(cacheKey)) return;
  GOOGLE_FONT_LOAD_CACHE.add(cacheKey);
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family).replace(/%20/g, '+')}:wght@${weightSpec}&display=swap`;
  document.head.appendChild(link);
}

/** Create a next/font/google proxy stub, optionally injecting stylesheet + CSS variable class in browser preview. */
export function createNextFontGoogleShim(opts?: { loadBrowserFonts?: boolean }) {
  const proxy: Record<string, any> = new Proxy(
    { __esModule: true },
    {
      get(_target, prop) {
        if (prop === '__esModule') return true;
        if (prop === 'default') return proxy;
        const family = String(prop).replace(/_/g, ' ');
        return (options?: { variable?: string; weight?: string | string[] }) => {
          const cls = options?.variable
            ? `next-font-${options.variable.replace(/^--/, '')}`
            : `next-font-${String(prop).toLowerCase()}`;
          if (opts?.loadBrowserFonts && typeof document !== 'undefined') {
            ensureBrowserGoogleFontLoaded(family, options?.weight);
            if (options?.variable) {
              const styleId = `next-font-var-${cls}`;
              if (!document.getElementById(styleId)) {
                const st = document.createElement('style');
                st.id = styleId;
                st.textContent = `.${cls} { ${options.variable}: '${family}', sans-serif; }`;
                document.head.appendChild(st);
              }
            }
          }
          return {
            className: cls,
            variable: cls,
            style: { fontFamily: `'${family}', sans-serif` },
          };
        };
      },
    },
  );
  return proxy;
}

export const nextFontLocalShim = () => ({ className: '', variable: '', style: {} });
