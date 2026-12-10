import { describe, it, expect } from 'vitest';
import { checkStructuralMoveSafety } from './code-component-structural-safety';

const CODE = `
export default function Gallery({ items }: { items: any[] }) {
  return (
    <section data-id="root">
      <div data-id="header">
        <h2 data-id="heading">Portfolio</h2>
        <p data-id="sub">Selected works</p>
      </div>
      <div data-id="grid">
        {items.map((item, idx) => (
          <article key={item.id} data-id="card">
            <img data-id="card-img" src={item.image} />
            <h3 data-id="card-title">{item.title}</h3>
            <span data-id="static-badge">NEW</span>
          </article>
        ))}
      </div>
    </section>
  );
}
`;

const DESTRUCTURED_AND_HELPER_CODE = `
function HelperBadge() {
  return <span data-id="helper-span">Helper</span>;
}

export default function Gallery({ items, showBadge }: { items: any[]; showBadge: boolean }) {
  return (
    <section data-id="root">
      <div data-id="header">
        <h2 data-id="heading">Portfolio</h2>
      </div>
      <div data-id="grid">
        {items.map(({ id, title: itemTitle }) => {
          const upperTitle = itemTitle.toUpperCase();
          return (
            <article key={id} data-id="card">
              <h3 data-id="destructured-title">{upperTitle}</h3>
              {showBadge && <span data-id="cond-static">Featured</span>}
            </article>
          );
        })}
      </div>
    </section>
  );
}
`;

const EPHEMERAL_CODE = `
export default function Card({ items }: { items: any[] }) {
  return (
    <div>
      <header>
        <h1>Title</h1>
      </header>
      <ul>
        {items.map((row) => (
          <li key={row.id}>
            <span>{row.label}</span>
            <em>Static</em>
          </li>
        ))}
      </ul>
    </div>
  );
}
`;

describe('checkStructuralMoveSafety', () => {
  it('allows reordering static siblings inside the same parent', () => {
    expect(checkStructuralMoveSafety(CODE, 'sub', 'header').allowed).toBe(true);
    expect(checkStructuralMoveSafety(CODE, 'card-title', 'card').allowed).toBe(true);
  });

  it('blocks moving a node that references loop variable item outside its .map() callback', () => {
    const res = checkStructuralMoveSafety(CODE, 'card-title', 'header');
    expect(res.allowed).toBe(false);
    expect(res.blockingVars).toContain('item');
  });

  it('allows moving a purely static child out of .map() if it references no loop vars', () => {
    const res = checkStructuralMoveSafety(CODE, 'static-badge', 'header');
    expect(res.allowed).toBe(true);
  });

  it('blocks moving the component root or moving a parent into its own descendant', () => {
    expect(checkStructuralMoveSafety(CODE, 'root', 'header').allowed).toBe(false);
    expect(checkStructuralMoveSafety(CODE, 'header', 'heading').allowed).toBe(false);
  });

  it('blocks moving a node into itself', () => {
    expect(checkStructuralMoveSafety(CODE, 'header', 'header').allowed).toBe(false);
  });

  it('detects destructured parameters and local block variables in intermediate scopes', () => {
    const res = checkStructuralMoveSafety(DESTRUCTURED_AND_HELPER_CODE, 'destructured-title', 'header');
    expect(res.allowed).toBe(false);
    expect(res.blockingVars).toContain('upperTitle');
  });

  it('allows moving a node that only references outer component props out of .map()', () => {
    const res = checkStructuralMoveSafety(DESTRUCTURED_AND_HELPER_CODE, 'cond-static', 'header');
    expect(res.allowed).toBe(true);
  });

  it('blocks moving across separate top-level component functions', () => {
    const res = checkStructuralMoveSafety(DESTRUCTURED_AND_HELPER_CODE, 'helper-span', 'header');
    expect(res.allowed).toBe(false);
  });

  it('supports ephemeral __cc_<index> IDs', () => {
    // __cc_0: div, __cc_1: header, __cc_2: h1, __cc_3: ul, __cc_4: li, __cc_5: span({row.label}), __cc_6: em(Static)
    expect(checkStructuralMoveSafety(EPHEMERAL_CODE, '__cc_5', '__cc_1').allowed).toBe(false);
    expect(checkStructuralMoveSafety(EPHEMERAL_CODE, '__cc_5', '__cc_1').blockingVars).toContain('row');
    expect(checkStructuralMoveSafety(EPHEMERAL_CODE, '__cc_6', '__cc_1').allowed).toBe(true);
  });

  it('blocks moving a .map() root element directly (not a direct movable JSX slot)', () => {
    const staticMapRoot = `
      export default function List({ items }: { items: string[] }) {
        return (
          <section data-id="root">
            <div data-id="header" />
            <div data-id="grid">
              {items.map(() => (
                <article data-id="static-map-card">Static</article>
              ))}
            </div>
          </section>
        );
      }
    `;
    expect(checkStructuralMoveSafety(staticMapRoot, 'static-map-card', 'header').allowed).toBe(false);
  });

  it('rejects missing source/target or invalid syntax gracefully', () => {
    expect(checkStructuralMoveSafety(CODE, 'nonexistent', 'header').allowed).toBe(false);
    expect(checkStructuralMoveSafety(CODE, 'sub', 'nonexistent').allowed).toBe(false);
    expect(checkStructuralMoveSafety('const broken = <div;', 'a', 'b').allowed).toBe(false);
  });
});
