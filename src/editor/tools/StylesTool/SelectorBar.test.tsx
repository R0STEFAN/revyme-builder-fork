import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import React from 'react';
import { SelectorBar } from './SelectorBar';
import { styleTargetAtom, styleStatePreviewAtom } from '@/code/stores/style-target-store';
import { stableCodeAtom, codeAtom, nodesAtom } from '@/code/stores/store';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import { codeComponentInspectContextAtom } from '@/code/stores/code-component-inspect-store';
import { resetProjectFS } from '@/code/project/project-fs';
import { activeLocaleAtom } from '@/code/stores/locale-store';
import { setActiveBridge, type CanvasBridge } from '@/canvas/canvas-bridge';

const { queueMutationMock, mockState } = vi.hoisted(() => ({
  queueMutationMock: vi.fn(),
  mockState: { override: null as Record<string, any> | null },
}));

vi.mock('@/code/mutation/mutation-queue', async (orig) => {
  const actual = await orig<typeof import('@/code/mutation/mutation-queue')>();
  return { ...actual, queueMutation: (...args: any[]) => queueMutationMock(...args) };
});

vi.mock('../../controls/ControlProvider', () => ({
  useControl: () =>
    mockState.override ?? {
      nodeId: 'card-1',
      node: {
        id: 'card-1',
        type: 'div',
        name: 'Card',
        className: 'hero-card glass',
        classList: ['hero-card', 'glass'],
        styles: { padding: '24px' },
        children: [],
        parentId: 'root',
      },
      styles: { padding: '24px' },
      styleTarget: { kind: 'inline' },
      setStyleTarget: vi.fn(),
    },
}));

describe('SelectorBar', () => {
  let bridgeStub: Partial<CanvasBridge>;

  beforeEach(() => {
    mockState.override = null;
    queueMutationMock.mockReset();
    bridgeStub = {
      setAttribute: vi.fn(),
      setLiveSelectorCSS: vi.fn(),
      patchStyles: vi.fn(),
    };
    setActiveBridge(bridgeStub as CanvasBridge);
    resetProjectFS(
      new Map([
        ['app/globals.css', '.hero-card { padding: 24px; }\n.hero-card:hover { opacity: 0.9; }\n.btn-primary { color: #fff; }\n'],
        [
          'app/page.client.tsx',
          `'use client';
export default function Page() {
  return (
    <div data-id="root" style={{ width: '100%' }}>
      <div data-id="card-1" className="hero-card glass" style={{ padding: '24px' }}>
        <img data-id="img-1" className="card-thumb" src="/a.png" />
      </div>
      <div data-id="card-2" className="hero-card" />
    </div>
  );
}`,
        ],
        ['i18n/config.json', JSON.stringify({ defaultLocale: 'en', locales: [{ code: 'en', label: 'English' }, { code: 'uk', label: 'Ukrainian' }] })],
      ]),
    );
  });

  function setupStore() {
    const store = createStore();
    store.set(activeFilePathAtom, 'app/page.client.tsx');
    store.set(
      stableCodeAtom,
      `'use client';
export default function Page() {
  return (
    <div data-id="root" style={{ width: '100%' }}>
      <div data-id="card-1" className="hero-card glass" style={{ padding: '24px' }}>
        <img data-id="img-1" className="card-thumb" src="/a.png" />
      </div>
      <div data-id="card-2" className="hero-card" />
    </div>
  );
}`,
    );
    store.get(nodesAtom);
    return store;
  }

  it('renders Inline chip, class chips, add-class input, and state tabs', () => {
    const store = setupStore();
    render(
      <Provider store={store}>
        <SelectorBar />
      </Provider>,
    );

    expect(screen.getByRole('button', { name: /Inline/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /\.hero-card/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /\.glass/i })).toBeTruthy();
    expect(screen.getByPlaceholderText(/Add class/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: ':hover' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '::before' })).toBeTruthy();
  });

  it('selects a class and toggles :hover state on click', () => {
    const store = setupStore();
    render(
      <Provider store={store}>
        <SelectorBar />
      </Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /\.hero-card/i }));
    expect(store.get(styleTargetAtom)).toMatchObject({ kind: 'class', classes: ['hero-card'] });

    fireEvent.click(screen.getByRole('button', { name: ':hover' }));
    expect(store.get(styleTargetAtom)).toMatchObject({ kind: 'class', classes: ['hero-card'], pseudo: 'hover' });
  });

  it('supports Shift+click combo class selection preserving node.classList order and removing classes via ×', () => {
    const store = setupStore();
    render(
      <Provider store={store}>
        <SelectorBar />
      </Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /\.glass/i }));
    expect(store.get(styleTargetAtom)).toMatchObject({ kind: 'class', classes: ['glass'] });

    fireEvent.click(screen.getByRole('button', { name: /\.hero-card/i }), { shiftKey: true });
    expect(store.get(styleTargetAtom)).toMatchObject({ kind: 'class', classes: ['hero-card', 'glass'] });

    fireEvent.click(screen.getByRole('button', { name: /Remove class hero-card/i }));
    expect(queueMutationMock).toHaveBeenCalledWith({
      type: 'setNodeClasses',
      nodeId: 'card-1',
      className: 'glass',
    });
  });

  it('validates + Add class, creates empty rule with keepEmpty, and activates it on Enter', () => {
    const store = setupStore();
    render(
      <Provider store={store}>
        <SelectorBar />
      </Provider>,
    );

    const input = screen.getByPlaceholderText(/Add class/i);
    fireEvent.change(input, { target: { value: '123-invalid' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(queueMutationMock).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: 'featured-card' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(queueMutationMock).toHaveBeenCalledWith({
      type: 'setNodeClasses',
      nodeId: 'card-1',
      className: 'hero-card glass featured-card',
    });
    expect(queueMutationMock).toHaveBeenCalledWith({
      type: 'updateClassRule',
      filePath: 'app/globals.css',
      selector: '.featured-card',
      styles: {},
      keepEmpty: true,
    });
    expect(store.get(styleTargetAtom)).toMatchObject({
      kind: 'class',
      classes: ['featured-card'],
      filePath: 'app/globals.css',
    });
  });

  it('shows fuzzy suggestions from projectClassNamesAtom, element count tooltip, and sub-selector picker', () => {
    const store = setupStore();
    mockState.override = {
      nodeId: 'card-1',
      node: {
        id: 'card-1',
        type: 'div',
        name: 'Card',
        className: 'hero-card glass',
        classList: ['hero-card', 'glass'],
        classNameExpression: 'active ? "hero-card" : "card"',
        styles: { padding: '24px' },
        children: ['img-1'],
        parentId: 'root',
      },
      styles: { padding: '24px' },
      styleTarget: { kind: 'inline' },
      setStyleTarget: vi.fn(),
    };

    render(
      <Provider store={store}>
        <SelectorBar />
      </Provider>,
    );

    expect(screen.getByText(/Dynamic classes/i)).toBeTruthy();
    const heroBtn = screen.getByRole('button', { name: /\.hero-card/i });
    expect(heroBtn.getAttribute('title')).toContain('Affects 2 elements on this page');

    const input = screen.getByPlaceholderText(/Add class/i);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'btn' } });
    expect(screen.getByRole('button', { name: /\.btn-primary/i })).toBeTruthy();

    fireEvent.click(heroBtn);
    const subSelect = screen.getByLabelText(/Sub-selector/i) as HTMLSelectElement;
    expect(Array.from(subSelect.options).map((o) => o.value)).toContain('> img');
    fireEvent.change(subSelect, { target: { value: '> img' } });
    expect(store.get(styleTargetAtom)).toMatchObject({
      kind: 'class',
      classes: ['hero-card'],
      descendant: '> img',
    });
  });

  it('toggles data-hover-preview via getCanvasBridge().setAttribute and supports secondary locale langScoped toggle', () => {
    const store = setupStore();
    store.set(activeLocaleAtom, 'uk');
    store.set(styleStatePreviewAtom, true);

    render(
      <Provider store={store}>
        <SelectorBar />
      </Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /\.hero-card/i }));
    expect(screen.getByText(/Global class — applies to all locales/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('checkbox', { name: /uk/i }));
    expect(store.get(styleTargetAtom)).toMatchObject({
      kind: 'class',
      classes: ['hero-card'],
      langScoped: true,
    });

    fireEvent.click(screen.getByRole('button', { name: ':hover' }));
    expect(bridgeStub.setAttribute).toHaveBeenCalledWith('card-1', '', 'data-hover-preview', 'true');
  });

  it('opens Inline actions dropdown and converts inline + responsive + pseudo styles into a new class', () => {
    const store = setupStore();
    const pageWithOverrides = `'use client';
export default function Page() {
  return (
    <>
      <style>{\`
        @media (max-width: 810px) {
          [data-id="card-1"] { padding: 16px !important; }
        }
        [data-id="card-1"]:hover { opacity: 0.85; }
      \`}</style>
      <div data-id="root" style={{ width: '100%' }}>
        <div data-id="card-1" className="hero-card glass" style={{ padding: '24px' }} />
      </div>
    </>
  );
}`;
    store.set(stableCodeAtom, pageWithOverrides);
    store.set(codeAtom, pageWithOverrides);

    render(
      <Provider store={store}>
        <SelectorBar />
      </Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /Element style actions/i }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Convert to class/i }));

    const nameInput = screen.getByLabelText(/Convert to class name/i);
    fireEvent.change(nameInput, { target: { value: 'converted-card' } });
    fireEvent.keyDown(nameInput, { key: 'Enter' });

    expect(queueMutationMock).toHaveBeenCalledWith({
      type: 'updateClassRule',
      filePath: 'app/globals.css',
      selector: '.converted-card',
      styles: { padding: '24px' },
      keepEmpty: true,
    });
    expect(queueMutationMock).toHaveBeenCalledWith({
      type: 'updateClassRule',
      filePath: 'app/globals.css',
      selector: '.converted-card',
      vpWidth: 810,
      styles: { padding: '16px' },
    });
    expect(queueMutationMock).toHaveBeenCalledWith({
      type: 'updateClassRule',
      filePath: 'app/globals.css',
      selector: '.converted-card:hover',
      styles: { opacity: '0.85' },
    });
    expect(queueMutationMock).toHaveBeenCalledWith({
      type: 'updateStyles',
      nodeId: 'card-1',
      styles: { padding: '' },
    });
    expect(queueMutationMock).toHaveBeenCalledWith({
      type: 'clearContainerStyles',
      nodeId: 'card-1',
    });
    expect(queueMutationMock).toHaveBeenCalledWith({
      type: 'updatePseudoStyle',
      nodeId: 'card-1',
      pseudo: 'hover',
      styles: {},
    });
    expect(queueMutationMock).toHaveBeenCalledWith({
      type: 'setNodeClasses',
      nodeId: 'card-1',
      className: 'hero-card glass converted-card',
    });
    expect(store.get(styleTargetAtom)).toMatchObject({
      kind: 'class',
      classes: ['converted-card'],
      filePath: 'app/globals.css',
    });
  });

  it('clears all inline, responsive, and pseudo styles via Clear styles menu item', () => {
    const store = setupStore();
    store.set(
      codeAtom,
      `'use client';
export default function Page() {
  return (
    <>
      <style>{\`@media (max-width: 810px) { [data-id="card-1"] { padding: 16px !important; } }\`}</style>
      <div data-id="root">
        <div data-id="card-1" style={{ padding: '24px' }} />
      </div>
    </>
  );
}`,
    );

    render(
      <Provider store={store}>
        <SelectorBar />
      </Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /Element style actions/i }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Clear styles/i }));

    expect(queueMutationMock).toHaveBeenCalledWith({
      type: 'updateStyles',
      nodeId: 'card-1',
      styles: { padding: '' },
    });
    expect(queueMutationMock).toHaveBeenCalledWith({
      type: 'clearContainerStyles',
      nodeId: 'card-1',
    });
    expect(queueMutationMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'setNodeClasses' }));
  });

  it('renders clickable dynamic class pills with ⟨⟩ indicator, expression tooltip, Shift combo-click, and no × remove button', () => {
    const store = setupStore();
    store.set(activeFilePathAtom, 'components/Tabs.tsx');
    store.set(codeComponentInspectContextAtom, {
      filePath: 'components/Tabs.tsx',
      editability: {
        level: 2,
        reason: 'ok',
        editableElementCount: 2,
        hasCssClasses: true,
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
    mockState.override = {
      nodeId: '__cc_1',
      node: {
        id: '__cc_1',
        type: 'button',
        name: 'Tab',
        classList: [],
        classNameExpression: "clsx('tab-btn', active && 'is-active')",
        detectedDynamicClasses: ['tab-btn', 'is-active'],
        styles: {},
        children: [],
        parentId: '__cc_0',
      },
      styles: {},
      styleTarget: { kind: 'inline' },
      setStyleTarget: vi.fn(),
    };

    const { container } = render(
      <Provider store={store}>
        <SelectorBar />
      </Provider>,
    );

    const dynamicPills = container.querySelectorAll('[data-dynamic-class="true"]');
    expect(dynamicPills).toHaveLength(2);
    expect(dynamicPills[0].textContent).toContain('⟨⟩');
    expect(dynamicPills[0].textContent).toContain('.tab-btn');
    expect(dynamicPills[1].textContent).toContain('.is-active');
    expect(dynamicPills[1].getAttribute('title')).toContain("clsx('tab-btn', active && 'is-active')");

    // No JSX removal button for dynamic classes
    expect(screen.queryByRole('button', { name: /Remove class tab-btn/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Remove class is-active/i })).toBeNull();

    // Clicking a pill selects class target
    fireEvent.click(dynamicPills[1]);
    expect(store.get(styleTargetAtom)).toMatchObject({
      kind: 'class',
      classes: ['is-active'],
      filePath: 'components/Tabs.tsx',
    });

    // Shift+click combo-selects while preserving detected order
    fireEvent.click(dynamicPills[0], { shiftKey: true });
    expect(store.get(styleTargetAtom)).toMatchObject({
      kind: 'class',
      classes: ['tab-btn', 'is-active'],
      filePath: 'components/Tabs.tsx',
    });
  });
});
