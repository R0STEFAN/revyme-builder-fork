import { describe, it, expect } from 'vitest';
import { createStore } from 'jotai';
import { projectFS } from '@/code/project/project-fs';
import { activeFilePathAtom, activeCodeAtom } from '@/code/project/active-file-store';
import { visibleViewportsAtom } from '@/code/stores/viewport-store';
import { codeComponentInspectContextAtom } from '@/code/stores/code-component-inspect-store';
import { canShowAddVariantAffordance } from './AddVariantUI';
import { canShowVariantConnectionHandle } from './ConnectionHandle';
import { selectLabeledNodeEntries } from '../selection/CanvasNodeNameDisplay';

describe('Code Component variant affordance guards', () => {
  it('hides AddVariantUI in visual code component mode or when @controls directive is present', () => {
    expect(
      canShowAddVariantAffordance({
        isComponentFile: true,
        isTopLevel: true,
        selectedId: 'root',
        isVisualCodeComponentMode: false,
        code: 'const variantConfig = [{ name: "default", label: "Default", x: 0, y: 0 }];',
      }),
    ).toBe(true);

    expect(
      canShowAddVariantAffordance({
        isComponentFile: true,
        isTopLevel: true,
        selectedId: '__cc_0',
        isVisualCodeComponentMode: true,
        code: 'export default function Gallery() { return <section />; }',
      }),
    ).toBe(false);

    expect(
      canShowAddVariantAffordance({
        isComponentFile: true,
        isTopLevel: true,
        selectedId: 'root',
        isVisualCodeComponentMode: false,
        code: '/** @controls { "title": { "type": "text", "label": "Title" } } */\nexport default function Gallery() { return <section />; }',
      }),
    ).toBe(false);
  });

  it('hides ConnectionHandle in visual code component mode or when @controls directive is present', () => {
    const base = {
      isComponent: true,
      isOnVariantElement: true,
      selectedId: 'root',
      isInteracting: false,
      isOnInteractionState: false,
      hasSlotControls: false,
    };

    expect(
      canShowVariantConnectionHandle({
        ...base,
        isVisualCodeComponentMode: false,
        code: 'export default function Card() { return <div />; }',
      }),
    ).toBe(true);

    expect(
      canShowVariantConnectionHandle({
        ...base,
        isVisualCodeComponentMode: true,
        code: 'export default function Gallery() { return <section />; }',
      }),
    ).toBe(false);

    expect(
      canShowVariantConnectionHandle({
        ...base,
        isVisualCodeComponentMode: false,
        code: '/** @controls { "accent": { "type": "color", "label": "Accent" } } */\nexport default function Gallery() { return <section />; }',
      }),
    ).toBe(false);
  });
});

describe('selectLabeledNodeEntries deduplication in visual code component mode', () => {
  it('emits only a single mounted main root label and skips helper-component and secondary roots', () => {
    const nodes = new Map([
      ['__cc_helper', { parentId: null, isCanvasNode: false, codeEditCaps: { structuralContext: 'helper-component' } }],
      ['__cc_early', { parentId: null, isCanvasNode: false, codeEditCaps: { structuralContext: 'static' } }],
      ['__cc_main', { parentId: null, isCanvasNode: false, codeEditCaps: { structuralContext: 'static' } }],
      ['__cc_child', { parentId: '__cc_main', isCanvasNode: false, codeEditCaps: { structuralContext: 'static' } }],
    ]);

    const result = selectLabeledNodeEntries({
      nodes,
      isComponentFile: true,
      isTemplate: false,
      isVisualCodeComponentMode: true,
      vpId: 'desktop',
      visibleViewports: [
        { id: 'desktop' },
        { id: 'tablet' },
      ],
      getNodeRect: (id) => {
        if (id === '__cc_early') return null; // unmounted early-return branch
        if (id === '__cc_main') return { left: 0, right: 800, top: 0, bottom: 600 };
        if (id === '__cc_helper') return { left: 200, right: 240, top: 300, bottom: 340 };
        return null;
      },
      viewportBounds: { width: 1280, height: 800 },
    });

    expect(result).toEqual([{ id: '__cc_main', vpId: 'desktop' }]);
  });

  it('preserves multi-variant labels on design components', () => {
    const nodes = new Map([
      ['card-root', { parentId: null, isCanvasNode: false }],
    ]);

    const result = selectLabeledNodeEntries({
      nodes,
      isComponentFile: true,
      isTemplate: false,
      isVisualCodeComponentMode: false,
      vpId: 'desktop',
      visibleViewports: [
        { id: 'desktop' },
        { id: 'variant-1' },
      ],
    });

    expect(result).toEqual([
      { id: 'card-root', vpId: 'desktop' },
      { id: 'card-root', vpId: 'variant-1' },
    ]);
  });
});

describe('visibleViewportsAtom artboard width switching', () => {
  it('propagates inspectContext.artboardWidth even when a code component has no @controls', () => {
    const store = createStore();
    projectFS.writeFile('components/GalleryNoControls.tsx', 'export default function GalleryNoControls() { return <section />; }');
    store.set(activeFilePathAtom, 'components/GalleryNoControls.tsx');
    store.set(activeCodeAtom, 'export default function GalleryNoControls() { return <section />; }');
    store.set(codeComponentInspectContextAtom, {
      filePath: 'components/GalleryNoControls.tsx',
      editability: {
        level: 2,
        reason: 'ok',
        editableElementCount: 2,
        hasCssClasses: false,
        hasCmsBindings: false,
        supportsStructuralReorder: true,
      },
      previewProps: {},
      artboardWidth: 470,
      artboardHeight: 'auto',
      interactionMode: 'select',
      activeCloneIndex: 0,
      remountNonce: 0,
    });

    expect(store.get(visibleViewportsAtom)[0]?.width).toBe(470);

    store.set(codeComponentInspectContextAtom, (prev) => (prev ? { ...prev, artboardWidth: 810 } : prev));
    expect(store.get(visibleViewportsAtom)[0]?.width).toBe(810);

    store.set(codeComponentInspectContextAtom, (prev) => (prev ? { ...prev, artboardWidth: 390 } : prev));
    expect(store.get(visibleViewportsAtom)[0]?.width).toBe(390);
  });
});
