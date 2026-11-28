import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSnapshot, createOperationContext } from '../src/session';
import { defaultRegistry } from '../src/registry';
import '../src/index';
import {
  classifyFoldPlacement,
  observeViewportSummaryOperation,
} from '../src/operations/observe';
import { resetActiveBridge, setActiveBridge, type CanvasBridge } from '@/canvas/canvas-bridge';

const TEST_PAGE = `'use client';
import React from 'react';

/** @canvas { "viewports": [ { "id": "desktop", "label": "Desktop", "width": 1200, "height": "auto", "isPrimary": true, "order": 0 }, { "id": "mobile", "label": "Mobile", "width": 375, "height": "auto", "isPrimary": false, "order": 1 } ], "positions": { "desktop": { "x": 0, "y": 0 } } } */

export default function HomePage() {
  return (
    <div data-id="root" style={{ width: '100%' }}>
      <header data-id="header">
        <nav data-id="nav" aria-label="Main Navigation">
          <a data-id="nav-link" href="/docs">Docs</a>
        </nav>
        <h1 data-id="hero-title">Revyme Studio</h1>
        <button data-id="cta-btn">Get Started</button>
      </header>
      <section data-id="features" aria-label="Features">
        <p data-id="feature-copy">Visual editing</p>
        <img data-id="hero-img" src="/hero.png" alt="Studio preview" />
        <input data-id="email-input" type="email" placeholder="Email address" />
      </section>
      <footer data-id="footer">
        <p data-id="footer-copy">© 2026 Revyme</p>
      </footer>
    </div>
  );
}
`;

class StubBridge implements CanvasBridge {
  private rects = new Map<string, DOMRect>();

  setRect(nodeId: string, vpPrefix: string, rect: { left: number; top: number; width: number; height: number }) {
    this.rects.set(`${vpPrefix}${nodeId}`, {
      ...rect,
      x: rect.left,
      y: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      toJSON: () => ({}),
    } as DOMRect);
  }

  getRect(nodeId: string, vpPrefix: string): DOMRect | null {
    return this.rects.get(`${vpPrefix}${nodeId}`) ?? null;
  }
  getRectInViewportSpace(nodeId: string, vpPrefix: string): DOMRect | null {
    return this.rects.get(`${vpPrefix}${nodeId}`) ?? null;
  }
  getChildRects(): Array<{ id: string; rect: DOMRect }> { return []; }
  getComputedValue(): string { return ''; }
  getComputedValues(): Record<string, string> { return {}; }
  getContainerRect(): DOMRect | null { return null; }
  getElementIdsAtPoint(): string[] { return []; }
  patchStyles(): void {}
  patchAttrsAndStyles(): void {}
  setInnerHTML(): void {}
  setAttribute(): void {}
  injectCSS(): void {}
  removeCSS(): void {}
  getIframeDocument(): Document | null { return null; }
  loadFontInIframe(): void {}
}

describe('observe.viewportSummary fold classification', () => {
  it('classifies in, partly, below, above, and aside boxes relative to viewport fold', () => {
    expect(classifyFoldPlacement({ left: 10, top: 20, width: 200, height: 40 }, 1200, 800)).toBe('in');
    expect(classifyFoldPlacement({ left: 10, top: 780, width: 200, height: 60 }, 1200, 800)).toBe('partly');
    expect(classifyFoldPlacement({ left: 10, top: 820, width: 200, height: 60 }, 1200, 800)).toBe('below');
    expect(classifyFoldPlacement({ left: 10, top: -90, width: 200, height: 60 }, 1200, 800)).toBe('above');
    expect(classifyFoldPlacement({ left: 1210, top: 50, width: 200, height: 60 }, 1200, 800)).toBe('aside');
  });

  it('handles exact fold boundaries and left/top straddling edges', () => {
    expect(classifyFoldPlacement({ left: 0, top: 0, width: 1200, height: 800 }, 1200, 800)).toBe('in');
    expect(classifyFoldPlacement({ left: 0, top: 800, width: 100, height: 40 }, 1200, 800)).toBe('below');
    expect(classifyFoldPlacement({ left: -50, top: 20, width: 100, height: 40 }, 1200, 800)).toBe('partly');
    expect(classifyFoldPlacement({ left: -250, top: 20, width: 200, height: 40 }, 1200, 800)).toBe('aside');
    expect(classifyFoldPlacement({ left: 10, top: -20, width: 200, height: 60 }, 1200, 800)).toBe('partly');
    expect(classifyFoldPlacement({ left: 10, top: -60, width: 200, height: 60 }, 1200, 800)).toBe('above');
  });
});

describe('observe.viewportSummary operation', () => {
  afterEach(() => {
    resetActiveBridge();
  });

  it('registers observe.viewportSummary with expected metadata and aliases', () => {
    const op = defaultRegistry.get('observe.viewportSummary');
    expect(op).toBeDefined();
    expect(op?.name).toBe('observe.viewportSummary');
    expect(op?.kind).toBe('observation');
    expect(op?.category).toBe('observation');
    expect(op?.permit).toBe('read');
    expect(op?.ownerTask).toBe('T24');
    expect(defaultRegistry.get('viewport.summary')?.name).toBe('observe.viewportSummary');
  });

  it('delegates to viewportSummaryService adapter when present and aggregates counts', async () => {
    const getViewportSummary = vi.fn().mockResolvedValue({
      status: 'ready',
      reason: 'Measured from live sandbox DOM.',
      viewport: 'desktop',
      viewportWidth: 1200,
      foldHeight: 800,
      items: [
        { nodeId: 'hero-title', role: 'heading', name: 'Revyme Studio', place: 'in', box: { left: 24, top: 40, width: 300, height: 48 } },
        { nodeId: 'cta-btn', role: 'button', name: 'Get Started', place: 'partly', box: { left: 24, top: 780, width: 140, height: 44 } },
        { nodeId: 'footer-copy', role: 'paragraph', name: '© 2026 Revyme', place: 'below', box: { left: 24, top: 1100, width: 200, height: 20 } },
        { nodeId: null, role: 'link', name: 'Embedded Link', place: 'in', box: { left: 400, top: 40, width: 80, height: 24 } },
      ],
      epoch: {
        renderSeq: 5,
        projectVersionAtFill: 3,
        projectVersionNow: 3,
        stale: false,
        withRect: 3,
        total: 3,
        unmeasured: [],
        unmeasuredTotal: 0,
      },
    });

    const snapshot = createSnapshot({ projectId: 'proj-1', branchId: 'main' }, 3, {
      'app/page.client.tsx': TEST_PAGE,
    });
    const context = createOperationContext({
      adapters: {
        viewportSummaryService: { getViewportSummary },
      },
    });

    const res = await observeViewportSummaryOperation.execute(
      snapshot,
      { viewport: 'desktop', foldHeight: 800 },
      context,
    );

    expect(getViewportSummary).toHaveBeenCalledWith({
      projectId: 'proj-1',
      branchId: 'main',
      filePath: 'app/page.client.tsx',
      revision: 3,
      viewport: 'desktop',
      foldHeight: 800,
    });
    expect(res.status).toBe('ready');
    expect(res.source).toBe('live-dom');
    expect(res.items).toHaveLength(4);
    expect(res.counts).toEqual({
      total: 4,
      in: 2,
      partly: 1,
      below: 1,
      above: 0,
      aside: 0,
    });
  });

  it('supports places and roles filters on returned items', async () => {
    const getViewportSummary = vi.fn().mockResolvedValue({
      status: 'ready',
      viewport: 'desktop',
      viewportWidth: 1200,
      foldHeight: 800,
      items: [
        { nodeId: 'h1', role: 'heading', name: 'Title', place: 'in', box: { left: 10, top: 10, width: 100, height: 30 } },
        { nodeId: 'b1', role: 'button', name: 'Above', place: 'in', box: { left: 10, top: 60, width: 100, height: 40 } },
        { nodeId: 'b2', role: 'button', name: 'Below', place: 'below', box: { left: 10, top: 900, width: 100, height: 40 } },
      ],
    });
    const snapshot = createSnapshot({ projectId: 'proj-1', branchId: 'main' }, 1, {
      'app/page.client.tsx': TEST_PAGE,
    });
    const context = createOperationContext({
      adapters: { viewportSummaryService: { getViewportSummary } },
    });

    const res = await observeViewportSummaryOperation.execute(
      snapshot,
      { viewport: 'desktop', places: ['in'], roles: ['button'] },
      context,
    );

    expect(res.items.map((item) => item.nodeId)).toEqual(['b1']);
    expect(res.counts.total).toBe(1);
    expect(res.counts.in).toBe(1);
  });

  it('uses active CanvasBridge rects with AST ARIA role mapping when adapter is absent', async () => {
    const bridge = new StubBridge();
    bridge.setRect('header', '', { left: 0, top: 0, width: 1200, height: 80 });
    bridge.setRect('nav', '', { left: 20, top: 16, width: 200, height: 40 });
    bridge.setRect('nav-link', '', { left: 20, top: 20, width: 60, height: 24 });
    bridge.setRect('hero-title', '', { left: 24, top: 24, width: 320, height: 40 });
    bridge.setRect('cta-btn', '', { left: 1050, top: 16, width: 120, height: 44 });
    bridge.setRect('features', '', { left: 0, top: 760, width: 1200, height: 300 });
    bridge.setRect('feature-copy', '', { left: 24, top: 820, width: 240, height: 24 });
    bridge.setRect('hero-img', '', { left: 400, top: 820, width: 300, height: 200 });
    bridge.setRect('email-input', '', { left: 1240, top: 100, width: 220, height: 40 });
    bridge.setRect('footer', '', { left: 0, top: 1100, width: 1200, height: 80 });
    bridge.setRect('footer-copy', '', { left: 24, top: 1120, width: 200, height: 20 });
    setActiveBridge(bridge);

    const snapshot = createSnapshot({ projectId: 'proj-1', branchId: 'main' }, 1, {
      'app/page.client.tsx': TEST_PAGE,
    });
    const res = await observeViewportSummaryOperation.execute(
      snapshot,
      { viewport: 'desktop', foldHeight: 800 },
      createOperationContext(),
    );

    expect(res.status).toBe('ready');
    expect(res.source).toBe('live-dom');
    expect(res.items.find((i) => i.nodeId === 'header')).toMatchObject({ role: 'banner', place: 'in' });
    expect(res.items.find((i) => i.nodeId === 'nav')).toMatchObject({ role: 'navigation', name: 'Main Navigation', place: 'in' });
    expect(res.items.find((i) => i.nodeId === 'nav-link')).toMatchObject({ role: 'link', name: 'Docs', place: 'in' });
    expect(res.items.find((i) => i.nodeId === 'hero-title')).toMatchObject({ role: 'heading', name: 'Revyme Studio', place: 'in' });
    expect(res.items.find((i) => i.nodeId === 'cta-btn')).toMatchObject({ role: 'button', name: 'Get Started', place: 'in' });
    expect(res.items.find((i) => i.nodeId === 'features')).toMatchObject({ role: 'region', name: 'Features', place: 'partly' });
    expect(res.items.find((i) => i.nodeId === 'hero-img')).toMatchObject({ role: 'img', name: 'Studio preview', place: 'below' });
    expect(res.items.find((i) => i.nodeId === 'email-input')).toMatchObject({ role: 'textbox', name: 'Email address', place: 'aside' });
    expect(res.items.find((i) => i.nodeId === 'footer')).toMatchObject({ role: 'contentinfo', place: 'below' });
  });

  it('returns status pending (never ready) on partial CanvasBridge rect coverage', async () => {
    const bridge = new StubBridge();
    bridge.setRect('header', '', { left: 0, top: 0, width: 1200, height: 80 });
    bridge.setRect('hero-title', '', { left: 24, top: 24, width: 320, height: 40 });
    setActiveBridge(bridge);

    const snapshot = createSnapshot({ projectId: 'proj-1', branchId: 'main' }, 1, {
      'app/page.client.tsx': TEST_PAGE,
    });
    const res = await observeViewportSummaryOperation.execute(
      snapshot,
      { viewport: 'desktop', foldHeight: 800 },
      createOperationContext(),
    );

    expect(res.status).toBe('pending');
    expect(res.source).toBe('live-dom');
    expect(res.unmeasuredTotal).toBeGreaterThan(0);
    expect(res.unmeasured).toContain('cta-btn');
    expect(res.items.length).toBe(2);
  });

  it('propagates pending status when viewportSummaryService reports pending/stale epoch', async () => {
    const getViewportSummary = vi.fn().mockResolvedValue({
      status: 'pending',
      reason: 'Stale: the project changed since this measurement',
      viewport: 'desktop',
      viewportWidth: 1200,
      foldHeight: 800,
      items: [],
      epoch: {
        renderSeq: 4,
        projectVersionAtFill: 2,
        projectVersionNow: 3,
        stale: true,
        withRect: 2,
        total: 2,
        unmeasured: [],
        unmeasuredTotal: 0,
      },
    });
    const snapshot = createSnapshot({ projectId: 'proj-1', branchId: 'main' }, 3, {
      'app/page.client.tsx': TEST_PAGE,
    });
    const context = createOperationContext({
      adapters: { viewportSummaryService: { getViewportSummary } },
    });

    const res = await observeViewportSummaryOperation.execute(
      snapshot,
      { viewport: 'desktop', foldHeight: 800 },
      context,
    );

    expect(res.status).toBe('pending');
    expect(res.epoch?.stale).toBe(true);
    expect(res.items).toEqual([]);
  });

  it('degrades gracefully in pure headless mode without bridge or adapter by returning static-ast roles and unavailable status', async () => {
    const snapshot = createSnapshot({ projectId: 'proj-1', branchId: 'main' }, 1, {
      'app/page.client.tsx': TEST_PAGE,
    });
    const res = await observeViewportSummaryOperation.execute(
      snapshot,
      { viewport: 'desktop', foldHeight: 800 },
      createOperationContext(),
    );

    expect(res.status).toBe('unavailable');
    expect(res.source).toBe('static-ast');
    expect(res.reason).toContain('HEADLESS_VIEWPORT_SUMMARY_UNAVAILABLE');
    expect(res.items.some((i) => i.nodeId === 'hero-title' && i.role === 'heading' && i.name === 'Revyme Studio')).toBe(true);
    expect(res.items.some((i) => i.nodeId === 'cta-btn' && i.role === 'button' && i.name === 'Get Started')).toBe(true);
  });

  it('returns unavailable on unknown viewport', async () => {
    const snapshot = createSnapshot({ projectId: 'proj-1', branchId: 'main' }, 1, {
      'app/page.client.tsx': TEST_PAGE,
    });
    const res = await observeViewportSummaryOperation.execute(
      snapshot,
      { viewport: 'ultrawide-9k' },
      createOperationContext(),
    );

    expect(res.status).toBe('unavailable');
    expect(res.viewportWidth).toBeNull();
    expect(res.items).toEqual([]);
  });
});
