// sections-layouts.test.ts — CI gate for the base layouts, axes and patterns.
//
// sections-blueprints.test.ts holds every blueprint to the page-dialect bar
// (oracle-clean, one section root, unique ids). This sibling adds what the
// token-driven base layouts promise on top: tokens only, preset-bound text,
// a `responsive` attribute that never reaches a page, a data table that
// matches the source it was rendered from, and a guide / pattern catalogue
// that stays small, complete and pointed at real layouts.

import { describe, it, expect } from 'vitest';
import { checkFile } from './check-file';
import { parseJSXToNodes } from '@/code/parsing/parser';
import { ingestJSXNodes, IdManager, fragmentsInsertOperation, createOperationContext, createSnapshot } from '@revyme/automation-core';
import type { Snapshot, IngestedNode } from '@revyme/automation-core';
import {
  SECTION_BLUEPRINTS,
  isLayoutBlueprint,
  wrapBlueprintInPage,
  BASE_LAYOUTS,
  BASE_LAYOUT_IDS,
  VARIATION_AXES,
  isValidAxisChoice,
  formatLayoutGuide,
  LAYOUT_GUIDE_MAX_LENGTH,
  listSectionPatterns,
  missingDesignTokens,
  referencedTokens,
} from '@/shared/sections-library';
import type { SectionCategory } from '@/shared/sections-library';

const LAYOUTS = SECTION_BLUEPRINTS.filter(isLayoutBlueprint);
const EXPECTED_LAYOUTS = [
  'stack', 'stack-centered', 'auto-width', 'columns', 'columns-reverse', 'breakout', 'breakout-reverse',
  'contain', 'contain-reverse', 'sticky-content', 'sticky-visual', 'card', 'grid',
];

/** A globals.css that defines every token the layouts reference. */
const TOKEN_CSS = [
  ':root {',
  ...referencedTokens(LAYOUTS.map((l) => l.source).join('\n')).map((t) => `  ${t}: x;`),
  '}',
].join('\n');

const PAGE = `'use client';

/** @canvas { "viewports": [{ "id": "desktop", "label": "Desktop", "width": 1200, "isPrimary": true, "order": 0 }, { "id": "tablet", "label": "Tablet", "width": 810, "isPrimary": false, "order": 1 }, { "id": "mobile", "label": "Mobile", "width": 390, "isPrimary": false, "order": 2 }], "positions": { "desktop": { "x": 0, "y": 0 }, "tablet": { "x": 1360, "y": 0 }, "mobile": { "x": 2330, "y": 0 } } } */

import React from 'react';

export default function Page() {
  return (
    <div data-id="root" data-name="Page" style={{
      position: 'relative', width: '100%', height: 'auto',
      display: 'flex', flexDirection: 'column', justifyContent: 'flex-start'
    }}>
    </div>
  );
}
`;

function snapshotWith(files: Record<string, string>): Snapshot {
  return createSnapshot({ projectId: 'layouts-test', branchId: 'main' }, 0, new Map(Object.entries(files)));
}

const context = createOperationContext;

function styleBlockOf(code: string): string {
  const match = /<style\b[^>]*>\s*\{[`']([\s\S]*?)[`']\}\s*<\/style>/.exec(code);
  return match ? match[1] : '';
}

describe('base layouts', () => {
  it('is the thirteen skeletons, each registered under its own id', () => {
    expect(LAYOUTS.map((l) => l.baseLayout)).toEqual(EXPECTED_LAYOUTS);
    expect(BASE_LAYOUT_IDS).toEqual(EXPECTED_LAYOUTS);
    for (const layout of LAYOUTS) {
      expect(layout.id).toBe(`layout-${layout.baseLayout}`);
      expect(layout.category).toBe('layout');
      expect(layout.fonts).toEqual([]);
      expect(layout.slots?.length ?? 0).toBeGreaterThan(1);
    }
  });

  it('passes the oracle with zero violations (the sections-blueprints gate covers this too)', () => {
    for (const layout of LAYOUTS) {
      expect(checkFile(wrapBlueprintInPage(layout.source), { kind: 'page' }).map((v) => v.code)).toEqual([]);
    }
  });

  it('wraps every layout in a <section> with the token rhythm, site margin and container cap', () => {
    for (const layout of LAYOUTS) {
      expect(layout.source.startsWith('<section ')).toBe(true);
      const nodes = parseJSXToNodes(wrapBlueprintInPage(layout.source));
      const root = nodes.get(nodes.get('root')!.children[0])!;
      expect(root.type).toBe('section');
      expect(root.styles.paddingTop).toBe('var(--space-section-medium)');
      expect(root.styles.paddingBottom).toBe('var(--space-section-medium)');
      // The breakout family bleeds horizontally; the rest keep the site margin.
      if (layout.baseLayout?.startsWith('breakout')) {
        expect(root.styles.paddingLeft).toBe('0px');
        expect(root.styles.paddingRight).toBe('0px');
      } else {
        expect(root.styles.paddingLeft).toBe('var(--space-site-margin)');
        expect(root.styles.paddingRight).toBe('var(--space-site-margin)');
      }
      expect(root.styles.order).toBeUndefined();
    }
  });

  it('uses tokens for colour, spacing, radius and shadow - no literal hex / px', () => {
    const literalHex = /#[0-9a-fA-F]{3,8}\b/;
    const literalSpacing = /(padding(?:Top|Right|Bottom|Left)?|margin(?:Top|Right|Bottom|Left)?|gap|rowGap|columnGap|borderRadius|boxShadow): '(-?\d+(?:\.\d+)?px[^']*')'/g;
    for (const layout of LAYOUTS) {
      expect(literalHex.test(layout.source), `${layout.id} has a literal colour`).toBe(false);
      const hits = [...layout.source.matchAll(literalSpacing)].filter((m) => m[2] !== '0px');
      expect(hits.map((m) => m[0]), `${layout.id} has literal spacing`).toEqual([]);
    }
    // Every referenced token is one of the starter token families.
    const families = /^--(color|space|radius|shadow|typo|container)-/;
    for (const token of referencedTokens(LAYOUTS.map((l) => l.source).join('\n'))) {
      expect(families.test(token), token).toBe(true);
    }
  });

  it('binds every text node to a typography preset through the --typo-<preset>-font reference', () => {
    const presets = new Set(['display', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'text-large', 'body', 'text-small']);
    for (const layout of LAYOUTS) {
      const nodes = parseJSXToNodes(wrapBlueprintInPage(layout.source));
      const texts = [...nodes.values()].filter((n) => /^(p|h[1-6])$/.test(n.type));
      expect(texts.length, layout.id).toBeGreaterThan(0);
      for (const text of texts) {
        const match = text.styles.fontFamily?.match(/^var\(--typo-([a-z0-9-]+)-font\)$/);
        expect(match, `${layout.id}: ${text.id} fontFamily`).not.toBeNull();
        expect(presets.has(match![1]), `${layout.id}: ${text.id} preset`).toBe(true);
        expect(text.styles.fontSize).toBe(`var(--typo-${match![1]}-size)`);
      }
    }
  });

  it('declares its responsive overrides as data equal to what ingestion reads from the source', () => {
    for (const layout of LAYOUTS) {
      const ingested = ingestJSXNodes(layout.source, new IdManager());
      const fromSource: Record<string, Record<string, Record<string, string>>> = {};
      const walk = (node: IngestedNode) => {
        if (node.responsive) {
          fromSource[node.id] = Object.fromEntries(
            Object.entries(node.responsive).map(([bp, styles]) => [bp, Object.fromEntries(Object.entries(styles).map(([k, v]) => [k, String(v)]))]),
          );
        }
        for (const child of node.children ?? []) walk(child);
      };
      ingested.forEach(walk);
      expect(layout.responsiveOverrides, layout.id).toEqual(fromSource);
      // Every layout changes something per breakpoint (at least its rhythm).
      expect(Object.keys(fromSource).length, layout.id).toBeGreaterThan(0);
    }
  });

  it('spells out a tier token per breakpoint - no implicit fallbacks', () => {
    for (const layout of LAYOUTS) {
      for (const breakpoints of Object.values(layout.responsiveOverrides ?? {})) {
        for (const [breakpoint, styles] of Object.entries(breakpoints)) {
          expect(['tablet', 'mobile']).toContain(breakpoint);
          for (const [prop, value] of Object.entries(styles)) {
            if (/^padding/.test(prop) && value.includes('--space-section-')) {
              // A tier token of the SAME size, named for THIS breakpoint.
              const tier = breakpoint === 'tablet' ? 'md' : 'sm';
              expect(value, `${layout.id} ${prop}`).toMatch(new RegExp(`^var\\(--space-section-[a-z]+-${tier}\\)$`));
            }
          }
        }
      }
    }
  });

  it('inserts through fragments.insert as @media bands with no `responsive` attribute left in the page', async () => {
    for (const layout of LAYOUTS) {
      const files = { 'app/page.client.tsx': PAGE, 'app/globals.css': TOKEN_CSS };
      const result = await fragmentsInsertOperation.execute(
        snapshotWith(files),
        { targetFile: 'app/page.client.tsx', parentId: 'root', fragment: layout.source },
        context(),
      );
      expect(result.warnings, layout.id).toEqual([]);
      const code = result.changes.find((c) => c.path === 'app/page.client.tsx')!.content!;
      expect(code).not.toMatch(/<[^>]*\bresponsive=/);
      const nodes = parseJSXToNodes(code);
      for (const node of nodes.values()) expect(node.attrs?.responsive, `${layout.id}: ${node.id}`).toBeUndefined();
      const css = styleBlockOf(code);
      expect(css, layout.id).toContain('@media (max-width: 810px)');
      expect(css, layout.id).toContain('@media (max-width: 390px)');
      const rootId = nodes.get('root')!.children[0];
      expect(css).toContain(`[data-id="${rootId}"] { padding-top: var(--space-section-medium-sm) !important;`);
      // The page the insert produced is oracle-clean.
      expect(checkFile(code, { kind: 'page' }).map((v) => `${v.code}: ${v.message}`), layout.id).toEqual([]);
    }
  });

  it('inserts twice without id collisions and keeps the second copy responsive', async () => {
    let files: Record<string, string> = { 'app/page.client.tsx': PAGE, 'app/globals.css': TOKEN_CSS };
    const ids: string[][] = [];
    for (let i = 0; i < 2; i++) {
      const result = await fragmentsInsertOperation.execute(
        snapshotWith(files),
        { targetFile: 'app/page.client.tsx', parentId: 'root', fragment: getLayout('grid').source },
        context(),
      );
      for (const change of result.changes) files[change.path] = change.content ?? '';
      ids.push(result.insertedIds);
    }
    const all = ids.flat();
    expect(new Set(all).size).toBe(all.length);
    expect(ids[0][0]).not.toBe(ids[1][0]);
    const code = files['app/page.client.tsx'];
    expect(styleBlockOf(code)).toContain(`[data-id="${ids[1][0]}"] {`);
    expect(styleBlockOf(code).match(/grid-template-columns: 1fr !important/g)?.length).toBe(2);
  });

  it('exposes each slot as a data-id suffix of the source tree', () => {
    for (const layout of LAYOUTS) {
      const nodes = parseJSXToNodes(wrapBlueprintInPage(layout.source));
      const ids = [...nodes.keys()];
      for (const slot of layout.slots ?? []) {
        expect(ids.some((id) => id === `${layout.baseLayout}-${slot}` || id.endsWith(`-${slot}`) || new RegExp(`-${slot}-\\d+$`).test(id)), `${layout.id} slot ${slot}`).toBe(true);
      }
    }
  });

  it('records only valid axis choices', () => {
    for (const layout of LAYOUTS) {
      expect(Object.keys(layout.axes ?? {}).length, layout.id).toBeGreaterThanOrEqual(2);
      for (const [axis, value] of Object.entries(layout.axes ?? {})) {
        expect(isValidAxisChoice(axis, value), `${layout.id}: ${axis}=${value}`).toBe(true);
      }
    }
  });
});

describe('layout guide', () => {
  const guide = formatLayoutGuide();

  it('is under the size cap', () => {
    expect(Buffer.byteLength(guide, 'utf8')).toBeLessThanOrEqual(LAYOUT_GUIDE_MAX_LENGTH);
  });

  it('names all 13 layouts, all 8 axes and the composition rule', () => {
    for (const id of BASE_LAYOUT_IDS) expect(guide).toContain(`${id} `);
    for (const axis of VARIATION_AXES) expect(guide, axis.id).toMatch(new RegExp(`^${axis.id}[ (:]`, 'm'));
    expect(guide).toContain('Pick 2-3 axes for the brand');
    expect(guide).toContain('never repeat a base layout in adjacent sections');
    expect(guide).toContain('fontFamily: var(--typo-<preset>-font)');
  });

  it('has three worked examples', () => {
    expect(guide.match(/^\d /gm)?.length).toBe(3);
    for (const layout of ['stack-centered', 'columns', 'columns-reverse', 'grid']) expect(guide).toContain(layout);
  });
});

describe('section patterns', () => {
  const patterns = listSectionPatterns();

  it('has 15-20 patterns with unique ids and valid categories', () => {
    expect(patterns.length).toBeGreaterThanOrEqual(15);
    expect(patterns.length).toBeLessThanOrEqual(20);
    expect(new Set(patterns.map((p) => p.id)).size).toBe(patterns.length);
    const categories = new Set<SectionCategory>(['header', 'hero', 'features', 'cta', 'pricing', 'testimonials', 'footer', 'layout']);
    for (const pattern of patterns) {
      expect(categories.has(pattern.type), pattern.id).toBe(true);
      expect(pattern.structure.length, pattern.id).toBeGreaterThanOrEqual(2);
      expect(pattern.slots.length, pattern.id).toBeGreaterThan(0);
    }
  });

  it('points every pattern at an existing base layout with valid axis choices', () => {
    const used = new Set<string>();
    for (const pattern of patterns) {
      expect(BASE_LAYOUT_IDS, pattern.id).toContain(pattern.baseLayout);
      used.add(pattern.baseLayout);
      for (const [axis, value] of Object.entries(pattern.axes)) {
        expect(isValidAxisChoice(axis, value), `${pattern.id}: ${axis}=${value}`).toBe(true);
      }
    }
    // The catalogue is a demonstration of variety: most skeletons carry at least one pattern.
    expect(used.size).toBeGreaterThanOrEqual(10);
  });

  it('returns copies (callers cannot mutate the catalogue)', () => {
    const first = listSectionPatterns();
    first[0].structure.push('mutated');
    expect(listSectionPatterns()[0].structure).not.toContain('mutated');
  });
});

describe('missingDesignTokens', () => {
  it('lists the tokens a stylesheet does not define, and nothing when it defines them all', () => {
    const source = getLayout('columns').source;
    expect(missingDesignTokens(source, null).length).toBeGreaterThan(5);
    expect(missingDesignTokens(source, TOKEN_CSS)).toEqual([]);
    expect(missingDesignTokens(source, ':root { --color-bg: #fff; }')).not.toContain('--color-bg');
    expect(missingDesignTokens(source, ':root { --color-bg: #fff; }')).toContain('--color-text');
  });
});

function getLayout(baseLayout: string) {
  const layout = LAYOUTS.find((l) => l.baseLayout === baseLayout);
  if (!layout) throw new Error(`no layout ${baseLayout}`);
  return layout;
}

void BASE_LAYOUTS;
