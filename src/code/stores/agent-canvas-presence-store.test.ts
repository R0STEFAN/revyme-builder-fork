import { getDefaultStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_PRESENCE_AGE_MS,
  agentWaitingOnAtom,
  beginCanvasRunPresence,
  canvasEditPillAtom,
  clearCanvasPresence,
  endCanvasRunPresence,
  frameQuotesAtom,
  holdWorkingFrames,
  liftFrameQuote,
  markFrameWorking,
  placeFrameQuote,
  resumeWorkingFrames,
  stepCanvasRunTool,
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

  it('transitions run lifecycle via beginCanvasRunPresence, stepCanvasRunTool (with waiting_on + resume), and endCanvasRunPresence', () => {
    const store = getDefaultStore();
    beginCanvasRunPresence('run-1', 'Style hero', 'desktop');
    expect(store.get(workingFramesAtom)).toHaveLength(1);
    expect(store.get(canvasEditPillAtom)).toMatchObject({
      runId: 'run-1',
      phase: 'working',
      instruction: 'Style hero',
      targetNodeIds: [],
    });

    // Empty waiting_on input falls back to default message.
    stepCanvasRunTool('run-1', 'waiting_on', { waitingOn: '   ' }, 'desktop');
    expect(store.get(agentWaitingOnAtom)).toBe('Waiting for input');
    expect(store.get(canvasEditPillAtom)).toMatchObject({
      runId: 'run-1',
      phase: 'waiting',
      waitingOn: 'Waiting for input',
    });

    // Explicit waiting_on reason updates the held state.
    stepCanvasRunTool('run-1', 'waiting_on', { reason: 'Confirm accent color' }, 'desktop');
    expect(store.get(agentWaitingOnAtom)).toBe('Confirm accent color');
    expect(store.get(canvasEditPillAtom)?.phase).toBe('waiting');

    // Subsequent non-waiting_on tool resumes working frames before marking frame working.
    stepCanvasRunTool('run-1', 'set_styles', { node_id: 'hero-title' }, 'desktop');
    expect(store.get(agentWaitingOnAtom)).toBeNull();
    expect(store.get(canvasEditPillAtom)).toMatchObject({
      runId: 'run-1',
      phase: 'working',
      targetNodeIds: ['hero-title'],
    });
    expect(store.get(canvasEditPillAtom)?.waitingOn).toBeUndefined();
    expect(store.get(workingFramesAtom)[0]?.label).toBe('set_styles (hero-title)');

    endCanvasRunPresence('run-1', { summary: 'Hero styled' });
    expect(store.get(workingFramesAtom)).toHaveLength(0);
    expect(store.get(canvasEditPillAtom)).toMatchObject({
      runId: 'run-1',
      phase: 'done',
      instruction: 'Hero styled',
      targetNodeIds: ['hero-title'],
    });
  });

  it('ignores stepCanvasRunTool when pill is null, done, failed, or runId mismatches without leaking workingFrames', () => {
    const store = getDefaultStore();

    // Null pill
    stepCanvasRunTool('run-missing', 'set_styles', { node_id: 'a' }, 'desktop');
    expect(store.get(workingFramesAtom)).toHaveLength(0);

    // Done pill
    store.set(canvasEditPillAtom, { runId: 'run-done', phase: 'done', instruction: 'Done', targetNodeIds: [] });
    stepCanvasRunTool('run-done', 'set_styles', { node_id: 'a' }, 'desktop');
    expect(store.get(workingFramesAtom)).toHaveLength(0);

    // Failed pill
    store.set(canvasEditPillAtom, { runId: 'run-fail', phase: 'failed', instruction: 'Fail', targetNodeIds: [] });
    stepCanvasRunTool('run-fail', 'waiting_on', { reason: 'Should ignore' }, 'desktop');
    expect(store.get(workingFramesAtom)).toHaveLength(0);
    expect(store.get(agentWaitingOnAtom)).toBeNull();

    // Mismatched runId while another run is active
    beginCanvasRunPresence('run-active', 'Active', 'desktop');
    stepCanvasRunTool('run-other', 'set_styles', { node_id: 'foreign', viewport: 'mobile' }, 'mobile');
    expect(store.get(workingFramesAtom).map((f) => f.frameKey)).toEqual(['desktop']);
    expect(store.get(canvasEditPillAtom)?.targetNodeIds).toEqual([]);
  });
});
