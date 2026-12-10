// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import {
  mountCodeComponentInspector,
  unmountCodeComponentInspector,
  setCodeComponentInteractMode,
  patchCodeComponentLiveStyles,
  clearCodeComponentLiveStyles,
  rewriteCodeComponentMediaToContainer,
} from './sandbox-code-host';

const GALLERY = `
import React, { useState } from 'react';
export default function Gallery() {
  const [cat, setCat] = useState('all');
  const items = cat === 'all' ? ['A', 'B'] : ['A'];
  return (
    <section data-id="gal-root">
      <button data-id="btn-filter" onClick={() => setCat('one')}>Filter ({cat})</button>
      <div data-id="grid">
        {items.map((x) => <article key={x} data-id="card">{x}</article>)}
      </div>
    </section>
  );
}
`;

describe('sandbox-code-host visual inspector mode', () => {
  afterEach(() => {
    unmountCodeComponentInspector();
    document.body.innerHTML = '';
  });

  it('mounts live component, syncs [data-cc-id] to native data-node-id / ghost attrs, and updates state on click', async () => {
    const root = document.createElement('div');
    root.setAttribute('data-content-root', '');
    const vp = document.createElement('div');
    vp.setAttribute('data-viewport', 'desktop');
    root.appendChild(vp);
    document.body.appendChild(root);

    mountCodeComponentInspector(root, GALLERY, {}, 1200, 'select', 0);
    await new Promise((r) => setTimeout(r, 20));

    const cards = root.querySelectorAll('[data-cc-id="card"]');
    expect(cards.length).toBe(2);
    // Primary clone gets native data-node-id for sandbox/measure.ts + rectCache + computedCache
    expect(cards[0].getAttribute('data-id')).toBe('card');
    expect(cards[0].getAttribute('data-node-id')).toBe('card');
    expect(cards[0].getAttribute('data-cms-ghost')).toBeNull();
    // Second .map() clone gets suffixed data-node-id + ghost marker
    expect(cards[1].getAttribute('data-id')).toBe('card');
    expect(cards[1].getAttribute('data-node-id')).toBe('card__1');
    expect(cards[1].getAttribute('data-cms-ghost')).toBe('true');

    // Toggling interact sets data-cc-interact="true" on viewport shell (enabling CSS transitions)
    setCodeComponentInteractMode('interact');
    expect(vp.getAttribute('data-cc-interact')).toBe('true');

    const btn = root.querySelector('[data-cc-id="btn-filter"]') as HTMLButtonElement;
    btn.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(btn.textContent).toBe('Filter (one)');
    expect(root.querySelectorAll('[data-cc-id="card"]').length).toBe(1);
  });

  it('paints one static frame in select mode (useStaticCanvas=true) and goes live in interact without remounting state', async () => {
    const STATIC_GATED = `
import React, { useState } from 'react';
import { useStaticCanvas } from '@revyme/runtime';
export default function StaticGated() {
  const isStatic = useStaticCanvas();
  const [count, setCount] = useState(0);
  return (
    <section data-id="sg-root">
      <div data-id="sg-marker" data-static={String(isStatic)}>{count}</div>
      <button data-id="sg-btn" onClick={() => setCount((c) => c + 1)}>+</button>
    </section>
  );
}
`;
    const root = document.createElement('div');
    root.setAttribute('data-content-root', '');
    const vp = document.createElement('div');
    vp.setAttribute('data-viewport', 'desktop');
    root.appendChild(vp);
    document.body.appendChild(root);

    // Select mode: static canvas — rAF loops gated on useStaticCanvas() must NOT run,
    // otherwise the canvas jumps every frame while editing styles.
    mountCodeComponentInspector(root, STATIC_GATED, {}, 1200, 'select', 0);
    await new Promise((r) => setTimeout(r, 20));
    const marker = () => root.querySelector('[data-cc-id="sg-marker"]') as HTMLElement;
    expect(marker().getAttribute('data-static')).toBe('true');

    // Bump state, then toggle to interact via the bridge setter.
    (root.querySelector('[data-cc-id="sg-btn"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(marker().textContent).toBe('1');

    setCodeComponentInteractMode('interact');
    await new Promise((r) => setTimeout(r, 20));
    expect(marker().getAttribute('data-static')).toBe('false');
    // React state survives the mode flip (no remount/recompile).
    expect(marker().textContent).toBe('1');

    // …and back to select freezes again, still without losing state.
    setCodeComponentInteractMode('select');
    await new Promise((r) => setTimeout(r, 20));
    expect(marker().getAttribute('data-static')).toBe('true');
    expect(marker().textContent).toBe('1');
  });

  it('applies 60fps live styles across all .map() clones via [data-cc-id] style tag and clears cleanly', async () => {
    const root = document.createElement('div');
    root.setAttribute('data-content-root', '');
    const vp = document.createElement('div');
    vp.setAttribute('data-viewport', 'desktop');
    root.appendChild(vp);
    document.body.appendChild(root);

    mountCodeComponentInspector(root, GALLERY, {}, 1200, 'select', 0);
    await new Promise((r) => setTimeout(r, 20));

    patchCodeComponentLiveStyles('card', { borderRadius: '24px', padding: '16px' });
    const styleEl = document.querySelector('style[data-cc-live-style]') as HTMLStyleElement;
    expect(styleEl?.textContent).toContain('[data-cc-id="card"]');
    expect(styleEl?.textContent).toContain('border-radius: 24px !important;');

    clearCodeComponentLiveStyles();
    expect(styleEl?.textContent).toBe('');
  });

  it('deletes individual live style properties on empty string and switches activeCloneIndex cleanly', async () => {
    const root = document.createElement('div');
    root.setAttribute('data-content-root', '');
    const vp = document.createElement('div');
    vp.setAttribute('data-viewport', 'desktop');
    root.appendChild(vp);
    document.body.appendChild(root);

    mountCodeComponentInspector(root, GALLERY, {}, 1200, 'select', 0, 0);
    await new Promise((r) => setTimeout(r, 20));

    patchCodeComponentLiveStyles('card', { borderRadius: '24px', padding: '16px' });
    patchCodeComponentLiveStyles('card', { borderRadius: '' });
    const styleEl = document.querySelector('style[data-cc-live-style]') as HTMLStyleElement;
    expect(styleEl?.textContent).not.toContain('border-radius');
    expect(styleEl?.textContent).toContain('padding: 16px !important;');

    // Switch primary clone to index 1 without remounting
    mountCodeComponentInspector(root, GALLERY, {}, 1200, 'select', 0, 1);
    const cards = root.querySelectorAll('[data-cc-id="card"]');
    expect(cards[0].getAttribute('data-node-id')).toBe('card__0');
    expect(cards[0].getAttribute('data-cms-ghost')).toBe('true');
    expect(cards[1].getAttribute('data-node-id')).toBe('card');
    expect(cards[1].getAttribute('data-cms-ghost')).toBeNull();
  });

  it('Renderer shell mode renders only desktop shell, preserves inspector mount, and exempts interact animations', async () => {
    const { renderNodes } = await import('@/canvas/Renderer');
    const root = document.createElement('div');
    root.setAttribute('data-content-root', 'true');
    document.body.appendChild(root);

    const viewports = [
      { id: 'desktop', label: 'Desktop', order: 0, width: 1200, height: 'auto' as const, x: 0, y: 0, isPrimary: true },
      { id: 'mobile', label: 'Mobile', order: 1, width: 390, height: 'auto' as const, x: 1300, y: 0, isPrimary: false },
    ];

    renderNodes(
      root,
      new Map(),
      null,
      () => {},
      viewports,
      GALLERY,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      true,
    );

    const vps = root.querySelectorAll('[data-viewport]');
    expect(vps.length).toBe(1);
    expect(vps[0].getAttribute('data-viewport')).toBe('desktop');
    expect((vps[0] as HTMLElement).style.width).toBe('1200px');
    expect((vps[0] as HTMLElement).style.height).toBe('auto');

    const canvasStyles = root.querySelector('[data-canvas-styles]') as HTMLStyleElement;
    expect(canvasStyles?.textContent).toContain('*:not([data-cc-interact="true"] *)');

    mountCodeComponentInspector(root, GALLERY, {}, 1200, 'select', 0);
    await new Promise((r) => setTimeout(r, 20));
    expect(root.querySelector('[data-cc-inspector-mount]')).not.toBeNull();

    // Re-running shell renderNodes must preserve the live inspector mount
    renderNodes(
      root,
      new Map(),
      null,
      () => {},
      viewports,
      GALLERY,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      true,
    );
    expect(root.querySelector('[data-cc-inspector-mount]')).not.toBeNull();
    expect(root.querySelectorAll('[data-cc-id="card"]').length).toBe(2);
  });

  it('updates viewport shell width and rewrites @media width rules to @container on width switches', async () => {
    const responsiveCode = `
import React from 'react';
export default function ResponsiveGallery() {
  return (
    <section data-id="gal">
      <style>{\`
        @media screen and (max-width: 768px) { .grid { display: block; } }
        @media (prefers-reduced-motion: reduce) { .grid { transition: none; } }
      \`}</style>
      <div className="grid">Card</div>
    </section>
  );
}
`;
    const root = document.createElement('div');
    root.setAttribute('data-content-root', '');
    const vp = document.createElement('div');
    vp.setAttribute('data-viewport', 'desktop');
    root.appendChild(vp);
    document.body.appendChild(root);

    mountCodeComponentInspector(root, responsiveCode, {}, 470, 'select', 0);
    await new Promise((r) => setTimeout(r, 25));
    expect(vp.style.width).toBe('470px');
    expect(vp.getAttribute('data-viewport-width')).toBe('470');
    expect(vp.style.containerType).toBe('inline-size');
    const styleText = root.querySelector('[data-cc-inspector-mount] style')?.textContent ?? '';
    expect(styleText).toContain('@container (max-width: 768px)');
    expect(styleText).toContain('@media (prefers-reduced-motion: reduce)');

    mountCodeComponentInspector(root, responsiveCode, {}, 1280, 'select', 0);
    await new Promise((r) => setTimeout(r, 20));
    expect(vp.style.width).toBe('1280px');
    expect(vp.getAttribute('data-viewport-width')).toBe('1280');

    mountCodeComponentInspector(root, responsiveCode, {}, 390, 'select', 0);
    await new Promise((r) => setTimeout(r, 20));
    expect(vp.style.width).toBe('390px');
    expect(vp.getAttribute('data-viewport-width')).toBe('390');

    expect(rewriteCodeComponentMediaToContainer('@media only screen and (min-width: 810px) { .a {} }'))
      .toBe('@container (min-width: 810px) { .a {} }');
  });
});
