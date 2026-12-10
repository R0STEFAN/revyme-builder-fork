import { describe, it, expect } from 'vitest';
import { parseJSX } from '@/code/parsing/ast-utils';
import {
  CC_EPHEMERAL_PREFIX,
  assignCodeComponentElementIds,
  findIndexedCodeElement,
  isEphemeralCodeComponentId,
  isInspectableCodeJsxTag,
} from './code-component-element-ids';

describe('code-component-element-ids', () => {
  it('assigns deterministic pre-order IDs while skipping style/Fragment/AnimatePresence', () => {
    const code = `
      export default function Gallery({ items }: any) {
        return (
          <section data-id="gal-root">
            <style>{\`.card { padding: 12px; }\`}</style>
            <AnimatePresence>
              <div className="filters">
                <button>All</button>
              </div>
              {items.map((item: any) => (
                <motion.article key={item.id} className="card">
                  <h3>{item.title}</h3>
                </motion.article>
              ))}
            </AnimatePresence>
          </section>
        );
      }
    `;
    const ast = parseJSX(code)!;
    const list = assignCodeComponentElementIds(ast);

    expect(list.map((e) => [e.index, e.tagName, e.id, e.hasExplicitDataId])).toEqual([
      [0, 'section', 'gal-root', true],
      [1, 'div', '__cc_1', false],
      [2, 'button', '__cc_2', false],
      [3, 'motion.article', '__cc_3', false],
      [4, 'h3', '__cc_4', false],
    ]);

    expect(CC_EPHEMERAL_PREFIX).toBe('__cc_');
    expect(isEphemeralCodeComponentId('__cc_1')).toBe(true);
    expect(isEphemeralCodeComponentId('gal-root')).toBe(false);
    expect(isInspectableCodeJsxTag('style')).toBe(false);
    expect(isInspectableCodeJsxTag('AnimatePresence')).toBe(false);
    expect(isInspectableCodeJsxTag('motion.div')).toBe(true);
    expect(isInspectableCodeJsxTag('div')).toBe(true);
  });

  it('finds elements by either explicit data-id or ephemeral __cc_N and captures byte offsets', () => {
    const code = `export default function A(){ return <div data-id="box"><span>Hi</span></div>; }`;
    const ast = parseJSX(code)!;
    const box = findIndexedCodeElement(ast, 'box')!;
    const span = findIndexedCodeElement(ast, '__cc_1')!;
    expect(box.tagName).toBe('div');
    expect(box.ephemeralId).toBe('__cc_0');
    expect(findIndexedCodeElement(ast, '__cc_0')?.tagName).toBe('div');
    expect(span.tagName).toBe('span');
    expect(code.slice(span.sourceRange.openStart, span.sourceRange.openEnd)).toBe('<span>');
    expect(code.slice(span.sourceRange.elStart, span.sourceRange.elEnd)).toBe('<span>Hi</span>');
    expect(code.slice(span.sourceRange.openStart, span.sourceRange.tagNameEnd)).toBe('<span');
    expect(findIndexedCodeElement(ast, 'non-existent')).toBeNull();
  });

  it('skips arbitrary PascalCase components and SVG helper tags while allowing DOM-forwarding tags', () => {
    expect(isInspectableCodeJsxTag('Fragment')).toBe(false);
    expect(isInspectableCodeJsxTag('React.Fragment')).toBe(false);
    expect(isInspectableCodeJsxTag('Suspense')).toBe(false);
    expect(isInspectableCodeJsxTag('StrictMode')).toBe(false);
    expect(isInspectableCodeJsxTag('LayoutGroup')).toBe(false);
    expect(isInspectableCodeJsxTag('MotionConfig')).toBe(false);
    expect(isInspectableCodeJsxTag('script')).toBe(false);
    expect(isInspectableCodeJsxTag('defs')).toBe(false);
    expect(isInspectableCodeJsxTag('linearGradient')).toBe(false);
    expect(isInspectableCodeJsxTag('radialGradient')).toBe(false);
    expect(isInspectableCodeJsxTag('stop')).toBe(false);
    expect(isInspectableCodeJsxTag('clipPath')).toBe(false);
    expect(isInspectableCodeJsxTag('mask')).toBe(false);
    expect(isInspectableCodeJsxTag('filter')).toBe(false);
    expect(isInspectableCodeJsxTag('feGaussianBlur')).toBe(false);

    expect(isInspectableCodeJsxTag('CustomIcon')).toBe(false);
    expect(isInspectableCodeJsxTag('Lucide.Star')).toBe(false);
    expect(isInspectableCodeJsxTag('Link')).toBe(true);
    expect(isInspectableCodeJsxTag('Image')).toBe(true);
    expect(isInspectableCodeJsxTag('MotionLink')).toBe(true);
    expect(isInspectableCodeJsxTag('svg')).toBe(true);
    expect(isInspectableCodeJsxTag('path')).toBe(true);
  });
});
