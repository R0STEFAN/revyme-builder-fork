// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, fireEvent, cleanup, act } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import {
  codeComponentInspectContextAtom,
  codeComponentInteractionModeAtom,
} from '@/code/stores/code-component-inspect-store';
import BottomToolbar from './BottomToolbar';

describe('BottomToolbar Interact toggle', () => {
  afterEach(() => {
    cleanup();
  });

  it('is hidden on regular pages and toggles Select <-> Interact in Visual Code Component Mode', () => {
    const store = createStore();
    store.set(activeFilePathAtom, 'app/page.client.tsx');
    const { queryByTestId, rerender } = render(
      <Provider store={store}><BottomToolbar /></Provider>,
    );
    expect(queryByTestId('bottom-interact-toggle')).toBeNull();

    act(() => {
      store.set(activeFilePathAtom, 'components/Gallery.tsx');
      store.set(codeComponentInspectContextAtom, {
        filePath: 'components/Gallery.tsx',
        editability: {
          level: 2,
          reason: 'ok',
          editableElementCount: 6,
          hasCssClasses: true,
          hasCmsBindings: true,
          supportsStructuralReorder: true,
        },
        previewProps: {},
        artboardWidth: 1200,
        artboardHeight: 'auto',
        interactionMode: 'select',
        activeCloneIndex: 0,
        remountNonce: 0,
      });
    });
    rerender(<Provider store={store}><BottomToolbar /></Provider>);

    const toggle = queryByTestId('bottom-interact-toggle')!;
    expect(toggle).toBeTruthy();
    expect(store.get(codeComponentInteractionModeAtom)).toBe('select');

    fireEvent.click(toggle);
    expect(store.get(codeComponentInteractionModeAtom)).toBe('interact');

    fireEvent.click(toggle);
    expect(store.get(codeComponentInteractionModeAtom)).toBe('select');
  });
});
