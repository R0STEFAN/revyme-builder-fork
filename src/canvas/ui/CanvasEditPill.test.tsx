import { act, fireEvent, render, screen } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  agentWaitingOnAtom,
  canvasEditPillAtom,
  clearCanvasPresence,
} from '@/code/stores/agent-canvas-presence-store';
import { CanvasEditPill } from './CanvasEditPill';

describe('<CanvasEditPill />', () => {
  beforeEach(() => clearCanvasPresence());

  it('renders nothing when canvasEditPillAtom is null', () => {
    const { container } = render(<CanvasEditPill />);
    expect(container.firstChild).toBeNull();
  });

  it('renders waiting and done states from canvasEditPillAtom', () => {
    const store = getDefaultStore();
    store.set(canvasEditPillAtom, {
      runId: 'r1',
      phase: 'waiting',
      instruction: 'Update button',
      waitingOn: 'Confirm color',
      targetNodeIds: ['btn-1'],
    });
    const { rerender } = render(<CanvasEditPill />);
    expect(screen.getByTestId('canvas-edit-pill')).toBeTruthy();
    expect(screen.getByText('Confirm color')).toBeTruthy();

    act(() => {
      store.set(canvasEditPillAtom, {
        runId: 'r1',
        phase: 'done',
        instruction: 'Update button',
        targetNodeIds: ['btn-1'],
      });
    });
    rerender(<CanvasEditPill />);
    expect(screen.getByText(/Edit applied/i)).toBeTruthy();
  });

  it('renders working and failed states and allows dismissing completed pills', () => {
    const store = getDefaultStore();
    store.set(canvasEditPillAtom, {
      runId: 'r2',
      phase: 'working',
      instruction: 'Refining hero spacing',
      targetNodeIds: ['hero-1', 'cta-1'],
    });
    const { rerender } = render(<CanvasEditPill />);
    expect(screen.getByTestId('canvas-edit-pill').getAttribute('data-phase')).toBe('working');
    expect(screen.getByText('Refining hero spacing')).toBeTruthy();

    act(() => {
      store.set(canvasEditPillAtom, {
        runId: 'r2',
        phase: 'failed',
        instruction: 'Refining hero spacing',
        waitingOn: 'Stopped from the editor',
        targetNodeIds: ['hero-1'],
      });
    });
    rerender(<CanvasEditPill />);
    expect(screen.getByTestId('canvas-edit-pill').getAttribute('data-phase')).toBe('failed');
    expect(screen.getByText('Stopped from the editor')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(store.get(canvasEditPillAtom)).toBeNull();
  });

  it('falls back to agentWaitingOnAtom when pill.waitingOn is omitted during waiting phase', () => {
    const store = getDefaultStore();
    store.set(agentWaitingOnAtom, 'Approve palette token');
    store.set(canvasEditPillAtom, {
      runId: 'r3',
      phase: 'waiting',
      instruction: 'Update palette',
      targetNodeIds: ['root'],
    });
    render(<CanvasEditPill />);
    expect(screen.getByTestId('canvas-edit-pill').getAttribute('data-phase')).toBe('waiting');
    expect(screen.getByText('Approve palette token')).toBeTruthy();
  });
});
