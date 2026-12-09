// packages/automation-core/test/capabilities/sections-layouts.test.ts
//
// sections.insert for the base layouts: they carry the authoring-only
// `responsive={{ … }}` attribute, so they must go through fragment ingestion
// and come out as real nodes with @media bands - never with the attribute in
// the page - and refuse a project that lacks their design tokens.

import { describe, it, expect } from 'vitest';
import type { Snapshot } from '../../src/contracts';
import { createSnapshot, createOperationContext } from '../../src/session';
import { sectionsInsertOperation, sectionsListOperation, sectionsGetOperation } from '../../src/operations/sections';
import { parseJSXToNodes } from '@/code/parsing/parser';
import { checkFile } from '@/code/oracle/check-file';
import { SECTION_BLUEPRINTS, isLayoutBlueprint, referencedTokens } from '@/shared/sections-library';

const LAYOUTS = SECTION_BLUEPRINTS.filter(isLayoutBlueprint);

const TOKEN_CSS = `:root {\n${referencedTokens(LAYOUTS.map((l) => l.source).join('\n'))
  .map((t) => `  ${t}: ${t.startsWith('--space') ? '16px' : 'x'};`)
  .join('\n')}\n}`;

const PAGE_CODE = `'use client';

/* @canvas { single: true, height: 'auto' } */

import React from 'react';

export default function Page() {
  return (
    <div data-id="root" style={{ position: 'relative', width: '100%', display: 'flex', flexDirection: 'column' }}>
      <div data-id="existing" data-name="Existing" style={{ position: 'relative', width: '100%', height: '120px', flex: '0 0 auto', order: '0' }}></div>
    </div>
  );
}
`;

function snapshot(css: string | null): Snapshot {
  const files = new Map<string, string>([['app/page.tsx', PAGE_CODE]]);
  if (css !== null) files.set('app/globals.css', css);
  return createSnapshot({ projectId: 'layouts', branchId: 'main' }, 0, files);
}

const context = createOperationContext();

function styleBlockOf(code: string): string {
  const match = /<style\b[^>]*>\s*\{[`']([\s\S]*?)[`']\}\s*<\/style>/.exec(code);
  return match ? match[1] : '';
}

describe('sections.insert: base layouts', () => {
  it('inserts a layout with @media bands and no `responsive` attribute in the page', async () => {
    const result = await sectionsInsertOperation.execute(
      snapshot(TOKEN_CSS),
      { targetFile: 'app/page.tsx', blueprintId: 'layout-grid', insertIndex: 0 },
      context,
    );
    const change = result.changes.find((c) => c.path === 'app/page.tsx')!;
    const code = change.content!;

    expect(result.sectionRootId).toBe('section-layout-grid');
    expect(code).toContain('data-id="section-layout-grid"');
    expect(code).not.toMatch(/<[^>]*\bresponsive=/);
    for (const node of parseJSXToNodes(code).values()) expect(node.attrs?.responsive).toBeUndefined();

    const css = styleBlockOf(code);
    expect(css).toContain('[data-id="section-layout-grid"] { padding-top: var(--space-section-medium-md) !important;');
    expect(css).toContain('[data-id="lay-grid-items"] { grid-template-columns: repeat(2, 1fr) !important;');
    expect(css).toContain('@media (max-width: 1199px) and (min-width: 809.02px)');
    expect(css).toContain('@media (max-width: 809px)');
    expect(css).toContain('[data-id="lay-grid-items"] { grid-template-columns: 1fr !important;');

    // insertIndex 0 put the section before the existing child.
    const root = parseJSXToNodes(code).get('root')!;
    expect(root.children[0]).toBe('section-layout-grid');

    expect(checkFile(code, { kind: 'page' }).filter((v) => v.tier === 3)).toEqual([]);
  });

  it('inserts every layout oracle-clean', async () => {
    for (const layout of LAYOUTS) {
      const result = await sectionsInsertOperation.execute(
        snapshot(TOKEN_CSS),
        { targetFile: 'app/page.tsx', blueprintId: layout.id },
        context,
      );
      const code = result.changes.find((c) => c.path === 'app/page.tsx')!.content!;
      expect(layout.id).toBeTruthy();
      expect(code).not.toMatch(/<[^>]*\bresponsive=/);
      expect(checkFile(code, { kind: 'page' }).map((v) => v.code), layout.id).toEqual([]);
    }
  });

  it('refuses a project without the layout tokens instead of inserting unset styles', async () => {
    await expect(
      sectionsInsertOperation.execute(snapshot(':root { --color-bg: #fff; }'), { targetFile: 'app/page.tsx', blueprintId: 'layout-stack' }, context),
    ).rejects.toThrow(/TOKENS_MISSING.*--space-section-medium/);
    await expect(
      sectionsInsertOperation.execute(snapshot(null), { targetFile: 'app/page.tsx', blueprintId: 'layout-stack' }, context),
    ).rejects.toThrow(/TOKENS_MISSING/);
  });

  it('keeps the raw-splice path for the art-directed blueprints', async () => {
    const result = await sectionsInsertOperation.execute(
      snapshot(':root { --color-bg: #fff; }'),
      { targetFile: 'app/page.tsx', blueprintId: 'header-editorial', parentId: 'root' },
      context,
    );
    const code = result.changes.find((c) => c.path === 'app/page.tsx')!.content!;
    expect(code).toContain(result.sectionRootId);
    expect(code).not.toContain('data-id="header-editorial"');
    expect(styleBlockOf(code)).toBe('');
  });
});

describe('sections.list / sections.get: layouts, patterns, guide', () => {
  it('lists layouts with axes and slots, the pattern catalogue and the guide', async () => {
    const all = await sectionsListOperation.execute(snapshot(TOKEN_CSS), {}, context);
    expect(all.sections.length).toBe(SECTION_BLUEPRINTS.length);
    expect(all.sections.find((s) => s.id === 'layout-breakout')!.axes?.visualTreatment).toBe('full-bleed');

    const layouts = await sectionsListOperation.execute(snapshot(TOKEN_CSS), { kind: 'layouts' }, context);
    expect(layouts.sections.map((s) => s.id)).toEqual(LAYOUTS.map((l) => l.id));
    expect(layouts.sections.every((s) => s.category === 'layout' && s.baseLayout && s.slots?.length)).toBe(true);

    const patterns = await sectionsListOperation.execute(snapshot(TOKEN_CSS), { kind: 'patterns' }, context);
    expect(patterns.patterns.length).toBe(20);
    expect(patterns.sections).toEqual([]);

    const guide = await sectionsListOperation.execute(snapshot(TOKEN_CSS), { kind: 'guide' }, context);
    expect(guide.guide).toContain('never repeat a base layout in adjacent sections');
    expect(guide.axes?.map((a) => a.id)).toContain('surface');

    const byCategory = await sectionsListOperation.execute(snapshot(TOKEN_CSS), { category: 'layout' }, context);
    expect(byCategory.sections).toHaveLength(13);
  });

  it('returns a layout with its base layout, axes, slots and source', async () => {
    const result = await sectionsGetOperation.execute(snapshot(TOKEN_CSS), { id: 'layout-card' }, context);
    expect(result.section?.baseLayout).toBe('card');
    expect(result.section?.slots).toContain('visual');
    expect(result.section?.source).toContain('responsive={{');
    expect(result.section?.axes?.visualTreatment).toBe('overlay');
  });
});
