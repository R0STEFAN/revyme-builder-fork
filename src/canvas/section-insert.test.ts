// section-insert.test.ts — blueprint → ClipboardNode conversion contract.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/canvas/insertion-bridge', () => ({
  insertNodes: vi.fn(() => ['new-root-id']),
}));
vi.mock('@/shared/font-loader', () => ({
  loadGoogleFont: vi.fn(() => Promise.resolve()),
}));
vi.mock('@/code/project/preset-ops', () => ({
  ensureGoogleFontImport: vi.fn(),
}));

import { blueprintToClipboardNodes, blueprintToFragmentTree, blueprintToToolbarItem, breakpointBandWidth, insertSectionBlueprint } from './section-insert';
import { insertNodes } from '@/canvas/insertion-bridge';
import { loadGoogleFont } from '@/shared/font-loader';
import { ensureGoogleFontImport } from '@/code/project/preset-ops';
import { SECTION_BLUEPRINTS, getSectionBlueprint, isLayoutBlueprint } from '@/shared/sections-library';

const LAYOUTS = SECTION_BLUEPRINTS.filter(isLayoutBlueprint);

describe('base layouts on the editor insert path', () => {
  it('carries the responsive overrides as paste bands keyed by the page breakpoints', () => {
    const nodes = blueprintToClipboardNodes(getSectionBlueprint('layout-columns')!);
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const root = byId.get('section-layout-columns')!;
    // Band widths come from the active page's viewports (the standard set when
    // none is declared) - the same source the in-app breakpoint tools use.
    expect(root.responsiveBands).toEqual([
      { maxWidth: breakpointBandWidth('tablet'), styles: { paddingTop: 'var(--space-section-medium-md)', paddingBottom: 'var(--space-section-medium-md)' } },
      { maxWidth: breakpointBandWidth('mobile'), styles: { paddingTop: 'var(--space-section-medium-sm)', paddingBottom: 'var(--space-section-medium-sm)' } },
    ]);
    expect(root.responsiveBands![0].maxWidth).toBeGreaterThan(root.responsiveBands![1].maxWidth);
    expect(byId.get('lay-columns')!.responsiveBands).toEqual([{ maxWidth: breakpointBandWidth('mobile'), styles: { gridTemplateColumns: '1fr' } }]);
    // A node with no overrides carries no bands.
    expect(byId.get('lay-columns-copy-heading')!.responsiveBands).toBeUndefined();
  });

  it('never lets the `responsive` attribute reach a node (the page parser drops it)', () => {
    for (const blueprint of LAYOUTS) {
      for (const node of blueprintToClipboardNodes(blueprint)) {
        expect(node.attrs?.responsive, `${blueprint.id}: ${node.id}`).toBeUndefined();
      }
    }
  });

  it('resolves every layout override to a band width (tablet / mobile / md / sm / px)', () => {
    expect(breakpointBandWidth('md')).toBe(breakpointBandWidth('tablet'));
    expect(breakpointBandWidth('sm')).toBe(breakpointBandWidth('mobile'));
    expect(breakpointBandWidth('tablet')).toBeGreaterThan(breakpointBandWidth('mobile'));
    expect(breakpointBandWidth('768')).toBe(768);
    // A page with its own viewports wins over the standard set.
    const viewports = [
      { id: 'desktop', label: 'Desktop', width: 1200, isPrimary: true, order: 0, x: 0, y: 0 },
      { id: 'tablet', label: 'Tablet', width: 768, isPrimary: false, order: 1, x: 0, y: 0 },
    ];
    expect(breakpointBandWidth('tablet', viewports)).toBe(768);
    expect(breakpointBandWidth('Tablet', viewports)).toBe(768);
    expect(breakpointBandWidth('810', viewports)).toBe(810);
    for (const blueprint of LAYOUTS) {
      for (const breakpoints of Object.values(blueprint.responsiveOverrides ?? {})) {
        for (const key of Object.keys(breakpoints)) expect(Number.isFinite(breakpointBandWidth(key))).toBe(true);
      }
    }
  });

  it('inserts through the paste pipe with the bands on the payload', () => {
    vi.clearAllMocks();
    expect(insertSectionBlueprint('layout-grid')).toEqual(['new-root-id']);
    const payload = vi.mocked(insertNodes).mock.calls[0][0];
    const items = payload.find((n) => n.id === 'lay-grid-items')!;
    expect(items.responsiveBands).toEqual([
      { maxWidth: breakpointBandWidth('tablet'), styles: { gridTemplateColumns: 'repeat(2, 1fr)' } },
      { maxWidth: breakpointBandWidth('mobile'), styles: { gridTemplateColumns: '1fr' } },
    ]);
    // Layouts reference fonts through the typography tokens: nothing to load.
    expect(loadGoogleFont).not.toHaveBeenCalled();
  });

  it('builds an insert_fragment tree with fresh ids, the overrides attached, and no root order', () => {
    const blueprint = getSectionBlueprint('layout-columns-reverse')!;
    const first = blueprintToFragmentTree(blueprint, ['root']);
    const second = blueprintToFragmentTree(blueprint, ['root']);
    type Tree = typeof first;
    const flatten = (node: Tree): Tree[] => [node, ...(node.children ?? []).flatMap(flatten)];
    const idsA = flatten(first).map((n) => n.id);
    const idsB = flatten(second).map((n) => n.id);
    expect(new Set(idsA).size).toBe(idsA.length);
    expect(idsA.some((id) => idsB.includes(id))).toBe(false);
    expect(idsA).not.toContain('root');
    expect(first.tag).toBe('section');
    expect(first.styles.order).toBeUndefined();
    expect(first.styles.flex).toBe('0 0 auto');
    expect(first.responsive).toEqual(blueprint.responsiveOverrides!['section-layout-columns-reverse']);
    // Reversed columns: the visual leads on desktop, mobile puts the copy back on top.
    const visual = flatten(first).find((n) => n.name === 'Visual')!;
    const copy = flatten(first).find((n) => n.name === 'Copy')!;
    expect(visual.styles.order).toBe('0');
    expect(visual.responsive).toEqual({ mobile: { order: '1' } });
    expect(copy.styles.order).toBe('1');
    expect(copy.responsive).toEqual({ mobile: { order: '0' } });
    // Pinned layers keep their carrier attribute.
    const card = flatten(blueprintToFragmentTree(getSectionBlueprint('layout-card')!));
    expect(card.find((n) => n.name === 'Overlay')?.attrs?.['data-pinned']).toBe('true');
  });
});

describe('blueprintToClipboardNodes', () => {
  for (const blueprint of SECTION_BLUEPRINTS) {
    it(`${blueprint.id}: flat list with a detached root and resolvable children`, () => {
      const nodes = blueprintToClipboardNodes(blueprint);
      expect(nodes.length).toBeGreaterThan(3);

      const [root, ...rest] = nodes;
      expect(root.parentId).toBeNull();
      expect(root.id.startsWith('section-')).toBe(true);
      // Only the root gets the free-canvas size snapshot.
      expect(root.computedDimensions).toEqual(blueprint.canvasSize);
      for (const n of rest) expect(n.computedDimensions).toBeUndefined();

      // Every child reference resolves within the flat list, and every
      // non-root node's parent is in the list too — insertNodes requires a
      // self-contained payload.
      const byId = new Map(nodes.map((n) => [n.id, n]));
      for (const n of nodes) {
        for (const childId of n.children) expect(byId.has(childId)).toBe(true);
        if (n !== root) expect(byId.has(n.parentId as string)).toBe(true);
      }
    });
  }

  it('carries svg shape geometry through attrs (logo marks survive)', () => {
    const nodes = blueprintToClipboardNodes(getSectionBlueprint('header-editorial')!);
    const path = nodes.find((n) => n.id === 'hed-logo-spark-g0');
    expect(path).toBeTruthy();
    expect(path!.attrs?.d).toContain('M10 0');
    const shape = nodes.find((n) => n.id === 'hed-logo-spark');
    expect(shape!.attrs?.viewBox).toBe('0 0 20 20');
  });
});

describe('blueprintToToolbarItem', () => {
  for (const blueprint of SECTION_BLUEPRINTS) {
    it(`${blueprint.id}: drag item with the blueprint's root shape and px ghost`, () => {
      const item = blueprintToToolbarItem(blueprint.id)!;
      expect(item).toBeTruthy();
      // Base layouts are `<section>` roots; the art-directed blueprints are divs.
      expect(item.elementType).toBe(blueprint.category === 'layout' ? 'section' : 'div');
      expect(item.name).toBeTruthy();
      // Flow order belongs to the drop context, never the catalogue item.
      expect(item.defaultStyles.order).toBeUndefined();
      expect(item.ghostSize).toEqual({
        width: parseInt(blueprint.canvasSize.width, 10),
        height: parseInt(blueprint.canvasSize.height, 10),
      });
    });
  }

  it('children factory mints fresh ids on every call (repeat drops cannot collide)', () => {
    const item = blueprintToToolbarItem('header-editorial')!;
    const collectIds = (): string[] => {
      const ids: string[] = [];
      const walk = (list: ReturnType<NonNullable<typeof item.children>>) => {
        for (const d of list) {
          ids.push(d.id!);
          if (d.children) walk(d.children);
        }
      };
      walk(item.children!());
      return ids;
    };
    const first = collectIds();
    const second = collectIds();
    expect(new Set(first).size).toBe(first.length);
    expect(first.some((id) => second.includes(id))).toBe(false);
  });

  it('svg logo geometry survives into the descriptor tree', () => {
    const item = blueprintToToolbarItem('header-glass')!;
    let d: string | undefined;
    const walk = (list: ReturnType<NonNullable<typeof item.children>>) => {
      for (const desc of list) {
        if (desc.tag === 'path') d = desc.attrs?.d;
        if (desc.children) walk(desc.children);
      }
    };
    walk(item.children!());
    expect(d).toContain('M11 0');
  });

  it('loads the declared fonts at drag start', () => {
    vi.clearAllMocks();
    blueprintToToolbarItem('header-glass');
    expect(vi.mocked(loadGoogleFont).mock.calls.map((c) => c[0])).toEqual(['Plus Jakarta Sans', 'Inter']);
    expect(ensureGoogleFontImport).toHaveBeenCalledWith('Plus Jakarta Sans');
  });

  it('unknown blueprint id returns null', () => {
    expect(blueprintToToolbarItem('nope')).toBeNull();
  });
});

describe('insertSectionBlueprint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('inserts through the paste pipe and loads the declared fonts', () => {
    const created = insertSectionBlueprint('hero-editorial');
    expect(created).toEqual(['new-root-id']);
    expect(insertNodes).toHaveBeenCalledTimes(1);
    const payload = vi.mocked(insertNodes).mock.calls[0][0];
    expect(payload[0].id).toBe('section-hero-editorial');
    expect(vi.mocked(loadGoogleFont).mock.calls.map((c) => c[0])).toEqual(['Bricolage Grotesque', 'Inter']);
    expect(ensureGoogleFontImport).toHaveBeenCalledWith('Bricolage Grotesque');
  });

  it('unknown blueprint id is a traced no-op', () => {
    expect(insertSectionBlueprint('nope')).toEqual([]);
    expect(insertNodes).not.toHaveBeenCalled();
  });
});
