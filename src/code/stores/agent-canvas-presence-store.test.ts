import { getDefaultStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_PRESENCE_AGE_MS,
  agentWaitingOnAtom,
  canvasEditPillAtom,
  clearCanvasPresence,
  frameQuotesAtom,
  holdWorkingFrames,
  liftFrameQuote,
  markFrameWorking,
  placeFrameQuote,
  resumeWorkingFrames,
  workingFramesAtom,
} from './agent-canvas-presence-store';

describe('agent-canvas-presence-store', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-29T10:00:00.000Z'));
    clearCanvasPresence();
  });

  afterEach(() => {
    clearCanvasPresence();
    vi.useRealTimers();
  });

  it('holds and resumes working frames around waiting_on and lifts frame quotes', () => {
    const store = getDefaultStore();
    markFrameWorking('desktop', 'Updating hero');
    expect(store.get(workingFramesAtom)).toHaveLength(1);
    holdWorkingFrames('Waiting on primary accent color');
    expect(store.get(agentWaitingOnAtom)).toBe('Waiting on primary accent color');
    resumeWorkingFrames();
    expect(store.get(agentWaitingOnAtom)).toBeNull();
    expect(store.get(workingFramesAtom)).toHaveLength(1);
    placeFrameQuote('hero-card', 'Minimalist pricing grid');
    expect(store.get(frameQuotesAtom)).toHaveLength(1);
    liftFrameQuote('hero-card');
    expect(store.get(frameQuotesAtom)).toHaveLength(0);
  });

  it('upserts working frames and frame quotes by frameKey', () => {
    const store = getDefaultStore();
    markFrameWorking('desktop', 'Step 1');
    markFrameWorking('desktop', 'Step 2');
    markFrameWorking('mobile', 'Mobile tweaks');
    expect(store.get(workingFramesAtom)).toHaveLength(2);
    expect(store.get(workingFramesAtom).find((e) => e.frameKey === 'desktop')?.label).toBe('Step 2');

    placeFrameQuote('hero-card', 'Draft A');
    placeFrameQuote('hero-card', 'Draft B');
    expect(store.get(frameQuotesAtom)).toHaveLength(1);
    expect(store.get(frameQuotesAtom)[0]?.text).toBe('Draft B');
  });

  it('auto-expires leaked presence entries after 15 minutes (MAX_PRESENCE_AGE_MS)', () => {
    const store = getDefaultStore();
    expect(MAX_PRESENCE_AGE_MS).toBe(15 * 60 * 1000);

    markFrameWorking('desktop', 'Updating hero');
    placeFrameQuote('hero-card', 'Minimalist pricing grid');
    holdWorkingFrames('Confirm palette');
    store.set(canvasEditPillAtom, {
      runId: 'r-leak',
      phase: 'waiting',
      instruction: 'Update hero',
      waitingOn: 'Confirm palette',
      targetNodeIds: ['hero'],
    });

    vi.advanceTimersByTime(5 * 60 * 1000);
    markFrameWorking('tablet', 'Updating tablet');

    // At 15 minutes: entries from t=0 expire, newer t=5m entry remains.
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(store.get(workingFramesAtom).map((f) => f.frameKey)).toEqual(['tablet']);
    expect(store.get(frameQuotesAtom)).toHaveLength(0);
    expect(store.get(agentWaitingOnAtom)).toBeNull();
    expect(store.get(canvasEditPillAtom)).toBeNull();

    // At 20 minutes: tablet entry expires too.
    vi.advanceTimersByTime(5 * 60 * 1000);
    expect(store.get(workingFramesAtom)).toHaveLength(0);
  });
});
