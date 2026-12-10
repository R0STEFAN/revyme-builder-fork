// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest';
import { render, fireEvent, cleanup, act } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { activeFilePathAtom, componentBreadcrumbAtom } from '@/code/project/active-file-store';
import {
  codeComponentInspectContextAtom,
  type CodeComponentInspectContext,
} from '@/code/stores/code-component-inspect-store';
import { componentEditorFileAtom } from '@/code/stores/component-editor-store';
import { projectFS } from '@/code/project/project-fs';
import { cameraStash } from '@/canvas/transform';
import ComponentBreadcrumb from './ComponentBreadcrumb';

function makeInspectContext(overrides: Partial<CodeComponentInspectContext> = {}): CodeComponentInspectContext {
  return {
    filePath: 'components/Gallery.tsx',
    editability: {
      level: 2,
      reason: 'ok',
      editableElementCount: 6,
      hasCssClasses: true,
      hasCmsBindings: false,
      supportsStructuralReorder: true,
    },
    previewProps: {},
    artboardWidth: 640,
    artboardHeight: 'auto',
    interactionMode: 'select',
    activeCloneIndex: 0,
    remountNonce: 0,
    ...overrides,
  };
}

describe('ComponentBreadcrumb Visual Code Component Mode controls', () => {
  beforeEach(() => {
    vi.spyOn(projectFS, 'readFile').mockImplementation((p: string) => {
      if (p === 'app/page.client.tsx') return 'export default function Home() { return <div />; }';
      if (p === 'components/Gallery.tsx') return 'export default function Gallery() { return <div />; }';
      return null;
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('opens Code Editor when clicking Code in [Visual | Code] switch', () => {
    const store = createStore();
    store.set(activeFilePathAtom, 'components/Gallery.tsx');
    store.set(componentBreadcrumbAtom, ['app/page.client.tsx']);
    store.set(codeComponentInspectContextAtom, makeInspectContext());

    const { getByTestId } = render(
      <Provider store={store}><ComponentBreadcrumb /></Provider>,
    );

    expect(getByTestId('visual-code-mode-visual')).toBeTruthy();
    const codeBtn = getByTestId('visual-code-mode-code');
    fireEvent.click(codeBtn);
    expect(store.get(componentEditorFileAtom)).toBe('components/Gallery.tsx');
  });

  it('updates artboardWidth across presets and remembers initial instance width', () => {
    const store = createStore();
    store.set(activeFilePathAtom, 'components/Gallery.tsx');
    store.set(componentBreadcrumbAtom, ['app/page.client.tsx']);
    store.set(codeComponentInspectContextAtom, makeInspectContext({ artboardWidth: 640 }));

    const { getByTestId } = render(
      <Provider store={store}><ComponentBreadcrumb /></Provider>,
    );

    const select = getByTestId('visual-code-width-select') as HTMLSelectElement;

    fireEvent.change(select, { target: { value: '810' } });
    expect(store.get(codeComponentInspectContextAtom)?.artboardWidth).toBe(810);
    expect(store.get(codeComponentInspectContextAtom)?.activeBreakpointWidth).toBe(810);

    fireEvent.change(select, { target: { value: '390' } });
    expect(store.get(codeComponentInspectContextAtom)?.artboardWidth).toBe(390);
    expect(store.get(codeComponentInspectContextAtom)?.activeBreakpointWidth).toBe(390);

    fireEvent.change(select, { target: { value: '1280' } });
    expect(store.get(codeComponentInspectContextAtom)?.artboardWidth).toBe(1280);
    expect(store.get(codeComponentInspectContextAtom)?.activeBreakpointWidth).toBeNull();

    fireEvent.change(select, { target: { value: 'instance' } });
    expect(store.get(codeComponentInspectContextAtom)?.artboardWidth).toBe(640);
    expect(store.get(codeComponentInspectContextAtom)?.activeBreakpointWidth).toBeNull();
  });

  it('surfaces component/globals CSS breakpoints in dropdown and activates breakpoint edit scope', () => {
    const store = createStore();
    vi.spyOn(projectFS, 'readFile').mockImplementation((p: string) => {
      if (p === 'app/page.client.tsx') return 'export default function Home() { return <div />; }';
      if (p === 'app/globals.css') {
        return '@media (max-width: 680px) { .archive-lightbox-card { grid-template-columns: 1fr; } }';
      }
      if (p === 'components/Gallery.tsx') {
        return 'export default function Gallery() { return <div className="archive-lightbox-card" />; }';
      }
      return null;
    });
    store.set(activeFilePathAtom, 'components/Gallery.tsx');
    store.set(componentBreadcrumbAtom, ['app/page.client.tsx']);
    store.set(codeComponentInspectContextAtom, makeInspectContext({ artboardWidth: 470 }));

    const { getByTestId, queryByTestId } = render(
      <Provider store={store}><ComponentBreadcrumb /></Provider>,
    );

    const select = getByTestId('visual-code-width-select') as HTMLSelectElement;
    const opt680 = Array.from(select.options).find((o) => o.value === 'bp:680');
    expect(opt680).toBeTruthy();
    expect(opt680?.textContent).toContain('680px');
    expect(queryByTestId('visual-code-bp-scope')).toBeNull();

    fireEvent.change(select, { target: { value: 'bp:680' } });
    expect(store.get(codeComponentInspectContextAtom)?.artboardWidth).toBe(680);
    expect(store.get(codeComponentInspectContextAtom)?.activeBreakpointWidth).toBe(680);
    expect(getByTestId('visual-code-bp-scope').textContent).toContain('680px');
  });

  it('increments remountNonce when clicking Reset State', () => {
    const store = createStore();
    store.set(activeFilePathAtom, 'components/Gallery.tsx');
    store.set(componentBreadcrumbAtom, ['app/page.client.tsx']);
    store.set(codeComponentInspectContextAtom, makeInspectContext({ remountNonce: 0 }));

    const { getByTestId } = render(
      <Provider store={store}><ComponentBreadcrumb /></Provider>,
    );

    const resetBtn = getByTestId('visual-code-reset-state');
    fireEvent.click(resetBtn);
    expect(store.get(codeComponentInspectContextAtom)?.remountNonce).toBe(1);

    fireEvent.click(resetBtn);
    expect(store.get(codeComponentInspectContextAtom)?.remountNonce).toBe(2);
  });

  it('renders "Styles only" badge only when editability.level === 1', () => {
    const store = createStore();
    store.set(activeFilePathAtom, 'components/Gallery.tsx');
    store.set(componentBreadcrumbAtom, ['app/page.client.tsx']);
    store.set(codeComponentInspectContextAtom, makeInspectContext({
      editability: {
        level: 2,
        reason: 'ok',
        editableElementCount: 4,
        hasCssClasses: true,
        hasCmsBindings: false,
        supportsStructuralReorder: true,
      },
    }));

    const { queryByText, rerender } = render(
      <Provider store={store}><ComponentBreadcrumb /></Provider>,
    );
    expect(queryByText('Styles only')).toBeNull();

    act(() => {
      store.set(codeComponentInspectContextAtom, makeInspectContext({
        editability: {
          level: 1,
          reason: 'Dynamic JSX tree',
          editableElementCount: 2,
          hasCssClasses: true,
          hasCmsBindings: false,
          supportsStructuralReorder: false,
        },
      }));
    });
    rerender(<Provider store={store}><ComponentBreadcrumb /></Provider>);
    expect(queryByText('Styles only')).toBeTruthy();
  });

  it('resets codeComponentInspectContextAtom to null on exit navigation via switchWithZoom', () => {
    const store = createStore();
    store.set(activeFilePathAtom, 'components/Gallery.tsx');
    store.set(componentBreadcrumbAtom, ['app/page.client.tsx']);
    store.set(codeComponentInspectContextAtom, makeInspectContext({ interactionMode: 'interact' }));
    vi.spyOn(cameraStash, 'get').mockReturnValue({ x: 0, y: 0, scale: 1 });

    const { getByText } = render(
      <Provider store={store}><ComponentBreadcrumb /></Provider>,
    );

    fireEvent.click(getByText('Home'));
    expect(store.get(codeComponentInspectContextAtom)).toBeNull();
    expect(store.get(activeFilePathAtom)).toBe('app/page.client.tsx');
  });
});
