// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { CanvasNode } from '@/code/parsing/parser';
import { getNodeHitsAtPoint } from './node-ops';
import { setActiveBridge, type CanvasBridge } from './canvas-bridge';

const testNodesMap = new Map<string, CanvasNode>();

vi.mock('@/code/stores/store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/code/stores/store')>();
  return {
    ...actual,
    getNodeFromCache: (id: string) => testNodesMap.get(id),
    getNodesSnapshot: () => testNodesMap,
  };
});

function mkNode(overrides: Partial<CanvasNode> & { id: string }): CanvasNode {
  return {
    type: 'div',
    name: 'div',
    parentId: null,
    children: [],
    styles: {},
    attrs: {},
    textContent: '',
    hasMixedContent: false,
    order: 0,
    isCanvasNode: false,
    componentFile: null,
    ...overrides,
  } as CanvasNode;
}

describe('getNodeHitsAtPoint in Visual Code Component render-helper subtrees', () => {
  afterEach(() => {
    testNodesMap.clear();
    setActiveBridge({ rectCache: new Map(), getRect: () => null } as unknown as CanvasBridge);
  });

  it('picks smaller renderItem elements over a deeper disconnected parent column container', () => {
    // Mirrors TattooFaqAccordion:
    // main tree: root -> __cc_9 -> __cc_10 -> __cc_18 (depth 3, 151x242 column)
    // renderItem tree: __cc_0 (depth 0) -> __cc_1 button (depth 1, 151x54) -> __cc_7 answer (depth 2, 151x120)
    const entries: Array<[string, CanvasNode]> = [
      ['root', mkNode({ id: 'root', type: 'section', children: ['__cc_9'] })],
      ['__cc_9', mkNode({ id: '__cc_9', parentId: 'root', children: ['__cc_10'] })],
      ['__cc_10', mkNode({ id: '__cc_10', parentId: '__cc_9', children: ['__cc_18'] })],
      ['__cc_18', mkNode({
        id: '__cc_18',
        parentId: '__cc_10',
        codeEditCaps: { canEditStaticStyles: true, canEditClasses: 'full', canReorderInParent: true, structuralContext: 'static' },
      })],
      ['__cc_0', mkNode({
        id: '__cc_0',
        parentId: null,
        children: ['__cc_1', '__cc_7'],
        codeEditCaps: { canEditStaticStyles: true, canEditClasses: 'full', canReorderInParent: false, structuralContext: 'static' },
      })],
      ['__cc_1', mkNode({
        id: '__cc_1',
        type: 'button',
        parentId: '__cc_0',
        codeEditCaps: { canEditStaticStyles: true, canEditClasses: 'full', canReorderInParent: true, structuralContext: 'static' },
      })],
      ['__cc_7', mkNode({
        id: '__cc_7',
        parentId: '__cc_0',
        codeEditCaps: { canEditStaticStyles: true, canEditClasses: 'full', canReorderInParent: true, structuralContext: 'conditional' },
      })],
    ];
    for (const [k, v] of entries) testNodesMap.set(k, v);

    const rects = new Map<string, DOMRect>([
      ['__cc_18', new DOMRect(644, 335, 151, 242)],
      ['__cc_0', new DOMRect(644, 335, 151, 180)],
      ['__cc_1', new DOMRect(644, 335, 151, 54)],
      ['__cc_7', new DOMRect(644, 395, 151, 120)],
    ]);

    const bridge: Partial<CanvasBridge> & { rectCache: Map<string, DOMRect> } = {
      rectCache: rects,
      getRect: (id: string) => rects.get(id) ?? null,
    };
    setActiveBridge(bridge as CanvasBridge);

    // Click on the question button inside item 0 -> hits __cc_1 instead of __cc_18
    const buttonHits = getNodeHitsAtPoint(680, 355);
    expect(buttonHits[0]?.id).toBe('__cc_1');

    // Click on the opened answer container inside item 0 -> hits __cc_7 instead of __cc_18
    const answerHits = getNodeHitsAtPoint(680, 440);
    expect(answerHits[0]?.id).toBe('__cc_7');
  });
});
