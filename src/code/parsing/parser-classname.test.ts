import { describe, it, expect } from 'vitest';
import { parseJSXToNodes } from './parser';

describe('parseJSXToNodes className support', () => {
  it('parses static string className into className and classList', () => {
    const code = `
      export default function Page() {
        return (
          <div data-id="root" style={{ width: '100%' }}>
            <article data-id="card-1" className="hero-card   glass-panel" style={{ padding: '24px' }}>
              <h2 data-id="title-1" className="editorial-heading">Hello</h2>
            </article>
          </div>
        );
      }
    `;
    const nodes = parseJSXToNodes(code);
    const card = nodes.get('card-1')!;
    expect(card.className).toBe('hero-card glass-panel');
    expect(card.classList).toEqual(['hero-card', 'glass-panel']);
    expect(card.classNameExpression).toBeUndefined();
    expect(card.attrs?.className).toBeUndefined();

    const title = nodes.get('title-1')!;
    expect(title.className).toBe('editorial-heading');
    expect(title.classList).toEqual(['editorial-heading']);
    expect(title.attrs?.className).toBeUndefined();
  });

  it('parses static expression/template className into className and classList', () => {
    const code = `
      export default function Page() {
        return (
          <div data-id="root" style={{ width: '100%' }}>
            <div data-id="expr-str" className={'alpha   beta'} />
            <div data-id="tpl-str" className={\`gamma delta\`} />
          </div>
        );
      }
    `;
    const nodes = parseJSXToNodes(code);
    expect(nodes.get('expr-str')!.className).toBe('alpha beta');
    expect(nodes.get('expr-str')!.classList).toEqual(['alpha', 'beta']);
    expect(nodes.get('tpl-str')!.className).toBe('gamma delta');
    expect(nodes.get('tpl-str')!.classList).toEqual(['gamma', 'delta']);
  });

  it('preserves dynamic className expressions as read-only classNameExpression', () => {
    const code = `
      export default function Page({ active }: { active?: boolean }) {
        return (
          <div data-id="root" style={{ width: '100%' }}>
            <div data-id="box-1" className={active ? 'card is-active' : 'card'} style={{ width: '200px' }} />
          </div>
        );
      }
    `;
    const nodes = parseJSXToNodes(code);
    const box = nodes.get('box-1')!;
    expect(box.className).toBeUndefined();
    expect(box.classList).toBeUndefined();
    expect(box.classNameExpression).toContain('is-active');
    expect(box.attrs?.className).toBeUndefined();
  });

  it('parses className on canvasNodes fragment elements', () => {
    const code = `
      const canvasNodes = (
        <>
          <div data-id="cn-1" className="floating-card  elevated" style={{ width: '240px' }} />
        </>
      );
      export default function Page() {
        return <div data-id="root" style={{ width: '100%' }} />;
      }
    `;
    const nodes = parseJSXToNodes(code);
    const cn = nodes.get('cn-1')!;
    expect(cn.className).toBe('floating-card elevated');
    expect(cn.classList).toEqual(['floating-card', 'elevated']);
    expect(cn.attrs?.className).toBeUndefined();
  });
});
