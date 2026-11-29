import { act, render, screen } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { transformManager } from '@/canvas/transform';
import {
  clearCanvasPresence,
  liftFrameQuote,
  markFrameWorking,
  placeFrameQuote,
} from '@/code/stores/agent-canvas-presence-store';
import { WorkingFramesOverlay } from './WorkingFramesOverlay';

describe('<WorkingFramesOverlay />', () => {
  beforeEach(() => {
    clearCanvasPresence();
    transformManager.setTransform({ x: 100, y: 50, scale: 1 });
  });

  afterEach(() => {
    clearCanvasPresence();
  });

  it('renders nothing when workingFramesAtom and frameQuotesAtom are both empty', () => {
    const { container } = render(<WorkingFramesOverlay />);
    expect(container.firstChild).toBeNull();
  });

  it('renders working frame indicators and quote pills for both anchored viewports and fallback frames', () => {
    act(() => {
      markFrameWorking('desktop', 'Styling hero section');
      markFrameWorking('hero-card', 'Polishing pricing card');
      placeFrameQuote('desktop', 'Checking contrast above fold');
      placeFrameQuote('footer-slot', 'Minimalist 3-column layout');
    });

    const { container, rerender } = render(<WorkingFramesOverlay />);
    const workingBadges = screen.getAllByTestId('working-frame-badge');
    expect(workingBadges).toHaveLength(2);
    expect(workingBadges[0].getAttribute('data-working-frame')).toBe('desktop');
    expect(screen.getByText('Styling hero section')).toBeTruthy();
    expect(screen.getByText('Polishing pricing card')).toBeTruthy();

    const quoteBadges = screen.getAllByTestId('frame-quote-badge');
    expect(quoteBadges).toHaveLength(2);
    expect(quoteBadges[0].getAttribute('data-frame-quote')).toBe('desktop');
    expect(screen.getByText('Checking contrast above fold')).toBeTruthy();
    expect(screen.getByText('Minimalist 3-column layout')).toBeTruthy();

    act(() => {
      liftFrameQuote('desktop');
      liftFrameQuote('footer-slot');
      clearCanvasPresence();
    });
    rerender(<WorkingFramesOverlay />);
    expect(container.firstChild).toBeNull();
    expect(getDefaultStore().get).toBeDefined();
  });
});
