// Generated app/providers.tsx — locale imports follow the config; route-first
// locale resolution ships in the template.
import { describe, it, expect } from 'vitest';
import ts from 'typescript';
import { buildProvidersSource, looksGeneratedProviders, PROVIDERS_MARKER } from './providers-gen';
import { RTL_TEXT_CSS } from '@/shared/rtl-text';

const CFG = {
  defaultLocale: 'en',
  locales: [
    { code: 'en', label: 'English' },
    { code: 'fr', label: 'French' },
    { code: 'it', label: 'Italian' },
    { code: 'pt-BR', label: 'Português (BR)' },
  ],
};

describe('buildProvidersSource', () => {
  it('imports one dictionary per configured locale (the old template hardcoded en/fr/es)', () => {
    const src = buildProvidersSource(CFG);
    expect(src).toContain("import enMessages from '@/messages/en.json';");
    expect(src).toContain("import itMessages from '@/messages/it.json';");
    expect(src).toContain("import pt_BRMessages from '@/messages/pt-BR.json';");
    expect(src).toContain("'pt-BR': pt_BRMessages,");
    expect(src).not.toContain('esMessages');
  });

  it('resolves the locale route-first via usePathname', () => {
    const src = buildProvidersSource(CFG);
    expect(src).toContain("import { usePathname, useRouter } from 'next/navigation';");
    expect(src).toContain('localeFromPath');
    expect(src).toContain(PROVIDERS_MARKER);
    expect(src).toContain("const DEFAULT_LOCALE = 'en';");
    // SSR :lang() carrier
    expect(src).toContain('<div lang={locale}');
  });

  it('rejects malformed locale codes instead of interpolating them', () => {
    const src = buildProvidersSource({
      defaultLocale: 'en',
      locales: [{ code: 'en', label: 'E' }, { code: "x'; alert(1); '", label: 'evil' }],
    });
    expect(src).not.toContain('alert(1)');
  });

  it('optimizes single-locale projects by omitting multi-locale listener machinery', () => {
    const single = buildProvidersSource({
      defaultLocale: 'en',
      locales: [{ code: 'en', label: 'English' }],
    });
    // Omits multi-locale listeners and unused machinery
    expect(single).not.toContain('locale-change');
    expect(single).not.toContain('localeFromPath');
    expect(single).not.toContain('messagesByLocale');
    expect(single).not.toContain('setClientLocale');
    // But retains single locale dictionary and NextIntlClientProvider
    expect(single).toContain("import enMessages from '@/messages/en.json';");
    expect(single).toContain('NextIntlClientProvider');
    expect(single).toContain('const messages = enMessages;');
    expect(single).toContain("const DEFAULT_LOCALE = 'en';");
    // Retains link attributes runtime
    expect(single).toContain('revymeNavClick');
  });
});

// RTL (2026-10-16): v3 set <html dir="rtl"> for every RTL locale — the whole
// site mirrored, half-broken, and only after hydration. Now the text flips
// through one rule and the layout NEVER mirrors.
describe('buildProvidersSource — right-to-left', () => {
  const AR = { defaultLocale: 'en', locales: [{ code: 'en', label: 'English' }, { code: 'ar', label: 'Arabic' }] };

  it('an RTL language never sets dir — not on <html>, not on the wrapper', () => {
    const src = buildProvidersSource(AR);
    expect(src).not.toMatch(/\.dir\s*=|dir=\{|setAttribute\('dir'/);
    expect(src).not.toMatch(/\['ar', 'he'/);   // the old hardcoded page-flip list
    expect(src).toContain("<div lang={locale} style={{ display: 'contents' }}>");
  });

  it('even a legacy `direction: \'rtl\'` in the config does not mirror the layout', () => {
    const legacy = { ...AR, locales: [AR.locales[0], { code: 'ar', label: 'Arabic', direction: 'rtl' as const }] };
    expect(buildProvidersSource(legacy)).toBe(buildProvidersSource(AR));
  });

  it('ships the text-only rule in the server-rendered wrapper', () => {
    const src = buildProvidersSource(AR);
    expect(src).toContain(`const RTL_TEXT_CSS = ${JSON.stringify(RTL_TEXT_CSS)};`);
    expect(src).toContain('<style dangerouslySetInnerHTML={{ __html: RTL_TEXT_CSS }} />');
  });

  it('an older generated provider is still recognised, so it upgrades on load', () => {
    const v3 = buildProvidersSource(AR).replace(PROVIDERS_MARKER, '@revyme-providers v3');
    expect(looksGeneratedProviders(v3)).toBe(true);
  });
});

describe('looksGeneratedProviders', () => {
  it('detects v2 (marker), v1 (heuristic), and leaves hand-written alone', () => {
    expect(looksGeneratedProviders(buildProvidersSource(CFG))).toBe(true);
    expect(looksGeneratedProviders("const messagesByLocale = {}; window.addEventListener('locale-change', h);")).toBe(true);
    expect(looksGeneratedProviders('export function Providers({children}) { return children; }')).toBe(false);
  });
});

// The isolated COMPONENT preview (preview-sandbox/main.tsx) short-circuits
// route resolution, so it never mounts `app/layout.tsx` and never gets the
// providers that way. It compiles this file and reads `.Providers` off the
// module instead — which means the NAMED export is load-bearing for a surface
// that lives in a different bundle and cannot type-check against it.
//
// If this ever became a default export, the preview would silently fall back
// to rendering bare and every translated component would throw "the context
// from NextIntlClientProvider was not found" again (user report 2026-08-09).

describe('the Providers export contract', () => {
  it('is a NAMED export — the component preview looks it up by name', () => {
    const src = buildProvidersSource({ defaultLocale: 'en', locales: [{ code: 'en', label: 'English' }] });
    expect(src).toMatch(/export function Providers\b/);
  });

  it('wraps children in NextIntlClientProvider, which is the context the preview needs', () => {
    const src = buildProvidersSource({ defaultLocale: 'en', locales: [{ code: 'en', label: 'English' }] });
    expect(src).toContain('NextIntlClientProvider');
  });

  it('accepts explicit locale prop for publish-time SSR/hydration stability', () => {
    const src = buildProvidersSource({ defaultLocale: 'uk', locales: [{ code: 'uk', label: 'Ukrainian' }, { code: 'en', label: 'English' }] });
    expect(src).toMatch(/export function Providers\(\{\s*children,\s*locale:\s*propLocale\s*\}/);
    expect(src).toContain('const locale = propLocale ?? clientLocale;');
    expect(src).toContain('<Suspense fallback={null}>');
  });

  it('configures timeZone on NextIntlClientProvider to prevent ENVIRONMENT_FALLBACK during SSR/build', () => {
    const src = buildProvidersSource({ defaultLocale: 'uk', locales: [{ code: 'uk', label: 'Ukrainian' }, { code: 'en', label: 'English' }] });
    expect(src).toContain('<NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC">');
  });

  it('installs global route + 100vw image prefetch runtime in both single-locale and multi-locale Providers', () => {
    const single = buildProvidersSource({ defaultLocale: 'en', locales: [{ code: 'en', label: 'English' }] });
    const multi = buildProvidersSource({ defaultLocale: 'en', locales: [{ code: 'en', label: 'English' }, { code: 'uk', label: 'Ukrainian' }] });
    for (const src of [single, multi]) {
      expect(src).toContain('revymeInstallPrefetchRuntime');
      expect(src).toContain('revymePreloadAnchorImages');
      expect(src).toContain('revymePreloadForHref');
      expect(src).toContain('revymePreloadRscImages');
      expect(src).toContain("const sizes = img.getAttribute('sizes') || '100vw'");
      expect(src).toContain('link.imageSizes = sz');
      expect(src).toContain('win.__revyme_router = router');
    }
  });
});

// ─── Link attributes runtime (BUG 18: Smooth Scroll / Keep Params had no runtime) ──
// The generated function is plain JS by design (it ships inside every project);
// pull it out of the template and drive it in jsdom.
function extractNavClick(): (e: any, nav: { push: (s: string) => void }) => void {
  const src = buildProvidersSource(CFG);
  const start = src.indexOf('function revymeNavClick');
  const end = src.indexOf('/** Scroll smoothly', start);
  const body = src.slice(start, end).replace(/^function revymeNavClick/, 'return function revymeNavClick');
  return new Function(`const SMOOTH_KEY = 'revyme:smooth-target'; ${body}`)() as any;
}
function click(a: HTMLAnchorElement, extra: Partial<MouseEvent> = {}) {
  const e: any = { defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, target: a, preventDefault() { this.defaultPrevented = true; }, ...extra };
  return e;
}

describe('generated providers — link attributes runtime', () => {
  it('v3 template: document listener + arrival scroll, and v2 files are detected for regeneration', () => {
    const src = buildProvidersSource(CFG);
    expect(src).toContain("document.addEventListener('click', onClick)");
    expect(src).toContain('useEffect(() => revymeScrollOnArrival(), [pathname])');
    expect(src).toContain("import { usePathname, useRouter } from 'next/navigation';");
    expect(looksGeneratedProviders(src.replace(PROVIDERS_MARKER, '@revyme-providers v2'))).toBe(true);
  });

  it('same-page smooth link: prevents default and scrolls to the section smoothly', () => {
    window.history.replaceState(null, '', '/joijoij?x=1');
    document.body.innerHTML = '<a id="l" href="/joijoij#section" data-smooth-scroll="true">go</a><div id="section"></div>';
    const target = document.getElementById('section')!;
    const scrolled: any[] = [];
    (target as any).scrollIntoView = (o: any) => scrolled.push(o);
    const e = click(document.getElementById('l') as HTMLAnchorElement);
    extractNavClick()(e, { push: () => { throw new Error('no push'); } });
    expect(e.defaultPrevented).toBe(true);
    expect(scrolled).toEqual([{ behavior: 'smooth' }]);
    expect(window.location.hash).toBe('#section');
  });

  it('cross-page smooth link: lets the router navigate and remembers the target for arrival', () => {
    window.history.replaceState(null, '', '/eee');
    window.sessionStorage.clear();
    document.body.innerHTML = '<a id="l" href="/joijoij#section" data-smooth-scroll="true">go</a>';
    const e = click(document.getElementById('l') as HTMLAnchorElement);
    extractNavClick()(e, { push: () => { throw new Error('no push'); } });
    expect(e.defaultPrevented).toBe(false);
    expect(window.sessionStorage.getItem('revyme:smooth-target')).toBe('section');
  });

  it('keep-params link: forwards the current query through the router', () => {
    window.history.replaceState(null, '', '/eee?utm=abc&ref=1');
    document.body.innerHTML = '<a id="l" href="/pricing?ref=2" data-keep-params="true">go</a>';
    const pushed: string[] = [];
    const e = click(document.getElementById('l') as HTMLAnchorElement);
    extractNavClick()(e, { push: (s) => pushed.push(s) });
    expect(e.defaultPrevented).toBe(true);
    expect(pushed).toEqual(['/pricing?ref=2&utm=abc']);
  });

  it('leaves plain links, modified clicks, new-tab and already-handled clicks alone', () => {
    window.history.replaceState(null, '', '/eee?utm=abc');
    document.body.innerHTML = '<a id="p" href="/pricing">a</a><a id="k" href="/pricing" data-keep-params="true" target="_blank">b</a><a id="m" href="/pricing" data-keep-params="true">c</a>';
    const pushed: string[] = [];
    const nav = { push: (s: string) => pushed.push(s) };
    const fn = extractNavClick();
    const plain = click(document.getElementById('p') as HTMLAnchorElement); fn(plain, nav);
    const blank = click(document.getElementById('k') as HTMLAnchorElement); fn(blank, nav);
    const meta = click(document.getElementById('m') as HTMLAnchorElement, { metaKey: true }); fn(meta, nav);
    const handled = click(document.getElementById('m') as HTMLAnchorElement, { defaultPrevented: true }); fn(handled, nav);
    expect(pushed).toEqual([]);
    expect(plain.defaultPrevented || blank.defaultPrevented || meta.defaultPrevented).toBe(false);
  });

  it('preloads target-route viewport & #anchor images from manifest and passive _rsc payloads (v9)', async () => {
    document.head.innerHTML = '';
    (window as any).__revymePreloadedImgs = undefined;
    (window as any).__revyme_fetch_wrapped = undefined;
    (window as any).__revyme_prefetch_installed = undefined;

    const src = buildProvidersSource(CFG)
      .replace(
        'const REVYME_ROUTE_MANIFEST: Record<string, any> = {};',
        `const REVYME_ROUTE_MANIFEST: Record<string, any> = ${JSON.stringify({
          '/about': {
            images: [{ src: '/uploads/hero.jpg', srcset: '/uploads/hero-320w.webp 320w', sizes: '100vw' }],
            anchors: {
              team: [{ src: '/uploads/team.jpg', srcset: '/uploads/team-320w.webp 320w', sizes: '210px' }],
            },
          },
          '/gallery/[category]': {
            sizes: '210px',
          },
          __directus: [
            {
              origin: 'https://cms.example.com',
              opt: { enabled: true, engine: 'directus', quality: 82, format: 'webp', widths: [320, 640] },
            },
          ],
        })};`,
      );

    expect(src).toContain('@revyme-providers v11');
    expect(src).toContain('ThemeClassSync');
    const start = src.indexOf('const REVYME_ROUTE_MANIFEST');
    const end = src.indexOf('function ProvidersNavRuntime');
    const runtimeTs = src.slice(start, end);
    const compiled = ts.transpileModule(runtimeTs, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;

    const origFetch = window.fetch;
    try {
      const rscItems = Array.from({ length: 8 }, (_, idx) => ({
        id: `1111111${idx}-2222-3333-4444-555555555555`,
        filename_disk: `tattoo-${idx}.jpg`,
      }));
      window.fetch = (async () =>
        new Response(JSON.stringify({ cmsDatasets: { grid: rscItems } }), {
          status: 200,
          headers: { 'content-type': 'text/x-component' },
        })) as any;

      const run = new Function(
        `${compiled}\nreturn { revymePreloadForHref, revymePreloadRscImages, revymeInstallPrefetchRuntime };`,
      )();

      const cleanup = run.revymeInstallPrefetchRuntime({ prefetch: () => {} });

      // 1) Cross-page #anchor link preloads only anchor section images
      run.revymePreloadForHref('/about#team');
      const linksAfterAnchor = Array.from(document.head.querySelectorAll('link[rel="preload"]')) as HTMLLinkElement[];
      expect(linksAfterAnchor).toHaveLength(1);
      expect(linksAfterAnchor[0].imageSrcset).toContain('/uploads/team-320w.webp 320w');
      expect(linksAfterAnchor[0].imageSizes).toBe('210px');

      // 2) Route without #hash preloads viewport images
      run.revymePreloadForHref('/fr/about');
      const linksAfterPage = Array.from(document.head.querySelectorAll('link[rel="preload"]')) as HTMLLinkElement[];
      expect(linksAfterPage).toHaveLength(2);
      expect(linksAfterPage[1].imageSrcset).toContain('/uploads/hero-320w.webp 320w');

      // 3) Wrapped window.fetch with Next.js URL instance extracts Directus UUIDs & formats srcset + sizes (cap 6)
      const res = await window.fetch(new URL('/gallery/women?_rsc=abc123', window.location.origin), {
        headers: { RSC: '1', 'Next-Router-Prefetch': '1' },
      });
      expect(res.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      const allLinks = Array.from(document.head.querySelectorAll('link[rel="preload"]')) as HTMLLinkElement[];
      expect(allLinks).toHaveLength(2 + 6);
      expect(allLinks[2].imageSizes).toBe('210px');
      expect(allLinks[2].imageSrcset).toContain('https://cms.example.com/assets/11111110-2222-3333-4444-555555555555?width=320&quality=82&format=webp 320w');

      cleanup();
    } finally {
      window.fetch = origFetch;
      delete (window as any).__revyme_fetch_wrapped;
      delete (window as any).__revyme_prefetch_installed;
    }
  });

  it('preloads a non-raster upload by href instead of a missing srcset variant', () => {
    document.head.innerHTML = '';
    (window as any).__revymePreloadedImgs = undefined;

    const src = buildProvidersSource(CFG).replace(
      'const REVYME_ROUTE_MANIFEST: Record<string, any> = {};',
      `const REVYME_ROUTE_MANIFEST: Record<string, any> = ${JSON.stringify({
        '/logo': { images: [{ src: '/api/uploads/studio-logo.svg', sizes: '100vw' }] },
      })};`,
    );

    const start = src.indexOf('const REVYME_ROUTE_MANIFEST');
    const end = src.indexOf('function ProvidersNavRuntime');
    const compiled = ts.transpileModule(src.slice(start, end), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const run = new Function(`${compiled}\nreturn { revymePreloadForHref };`)();

    run.revymePreloadForHref('/logo');
    const links = Array.from(document.head.querySelectorAll('link[rel="preload"]')) as HTMLLinkElement[];
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute('imagesrcset')).toBeNull();
    expect(links[0].getAttribute('href')).toBe('/api/uploads/studio-logo.svg');
  });
});
