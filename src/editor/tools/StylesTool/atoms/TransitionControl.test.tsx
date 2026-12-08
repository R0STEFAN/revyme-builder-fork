import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import React from 'react';
import { ControlProvider } from '@/editor/controls/ControlProvider';
import { TransitionControl } from './TransitionControl';
import { styleTargetAtom } from '@/code/stores/style-target-store';
import { selectedIdsAtom, stableCodeAtom, nodesAtom } from '@/code/stores/store';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import { resetProjectFS } from '@/code/project/project-fs';
import { setActiveBridge, type CanvasBridge } from '@/canvas/canvas-bridge';

class RO { observe() {} unobserve() {} disconnect() {} }
(globalThis as unknown as { ResizeObserver: typeof RO }).ResizeObserver ??= RO;

const queueMutationMock = vi.fn();
vi.mock('@/code/mutation/mutation-queue', async (orig) => {
  const actual = await orig<typeof import('@/code/mutation/mutation-queue')>();
  return { ...actual, queueMutation: (...args: any[]) => queueMutationMock(...args) };
});

describe('TransitionControl with ControlProvider', () => {
  const sampleGlobals = `
    .hero-card {
      transition: transform 0.4s ease-out;
    }
    .hero-card:hover {
      transition: all 0.25s ease-in-out;
    }
  `;

  const samplePage = `
    'use client';
    export default function Page() {
      return (
        <div data-id="root" style={{ width: '100%' }}>
          <div data-id="card-1" className="hero-card" style={{ transition: 'opacity 0.2s linear' }} />
          <div data-id="plain-card" className="empty-card" />
        </div>
      );
    }
  `;

  beforeEach(() => {
    queueMutationMock.mockReset();
    setActiveBridge({
      setLiveSelectorCSS: vi.fn(),
      patchStyles: vi.fn(),
      setAttribute: vi.fn(),
      injectCSS: vi.fn(),
      removeCSS: vi.fn(),
    } as Partial<CanvasBridge> as CanvasBridge);
    resetProjectFS(
      new Map([
        ['app/globals.css', sampleGlobals],
        ['app/page.client.tsx', samplePage],
      ]),
    );
  });

  afterEach(() => {
    cleanup();
    resetProjectFS(new Map());
  });

  function setupStore() {
    const store = createStore();
    store.set(activeFilePathAtom, 'app/page.client.tsx');
    store.set(stableCodeAtom, samplePage);
    store.get(nodesAtom);
    store.set(selectedIdsAtom, ['card-1']);
    return store;
  }

  it('reads and updates transition on .class and .class:hover through ControlProvider', () => {
    const store = setupStore();
    store.set(styleTargetAtom, {
      kind: 'class',
      classes: ['hero-card'],
      filePath: 'app/globals.css',
    });

    const { rerender } = render(
      <Provider store={store}>
        <ControlProvider>
          <TransitionControl />
        </ControlProvider>
      </Provider>,
    );

    expect(screen.getByText(/transform 0\.4s ease-out/i)).toBeTruthy();
    fireEvent.click(screen.getByText('×'));
    expect(queueMutationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'updateClassRule',
        filePath: 'app/globals.css',
        selector: '.hero-card',
        styles: { transition: '' },
      }),
    );

    queueMutationMock.mockReset();
    act(() => {
      store.set(styleTargetAtom, {
        kind: 'class',
        classes: ['hero-card'],
        pseudo: 'hover',
        filePath: 'app/globals.css',
      });
    });

    rerender(
      <Provider store={store}>
        <ControlProvider>
          <TransitionControl />
        </ControlProvider>
      </Provider>,
    );

    expect(screen.getByText(/all 0\.25s ease-in-out/i)).toBeTruthy();
  });

  it('seeds a default transition when clicking Add on a node without transition', () => {
    const store = setupStore();
    store.set(selectedIdsAtom, ['plain-card']);
    store.set(styleTargetAtom, {
      kind: 'class',
      classes: ['empty-card'],
      filePath: 'app/globals.css',
    });

    render(
      <Provider store={store}>
        <ControlProvider>
          <TransitionControl />
        </ControlProvider>
      </Provider>,
    );

    fireEvent.click(screen.getByText('Add'));
    expect(queueMutationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'updateClassRule',
        filePath: 'app/globals.css',
        selector: '.empty-card',
        styles: { transition: 'all 0.3s' },
      }),
    );
  });
});
