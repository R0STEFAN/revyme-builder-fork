import { describe, it, expect } from 'vitest';
import { rebindCodeComponentCmsFieldSurgical } from './code-component-cms-rebind';

const CODE = `
import works from '@/cms/works.json';
export default function Gallery() {
  return (
    <div data-id="grid">
      {works.map((item: any) => (
        <article key={item.id} data-id="card" style={{ backgroundColor: item.bgColor, padding: '16px' }}>
          <img data-id="img" src={item.cover} alt={item.title} />
          <h3 data-id="title">{item.title}</h3>
        </article>
      ))}
    </div>
  );
}
`;

describe('rebindCodeComponentCmsFieldSurgical', () => {
  it('rebinds text {item.title} -> {item.subtitle} via byte splice', () => {
    const res = rebindCodeComponentCmsFieldSurgical(CODE, 'title', 'item', { kind: 'text' }, 'subtitle');
    expect(res.changed).toBe(true);
    expect(res.code).toContain('<h3 data-id="title">{item.subtitle}</h3>');
    expect(res.code).toContain('src={item.cover}');
  });

  it('rebinds attr src={item.cover} -> src={item.thumbnail}', () => {
    const res = rebindCodeComponentCmsFieldSurgical(CODE, 'img', 'item', { kind: 'attr', attrName: 'src' }, 'thumbnail');
    expect(res.changed).toBe(true);
    expect(res.code).toContain('src={item.thumbnail}');
    expect(res.code).toContain('alt={item.title}');
  });

  it('rebinds style backgroundColor: item.bgColor -> item.accentColor', () => {
    const res = rebindCodeComponentCmsFieldSurgical(CODE, 'card', 'item', { kind: 'style', styleProp: 'backgroundColor' }, 'accentColor');
    expect(res.changed).toBe(true);
    expect(res.code).toContain("backgroundColor: item.accentColor, padding: '16px'");
  });

  it('returns changed: false if field is not a clean itemVar.field MemberExpression', () => {
    const complex = `export default function G({ items }: any) { return <div>{items.map((item: any) => <h3 data-id="t">{item.title.toUpperCase()}</h3>)}</div>; }`;
    const res = rebindCodeComponentCmsFieldSurgical(complex, 't', 'item', { kind: 'text' }, 'subtitle');
    expect(res.changed).toBe(false);
    expect(res.code).toBe(complex);
  });

  it('supports ephemeral __cc_ IDs without mutating other bytes', () => {
    const noIds = `export default function G({ works }: any) { return <div>{works.map((w: any) => <h3>{w.title}</h3>)}</div>; }`;
    // __cc_0 is <div>, __cc_1 is <h3>
    const res = rebindCodeComponentCmsFieldSurgical(noIds, '__cc_1', 'w', { kind: 'text' }, 'headline');
    expect(res.changed).toBe(true);
    expect(res.code).toBe(`export default function G({ works }: any) { return <div>{works.map((w: any) => <h3>{w.headline}</h3>)}</div>; }`);
  });

  it('uses bracket notation when newFieldId is hyphenated and converts back when identifier', () => {
    const res1 = rebindCodeComponentCmsFieldSurgical(CODE, 'title', 'item', { kind: 'text' }, 'hero-title');
    expect(res1.changed).toBe(true);
    expect(res1.code).toContain("<h3 data-id=\"title\">{item['hero-title']}</h3>");

    const res2 = rebindCodeComponentCmsFieldSurgical(res1.code, 'title', 'item', { kind: 'text' }, 'subtitle');
    expect(res2.changed).toBe(true);
    expect(res2.code).toContain('<h3 data-id="title">{item.subtitle}</h3>');
  });

  it('returns changed: false for invalid newFieldId, wrong itemVar, or already bound field', () => {
    const invalid = rebindCodeComponentCmsFieldSurgical(CODE, 'title', 'item', { kind: 'text' }, 'bad field!');
    expect(invalid.changed).toBe(false);
    expect(invalid.code).toBe(CODE);

    const wrongVar = rebindCodeComponentCmsFieldSurgical(CODE, 'title', 'other', { kind: 'text' }, 'subtitle');
    expect(wrongVar.changed).toBe(false);
    expect(wrongVar.code).toBe(CODE);

    const sameField = rebindCodeComponentCmsFieldSurgical(CODE, 'title', 'item', { kind: 'text' }, 'title');
    expect(sameField.changed).toBe(false);
    expect(sameField.code).toBe(CODE);
  });
});
