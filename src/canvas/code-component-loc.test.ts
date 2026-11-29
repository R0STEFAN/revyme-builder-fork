import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { transform } from '@babel/standalone';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearCodeComponentCache,
  compileCodeComponent,
  createStampSourceLocPlugin,
} from './code-component-runtime';
import { getCanvasBridge, resetActiveBridge } from './canvas-bridge';
import { PostMessageBridge } from '@/canvas-sandbox/bridge-host';

describe('compileCodeComponent source-location stamping', () => {
  beforeEach(() => {
    clearCodeComponentCache();
  });

  afterEach(() => {
    resetActiveBridge();
    vi.restoreAllMocks();
  });

  it('stamps accurate data-revyme-loc accounting for stripped header lines', () => {
    const src = `/** @controls {} */\n'use client';\nexport default function Card() {\n  return <div><span>Hi</span></div>;\n}`;
    const Comp = compileCodeComponent(src, 'Card', { skipCache: true });
    expect(Comp).not.toBeNull();
    const html = renderToStaticMarkup(React.createElement(Comp!));
    expect(html).toContain('data-revyme-loc="Card.tsx:4:9"');
    expect(html).toContain('data-revyme-loc="Card.tsx:4:14"');
  });

  it('preserves exact line numbers across multiline @controls, @canvas, @label, and @comment blocks', () => {
    const src = [
      "'use client';",                                              // line 1
      '/** @label "Feature Card" */',                               // line 2
      '/** @comment "Multi-line metadata test" */',                 // line 3
      '/** @canvas { "width": 320, "height": 200 } */',             // line 4
      '/** @controls {',                                            // line 5
      '  "title": {',                                               // line 6
      '    "type": "text",',                                        // line 7
      '    "default": "Hello"',                                     // line 8
      '  }',                                                        // line 9
      '} */',                                                       // line 10
      "import React from 'react';",                                 // line 11
      '',                                                           // line 12
      'export default function FeatureCard({ title = "Hello" }) {', // line 13
      '  return (',                                                 // line 14
      '    <section>',                                              // line 15
      '      <h2>{title}</h2>',                                     // line 16
      '    </section>',                                             // line 17
      '  );',                                                       // line 18
      '}',                                                          // line 19
    ].join('\n');

    const Comp = compileCodeComponent(src, 'FeatureCard', { skipCache: true });
    expect(Comp).not.toBeNull();
    const html = renderToStaticMarkup(React.createElement(Comp!));
    expect(html).toContain('data-revyme-loc="FeatureCard.tsx:15:4"');
    expect(html).toContain('data-revyme-loc="FeatureCard.tsx:16:6"');
  });

  it('accounts for auto-injected motion and Children imports in lineOffset', () => {
    const src = [
      "'use client';",                                              // line 1
      '/** @controls {} */',                                        // line 2
      'export default function MotionCard({ children }) {',          // line 3
      '  const count = Children.count(children);',                  // line 4
      '  return <motion.div data-count={count}>Hi</motion.div>;',   // line 5
      '}',                                                          // line 6
    ].join('\n');

    const Comp = compileCodeComponent(src, 'MotionCard', { skipCache: true });
    expect(Comp).not.toBeNull();
    const html = renderToStaticMarkup(
      React.createElement(Comp!, null, React.createElement('span', null, 'child')),
    );
    expect(html).toContain('data-revyme-loc="MotionCard.tsx:5:9"');
  });

  it('preserves line numbers across stripped side-effect imports and multiline named export lists', () => {
    const src = [
      "import './styles.css';",                                     // line 1
      'const HELPER = 1;',                                          // line 2
      'export {',                                                   // line 3
      '  HELPER,',                                                  // line 4
      '};',                                                         // line 5
      'export default function Box() {',                            // line 6
      '  return <article>Box</article>;',                           // line 7
      '}',                                                          // line 8
    ].join('\n');

    const Comp = compileCodeComponent(src, 'Box', { skipCache: true });
    expect(Comp).not.toBeNull();
    const html = renderToStaticMarkup(React.createElement(Comp!));
    expect(html).toContain('data-revyme-loc="Box.tsx:7:9"');
  });

  it('skips Fragment and React.Fragment without warnings while stamping inner DOM nodes', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const src = [
      "import React, { Fragment } from 'react';",                   // line 1
      'export default function FragCard() {',                       // line 2
      '  return (',                                                 // line 3
      '    <React.Fragment>',                                       // line 4
      '      <Fragment>',                                           // line 5
      '        <p>First</p>',                                       // line 6
      '        <span>Second</span>',                                // line 7
      '      </Fragment>',                                          // line 8
      '    </React.Fragment>',                                      // line 9
      '  );',                                                       // line 10
      '}',                                                          // line 11
    ].join('\n');

    const Comp = compileCodeComponent(src, 'FragCard', { skipCache: true });
    expect(Comp).not.toBeNull();
    const html = renderToStaticMarkup(React.createElement(Comp!));
    expect(html).toContain('<p data-revyme-loc="FragCard.tsx:6:8">First</p>');
    expect(html).toContain('<span data-revyme-loc="FragCard.tsx:7:8">Second</span>');
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('preserves existing data-revyme-loc attributes without overwriting them', () => {
    const src = [
      'export default function Preserved() {',
      '  return <div data-revyme-loc="custom/Origin.tsx:99:2"><span>Child</span></div>;',
      '}',
    ].join('\n');

    const Comp = compileCodeComponent(src, 'Preserved', { skipCache: true });
    expect(Comp).not.toBeNull();
    const html = renderToStaticMarkup(React.createElement(Comp!));
    expect(html).toContain('data-revyme-loc="custom/Origin.tsx:99:2"');
    expect(html).not.toContain('data-revyme-loc="Preserved.tsx:2:9"');
    expect(html).toContain('data-revyme-loc="Preserved.tsx:2:55"');
  });

  it('does not stamp data-revyme-loc when previewMode is true', () => {
    const src = `export default function PreviewOnly() {\n  return <div>Live</div>;\n}`;
    const Comp = compileCodeComponent(src, 'PreviewOnly', { previewMode: true, skipCache: true });
    expect(Comp).not.toBeNull();
    const html = renderToStaticMarkup(React.createElement(Comp!));
    expect(html).not.toContain('data-revyme-loc');
  });

  it('isolates compiled cache entries by componentName so identical source keeps distinct filenames', () => {
    const sharedSrc = `export default function Shared() {\n  return <div>Same</div>;\n}`;
    const Alpha = compileCodeComponent(sharedSrc, 'Alpha');
    const Beta = compileCodeComponent(sharedSrc, 'Beta');
    expect(Alpha).not.toBeNull();
    expect(Beta).not.toBeNull();
    expect(Alpha).not.toBe(Beta);

    const alphaHtml = renderToStaticMarkup(React.createElement(Alpha!));
    const betaHtml = renderToStaticMarkup(React.createElement(Beta!));
    expect(alphaHtml).toContain('data-revyme-loc="Alpha.tsx:2:9"');
    expect(betaHtml).toContain('data-revyme-loc="Beta.tsx:2:9"');
  });

  it('skips stamping elements whose adjusted line is below 1 in createStampSourceLocPlugin', () => {
    const snippet = `<div>\n<span />\n</div>`;
    const out = transform(snippet, {
      presets: ['react'],
      plugins: [createStampSourceLocPlugin('ns:Card.tsx', -1)],
    });
    expect(out.code).toContain('React.createElement("div", null');
    expect(out.code).not.toContain('ns:Card.tsx:0:');
    expect(out.code).toContain('"data-revyme-loc": "ns:Card.tsx:1:0"');
  });
});

describe('CanvasBridge & PostMessageBridge resolveCodeComponentLocAtPointAsync', () => {
  it('NullBridge returns null for resolveCodeComponentLocAtPointAsync', async () => {
    resetActiveBridge();
    const res = await getCanvasBridge().resolveCodeComponentLocAtPointAsync?.(10, 20);
    expect(res).toBeNull();
  });

  it('PostMessageBridge delegates to remote.resolveCodeComponentLocAtPoint without truthiness-probing the property', async () => {
    const bridge = new PostMessageBridge();
    try {
      const expected = { file: 'Card.tsx', line: 4, column: 9 };
      const calls: Array<[number, number]> = [];
      const remoteProxy = new Proxy(
        {},
        {
          get(_target, prop) {
            if (prop === 'resolveCodeComponentLocAtPoint') {
              return async (x: number, y: number) => {
                calls.push([x, y]);
                return expected;
              };
            }
            return undefined;
          },
        },
      );
      (bridge as any).remote = remoteProxy;
      const result = await bridge.resolveCodeComponentLocAtPointAsync(120, 240);
      expect(calls).toEqual([[120, 240]]);
      expect(result).toEqual(expected);
    } finally {
      bridge.destroy();
    }
  });
});
