import { describe, it, expect } from 'vitest';
import { buildMcpReference, formatMcpReference } from './mcp-reference';
import type { CanvasNode } from '@/code/parsing/parser';

function createMockNode(id: string, partial: Partial<CanvasNode> = {}): CanvasNode {
  return {
    id,
    type: 'div',
    name: 'Box',
    parentId: null,
    children: [],
    styles: {},
    attrs: {},
    ...partial,
  } as CanvasNode;
}

describe('buildMcpReference', () => {
  it('builds reference for a normal element on a page file', () => {
    const nodes = new Map<string, CanvasNode>([
      ['hero-1', createMockNode('hero-1', { name: 'Hero Title', type: 'h1', textContent: 'Welcome to Revyme' })],
    ]);

    const ref = buildMcpReference({
      activeFilePath: 'app/page.client.tsx',
      targetNodeId: 'hero-1',
      nodes,
      interactingViewportId: 'desktop',
    });

    expect(ref).toEqual({
      filePath: 'app/page.client.tsx',
      nodeId: 'hero-1',
      name: 'Hero Title',
      type: 'h1',
      viewport: 'desktop',
      textContent: 'Welcome to Revyme',
    });
  });

  it('builds reference for a component instance with componentFile and variant', () => {
    const nodes = new Map<string, CanvasNode>([
      ['card-inst', createMockNode('card-inst', {
        name: 'Pricing Card',
        type: 'PricingCard',
        componentFile: 'components/PricingCard.tsx',
        attrs: { initialVariant: 'pro' },
      })],
    ]);

    const ref = buildMcpReference({
      activeFilePath: 'app/pricing/page.client.tsx',
      targetNodeId: 'card-inst',
      nodes,
      interactingViewportId: 'mobile',
    });

    expect(ref).toEqual({
      filePath: 'app/pricing/page.client.tsx',
      nodeId: 'card-inst',
      name: 'Pricing Card',
      type: 'PricingCard',
      componentFile: 'components/PricingCard.tsx',
      variant: 'pro',
      viewport: 'mobile',
    });
  });

  it('builds reference for an element inside a component file with active variant', () => {
    const nodes = new Map<string, CanvasNode>([
      ['btn-label', createMockNode('btn-label', {
        name: 'Button Label',
        type: 'span',
        textContent: 'Click me',
      })],
    ]);

    const ref = buildMcpReference({
      activeFilePath: 'components/Button.tsx',
      targetNodeId: 'btn-label',
      nodes,
      activeVariant: 'hover',
    });

    expect(ref).toEqual({
      filePath: 'components/Button.tsx',
      nodeId: 'btn-label',
      name: 'Button Label',
      type: 'span',
      variant: 'hover',
      textContent: 'Click me',
    });
  });

  it('builds reference for a viewport header on a page', () => {
    const nodes = new Map<string, CanvasNode>([
      ['root', createMockNode('root', { name: 'Landing Page' })],
    ]);

    const ref = buildMcpReference({
      activeFilePath: 'app/page.client.tsx',
      viewportHeader: true,
      viewportId: 'tablet',
      nodes,
    });

    expect(ref).toEqual({
      filePath: 'app/page.client.tsx',
      nodeId: 'root',
      name: 'Landing Page',
      type: 'div',
      viewport: 'tablet',
    });
  });

  it('builds reference for a variant artboard header on a component file', () => {
    const nodes = new Map<string, CanvasNode>([
      ['root', createMockNode('root', { name: 'Button Master' })],
    ]);

    const ref = buildMcpReference({
      activeFilePath: 'components/Button.tsx',
      viewportHeader: true,
      viewportId: 'active-state',
      nodes,
    });

    expect(ref).toEqual({
      filePath: 'components/Button.tsx',
      nodeId: 'root',
      name: 'Button Master',
      type: 'div',
      variant: 'active-state',
    });
  });

  it('handles multi-selection cleanly', () => {
    const nodes = new Map<string, CanvasNode>([
      ['item-1', createMockNode('item-1', { name: 'Item 1', type: 'div' })],
      ['item-2', createMockNode('item-2', { name: 'Item 2', type: 'div' })],
    ]);

    const ref = buildMcpReference({
      activeFilePath: 'app/page.client.tsx',
      selectedIds: ['item-1', 'item-2'],
      nodes,
      interactingViewportId: 'desktop',
    });

    expect(ref).toEqual({
      filePath: 'app/page.client.tsx',
      selectedNodeIds: ['item-1', 'item-2'],
      count: 2,
      viewport: 'desktop',
      nodes: [
        { nodeId: 'item-1', name: 'Item 1', type: 'div' },
        { nodeId: 'item-2', name: 'Item 2', type: 'div' },
      ],
    });
  });

  it('falls back to root when nothing is selected', () => {
    const ref = buildMcpReference({
      activeFilePath: 'app/page.client.tsx',
      interactingViewportId: 'desktop',
    });

    expect(ref).toEqual({
      filePath: 'app/page.client.tsx',
      nodeId: 'root',
      viewport: 'desktop',
    });
  });

  it('formats reference to valid JSON string', () => {
    const ref = {
      filePath: 'app/page.client.tsx',
      nodeId: 'hero-1',
    };
    const json = formatMcpReference(ref);
    expect(JSON.parse(json)).toEqual(ref);
  });

  it('includes hierarchy, inline styles, computed styles, rect, and non-main branch when present', () => {
    const nodes = new Map<string, CanvasNode>([
      ['pricing-card-1', createMockNode('pricing-card-1', {
        name: 'Pro Card',
        type: 'div',
        parentId: 'pricing-grid',
        children: ['title-1', 'cta-1'],
        styles: {
          display: 'flex',
          border: '1px solid #334155',
          padding: '24px',
          removedProp: '',
        },
        isMotionElement: true,
      })],
      ['title-1', createMockNode('title-1', { name: 'Card Title', type: 'h3' })],
      ['cta-1', createMockNode('cta-1', { name: 'cta-1', type: 'button' })],
    ]);

    const ref = buildMcpReference({
      activeFilePath: 'app/page.client.tsx',
      targetNodeId: 'pricing-card-1',
      nodes,
      interactingViewportId: 'desktop',
      branchId: 'redesign-pricing',
      getRect: () => ({ x: 100.4, y: 200.6, width: 360.2, height: 420.8 } as DOMRect),
      getComputedStyles: () => ({
        display: 'flex', // duplicate of inline style → omitted
        boxShadow: 'none', // trivial default → omitted
        borderRadius: '0px', // trivial default → omitted
        backgroundColor: 'rgba(0, 0, 0, 0)', // transparent → omitted
        color: 'rgb(248, 250, 252)',
        fontSize: '16px',
      }),
    });

    expect(ref).toEqual({
      filePath: 'app/page.client.tsx',
      branch: 'redesign-pricing',
      nodeId: 'pricing-card-1',
      name: 'Pro Card',
      type: 'div',
      viewport: 'desktop',
      parentId: 'pricing-grid',
      isMotionElement: true,
      rect: { x: 100, y: 201, width: 360, height: 421 },
      styles: {
        display: 'flex',
        border: '1px solid #334155',
        padding: '24px',
      },
      computed: {
        color: 'rgb(248, 250, 252)',
        fontSize: '16px',
      },
      children: [
        { nodeId: 'title-1', type: 'h3', name: 'Card Title' },
        { nodeId: 'cta-1', type: 'button' },
      ],
    });
  });

  it('omits branch when main and caps children summary at 15 with childrenTotal', () => {
    const children = Array.from({ length: 18 }, (_, i) => `c-${i}`);
    const nodes = new Map<string, CanvasNode>([
      ['grid', createMockNode('grid', { name: 'Grid', type: 'div', children })],
      ...children.map((id) => [id, createMockNode(id, { name: id, type: 'div' })] as const),
    ]);

    const ref = buildMcpReference({
      activeFilePath: 'app/page.client.tsx',
      targetNodeId: 'grid',
      nodes,
      branchId: 'main',
    });

    expect(ref.branch).toBeUndefined();
    expect(ref.children).toHaveLength(15);
    expect(ref.childrenTotal).toBe(18);
  });

  it('captures insideComponentInstance and dynamic bindings', () => {
    const nodes = new Map<string, CanvasNode>([
      ['inst-title', createMockNode('inst-title', {
        name: 'Title',
        type: 'h2',
        componentFile: 'components/Card.tsx',
        componentInstanceId: 'card-1',
        textContent: 'Starter',
        textVariable: 'title',
        translationKey: 'card-title',
        styleVariables: { color: 'accentColor' },
      })],
    ]);

    const ref = buildMcpReference({
      activeFilePath: 'app/page.client.tsx',
      targetNodeId: 'inst-title',
      nodes,
    });

    expect(ref.insideComponentInstance).toBe(true);
    expect(ref.componentFile).toBe('components/Card.tsx');
    expect(ref.bindings).toEqual({
      styleVariables: { color: 'accentColor' },
      textVariable: 'title',
      translationKey: 'card-title',
    });
  });

  it('sanitizes href, src, and sensitive textContent while preserving safe relative paths', () => {
    const nodes = new Map<string, CanvasNode>([
      ['link-unsafe', createMockNode('link-unsafe', {
        name: 'Unsafe Link',
        type: 'a',
        textContent: 'Preview data:image/png;base64,AAAA and blob:https://app.test/123',
        attrs: {
          href: 'https://user:pass@example.com/p?token=123#hash',
          src: 'data:image/png;base64,BBBB',
        },
      })],
      ['link-safe', createMockNode('link-safe', {
        name: 'Safe Link',
        type: 'a',
        textContent: 'Read docs',
        attrs: {
          href: '/docs#intro',
          src: '/images/hero.png',
        },
      })],
      ['link-js', createMockNode('link-js', {
        name: 'JS Link',
        type: 'a',
        textContent: 'Token: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef1234567890',
        attrs: {
          href: 'javascript:alert(1)',
          src: 'blob:https://app.test/999',
        },
      })],
    ]);

    const unsafeRef = buildMcpReference({
      activeFilePath: 'app/page.client.tsx',
      targetNodeId: 'link-unsafe',
      nodes,
    });
    expect(unsafeRef.href).toBe('https://example.com/p');
    expect(unsafeRef.src).toBe('[redacted]');
    expect(unsafeRef.textContent).not.toContain('base64,AAAA');
    expect(unsafeRef.textContent).not.toContain('blob:https://app.test/123');
    expect(unsafeRef.textContent).toContain('[redacted]');

    const safeRef = buildMcpReference({
      activeFilePath: 'app/page.client.tsx',
      targetNodeId: 'link-safe',
      nodes,
    });
    expect(safeRef.href).toBe('/docs#intro');
    expect(safeRef.src).toBe('/images/hero.png');
    expect(safeRef.textContent).toBe('Read docs');

    const multiRef = buildMcpReference({
      activeFilePath: 'app/page.client.tsx',
      selectedIds: ['link-unsafe', 'link-js'],
      nodes,
    });
    expect(multiRef.nodes?.[0].href).toBe('https://example.com/p');
    expect(multiRef.nodes?.[0].src).toBe('[redacted]');
    expect(multiRef.nodes?.[1].href).toBe('[redacted]');
    expect(multiRef.nodes?.[1].src).toBe('[redacted]');
    expect(multiRef.nodes?.[1].textContent).not.toContain('eyJhbGciOiJIUzI1NiJ9');
  });
});
