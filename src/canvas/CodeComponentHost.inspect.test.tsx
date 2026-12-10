// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { render, act } from '@testing-library/react';
import { Provider, createStore } from 'jotai';

const mockBridge = {
  getRect: vi.fn(() => null),
  getChildRects: vi.fn(() => []),
  getComputedValue: vi.fn(() => ''),
  getComputedValues: vi.fn(() => ({})),
  captureElement: vi.fn(async () => null),
  getViewportSummaryAsync: vi.fn(async () => []),
  getContainerRect: vi.fn(() => null),
  getElementIdsAtPoint: vi.fn(() => []),
  resolveCodeComponentLocAtPointAsync: vi.fn(async () => null),
  patchStyles: vi.fn(),
  patchAttrsAndStyles: vi.fn(),
  setInnerHTML: vi.fn(),
  setAttribute: vi.fn(),
  injectCSS: vi.fn(),
  removeCSS: vi.fn(),
  setCanvasTokensCSS: vi.fn(),
  setCanvasClassesCSS: vi.fn(),
  setLiveSelectorCSS: vi.fn(),
  getIframeDocument: vi.fn(() => null),
  loadFontInIframe: vi.fn(),
  setRuntimeContext: vi.fn(),
  mountCodeComponent: vi.fn(),
  mountCodeComponentsBatch: vi.fn(),
  unmountCodeComponent: vi.fn(),
  mountCodeComponentInspector: vi.fn(),
  unmountCodeComponentInspector: vi.fn(),
  setCodeComponentInteractMode: vi.fn(),
  patchCodeComponentLiveStyles: vi.fn(),
  clearCodeComponentLiveStyles: vi.fn(),
  onCodeComponentLinkedClones: null as ((clones: Map<string, DOMRect[]>) => void) | null,
};

vi.mock('@/canvas/canvas-bridge', () => ({
  getCanvasBridge: () => mockBridge,
}));

vi.mock('@/canvas/node-ops', () => ({
  getContentRoot: () => document.createElement('div'),
}));

vi.mock('@/shared/debug-trace', () => ({
  trace: { action: vi.fn(), fn: vi.fn(), dom: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

import { projectFS } from '@/code/project/project-fs';
import { activeFilePathAtom, activeCodeAtom } from '@/code/project/active-file-store';
import { selectedIdsAtom } from '@/code/stores/store';
import {
  codeComponentInspectContextAtom,
  codeComponentInteractionModeAtom,
  codeComponentLinkedCloneRectsAtom,
  type CodeComponentInspectContext,
} from '@/code/stores/code-component-inspect-store';
import CodeComponentHost from './CodeComponentHost';

const GALLERY_CODE = `/** @controls { "title": { "type": "text", "default": "Works" } } */
export default function Gallery({ title = 'Works' }) {
  return (
    <section style={{ padding: '24px' }}>
      <h2>{title}</h2>
    </section>
  );
}
`;

const GALLERY_CODE_WITH_DATA_ID = `/** @controls { "title": { "type": "text", "default": "Works" } } */
export default function Gallery({ title = 'Works' }) {
  return (
    <section data-id="cc-promoted" style={{ padding: '32px' }}>
      <h2>{title}</h2>
    </section>
  );
}
`;

function makeInspectContext(overrides: Partial<CodeComponentInspectContext> = {}): CodeComponentInspectContext {
  return {
    filePath: 'components/Gallery.tsx',
    editability: {
      level: 2,
      reason: 'full-visual-and-structural-editability',
      editableElementCount: 2,
      hasCssClasses: false,
      hasCmsBindings: false,
      supportsStructuralReorder: true,
    },
    previewProps: { title: 'My Works' },
    artboardWidth: 1120,
    artboardHeight: 'auto',
    interactionMode: 'select',
    activeCloneIndex: 0,
    remountNonce: 0,
    ...overrides,
  };
}

describe('CodeComponentHost Visual Code Component Mode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBridge.onCodeComponentLinkedClones = null;
    for (const f of projectFS.listFiles()) {
      projectFS.deleteFile(f);
    }
  });

  it('mounts the live code component inspector when active and skips mountCodeComponentsBatch', () => {
    projectFS.writeFile('components/Gallery.tsx', GALLERY_CODE);
    const store = createStore();
    store.set(activeFilePathAtom, 'components/Gallery.tsx');
    store.set(codeComponentInspectContextAtom, makeInspectContext());

    render(
      <Provider store={store}>
        <CodeComponentHost />
      </Provider>,
    );

    expect(mockBridge.mountCodeComponentInspector).toHaveBeenCalledTimes(1);
    expect(mockBridge.mountCodeComponentInspector).toHaveBeenCalledWith(
      GALLERY_CODE,
      { title: 'My Works' },
      1120,
      'select',
      0,
      0,
    );
    expect(mockBridge.mountCodeComponentsBatch).not.toHaveBeenCalled();
  });

  it('toggles interactionMode via setCodeComponentInteractMode without remounting React state', () => {
    projectFS.writeFile('components/Gallery.tsx', GALLERY_CODE);
    const store = createStore();
    store.set(activeFilePathAtom, 'components/Gallery.tsx');
    store.set(codeComponentInspectContextAtom, makeInspectContext({ interactionMode: 'select' }));

    render(
      <Provider store={store}>
        <CodeComponentHost />
      </Provider>,
    );

    expect(mockBridge.mountCodeComponentInspector).toHaveBeenCalledTimes(1);

    act(() => {
      store.set(codeComponentInteractionModeAtom, 'interact');
    });

    expect(mockBridge.setCodeComponentInteractMode).toHaveBeenCalledTimes(1);
    expect(mockBridge.setCodeComponentInteractMode).toHaveBeenCalledWith('interact');
    // Must not call mountCodeComponentInspector again or unmount
    expect(mockBridge.mountCodeComponentInspector).toHaveBeenCalledTimes(1);
    expect(mockBridge.unmountCodeComponentInspector).not.toHaveBeenCalled();
  });

  it('remaps vanished selectedId back to matching ephemeralAstId on undo after lazy data-id promotion', () => {
    projectFS.writeFile('components/Gallery.tsx', GALLERY_CODE_WITH_DATA_ID);
    const store = createStore();
    store.set(activeFilePathAtom, 'components/Gallery.tsx');
    store.set(codeComponentInspectContextAtom, makeInspectContext());
    store.set(selectedIdsAtom, ['cc-promoted']);

    render(
      <Provider store={store}>
        <CodeComponentHost />
      </Provider>,
    );

    expect(store.get(selectedIdsAtom)).toEqual(['cc-promoted']);

    // Simulate undo back to the source without data-id="cc-promoted"
    act(() => {
      store.set(activeCodeAtom, GALLERY_CODE);
    });

    expect(store.get(selectedIdsAtom)).toEqual(['__cc_0']);
  });

  it('forwards linked clone rects and calls unmountCodeComponentInspector when leaving inspect mode', () => {
    projectFS.writeFile('components/Gallery.tsx', GALLERY_CODE);
    projectFS.writeFile('app/page.client.tsx', 'export default function Page() { return <div data-id="root" />; }');
    const store = createStore();
    store.set(activeFilePathAtom, 'components/Gallery.tsx');
    store.set(codeComponentInspectContextAtom, makeInspectContext());

    render(
      <Provider store={store}>
        <CodeComponentHost />
      </Provider>,
    );

    const sampleClones = new Map([['__cc_0', [new DOMRect(10, 20, 100, 40)]]]);
    act(() => {
      mockBridge.onCodeComponentLinkedClones?.(sampleClones);
    });
    expect(store.get(codeComponentLinkedCloneRectsAtom)).toBe(sampleClones);

    act(() => {
      store.set(codeComponentInspectContextAtom, null);
      store.set(activeFilePathAtom, 'app/page.client.tsx');
    });

    expect(mockBridge.unmountCodeComponentInspector).toHaveBeenCalledTimes(1);
    expect(store.get(codeComponentLinkedCloneRectsAtom).size).toBe(0);
  });
});
