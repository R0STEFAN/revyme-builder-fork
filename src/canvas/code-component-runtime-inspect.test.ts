import { describe, it, expect, beforeEach } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  compileCodeComponent,
  clearCodeComponentCache,
  instrumentCodeForVisualInspect,
} from './code-component-runtime';

describe('compileCodeComponent inspectMode', () => {
  beforeEach(() => {
    clearCodeComponentCache();
  });

  it('stamps deterministic data-cc-id attributes matching AST pre-order without touching source', () => {
    const code = `
      import React from 'react';
      export default function Gallery() {
        const items = ['A', 'B'];
        return (
          <section data-id="gal-root">
            <div className="bar">
              <button>All</button>
            </div>
            <div className="grid">
              {items.map((x) => <article key={x}><h3>{x}</h3></article>)}
            </div>
          </section>
        );
      }
    `;
    const Comp = compileCodeComponent(code, 'Gallery', { inspectMode: true });
    expect(Comp).toBeTruthy();
    const html = renderToStaticMarkup(React.createElement(Comp!));
    expect(html).toContain('data-cc-id="gal-root"');
    expect(html).toContain('data-cc-id="__cc_1"');
    expect(html).toContain('data-cc-id="__cc_2"');
    expect(html).toContain('data-cc-id="__cc_3"');
    expect(html).toContain('data-cc-id="__cc_4"');
    expect(html).toContain('data-cc-id="__cc_5"');
  });

  it('does NOT stamp data-cc-id when inspectMode is false/omitted', () => {
    const code = `import React from 'react'; export default function Box() { return <div>Hi</div>; }`;
    const Comp = compileCodeComponent(code, 'Box');
    expect(Comp).toBeTruthy();
    const html = renderToStaticMarkup(React.createElement(Comp!));
    expect(html).not.toContain('data-cc-id');
  });

  it('isolates compilation cache between normal, inspectMode, and previewMode+inspectMode', () => {
    const code = `import React from 'react'; export default function Card() { return <div><span>Hi</span></div>; }`;

    const normalComp = compileCodeComponent(code, 'Card');
    expect(renderToStaticMarkup(React.createElement(normalComp!))).not.toContain('data-cc-id');

    const inspectComp = compileCodeComponent(code, 'Card', { inspectMode: true });
    const inspectHtml = renderToStaticMarkup(React.createElement(inspectComp!));
    expect(inspectHtml).toContain('data-cc-id="__cc_0"');
    expect(inspectHtml).toContain('data-cc-id="__cc_1"');

    // Re-fetching normal must still NOT contain data-cc-id
    const normalAgain = compileCodeComponent(code, 'Card');
    expect(renderToStaticMarkup(React.createElement(normalAgain!))).not.toContain('data-cc-id');

    const previewOnly = compileCodeComponent(code, 'Card', { previewMode: true });
    expect(renderToStaticMarkup(React.createElement(previewOnly!))).not.toContain('data-cc-id');

    const previewInspect = compileCodeComponent(code, 'Card', { previewMode: true, inspectMode: true });
    const previewInspectHtml = renderToStaticMarkup(React.createElement(previewInspect!));
    expect(previewInspectHtml).toContain('data-cc-id="__cc_0"');
    expect(previewInspectHtml).toContain('data-cc-id="__cc_1"');
  });

  it('skips non-inspectable tags (<style>, Fragment, custom PascalCase) and supports self-closing tags', () => {
    const code = `
      import React, { Fragment } from 'react';
      function CustomBadge() { return <b>tag</b>; }
      export default function Panel() {
        return (
          <Fragment>
            <style>{\`.box { color: red; }\`}</style>
            <div className="box">
              <CustomBadge />
              <img src="/a.png" alt="a" />
            </div>
          </Fragment>
        );
      }
    `;
    const instrumented = instrumentCodeForVisualInspect(code);
    expect(instrumented).not.toContain('<Fragment data-cc-id');
    expect(instrumented).not.toContain('<style data-cc-id');
    expect(instrumented).not.toContain('<CustomBadge data-cc-id');

    const Comp = compileCodeComponent(code, 'Panel', { inspectMode: true });
    expect(Comp).toBeTruthy();
    const html = renderToStaticMarkup(React.createElement(Comp!));
    // CustomBadge's internal <b> is index 0 in AST pre-order, div is index 1, img is index 2
    expect(html).toContain('<b data-cc-id="__cc_0"');
    expect(html).toContain('<div data-cc-id="__cc_1" class="box"');
    expect(html).toContain('<img data-cc-id="__cc_2" src="/a.png" alt="a"');
  });

  it('returns original code unchanged if parseJSX fails', () => {
    const broken = 'export default function Broken( { return <div }';
    expect(instrumentCodeForVisualInspect(broken)).toBe(broken);
  });
});
