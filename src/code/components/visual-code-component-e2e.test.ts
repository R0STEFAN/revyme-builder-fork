import { describe, it, expect, afterEach } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { analyzeCodeComponentVisualMode } from './visual-editability';
import { parseJSXToNodes } from '@/code/parsing/parser';
import { compileCodeComponent, setCanvasRuntimeContext } from '@/canvas/code-component-runtime';
import { updateCodeComponentStyleSurgical } from '@/code/generation/code-component-surgical-gen';
import { updatePageStyleClassRuleInCode } from '@/code/generation/class-style-gen';
import { rebindCodeComponentCmsFieldSurgical } from '@/code/generation/code-component-cms-rebind';
import { reorderCodeComponentNodeSurgical } from '@/code/generation/code-component-reorder-surgical';

const GALLERY_SOURCE = `'use client';

/** @label "Interactive Works Gallery" */
/** @defaultWidth 1200 */
/** @controls {
  "heading": { "type": "text", "label": "Heading", "default": "Selected Works" }
} */

import React, { useState, useMemo } from 'react';
import clsx from 'clsx';
import works from '@/cms/works.json';

// Preserved custom helper comment — must stay byte-identical across visual edits
export default function InteractiveGallery({ heading = 'Selected Works' }: { heading?: string }) {
  const [activeCat, setActiveCat] = useState('all');

  const categories = useMemo(
    () => ['all', ...Array.from(new Set(works.map((w: any) => w.category)))],
    [],
  );

  const filteredWorks = useMemo(
    () => (activeCat === 'all' ? works : works.filter((w: any) => w.category === activeCat)),
    [activeCat],
  );

  return (
    <section
      style={{
        padding: '64px 24px',
        backgroundColor: activeCat === 'all' ? '#111111' : '#1e1e24',
      }}
    >
      <style>{\`
        .filter-btn { padding: 8px 16px; border-radius: 999px; }
        .filter-btn.is-active { background-color: #ffffff; color: #111111; }
      \`}</style>

      <header>
        <h2>{heading}</h2>
      </header>

      <div className="filters-bar" style={{ display: 'flex', gap: '8px' }}>
        {categories.map((cat: string) => (
          <button
            key={cat}
            className={clsx('filter-btn', activeCat === cat && 'is-active')}
            onClick={() => setActiveCat(cat)}
          >
            {cat}
          </button>
        ))}
      </div>

      <div className="works-grid" style={{ display: 'grid', gap: '24px' }}>
        {filteredWorks.map((item: any) => (
          <article key={item.id} style={{ borderRadius: '12px', padding: '16px' }}>
            <img src={item.image} alt={item.title} />
            <h3>{item.title}</h3>
          </article>
        ))}
      </div>
    </section>
  );
}
`;

const MOCK_WORKS = [
  { id: 'w1', category: 'web', title: 'Alpha Site', headline: 'Alpha Headline', image: '/alpha.jpg' },
  { id: 'w2', category: 'brand', title: 'Beta Identity', headline: 'Beta Headline', image: '/beta.jpg' },
];

describe('Visual Code Component Editor — full round-trip integration', () => {
  afterEach(() => {
    setCanvasRuntimeContext({ cmsCollections: {} });
  });

  it('analyzes, inspects, compiles, surgically edits styles/classes/CMS/order, and re-compiles cleanly', () => {
    setCanvasRuntimeContext({ cmsCollections: { works: MOCK_WORKS } });

    // 1. Editability classifier -> Level 2
    const report = analyzeCodeComponentVisualMode(GALLERY_SOURCE);
    expect(report.level).toBe(2);
    expect(report.hasCmsBindings).toBe(true);
    expect(report.hasCssClasses).toBe(true);
    expect(report.supportsStructuralReorder).toBe(true);

    // 2. Parser inspect mode -> static vs dynamic styles, clsx classes, derived CMS trace
    const nodes = parseJSXToNodes(GALLERY_SOURCE, undefined, { codeComponentInspect: true });
    const rootNode = nodes.get('__cc_0')!;
    expect(rootNode.styles.padding).toBe('64px 24px');
    expect(rootNode.styles.backgroundColor).toBeUndefined();
    expect(rootNode.dynamicStyleKeys?.backgroundColor).toContain("activeCat === 'all'");

    const filterBar = Array.from(nodes.values()).find((n) => n.className === 'filters-bar')!;
    expect(filterBar.collectionList).toBeUndefined(); // categories.map must NOT false-positive as CMS

    const filterBtn = Array.from(nodes.values()).find((n) => n.type === 'button')!;
    expect(filterBtn.detectedDynamicClasses).toEqual(['filter-btn', 'is-active']);

    const gridNode = Array.from(nodes.values()).find((n) => n.className === 'works-grid')!;
    expect(gridNode.collectionList?.source).toBe('works');

    const cardNode = Array.from(nodes.values()).find((n) => n.type === 'article')!;
    const cardTitle = Array.from(nodes.values()).find((n) => n.type === 'h3')!;
    expect(cardNode.isCollectionTemplate).toBe(true);
    expect(cardTitle.binding).toEqual({ field: 'title', property: 'text' });

    // 3. Compile with inspectMode: true -> 1:1 data-cc-id parity
    const InspectComp = compileCodeComponent(GALLERY_SOURCE, 'InteractiveGallery', {
      inspectMode: true,
      previewMode: true,
    });
    expect(InspectComp).toBeTruthy();
    const inspectHtml = renderToStaticMarkup(React.createElement(InspectComp!));
    expect(inspectHtml).toContain(`data-cc-id="${rootNode.id}"`);
    expect(inspectHtml).toContain(`data-cc-id="${cardNode.id}"`);
    expect(inspectHtml).toContain(`data-cc-id="${cardTitle.id}"`);
    expect(inspectHtml).toContain('Alpha Site');

    // 4. Surgical style edits: skip dynamic backgroundColor on root, lazily mint data-id on card
    const rootStyleRes = updateCodeComponentStyleSurgical(GALLERY_SOURCE, rootNode.id, {
      padding: '80px 32px',
      backgroundColor: '#ff0000',
    });
    expect(rootStyleRes.skippedDynamicKeys).toEqual(['backgroundColor']);
    expect(rootStyleRes.code).toContain("padding: '80px 32px'");
    expect(rootStyleRes.code).toContain("activeCat === 'all' ? '#111111' : '#1e1e24'");

    const cardStyleRes = updateCodeComponentStyleSurgical(rootStyleRes.code, cardNode.id, {
      borderRadius: '20px',
    });
    expect(cardStyleRes.mintedDataId).toBe(true);
    expect(cardStyleRes.code).toContain(`data-id="${cardStyleRes.resolvedNodeId}"`);
    expect(cardStyleRes.code).toContain("borderRadius: '20px'");

    // 5. Update CSS class rule inside component <style>
    const classUpdatedCode = updatePageStyleClassRuleInCode(
      cardStyleRes.code,
      '.filter-btn.is-active',
      { backgroundColor: '#2563eb' },
    );
    expect(classUpdatedCode).toMatch(/\.filter-btn\.is-active\s*\{[\s\S]*background-color:\s*#2563eb;/);

    // 6. Surgical CMS field rebind on {item.title} -> {item.headline}
    const rebindRes = rebindCodeComponentCmsFieldSurgical(
      classUpdatedCode,
      cardTitle.id,
      'item',
      { kind: 'text' },
      'headline',
    );
    expect(rebindRes.changed).toBe(true);
    expect(rebindRes.code).toContain('{item.headline}');

    // 7. Structural reorder: allow moving h3 before img inside card; block moving h3 out into filters-bar
    const unsafeMove = reorderCodeComponentNodeSurgical(rebindRes.code, cardTitle.id, filterBar.id, 0);
    expect(unsafeMove.moved).toBe(false);
    expect(unsafeMove.code).toBe(rebindRes.code);

    const safeReorder = reorderCodeComponentNodeSurgical(
      rebindRes.code,
      cardTitle.id,
      cardStyleRes.resolvedNodeId,
      0,
    );
    expect(safeReorder.moved).toBe(true);
    expect(safeReorder.code.indexOf('{item.headline}')).toBeLessThan(safeReorder.code.indexOf('src={item.image}'));
    // Note: image alt attribute after img stays intact; check element tag order specifically
    expect(safeReorder.code.indexOf('<h3>{item.headline}</h3>')).toBeLessThan(
      safeReorder.code.indexOf('<img src={item.image}'),
    );

    // 0-Byte Logic Diff Invariant before `return (`
    const origHead = GALLERY_SOURCE.slice(0, GALLERY_SOURCE.indexOf('return ('));
    const finalHead = safeReorder.code.slice(0, safeReorder.code.indexOf('return ('));
    expect(finalHead).toBe(origHead);

    // 8. Final code compiles and renders cleanly without inspectMode
    const FinalComp = compileCodeComponent(safeReorder.code, 'InteractiveGallery', {
      previewMode: true,
    });
    expect(FinalComp).toBeTruthy();
    const finalHtml = renderToStaticMarkup(React.createElement(FinalComp!));
    expect(finalHtml).not.toContain('data-cc-id');
    expect(finalHtml).toContain('border-radius:20px');
    expect(finalHtml).toContain('Alpha Headline');
    expect(finalHtml).toContain('background-color: #2563eb');
  });
});
