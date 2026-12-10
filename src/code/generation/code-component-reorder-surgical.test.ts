import { describe, it, expect } from 'vitest';
import { parseJSX } from '@/code/parsing/ast-utils';
import { reorderCodeComponentNodeSurgical } from './code-component-reorder-surgical';

const CODE = `'use client';
// Keep me byte-for-byte
export default function Gallery({ items }: { items: any[] }) {
  const count = items.length;
  return (
    <section data-id="root">
      <div data-id="header">
        <h2 data-id="heading">Portfolio</h2>
        <p data-id="sub">Selected works</p>
      </div>
      <div data-id="grid">
        {items.map((item) => (
          <article key={item.id} data-id="card">
            <img data-id="card-img" src={item.image} />
            <h3 data-id="card-title">{item.title}</h3>
          </article>
        ))}
      </div>
    </section>
  );
}
`;

const CONDITIONAL_AND_CROSS_PARENT_CODE = `'use client';
export default function Panel({ items, showExtra }: { items: any[]; showExtra: boolean }) {
  return (
    <section data-id="root">
      <div data-id="header">
        <h2 data-id="heading">Title</h2>
        <p data-id="sub">Subtitle</p>
      </div>
      <div data-id="body">
        {showExtra && (
          <span data-id="extra">Extra</span>
        )}
        <div data-id="inner">
          <em data-id="static-em">Note</em>
        </div>
      </div>
    </section>
  );
}
`;

describe('reorderCodeComponentNodeSurgical', () => {
  it('reorders siblings via byte-range splice without altering JS logic above return', () => {
    const res = reorderCodeComponentNodeSurgical(CODE, 'card-title', 'card', 0);
    expect(res.moved).toBe(true);
    expect(res.code.indexOf('data-id="card-title"')).toBeLessThan(res.code.indexOf('data-id="card-img"'));
    // Everything before `return (` untouched byte-for-byte
    expect(res.code.slice(0, res.code.indexOf('return (')))
      .toBe(CODE.slice(0, CODE.indexOf('return (')));
    expect(parseJSX(res.code)).not.toBeNull();
  });

  it('reorders first sibling down to later index', () => {
    const res = reorderCodeComponentNodeSurgical(CODE, 'heading', 'header', 1);
    expect(res.moved).toBe(true);
    expect(res.code.indexOf('data-id="sub"')).toBeLessThan(res.code.indexOf('data-id="heading"'));
    expect(parseJSX(res.code)).not.toBeNull();
  });

  it('refuses unsafe cross-scope move and returns original code untouched', () => {
    const res = reorderCodeComponentNodeSurgical(CODE, 'card-title', 'header', 0);
    expect(res.moved).toBe(false);
    expect(res.code).toBe(CODE);
  });

  it('moves a conditional JSXExpressionContainer slot and re-indents across depths', () => {
    const res = reorderCodeComponentNodeSurgical(CONDITIONAL_AND_CROSS_PARENT_CODE, 'extra', 'header', 1);
    expect(res.moved).toBe(true);
    expect(res.code).toContain('{showExtra && (');
    expect(res.code.indexOf('data-id="heading"')).toBeLessThan(res.code.indexOf('data-id="extra"'));
    expect(res.code.indexOf('data-id="extra"')).toBeLessThan(res.code.indexOf('data-id="sub"'));
    expect(parseJSX(res.code)).not.toBeNull();
  });

  it('moves a static element across parents cleanly', () => {
    const res = reorderCodeComponentNodeSurgical(CONDITIONAL_AND_CROSS_PARENT_CODE, 'static-em', 'header', 0);
    expect(res.moved).toBe(true);
    expect(res.code.indexOf('data-id="static-em"')).toBeLessThan(res.code.indexOf('data-id="heading"'));
    expect(parseJSX(res.code)).not.toBeNull();
  });

  it('works with ephemeral __cc_<index> IDs', () => {
    const noIdCode = `export default function Box() {
  return (
    <div>
      <span>First</span>
      <p>Second</p>
    </div>
  );
}
`;
    // __cc_0: div, __cc_1: span, __cc_2: p
    const res = reorderCodeComponentNodeSurgical(noIdCode, '__cc_2', '__cc_0', 0);
    expect(res.moved).toBe(true);
    expect(res.code.indexOf('<p>Second</p>')).toBeLessThan(res.code.indexOf('<span>First</span>'));
    expect(parseJSX(res.code)).not.toBeNull();
  });

  it('moves a static element into an empty container cleanly', () => {
    const emptyTargetCode = `export default function Layout() {
  return (
    <section data-id="root">
      <div data-id="left">
        <span data-id="chip">Tag</span>
      </div>
      <div data-id="empty"></div>
    </section>
  );
}
`;
    const res = reorderCodeComponentNodeSurgical(emptyTargetCode, 'chip', 'empty', 0);
    expect(res.moved).toBe(true);
    expect(res.code).toContain('<div data-id="empty">\n        <span data-id="chip">Tag</span>\n      </div>');
    expect(parseJSX(res.code)).not.toBeNull();
  });

  it('returns moved: false and leaves code untouched when already at target index', () => {
    const res = reorderCodeComponentNodeSurgical(CODE, 'heading', 'header', 0);
    expect(res.moved).toBe(false);
    expect(res.code).toBe(CODE);
  });
});
