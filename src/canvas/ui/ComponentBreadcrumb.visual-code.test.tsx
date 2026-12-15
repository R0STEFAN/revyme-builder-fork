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

  it('updates artboardWidth across page START-model presets and remembers initial instance width', () => {
    const store = createStore();
    store.set(activeFilePathAtom, 'components/Gallery.tsx');
    store.set(componentBreadcrumbAtom, ['app/page.client.tsx']);
    store.set(codeComponentInspectContextAtom, makeInspectContext({ artboardWidth: 640 }));

    const { getByTestId } = render(
      <Provider store={store}><ComponentBreadcrumb /></Provider>,
    );

    const select = getByTestId('visual-code-width-select') as HTMLSelectElement;

    fireEvent.change(select, { target: { value: 'vp:tablet' } });
    expect(store.get(codeComponentInspectContextAtom)?.artboardWidth).toBe(810);
    expect(store.get(codeComponentInspectContextAtom)?.activeBreakpointWidth).toBe(1199);

    fireEvent.change(select, { target: { value: 'vp:mobile' } });
    expect(store.get(codeComponentInspectContextAtom)?.artboardWidth).toBe(390);
    expect(store.get(codeComponentInspectContextAtom)?.activeBreakpointWidth).toBe(809);

    fireEvent.change(select, { target: { value: 'vp:desktop' } });
    expect(store.get(codeComponentInspectContextAtom)?.artboardWidth).toBe(1200);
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
    expect(opt680?.textContent).toContain('Editable');
    expect(queryByTestId('visual-code-bp-scope')).toBeNull();
    expect(getByTestId('visual-code-base-scope').textContent).toContain('Edits: Base');

    fireEvent.change(select, { target: { value: 'bp:680' } });
    expect(store.get(codeComponentInspectContextAtom)?.artboardWidth).toBe(680);
    expect(store.get(codeComponentInspectContextAtom)?.activeBreakpointWidth).toBe(680);
    expect(getByTestId('visual-code-bp-scope').textContent).toContain('680px');
    expect(queryByTestId('visual-code-base-scope')).toBeNull();
  });

  it('resolves project @canvas Mobile (420px → ≤809px) and keeps custom 810/390 CSS breakpoints separate', () => {
    const store = createStore();
    vi.spyOn(projectFS, 'readFile').mockImplementation((p: string) => {
      if (p === 'app/page.client.tsx') {
        return `/** @canvas {
  "viewports": [
    { "id": "desktop", "label": "Desktop", "width": 1200, "isPrimary": true, "order": 0 },
    { "id": "tablet", "label": "Tablet", "width": 1199, "designWidth": 810, "isPrimary": false, "order": 1 },
    { "id": "mobile", "label": "Mobile", "width": 809, "designWidth": 420, "isPrimary": false, "order": 2 }
  ]
} */\nexport default function Home() { return <div />; }`;
      }
      if (p === 'app/globals.css') {
        return [
          '@media (max-width: 1199px) { .tz-editorial { padding: 24px; } }',
          '@media (max-width: 810px) { .tz-hero-portrait-stage { height: 430px; } }',
          '@media (max-width: 390px) { .tz-hero-h1 { font-size: 32px; } }',
        ].join('\n');
      }
      if (p === 'components/TattooHeroStage.tsx') {
        return 'export default function TattooHeroStage() { return <div className="tz-editorial tz-hero-portrait-stage tz-hero-h1" />; }';
      }
      return null;
    });
    store.set(activeFilePathAtom, 'components/TattooHeroStage.tsx');
    store.set(componentBreadcrumbAtom, ['app/page.client.tsx']);
    store.set(codeComponentInspectContextAtom, makeInspectContext({ filePath: 'components/TattooHeroStage.tsx', artboardWidth: 1200 }));

    const { getByTestId } = render(
      <Provider store={store}><ComponentBreadcrumb /></Provider>,
    );

    const select = getByTestId('visual-code-width-select') as HTMLSelectElement;
    const optTablet = Array.from(select.options).find((o) => o.value === 'vp:tablet');
    const optMobile = Array.from(select.options).find((o) => o.value === 'vp:mobile');
    const optCss810 = Array.from(select.options).find((o) => o.value === 'bp:810');
    const optCss390 = Array.from(select.options).find((o) => o.value === 'bp:390');
    const optDup1199 = Array.from(select.options).find((o) => o.value === 'bp:1199');

    expect(optTablet?.textContent).toContain('810px');
    expect(optTablet?.textContent).toContain('1199px');
    expect(optTablet?.textContent).toContain('in code');
    expect(optMobile?.textContent).toContain('420px');
    expect(optMobile?.textContent).toContain('809px');
    expect(optCss810?.textContent).toContain('810px');
    expect(optCss390?.textContent).toContain('390px');
    expect(optDup1199).toBeUndefined();

    fireEvent.change(select, { target: { value: 'vp:mobile' } });
    expect(store.get(codeComponentInspectContextAtom)?.artboardWidth).toBe(420);
    expect(store.get(codeComponentInspectContextAtom)?.activeBreakpointWidth).toBe(809);
    expect(getByTestId('visual-code-bp-scope').textContent).toContain('809px');
  });

  it('groups editable vs read-only min-width breakpoints and warns that min-width preview edits apply to Base', () => {
    const store = createStore();
    vi.spyOn(projectFS, 'readFile').mockImplementation((p: string) => {
      if (p === 'app/page.client.tsx') return 'export default function Home() { return <div />; }';
      if (p === 'components/Gallery.tsx') {
        return [
          'export default function Gallery() {',
          '  return (<><style>{`@media (min-width: 768px) { .card { gap: 24px; } } @media (max-width: 1199px) { .card { gap: 12px; } }`}</style><div className="card" /></>);',
          '}',
        ].join('\n');
      }
      return null;
    });
    store.set(activeFilePathAtom, 'components/Gallery.tsx');
    store.set(componentBreadcrumbAtom, ['app/page.client.tsx']);
    store.set(codeComponentInspectContextAtom, makeInspectContext({ artboardWidth: 640 }));

    const { getByTestId, queryByTestId } = render(
      <Provider store={store}><ComponentBreadcrumb /></Provider>,
    );

    const select = getByTestId('visual-code-width-select') as HTMLSelectElement;
    const optTablet = Array.from(select.options).find((o) => o.value === 'vp:tablet');
    const optMobile = Array.from(select.options).find((o) => o.value === 'vp:mobile');
    const optMin768 = Array.from(select.options).find((o) => o.value === 'bp-min:768');

    expect(optTablet?.textContent).toContain('in code');
    expect(optMobile?.textContent).toContain('new');
    expect(optMin768?.textContent).toContain('Preview only');
    expect((optMin768?.parentElement as HTMLOptGroupElement | null)?.label).toContain('read-only');

    fireEvent.change(select, { target: { value: 'bp-min:768' } });
    expect(store.get(codeComponentInspectContextAtom)?.artboardWidth).toBe(768);
    expect(store.get(codeComponentInspectContextAtom)?.activeBreakpointWidth).toBeNull();
    expect(queryByTestId('visual-code-bp-scope')).toBeNull();
    expect(queryByTestId('visual-code-base-scope')).toBeNull();
    expect(getByTestId('visual-code-preview-only-scope').textContent).toContain('768px');
    expect(getByTestId('visual-code-preview-only-scope').textContent).toContain('Edits → Base');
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
