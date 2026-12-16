import { describe, it, expect } from 'vitest';
import { parseJSXToNodes } from './parser';
import { parseProjectFile } from './project-parser';

describe('parseJSXToNodes codeComponentInspect mode', () => {
  it('separates static styles from dynamicStyleKeys and detects style={varRef}', () => {
    const code = `
      export default function Hero({ active }: { active?: boolean }) {
        const btnStyle = { opacity: 0.9 };
        return (
          <section
            data-id="hero"
            style={{
              padding: '40px',
              backgroundColor: active ? '#111' : '#fff',
              background: \`linear-gradient(\${active ? '#000' : '#222'}, #333)\`,
            }}
          >
            <button style={btnStyle}>Go</button>
          </section>
        );
      }
    `;
    const nodes = parseJSXToNodes(code, undefined, { codeComponentInspect: true });
    const hero = nodes.get('hero')!;
    expect(hero.styles.padding).toBe('40px');
    expect(hero.styles.backgroundColor).toBeUndefined();
    expect(hero.dynamicStyleKeys).toEqual({
      backgroundColor: "active ? '#111' : '#fff'",
      background: "`linear-gradient(${active ? '#000' : '#222'}, #333)`",
    });

    const btn = nodes.get('__cc_1')!;
    expect(btn).toBeDefined();
    expect(btn.ephemeralAstId).toBe('__cc_1');
    expect(btn.hasDynamicStyleObject).toBe(true);
    expect(btn.dynamicStyleObjectExpr).toBe('btnStyle');
  });

  it('extracts static class names from clsx(...) and ternaries into detectedDynamicClasses', () => {
    const code = `
      import clsx from 'clsx';
      export default function Tabs({ active }: { active: string }) {
        return (
          <div data-id="tabs">
            <button className={clsx('tab-btn', active === 'web' && 'is-active', \`tab-\${active}\`)}>Web</button>
          </div>
        );
      }
    `;
    const nodes = parseJSXToNodes(code, undefined, { codeComponentInspect: true });
    const btn = nodes.get('__cc_1')!;
    expect(btn.classNameExpression).toContain('clsx');
    expect(btn.detectedDynamicClasses).toEqual(['tab-btn', 'is-active']);
    expect(btn.codeEditCaps?.canEditClasses).toBe('rules-only');
  });

  it('traces derived CMS variables through useMemo/filter without false-positiving category arrays', () => {
    const code = `
      import React, { useState, useMemo } from 'react';
      import works from '@/cms/works.json';
      export default function Gallery() {
        const [cat, setCat] = useState('all');
        const categories = Array.from(new Set(works.map((w: any) => w.category)));
        const filteredWorks = useMemo(
          () => (cat === 'all' ? works : works.filter((w: any) => w.category === cat)),
          [cat]
        );
        return (
          <section data-id="gal">
            <div data-id="filters">
              {categories.map((c: string) => <button key={c}>{c}</button>)}
            </div>
            <div data-id="grid">
              {filteredWorks.map((item: any) => (
                <article key={item.id} data-id="card">
                  <h3 data-id="card-title">{item.title}</h3>
                </article>
              ))}
            </div>
          </section>
        );
      }
    `;
    const nodes = parseJSXToNodes(code, undefined, { codeComponentInspect: true });
    expect(nodes.get('filters')?.collectionList).toBeUndefined();
    expect(nodes.get('grid')?.collectionList?.source).toBe('works');
    expect(nodes.get('grid')?.collectionList?.itemVar).toBe('item');
    expect(nodes.get('card')?.isCollectionTemplate).toBe(true);
    expect(nodes.get('card-title')?.binding).toEqual({ field: 'title', property: 'text' });
  });

  it('supports propCmsMap for prop-driven CMS components', () => {
    const code = `
      export default function List({ items }: { items: any[] }) {
        return (
          <div data-id="list">
            {items.map((row: any) => <p key={row.id} data-id="row-title">{row.title}</p>)}
          </div>
        );
      }
    `;
    const nodes = parseJSXToNodes(code, undefined, {
      codeComponentInspect: true,
      propCmsMap: { items: 'posts' },
    });
    expect(nodes.get('list')?.collectionList?.source).toBe('posts');
    expect(nodes.get('row-title')?.binding).toEqual({ field: 'title', property: 'text' });
  });

  it('attaches structuralContext, sourceRange, and codeEditCaps, and resolves CMS lists without explicit data-id', () => {
    const code = `
      import works from '@/cms/works.json';
      function Badge() {
        return <span>New</span>;
      }
      export default function Showcase({ open }: { open: boolean }) {
        const sorted = [...works].sort((a, b) => a.order - b.order);
        return (
          <section>
            {open && <div className="banner">Open</div>}
            <div className="grid">
              {sorted.map((item: any) => (
                <article key={item.id}>
                  <h3>{item.title}</h3>
                </article>
              ))}
            </div>
          </section>
        );
      }
    `;
    const nodes = parseJSXToNodes(code, undefined, { codeComponentInspect: true });
    const badgeSpan = nodes.get('__cc_0')!;
    expect(badgeSpan.codeEditCaps?.structuralContext).toBe('helper-component');

    const root = nodes.get('__cc_1')!;
    expect(root.codeEditCaps?.structuralContext).toBe('static');
    expect(root.codeEditCaps?.canReorderInParent).toBe(false);
    expect(root.sourceRange).toBeDefined();

    const banner = nodes.get('__cc_2')!;
    expect(banner.codeEditCaps?.structuralContext).toBe('conditional');
    expect(banner.codeEditCaps?.canEditClasses).toBe('full');
    expect(banner.codeEditCaps?.canReorderInParent).toBe(true);

    const grid = nodes.get('__cc_3')!;
    expect(grid.collectionList?.source).toBe('works');
    expect(grid.collectionList?.templateIds).toEqual({ default: '__cc_4' });

    const card = nodes.get('__cc_4')!;
    expect(card.codeEditCaps?.structuralContext).toBe('map-root');
    expect(card.codeEditCaps?.canReorderInParent).toBe(false);

    const title = nodes.get('__cc_5')!;
    expect(title.codeEditCaps?.structuralContext).toBe('map-descendant');
    expect(title.codeEditCaps?.canReorderInParent).toBe(true);
    expect(title.binding).toEqual({ field: 'title', property: 'text' });
  });

  it('forwards ParseJSXOptions through parseProjectFile', () => {
    const code = `
      export default function Card({ active }: { active?: boolean }) {
        return (
          <div style={{ padding: '12px', color: active ? 'red' : 'blue' }}>
            <span>Hi</span>
          </div>
        );
      }
    `;
    const mockFs = {
      readFile: (p: string) => (p === 'components/Card.tsx' ? code : null),
      listFiles: () => ['components/Card.tsx'],
    } as any;
    const nodes = parseProjectFile('components/Card.tsx', mockFs, undefined, undefined, {
      codeComponentInspect: true,
    });
    const root = nodes.get('__cc_0')!;
    expect(root).toBeDefined();
    expect(root.styles.padding).toBe('12px');
    expect(root.dynamicStyleKeys).toEqual({ color: "active ? 'red' : 'blue'" });
  });

  it('keeps <a> link buttons selectable children instead of collapsing parent into hasMixedContent', () => {
    const code = `
      export default function HeroActions({ ctaLabel }: { ctaLabel: string }) {
        return (
          <div className="tz-hero-actions">
            <a href="#consult-popup" className="tz-btn-primary">
              <span data-prop="ctaLabel">{ctaLabel}</span>
            </a>
            <a href="#price" className="tz-btn-ghost">
              <span>Price</span>
            </a>
          </div>
        );
      }
    `;
    const inspectNodes = parseJSXToNodes(code, undefined, { codeComponentInspect: true });
    const actions = inspectNodes.get('__cc_0')!;
    expect(actions.hasMixedContent).toBe(false);
    expect(actions.children).toEqual(['__cc_1', '__cc_3']);
    expect(inspectNodes.get('__cc_1')?.type).toBe('a');
    expect(inspectNodes.get('__cc_3')?.type).toBe('a');

    const pageNodes = parseJSXToNodes(`<div data-id="actions"><a href="#a">A</a><a href="#b">B</a></div>`);
    expect(pageNodes.get('actions')?.hasMixedContent).toBe(false);
    expect(pageNodes.get('actions')?.children.length).toBe(2);
  });
});
