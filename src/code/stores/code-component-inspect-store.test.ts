import { describe, it, expect, beforeEach } from 'vitest';
import { createStore } from 'jotai';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import {
  codeComponentInspectContextAtom,
  isVisualCodeComponentModeAtom,
  codeComponentInteractionModeAtom,
  codeComponentLinkedCloneRectsAtom,
} from './code-component-inspect-store';

describe('code-component-inspect-store', () => {
  let store: ReturnType<typeof createStore>;

  beforeEach(() => {
    store = createStore();
  });

  it('reports visual mode active only when activeFilePath matches inspect context', () => {
    expect(store.get(isVisualCodeComponentModeAtom)).toBe(false);
    store.set(activeFilePathAtom, 'components/Gallery.tsx');
    store.set(codeComponentInspectContextAtom, {
      filePath: 'components/Gallery.tsx',
      editability: {
        level: 2,
        reason: 'ok',
        editableElementCount: 5,
        hasCssClasses: true,
        hasCmsBindings: true,
        supportsStructuralReorder: true,
      },
      previewProps: { title: 'Works' },
      artboardWidth: 1200,
      artboardHeight: 'auto',
      interactionMode: 'select',
      activeCloneIndex: 0,
      remountNonce: 0,
    });
    expect(store.get(isVisualCodeComponentModeAtom)).toBe(true);

    store.set(activeFilePathAtom, 'app/page.client.tsx');
    expect(store.get(isVisualCodeComponentModeAtom)).toBe(false);
  });

  it('toggles interactionMode safely and defaults to select when inactive', () => {
    expect(store.get(codeComponentInteractionModeAtom)).toBe('select');
    store.set(codeComponentInteractionModeAtom, 'interact');
    expect(store.get(codeComponentInteractionModeAtom)).toBe('select');
    expect(store.get(codeComponentInspectContextAtom)).toBeNull();

    store.set(codeComponentInspectContextAtom, {
      filePath: 'components/Gallery.tsx',
      editability: {
        level: 2,
        reason: 'ok',
        editableElementCount: 3,
        hasCssClasses: false,
        hasCmsBindings: false,
        supportsStructuralReorder: true,
      },
      previewProps: {},
      artboardWidth: 1200,
      artboardHeight: 'auto',
      interactionMode: 'select',
      activeCloneIndex: 0,
      remountNonce: 0,
    });
    store.set(activeFilePathAtom, 'components/Gallery.tsx');
    store.set(codeComponentInteractionModeAtom, 'interact');
    expect(store.get(codeComponentInteractionModeAtom)).toBe('interact');
    expect(store.get(codeComponentInspectContextAtom)?.interactionMode).toBe('interact');
    // Leaving the component file reverts interactionMode read to 'select'
    store.set(activeFilePathAtom, 'app/page.client.tsx');
    expect(store.get(codeComponentInteractionModeAtom)).toBe('select');
    expect(store.get(codeComponentLinkedCloneRectsAtom).size).toBe(0);
  });
});
