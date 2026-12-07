// empty-project.test.ts — Locks down the file set + page shape produced
// by `createEmptyProject()`. The dashboard's "Create New Website" flow
// seeds new sites with this exact bundle (ProjectLoader seeds it when the
// backend snapshot is empty), so changes here are user-visible regressions.
//
// Current shape (post-@revyme/runtime, page-pair, bare-layout era):
//   - Pages ship as a PAIR: `page.tsx` (server wrapper, owns metadata) +
//     `page.client.tsx` (the canvas-editable 'use client' body).
//   - A bare root `app/layout.tsx` (from `ensureLayoutFile()`) is REQUIRED —
//     without it the preview renders with no layout chain and anything
//     mounted there (e.g. the cursor runtime's `<CursorPortal />`) never
//     appears. This was the missing-layout bug for fresh cloud websites.
//   - `app/globals.css` backs the layout's `import './globals.css'`.
//   - Runtime helpers (`withResponsiveProps`, `withCursor`, `CursorPortal`)
//     live in the `@revyme/runtime` npm package — NOT seeded as `lib/` files.
//   - The i18n RUNTIME scaffold (providers.tsx wrapping children in
//     next-themes + NextIntlClientProvider, i18n/config.json, empty
//     messages/*.json) IS included — it's infrastructure, not demo content:
//     a bare layout crashed every localized page with a missing
//     NextIntlClientProvider context in preview and on the live build
//     (2026-07-22). Demo content is reserved for `createDefaultProject`;
//     code components install lazily. DirectusSync is seeded separately so
//     the CMS panel can offer its built-in sync action immediately.

import { DEFAULT_BREAKPOINT_STARTS } from '@/shared/constants';
import { describe, expect, it } from 'vitest';
import { createEmptyProject } from './project-fs';
import { parsePresetTokens } from '../generation/preset-gen';
import { groupTypographyPresets } from '@revyme/automation-core';
import { dimensionCategoryFromToken, dimensionPresetValueError, groupDimensionTokens } from '@/shared/dimension-presets';
import { extractCanvasGlobals } from '@/canvas/canvas-theme';
import { checkFile } from '../oracle/check-file';

describe('createEmptyProject', () => {
  const files = createEmptyProject();

  it('contains the page pair, runtime scaffold, and built-in Directus sync plugin only', () => {
    expect([...files.keys()].sort()).toEqual([
      'app/globals.css',
      'app/layout.tsx',
      'app/page.client.tsx',
      'app/page.tsx',
      'app/providers.tsx',
      'i18n/config.json',
      'messages/en.json',
      'plugins/DirectusSync.tsx',
    ]);
  });

  it('seeds exactly ONE language', () => {
    // A project used to start with en + fr + es configured and empty message
    // files for each — two languages nobody asked for, which also emitted a
    // route wrapper per page per locale in the published build. `addLocale`
    // provisions everything a real language needs, so the seed carries none.
    const config = JSON.parse(files.get('i18n/config.json')!);
    expect(config.locales).toEqual([{ code: 'en', label: 'English' }]);
    expect(config.defaultLocale).toBe('en');
    expect([...files.keys()].filter(k => k.startsWith('messages/'))).toEqual(['messages/en.json']);
    expect([...files.keys()].some(k => /^i18n\/(?!config)/.test(k))).toBe(false);
  });

  it('providers imports only the seeded locale', () => {
    // providers.tsx does one `import ... from '@/messages/<code>.json'` per
    // configured locale, so a drift here is a build error on a missing file.
    const providers = files.get('app/providers.tsx')!;
    expect(providers).toContain('messages/en.json');
    expect(providers).not.toContain('messages/fr.json');
    expect(providers).not.toContain('messages/es.json');
  });

  it('omits demo content and lazily installed components but keeps the i18n runtime and Directus sync', () => {
    const keys = [...files.keys()];
    expect(keys.some(k => k.startsWith('app/about/'))).toBe(false);
    expect(keys.some(k => k.startsWith('cms/'))).toBe(false);
    expect(keys.some(k => k.startsWith('components/'))).toBe(false);
    expect(files.get('plugins/DirectusSync.tsx')).toContain('Directus CMS Sync');
    // Runtime scaffold present; messages start EMPTY (no demo copy).
    expect(files.get('app/providers.tsx')).toContain('NextIntlClientProvider');
    expect(files.get('messages/en.json')).toBe('{}');
  });

  describe('app/layout.tsx (root layout — required for CursorPortal etc.)', () => {
    const layout = files.get('app/layout.tsx')!;

    it('exists and exports a RootLayout with an <html><body> shell', () => {
      expect(layout.length).toBeGreaterThan(0);
      expect(layout).toContain('export default function RootLayout');
      expect(layout).toContain('<html');
      expect(layout).toContain('<body>');
      expect(layout).toContain('<Providers>');
      expect(layout).toContain('</body>');
      expect(layout).toContain('{children}');
    });

    it('imports globals.css (the seeded stylesheet)', () => {
      expect(layout).toContain("import './globals.css'");
    });
  });

  describe('app/globals.css (the starter design system)', () => {
    const css = files.get('app/globals.css')!;
    const tokens = parsePresetTokens(css);

    it('is seeded and non-empty', () => {
      expect(css.length).toBeGreaterThan(0);
      // The reset and the link/body rules still ship ahead of the tokens.
      expect(css).toContain('box-sizing: border-box');
      expect(css).toContain('a {');
      expect(css.indexOf('box-sizing: border-box')).toBeLessThan(css.indexOf(':root {'));
    });

    it('ships the color palette with a mirrored dark set', () => {
      const light = Object.fromEntries(tokens.filter((t) => t.category === 'color').map((t) => [t.name, t.value]));
      expect(light).toMatchObject({
        'color-surface': '#ffffff',
        'color-surface-2': '#f4f4f5',
        'color-surface-3': '#e4e4e7',
        'color-surface-dark': '#18181b',
        'color-bg': '#ffffff',
        'color-text': '#18181b',
        'color-text-muted': '#52525b',
        'color-text-light': '#71717a',
        'color-brand': '#4f46e5',
        'color-brand-light': '#6366f1',
        'color-brand-text': '#ffffff',
        'color-accent': '#4f46e5',
        'color-success': '#16a34a',
        'color-error': '#dc2626',
      });
      const darkBlock = css.match(/:root\.dark\s*\{([\s\S]*?)\}/)![1];
      for (const name of ['color-surface', 'color-surface-2', 'color-surface-3', 'color-text', 'color-text-muted', 'color-border', 'color-border-strong', 'color-brand', 'color-brand-light', 'color-accent', 'color-bg']) {
        expect(darkBlock).toContain(`--${name}:`);
      }
      expect(darkBlock).toContain('--color-surface: #111114;');
      expect(darkBlock).toContain('--color-text: #fafafa;');
    });

    it('ships ten typography presets with their three levels', () => {
      const presets = groupTypographyPresets(tokens);
      const byName = new Map(presets.map((p) => [p.name, p]));
      for (const name of ['display', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'text-large', 'body', 'text-small']) {
        const preset = byName.get(name);
        expect(preset, name).toBeDefined();
        for (const suffix of ['font', 'weight', 'color', 'transform', 'decoration', 'shadow', 'size', 'size-md', 'size-sm', 'line-height', 'line-height-md', 'line-height-sm', 'spacing', 'spacing-md', 'spacing-sm', 'min-default', 'min-md']) {
          expect(preset!.values[suffix], `${name} ${suffix}`).toBeDefined();
        }
        expect(preset!.values['min-default']).toBe('1200');
        expect(preset!.values['min-md']).toBe('810');
        expect(preset!.values.font).toBe("'Inter', sans-serif");
        // One line-height per preset: the levels differ only in size (and tracking).
        expect(preset!.values['line-height-md']).toBe(preset!.values['line-height']);
        expect(preset!.values['line-height-sm']).toBe(preset!.values['line-height']);
      }
      expect(byName.get('display')!.values).toMatchObject({ size: '104px', 'size-md': '80px', 'size-sm': '56px', 'line-height': '1.0', weight: '600', tag: 'h1' });
      expect(byName.get('h1')!.values).toMatchObject({ size: '76px', 'size-md': '60px', 'size-sm': '44px', 'line-height': '1.05', tag: 'h1' });
      expect(byName.get('h2')!.values).toMatchObject({ size: '56px', 'size-md': '46px', 'size-sm': '36px', 'line-height': '1.08' });
      expect(byName.get('h3')!.values).toMatchObject({ size: '42px', 'size-md': '36px', 'size-sm': '30px', 'line-height': '1.12' });
      expect(byName.get('h4')!.values).toMatchObject({ size: '32px', 'size-md': '28px', 'size-sm': '24px', 'line-height': '1.2' });
      expect(byName.get('h5')!.values).toMatchObject({ size: '24px', 'size-md': '22px', 'size-sm': '20px', 'line-height': '1.25' });
      expect(byName.get('h6')!.values).toMatchObject({ size: '18px', 'size-md': '17px', 'size-sm': '16px', 'line-height': '1.3' });
      expect(byName.get('text-large')!.values).toMatchObject({ size: '20px', 'size-md': '19px', 'size-sm': '18px', 'line-height': '1.45', weight: '400', tag: 'p' });
      expect(byName.get('body')!.values).toMatchObject({ size: '17px', 'size-md': '16px', 'size-sm': '16px', 'line-height': '1.55', weight: '400', tag: 'p' });
      expect(byName.get('text-small')!.values).toMatchObject({ size: '14px', 'size-md': '14px', 'size-sm': '13px', 'line-height': '1.5', weight: '400', tag: 'p' });
    });

    it('keeps the legacy heading preset as an alias without tiers, so its base values flow to smaller viewports', () => {
      const heading = groupTypographyPresets(tokens).find((p) => p.name === 'heading');
      expect(heading).toBeDefined();
      const h1 = tokens.find((token) => token.name === 'typo-h1-size')!.value;
      expect(heading!.values.size).toBe(h1);
      expect(heading!.values['line-height']).toBe('1.05');
      for (const property of ['size', 'spacing', 'line-height']) {
        expect(tokens.find((token) => token.name === `typo-heading-${property}-md`)).toBeUndefined();
        expect(tokens.find((token) => token.name === `typo-heading-${property}-sm`)).toBeUndefined();
      }
      // `min-md` groups as a tier of its own; the three responsive properties must not.
      expect(Object.keys(heading!.responsiveTiers.md ?? {})).toEqual(['min']);
      expect(heading!.responsiveTiers.sm).toBeUndefined();
    });

    it('ships the spacing scale, section rhythm, radii, shadows and container widths as pixel presets', () => {
      const spacing = new Map(groupDimensionTokens(tokens, 'spacing').map((g) => [g.name, g]));
      const expectScale = (slug: string, base: string, md: string, sm: string) => {
        const group = spacing.get(slug);
        expect(group, slug).toBeDefined();
        expect([group!.base.value, group!.md?.value, group!.sm?.value]).toEqual([base, md, sm]);
      };
      expectScale('1', '8px', '7px', '6px');
      expectScale('2', '12px', '11px', '10px');
      expectScale('3', '16px', '15px', '14px');
      expectScale('4', '24px', '22px', '20px');
      expectScale('5', '32px', '30px', '28px');
      expectScale('6', '40px', '36px', '32px');
      expectScale('7', '48px', '42px', '36px');
      expectScale('8', '64px', '52px', '40px');
      expectScale('gutter', '32px', '24px', '16px');
      expectScale('site-margin', '48px', '32px', '16px');
      expectScale('section-small', '80px', '64px', '48px');
      expectScale('section-medium', '112px', '88px', '64px');
      expectScale('section-large', '160px', '124px', '88px');

      const value = (name: string) => tokens.find((token) => token.name === name)?.value;
      // Legacy names other code and blueprints reference.
      expect(value('space-section-y')).toBe('112px');
      expect(value('space-section-x')).toBe('48px');
      expect(value('space-card-padding')).toBe('32px');
      expect(value('space-gap')).toBe('24px');
      expect(value('radius-card')).toBe('16px');
      expect(value('radius-button')).toBe('8px');
      expect(value('shadow-card')).toBeDefined();
      expect(value('shadow-elevated')).toBeDefined();
      expect(value('radius-small')).toBe('8px');
      expect(value('radius-main')).toBe('16px');
      expect(value('radius-pill')).toBe('9999px');
      expect(value('container-max-small')).toBe('1120px');
      expect(value('container-max-main')).toBe('1360px');
      expect(tokens.find((token) => token.name === 'container-max-main')!.category).toBe('other');
    });

    it('has only pixel values on every spacing, margin and radius preset', () => {
      const dimensionTokens = tokens.filter((token) => dimensionCategoryFromToken(token.name) !== null);
      expect(dimensionTokens.length).toBeGreaterThan(30);
      for (const token of dimensionTokens) {
        const category = dimensionCategoryFromToken(token.name)!;
        expect({ name: token.name, error: dimensionPresetValueError(category, token.value) }).toEqual({ name: token.name, error: null });
      }
    });

    it('keeps the canvas lifter and the token parsers on the unconditional :root blocks', () => {
      // The responsive typography block re-declares the base tokens inside @media;
      // the first :root block is still the one the parsers read.
      const rootBlock = css.match(/:root\s*\{([\s\S]*?)\}/)![1];
      expect(rootBlock).toContain('--typo-h1-size: 76px;');
      expect(rootBlock).not.toContain('var(--typo-h1-size-md)');
      expect(rootBlock).not.toContain('@media');
      // The canvas lifts the base values only, then rebinds per tile.
      const lifted = extractCanvasGlobals(css, 'light').tokensCSS;
      expect(lifted).toMatch(/\[data-content-root\] \{[^}]*--typo-h1-size: 76px;/);
      expect(lifted.match(/--typo-h1-size:/g)).toHaveLength(1);
      expect(lifted).not.toContain('var(--typo-h1-size-md)');
    });

    it('is accepted by the Oracle on a page that uses the new tokens', () => {
      const page = `'use client';

/** @canvas { "viewports": [{ "id": "desktop", "label": "Desktop", "width": 1440, "isPrimary": true, "order": 0 }], "positions": { "desktop": { "x": 0, "y": 0 } } } */

import React from 'react';

export default function Page() {
  return (
<div data-id="root" data-name="Page" style={{ position: 'relative', width: '100%', height: 'auto', minHeight: '900px', display: 'flex', flexDirection: 'column', backgroundColor: 'var(--color-bg)' }}>
  <section data-id="hero" data-name="Hero" style={{ position: 'relative', width: '100%', height: 'auto', paddingTop: 'var(--space-section-medium)', paddingBottom: 'var(--space-section-medium)', paddingLeft: 'var(--space-site-margin)', paddingRight: 'var(--space-site-margin)', display: 'flex', flexDirection: 'column', alignItems: 'center', rowGap: 'var(--space-5)', backgroundColor: 'var(--color-surface-2)' }}>
    <h1 data-id="title" data-name="Title" style={{ position: 'relative', width: 'auto', height: 'auto', flex: '0 0 auto', order: '0', fontFamily: 'var(--typo-h1-font)', fontSize: 'var(--typo-h1-size)', fontWeight: 'var(--typo-h1-weight)', lineHeight: 'var(--typo-h1-line-height)', letterSpacing: 'var(--typo-h1-spacing)', color: 'var(--typo-h1-color)', textAlign: 'center' }}>Ship faster</h1>
    <p data-id="lede" data-name="Lede" style={{ position: 'relative', width: '100%', height: 'auto', flex: '0 0 auto', order: '1', fontFamily: 'var(--typo-body-font)', fontSize: 'var(--typo-body-size)', lineHeight: 'var(--typo-body-line-height)', color: 'var(--typo-body-color)', textAlign: 'center' }}>The starter design system, in one page.</p>
    <div data-id="card" data-name="Card" style={{ position: 'relative', width: '320px', height: 'auto', flex: '0 0 auto', order: '2', padding: 'var(--space-card-padding)', borderRadius: 'var(--radius-main)', boxShadow: 'var(--shadow-card)', border: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)' }}>
      <span data-id="badge" data-name="Badge" style={{ position: 'relative', width: 'auto', height: 'auto', padding: '4px 12px', borderRadius: 'var(--radius-pill)', backgroundColor: 'var(--color-brand)', color: 'var(--color-brand-text)', fontFamily: 'var(--typo-text-small-font)', fontSize: 'var(--typo-text-small-size)' }}>New</span>
    </div>
  </section>
</div>
  );
}
`;
      expect(checkFile(page, { kind: 'page' })).toEqual([]);
    });
  });

  describe('app/page.tsx (server wrapper)', () => {
    const page = files.get('app/page.tsx')!;

    it('renders the sibling client page and owns metadata', () => {
      expect(page).toContain("import PageClient from './page.client'");
      expect(page).toContain('export const metadata');
      expect(page).toContain('export default function Page()');
      expect(page).toContain('<PageClient />');
    });
  });

  describe('app/page.client.tsx (canvas-editable body)', () => {
    const page = files.get('app/page.client.tsx')!;

    it('is a use-client React page', () => {
      expect(page).toMatch(/^'use client';/);
      expect(page).toContain('export default function Page()');
      expect(page).toContain("from 'react'");
    });

    it('declares only a Desktop viewport in @canvas with auto height', () => {
      const match = page.match(/\/\*\*\s*@canvas\s*([\s\S]*?)\*\//);
      expect(match).not.toBeNull();
      const config = JSON.parse(match![1]);
      expect(config.viewports).toHaveLength(1);
      expect(config.viewports[0]).toMatchObject({
        id: 'desktop',
        label: 'Desktop',
        width: DEFAULT_BREAKPOINT_STARTS.desktop,
        isPrimary: true,
        order: 0,
        height: 'auto',
      });
      expect(Object.keys(config.positions)).toEqual(['desktop']);
    });

    it('renders a single root <div> with no children', () => {
      expect(page).toContain('data-id="root"');
      expect(page).toContain("height: 'auto'");
      expect(page).toContain("minHeight: '900px'");
      expect(page).toContain("backgroundColor: '#ffffff'");
      const rootBodyMatch = page.match(/<div data-id="root"[\s\S]*?>([\s\S]*?)<\/div>/);
      expect(rootBodyMatch).not.toBeNull();
      // Body is whitespace only — no other JSX tags inside.
      expect(rootBodyMatch![1].trim()).toBe('');
    });
  });
});
