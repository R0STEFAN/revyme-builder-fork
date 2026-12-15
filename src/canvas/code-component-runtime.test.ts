import { describe, it, expect, beforeEach } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { compileCodeComponent, clearCodeComponentCache, setCanvasRuntimeContext } from './code-component-runtime';

describe('code-component-runtime', () => {
  beforeEach(() => clearCodeComponentCache());

  describe('compileCodeComponent', () => {
    it('compiles a simple code component without import React', () => {
      const code = `
'use client';
/** @label "Test" */
/** @comment "Test code component" */
/** @controls {} */
import { useState } from 'react';
import { withResponsiveProps } from '@revyme/runtime';

function TestCodeComponent({ color = '#ff0000', ...props }) {
  return <div {...props} style={{ backgroundColor: color, ...props.style }}>Hello</div>;
}
export default withResponsiveProps(TestCodeComponent);
`;
      const Component = compileCodeComponent(code, 'TestCodeComponent');
      expect(Component).not.toBeNull();
      // withResponsiveProps now forwards refs, so the wrapped export is a
      // React.forwardRef object (renderable), not a bare function.
      expect(
        typeof Component === 'function' ||
        (typeof Component === 'object' && Component !== null && (Component as any).$$typeof != null),
      ).toBe(true);
    });

    it('compiles a code component with import React (no double declaration)', () => {
      // This previously failed with "Identifier React has already been declared"
      // because the IIFE wrapper passes React as a parameter AND the import
      // transform created `const React = __require("react")`
      const code = `
'use client';
/** @label "Test" */
/** @comment "Test code component" */
/** @controls {} */
import React, { useState, useEffect, useId } from 'react';
import { motion } from 'framer-motion';
import { withResponsiveProps } from '@revyme/runtime';

function TestCodeComponent({ title = 'Hello', ...props }) {
  const id = useId();
  return <div {...props} style={{ ...props.style }}>{title}</div>;
}
export default withResponsiveProps(TestCodeComponent);
`;
      const Component = compileCodeComponent(code, 'TestCodeComponent');
      expect(Component).not.toBeNull();
      // withResponsiveProps now forwards refs, so the wrapped export is a
      // React.forwardRef object (renderable), not a bare function.
      expect(
        typeof Component === 'function' ||
        (typeof Component === 'object' && Component !== null && (Component as any).$$typeof != null),
      ).toBe(true);
    });

    it('compiles a code component with import React default only', () => {
      const code = `
'use client';
/** @label "Test" */
/** @comment "Test" */
/** @controls {} */
import React from 'react';
import { withResponsiveProps } from '@revyme/runtime';

function TestCodeComponent(props) {
  return <div {...props}>test</div>;
}
export default withResponsiveProps(TestCodeComponent);
`;
      const Component = compileCodeComponent(code, 'TestCodeComponent');
      expect(Component).not.toBeNull();
    });

    it('compiles a code component with TypeScript interface declarations', () => {
      const code = `
'use client';
/** @label "Test" */
/** @comment "Test" */
/** @controls {} */
import React, { useState } from 'react';
import { withResponsiveProps } from '@revyme/runtime';

interface TestProps {
  color?: string;
  size?: number;
  [key: string]: any;
}

function TestCodeComponent({ color = '#ff0000', size = 100, ...props }: TestProps) {
  return <div {...props} style={{ width: size, height: size, backgroundColor: color, ...props.style }} />;
}
export default withResponsiveProps(TestCodeComponent);
`;
      const Component = compileCodeComponent(code, 'TestCodeComponent');
      expect(Component).not.toBeNull();
    });

    it('compiles a code component with named export interface and export type declarations', () => {
      const code = `
'use client';
/** @label "Test" */
/** @comment "Test" */
/** @controls {} */
import React from 'react';
import { withResponsiveProps } from '@revyme/runtime';

export interface FaceItem {
  title: string;
  image: string;
}

export type VariantMode = 'primary' | 'secondary';

function TestWithExports({ title = 'Hello' }: { title?: string }) {
  return <div>{title}</div>;
}
export default withResponsiveProps(TestWithExports);
`;
      const Component = compileCodeComponent(code, 'TestWithExports');
      expect(Component).not.toBeNull();
    });

    it('compiles a code component with multiple helper functions before export', () => {
      // Tests that only export default gets the __CODE_COMPONENT__ assignment,
      // not the helper functions
      const code = `
'use client';
/** @label "Test" */
/** @comment "Test" */
/** @controls {} */
import React from 'react';
import { withResponsiveProps } from '@revyme/runtime';

function HelperCard({ title }) {
  return <div>{title}</div>;
}

function TestCodeComponent({ items = ['a', 'b'], ...props }) {
  return (
    <div {...props} style={{ ...props.style }}>
      {items.map((item, i) => <HelperCard key={i} title={item} />)}
    </div>
  );
}
export default withResponsiveProps(TestCodeComponent);
`;
      const Component = compileCodeComponent(code, 'TestCodeComponent');
      expect(Component).not.toBeNull();
    });

    it('preserves JSX style object transition/animation properties', () => {
      // Previously CSS stripping regex ate JS `transition:` properties
      // destroying JSX structure. Now stripping is removed, so this should compile fine.
      const code = `
'use client';
/** @label "Test" */
/** @comment "Test" */
/** @controls {} */
import React from 'react';
import { withResponsiveProps } from '@revyme/runtime';

function TestCodeComponent(props) {
  return (
    <div {...props} style={{
      transition: 'opacity 0.3s ease',
      animation: 'none',
      backgroundColor: '#000',
      ...props.style
    }}>
      test
    </div>
  );
}
export default withResponsiveProps(TestCodeComponent);
`;
      const Component = compileCodeComponent(code, 'TestCodeComponent');
      expect(Component).not.toBeNull();
    });

    it('strips mouse event handlers from JSX', () => {
      const code = `
'use client';
/** @label "Test" */
/** @comment "Test" */
/** @controls {} */
import React from 'react';
import { withResponsiveProps } from '@revyme/runtime';

function TestCodeComponent(props) {
  return (
    <div {...props} onMouseMove={handleMove} onMouseLeave={handleLeave} style={{ ...props.style }}>
      test
    </div>
  );
}
export default withResponsiveProps(TestCodeComponent);
`;
      const Component = compileCodeComponent(code, 'TestCodeComponent');
      expect(Component).not.toBeNull();
    });

    it('returns null for invalid code', () => {
      const Component = compileCodeComponent('this is not valid jsx }{}{', 'BadCodeComponent');
      expect(Component).toBeNull();
    });

    it('compiles a code component whose mouse handlers have BLOCK bodies (balanced-brace strip)', () => {
      // Regression: the old `[^}]*` strip stopped at the first `}` inside the
      // handler, leaving a stray `}` → broken JSX → "Compilation returned null".
      const code = `
'use client';
/** @label "Hover" */
/** @comment "hover code component" */
/** @controls {} */
import { useRef } from 'react';
import { withResponsiveProps } from '@revyme/runtime';

function Hover({ ...props }) {
  const paused = useRef(false);
  return (
    <div {...props}
      onMouseEnter={() => { paused.current = true; }}
      onMouseLeave={() => { paused.current = false; }}
      style={{ ...props.style }}>Hover me</div>
  );
}
export default withResponsiveProps(Hover);
`;
      const Component = compileCodeComponent(code, 'Hover');
      expect(Component).not.toBeNull();
    });

    it('module-eval misses a RENDER-time throw but a smoke-render catches it (gate compile-step)', () => {
      // Dialect-clean, every identifier defined (JSON is a global → WOULD_CRASH
      // can't flag it), but the body throws when rendered. The gate compiles
      // (module-eval → non-null) AND smoke-renders (renderToStaticMarkup) to
      // catch exactly this class — "renders on the canvas? no, blank/crash".
      const code = `
'use client';
/** @label "Boom" */
/** @comment "throws at render" */
/** @controls {} */
import { withResponsiveProps } from '@revyme/runtime';

function Boom({ ...props }) {
  const x = JSON.parse('{ broken');
  return <div {...props} style={{ ...props.style }}>{x}</div>;
}
export default withResponsiveProps(Boom);
`;
      const Component = compileCodeComponent(code, 'Boom');
      expect(Component).not.toBeNull();                                  // module-eval succeeds
      expect(() => renderToStaticMarkup(createElement(Component as any))).toThrow(); // render throws → gate bounces
    });

    it('compiles and renders a component using Children without explicit import', () => {
      const code = `
'use client';
/** @label "SlotWrapper" */
/** @controls {} */
import { withResponsiveProps } from '@revyme/runtime';

function SlotWrapper({ children, ...props }) {
  const isEmpty = Children.count(children) === 0;
  return <div {...props}>{isEmpty ? 'empty' : children}</div>;
}
export default withResponsiveProps(SlotWrapper);
`;
      const Component = compileCodeComponent(code, 'SlotWrapper');
      expect(Component).not.toBeNull();
      const html = renderToStaticMarkup(createElement(Component as any, null, createElement('span', null, 'child')));
      expect(html).toContain('<span>child</span>');
    });

    it('compiles and renders a component with import React, { Children } from "react"', () => {
      const code = `
'use client';
/** @label "SlotWrapper2" */
/** @controls {} */
import React, { Children } from 'react';
import { withResponsiveProps } from '@revyme/runtime';

function SlotWrapper2({ children, ...props }) {
  const count = Children.count(children);
  return <div {...props}>Count: {count}</div>;
}
export default withResponsiveProps(SlotWrapper2);
`;
      const Component = compileCodeComponent(code, 'SlotWrapper2');
      expect(Component).not.toBeNull();
      const html = renderToStaticMarkup(createElement(Component as any, null, createElement('span', null, 'child')));
      expect(html).toContain('Count: 1');
    });

    it('compiles and renders a dynamic attributes objectList component', () => {
      const code = `
'use client';
/** @label "DynamicDataWrapper" */
/** @controls {
  "attributes": {
    "type": "objectList",
    "label": "Attributes",
    "itemLabel": "name",
    "default": [],
    "item": {
      "controls": {
        "name": { "type": "text", "label": "Name" },
        "value": { "type": "text", "label": "Value" }
      }
    }
  }
} */
import React, { Children } from 'react';
import { withResponsiveProps } from '@revyme/runtime';

function DynamicDataWrapper({ children, attributes = [], ...props }) {
  const attrs = {};
  for (const item of (attributes || [])) {
    if (item && item.name) {
      attrs[item.name.startsWith('data-') ? item.name : 'data-' + item.name] = item.value || '';
    }
  }
  return <div {...props} {...attrs}>{children}</div>;
}
export default withResponsiveProps(DynamicDataWrapper);
`;
      const Component = compileCodeComponent(code, 'DynamicDataWrapper');
      expect(Component).not.toBeNull();
      const html = renderToStaticMarkup(createElement(Component as any, {
        attributes: [
          { name: 'umami-event', value: 'click-lead' },
          { name: 'custom-tag', value: 'premium' }
        ]
      }, createElement('button', null, 'Click')));
      expect(html).toContain('data-umami-event="click-lead"');
      expect(html).toContain('data-custom-tag="premium"');
      expect(html).toContain('<button>Click</button>');
    });

    it('resolves embla-carousel modules from MODULE_MAP', () => {
      const code = `
'use client';
import useEmblaCarousel from 'embla-carousel-react';
import Autoplay from 'embla-carousel-autoplay';
import AutoScroll from 'embla-carousel-auto-scroll';
import Fade from 'embla-carousel-fade';
import AutoHeight from 'embla-carousel-auto-height';
import { wheelGestures } from 'embla-carousel-wheel-gestures';

export default function Test() {
  if (typeof useEmblaCarousel !== 'function') throw new Error("Cannot find module 'embla-carousel-react'");
  if (typeof Autoplay !== 'function') throw new Error("Cannot find module 'embla-carousel-autoplay'");
  if (typeof AutoScroll !== 'function') throw new Error("Cannot find module 'embla-carousel-auto-scroll'");
  if (typeof Fade !== 'function') throw new Error("Cannot find module 'embla-carousel-fade'");
  if (typeof AutoHeight !== 'function') throw new Error("Cannot find module 'embla-carousel-auto-height'");
  if (typeof wheelGestures !== 'function') throw new Error("Cannot find module 'embla-carousel-wheel-gestures'");
  return <div>Embla Loaded</div>;
}
`;
      const Comp = compileCodeComponent(code, 'Test');
      expect(Comp).toBeDefined();
      expect(Comp).not.toBeNull();
      const html = renderToStaticMarkup(createElement(Comp as any));
      expect(html).toContain('Embla Loaded');
    });

    it('resolves embla-carousel modules via named imports', () => {
      const code = `
'use client';
import { useEmblaCarousel } from 'embla-carousel-react';
import { Autoplay } from 'embla-carousel-autoplay';
import { AutoScroll } from 'embla-carousel-auto-scroll';
import { Fade } from 'embla-carousel-fade';
import { AutoHeight } from 'embla-carousel-auto-height';
import { WheelGesturesPlugin } from 'embla-carousel-wheel-gestures';

export default function TestNamed() {
  if (typeof useEmblaCarousel !== 'function') throw new Error("Cannot find named 'useEmblaCarousel'");
  if (typeof Autoplay !== 'function') throw new Error("Cannot find named 'Autoplay'");
  if (typeof AutoScroll !== 'function') throw new Error("Cannot find named 'AutoScroll'");
  if (typeof Fade !== 'function') throw new Error("Cannot find named 'Fade'");
  if (typeof AutoHeight !== 'function') throw new Error("Cannot find named 'AutoHeight'");
  if (typeof WheelGesturesPlugin !== 'function') throw new Error("Cannot find named 'WheelGesturesPlugin'");
  return <div>Named Imports Loaded</div>;
}
`;
      const Comp = compileCodeComponent(code, 'TestNamed');
      expect(Comp).not.toBeNull();
      const html = renderToStaticMarkup(createElement(Comp as any));
      expect(html).toContain('Named Imports Loaded');
    });

    it('resolves shared helper modules imported from @/overrides/*', () => {
      setCanvasRuntimeContext({
        componentFiles: {
          'overrides/helper-mod.ts': `export const GREETING = 'Directus Ready';\nexport function formatLabel(v: string) { return v.toUpperCase(); }`,
        },
      });
      const code = `
'use client';
import { GREETING, formatLabel } from '@/overrides/helper-mod';
export default function TestOverrideImport() {
  return <div>{formatLabel(GREETING)}</div>;
}
`;
      const Comp = compileCodeComponent(code, 'TestOverrideImport', { skipCache: true });
      expect(Comp).not.toBeNull();
      const html = renderToStaticMarkup(createElement(Comp as any));
      expect(html).toContain('DIRECTUS READY');
    });

    it('strips TypeScript import type and inline type specifiers when compiling code components', () => {
      setCanvasRuntimeContext({
        componentFiles: {
          'overrides/typed-mod.ts': `export interface ItemDto { label: string; }\nexport type ItemKind = 'a' | 'b';\nexport const PREFIX = 'TATTOO';\nexport function joinLabel(item: ItemDto) { return PREFIX + ':' + item.label; }`,
        },
      });
      const code = `
'use client';
import type { ItemKind } from '@/overrides/typed-mod';
import {
  PREFIX,
  joinLabel,
  type ItemDto,
} from '@/overrides/typed-mod';
export default function TestTypedImport() {
  const kind: ItemKind = 'a';
  const item: ItemDto = { label: kind };
  return <div data-prefix={PREFIX}>{joinLabel(item)}</div>;
}
`;
      const Comp = compileCodeComponent(code, 'TestTypedImport', { skipCache: true });
      expect(Comp).not.toBeNull();
      const html = renderToStaticMarkup(createElement(Comp as any));
      expect(html).toContain('TATTOO:a');
    });
  });
});

