import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, renderHook, act } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import React from 'react';
import { ControlProvider, useControl } from './ControlProvider';
import ControlLabel from './ControlLabel';
import { styleTargetAtom } from '@/code/stores/style-target-store';
import { selectedIdsAtom, stableCodeAtom, nodesAtom } from '@/code/stores/store';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import { resetProjectFS } from '@/code/project/project-fs';
import { syncViewportWidths, interactingViewportIdAtom } from '@/code/stores/viewport-store';
import { activeLocaleAtom } from '@/code/stores/locale-store';
import { setActiveBridge, type CanvasBridge } from '@/canvas/canvas-bridge';

const queueMutationMock = vi.fn();
vi.mock('@/code/mutation/mutation-queue', async (orig) => {
  const actual = await orig<typeof import('@/code/mutation/mutation-queue')>();
  return { ...actual, queueMutation: (...args: any[]) => queueMutationMock(...args) };
});

vi.mock('./LocaleBoundPill', () => ({
  useLocaleStyleState: () => ({ hasBandRules: false }),
  localeScopeOf: () => ({}),
}));

describe('ControlProvider styleTarget routing & provenance', () => {
  const sampleGlobals = `
    .hero-card {
      padding: 24px;
      border-radius: 12px;
      background-color: #faf7f2;
    }
    .hero-card:hover {
      border-radius: 20px;
      transform: translateY(-4px);
    }
    @media (max-width: 810px) {
      .hero-card {
        padding: 16px;
      }
    }
  `;

  const samplePage = `
    'use client';
    export default function Page() {
      return (
        <div data-id="root" style={{ width: '100%' }}>
          <style>{\`
            [data-id="card-1"]::before {
              content: '';
              opacity: 0.4;
            }
          \`}</style>
          <div data-id="card-1" className="hero-card" style={{ padding: '32px', width: '320px' }}>
            <span data-id="title-1" className="hero-card">One</span>
          </div>
          <div data-id="other-1" className="other-box" style={{ width: '200px' }} />
        </div>
      );
    }
  `;

  let bridgeStub: Partial<CanvasBridge> & { setLiveSelectorCSS?: any };

  beforeEach(() => {
    queueMutationMock.mockReset();
    bridgeStub = {
      setLiveSelectorCSS: vi.fn(),
      patchStyles: vi.fn(),
      setAttribute: vi.fn(),
      injectCSS: vi.fn(),
      removeCSS: vi.fn(),
    };
    setActiveBridge(bridgeStub as CanvasBridge);
    resetProjectFS(new Map([
      ['app/globals.css', sampleGlobals],
      ['app/page.client.tsx', samplePage],
    ]));
    syncViewportWidths({ desktop: 1440, tablet: 810, mobile: 390 });
  });

  afterEach(() => {
    resetProjectFS(new Map());
  });

  function setupStore() {
    const store = createStore();
    store.set(activeFilePathAtom, 'app/page.client.tsx');
    store.set(stableCodeAtom, samplePage);
    store.get(nodesAtom);
    return store;
  }

  it('routes updateStyle to updateClassRule when styleTarget is a class + hover state', async () => {
    const store = setupStore();
    store.set(styleTargetAtom, {
      kind: 'class',
      classes: ['hero-card'],
      pseudo: 'hover',
      filePath: 'app/globals.css',
    });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <Provider store={store}>
        <ControlProvider>{children}</ControlProvider>
      </Provider>
    );

    const { result } = renderHook(() => useControl(), { wrapper });
    act(() => {
      result.current.updateStyle('borderRadius', '20px');
    });

    expect(queueMutationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'updateClassRule',
        filePath: 'app/globals.css',
        selector: '.hero-card:hover',
        styles: { borderRadius: '20px' },
      }),
    );
    // The live preview must NOT be cleared synchronously at commit — the
    // committed rule reaches the canvas only after the mutation flush +
    // classes refresh, and clearing early flashed the old value for a few
    // frames ("canvas jumps/blinks on commit"). It is cleared by
    // refreshCanvasClassesImmediate right after injecting the new classes.
    expect(bridgeStub.setLiveSelectorCSS).not.toHaveBeenCalledWith('');
    const { refreshCanvasClasses } = await import('@/canvas/node-ops');
    refreshCanvasClasses();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    expect(bridgeStub.setLiveSelectorCSS).toHaveBeenCalledWith('');
  });

  it('passes vpWidth to updateClassRule on replica viewport and routes updateMultipleStyles', () => {
    const store = setupStore();
    store.set(interactingViewportIdAtom, 'tablet');
    store.set(styleTargetAtom, {
      kind: 'class',
      classes: ['hero-card'],
      filePath: 'app/globals.css',
    });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <Provider store={store}>
        <ControlProvider>{children}</ControlProvider>
      </Provider>
    );

    const { result } = renderHook(() => useControl(), { wrapper });
    expect(result.current.isReplica).toBe(true);
    act(() => {
      result.current.updateMultipleStyles({ padding: '12px', gap: '8px' });
    });

    expect(queueMutationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'updateClassRule',
        filePath: 'app/globals.css',
        selector: '.hero-card',
        vpWidth: result.current.vpWidth,
        styles: { padding: '12px', gap: '8px' },
      }),
    );
  });

  it('routes updateStyle to updatePseudoStyle when styleTarget is inline + pseudo', () => {
    const store = setupStore();
    store.set(selectedIdsAtom, ['card-1']);
    store.set(styleTargetAtom, { kind: 'inline', pseudo: 'before' });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <Provider store={store}>
        <ControlProvider>{children}</ControlProvider>
      </Provider>
    );

    const { result } = renderHook(() => useControl(), { wrapper });
    expect(result.current.styles.opacity).toBe('0.4');
    expect(result.current.styleProvenance.opacity).toEqual({ source: 'target' });

    act(() => {
      result.current.updateStyle('backgroundColor', '#111111');
    });

    expect(queueMutationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'updatePseudoStyle',
        nodeId: 'card-1',
        pseudo: 'before',
        styles: expect.objectContaining({
          content: "''",
          opacity: '0.4',
          backgroundColor: '#111111',
        }),
      }),
    );
  });

  it('uses setLiveSelectorCSS with @scope and [data-hover-preview] during updateStyleLive for class targets', () => {
    const store = setupStore();
    store.set(styleTargetAtom, {
      kind: 'class',
      classes: ['hero-card'],
      pseudo: 'hover',
      filePath: 'app/globals.css',
    });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <Provider store={store}>
        <ControlProvider>{children}</ControlProvider>
      </Provider>
    );

    const { result } = renderHook(() => useControl(), { wrapper });
    act(() => {
      result.current.updateStyleLive('backgroundColor', '#222222');
    });

    expect(bridgeStub.setLiveSelectorCSS).toHaveBeenCalledWith(
      '@scope ([data-content-root]) { .hero-card[data-hover-preview] { background-color: #222222; } }',
    );
  });

  it('computes cascading styles and provenance for class + pseudo and inline targets', () => {
    const store = setupStore();
    store.set(selectedIdsAtom, ['card-1']);
    store.set(styleTargetAtom, {
      kind: 'class',
      classes: ['hero-card'],
      pseudo: 'hover',
      filePath: 'app/globals.css',
    });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <Provider store={store}>
        <ControlProvider>{children}</ControlProvider>
      </Provider>
    );

    const { result } = renderHook(() => useControl(), { wrapper });
    // Cascaded from base .hero-card -> .hero-card:hover
    expect(result.current.styles.borderRadius).toBe('20px');
    expect(result.current.styles.padding).toBe('24px');
    expect(result.current.styles.backgroundColor).toBe('#faf7f2');

    // Provenance in class+hover mode
    expect(result.current.styleProvenance.borderRadius).toEqual({ source: 'target' });
    expect(result.current.styleProvenance.backgroundColor).toMatchObject({ source: 'inherited' });
    expect(result.current.styleProvenance.padding).toMatchObject({ source: 'inline-override' });

    // Switch to inline target: unset borderRadius comes from class; padding is inline-override
    act(() => {
      result.current.setStyleTarget({ kind: 'inline' });
    });
    expect(result.current.styles.padding).toBe('32px');
    expect(result.current.styleProvenance.borderRadius).toMatchObject({
      source: 'class',
      selector: '.hero-card',
      filePath: 'app/globals.css',
    });
    expect(result.current.styleProvenance.padding).toMatchObject({ source: 'inline-override' });
  });

  it('resets pseudo on node?.id change, keeps class if present on new node, otherwise falls back to inline', () => {
    const store = setupStore();
    store.set(selectedIdsAtom, ['card-1']);
    store.set(styleTargetAtom, {
      kind: 'class',
      classes: ['hero-card'],
      pseudo: 'hover',
      filePath: 'app/globals.css',
    });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <Provider store={store}>
        <ControlProvider>{children}</ControlProvider>
      </Provider>
    );

    const { result } = renderHook(() => useControl(), { wrapper });
    expect(result.current.styleTarget).toMatchObject({
      kind: 'class',
      classes: ['hero-card'],
      pseudo: 'hover',
    });

    // Select title-1 which also has .hero-card -> keeps class target, clears pseudo
    act(() => {
      store.set(selectedIdsAtom, ['title-1']);
    });
    expect(result.current.styleTarget).toEqual({
      kind: 'class',
      classes: ['hero-card'],
      pseudo: undefined,
      filePath: 'app/globals.css',
    });

    // Select other-1 which lacks .hero-card -> falls back to inline
    act(() => {
      store.set(selectedIdsAtom, ['other-1']);
    });
    expect(result.current.styleTarget).toEqual({ kind: 'inline' });
  });

  it('prefixes activeSelector with [lang="${activeLocale}"] when langScoped is enabled on secondary locale', () => {
    const store = setupStore();
    resetProjectFS(new Map([
      ['app/globals.css', sampleGlobals],
      ['app/page.client.tsx', samplePage],
      ['i18n/config.json', JSON.stringify({
        defaultLocale: 'en',
        locales: [{ code: 'en', label: 'English' }, { code: 'fr', label: 'French' }],
      })],
    ]));
    store.set(activeLocaleAtom, 'fr');
    store.set(styleTargetAtom, {
      kind: 'class',
      classes: ['hero-card'],
      pseudo: 'hover',
      filePath: 'app/globals.css',
      langScoped: true,
    });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <Provider store={store}>
        <ControlProvider>{children}</ControlProvider>
      </Provider>
    );

    const { result } = renderHook(() => useControl(), { wrapper });
    expect(result.current.activeSelector).toBe('[lang="fr"] .hero-card:hover');

    act(() => {
      result.current.updateStyle('color', '#ff0000');
    });

    expect(queueMutationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'updateClassRule',
        selector: '[lang="fr"] .hero-card:hover',
        styles: { color: '#ff0000' },
      }),
    );
  });

  it('renders ControlLabel provenance indicators and supports one-click edit class / reset inline override', () => {
    const store = setupStore();
    store.set(selectedIdsAtom, ['card-1']);
    store.set(styleTargetAtom, { kind: 'inline' });

    render(
      <Provider store={store}>
        <ControlProvider>
          <ControlLabel label="Radius" property="borderRadius" />
          <ControlLabel label="Padding" property="padding" />
        </ControlProvider>
      </Provider>,
    );

    // borderRadius comes from .hero-card -> teal class indicator
    const classDot = screen.getByRole('button', { name: /From \.hero-card/i });
    fireEvent.click(classDot);
    expect(screen.getByText(/From/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Edit class/i }));
    expect(store.get(styleTargetAtom)).toMatchObject({
      kind: 'class',
      classes: ['hero-card'],
      filePath: 'app/globals.css',
    });

    // padding has an inline override over .hero-card -> amber inline-override indicator
    const overrideDot = screen.getByRole('button', { name: /Overridden in Inline/i });
    fireEvent.click(overrideDot);
    fireEvent.click(screen.getByRole('button', { name: /Reset inline override/i }));
    expect(queueMutationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'updateStyles',
        nodeId: 'card-1',
        styles: { padding: '' },
      }),
    );
  });

  it('resets inline override without mutating class rule when styleTarget is class', () => {
    const store = setupStore();
    store.set(selectedIdsAtom, ['card-1']);
    store.set(styleTargetAtom, {
      kind: 'class',
      classes: ['hero-card'],
      filePath: 'app/globals.css',
    });

    render(
      <Provider store={store}>
        <ControlProvider>
          <ControlLabel label="Padding" property="padding" />
        </ControlProvider>
      </Provider>,
    );

    const overrideDot = screen.getByRole('button', { name: /Overridden in Inline/i });
    fireEvent.click(overrideDot);
    fireEvent.click(screen.getByRole('button', { name: /Reset inline override/i }));

    expect(queueMutationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'updateStyles',
        nodeId: 'card-1',
        styles: { padding: '' },
      }),
    );
    expect(queueMutationMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'updateClassRule' }),
    );
  });
});
