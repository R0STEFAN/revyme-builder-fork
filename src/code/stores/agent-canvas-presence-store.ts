// agent-canvas-presence-store.ts — Live per-frame agent presence on the canvas:
// WorkingFramesBook, FrameQuoteBook, waiting_on hold/resume, and CanvasEditPill state.

import { atom, getDefaultStore } from 'jotai';
import { trace } from '@/shared/debug-trace';

export interface WorkingFrameEntry {
  frameKey: string;
  label: string;
  startedAt: number;
}

export interface FrameQuoteEntry {
  frameKey: string;
  text: string;
  placedAt: number;
}

export interface CanvasEditPillState {
  runId: string;
  phase: 'working' | 'waiting' | 'done' | 'failed';
  instruction: string;
  waitingOn?: string;
  targetNodeIds: string[];
}

/** Auto-expiry ceiling so leaked working frames, quotes, or pills never stay stuck forever. */
export const MAX_PRESENCE_AGE_MS = 15 * 60 * 1000;

export const workingFramesAtom = atom<WorkingFrameEntry[]>([]);
export const frameQuotesAtom = atom<FrameQuoteEntry[]>([]);
export const agentWaitingOnAtom = atom<string | null>(null);

const baseCanvasEditPillAtom = atom<CanvasEditPillState | null>(null);

let waitingOnUpdatedAt: number | null = null;
let pillUpdatedAt: number | null = null;
let expiryTimer: ReturnType<typeof setTimeout> | null = null;

function clearExpiryTimer(): void {
  if (expiryTimer !== null) {
    clearTimeout(expiryTimer);
    expiryTimer = null;
  }
}

function pruneExpiredPresence(now: number): void {
  const store = getDefaultStore();

  const frames = store.get(workingFramesAtom);
  if (frames.length > 0) {
    const freshFrames = frames.filter((entry) => now - entry.startedAt < MAX_PRESENCE_AGE_MS);
    if (freshFrames.length !== frames.length) {
      store.set(workingFramesAtom, freshFrames);
      trace.state('canvas-presence:expired-working-frames', {
        removed: frames.length - freshFrames.length,
        remaining: freshFrames.length,
      });
    }
  }

  const quotes = store.get(frameQuotesAtom);
  if (quotes.length > 0) {
    const freshQuotes = quotes.filter((entry) => now - entry.placedAt < MAX_PRESENCE_AGE_MS);
    if (freshQuotes.length !== quotes.length) {
      store.set(frameQuotesAtom, freshQuotes);
      trace.state('canvas-presence:expired-frame-quotes', {
        removed: quotes.length - freshQuotes.length,
        remaining: freshQuotes.length,
      });
    }
  }

  if (waitingOnUpdatedAt !== null && now - waitingOnUpdatedAt >= MAX_PRESENCE_AGE_MS) {
    waitingOnUpdatedAt = null;
    if (store.get(agentWaitingOnAtom) !== null) {
      store.set(agentWaitingOnAtom, null);
      trace.state('canvas-presence:expired-waiting-on', {});
    }
  }

  if (pillUpdatedAt !== null && now - pillUpdatedAt >= MAX_PRESENCE_AGE_MS) {
    pillUpdatedAt = null;
    if (store.get(baseCanvasEditPillAtom) !== null) {
      store.set(baseCanvasEditPillAtom, null);
      trace.state('canvas-presence:expired-pill', {});
    }
  }
}

function schedulePresenceExpiry(now = Date.now()): void {
  clearExpiryTimer();
  const store = getDefaultStore();

  const expirations: number[] = [];
  for (const frame of store.get(workingFramesAtom)) {
    expirations.push(frame.startedAt + MAX_PRESENCE_AGE_MS);
  }
  for (const quote of store.get(frameQuotesAtom)) {
    expirations.push(quote.placedAt + MAX_PRESENCE_AGE_MS);
  }
  if (waitingOnUpdatedAt !== null && store.get(agentWaitingOnAtom) !== null) {
    expirations.push(waitingOnUpdatedAt + MAX_PRESENCE_AGE_MS);
  }
  if (pillUpdatedAt !== null && store.get(baseCanvasEditPillAtom) !== null) {
    expirations.push(pillUpdatedAt + MAX_PRESENCE_AGE_MS);
  }

  if (expirations.length === 0) return;

  const earliest = Math.min(...expirations);
  const delay = Math.max(0, earliest - now);
  expiryTimer = setTimeout(() => {
    expiryTimer = null;
    const tick = Date.now();
    pruneExpiredPresence(tick);
    schedulePresenceExpiry(tick);
  }, delay);
  (expiryTimer as { unref?: () => void }).unref?.();
}

export const canvasEditPillAtom = atom(
  (get) => get(baseCanvasEditPillAtom),
  (
    get,
    set,
    next: CanvasEditPillState | null | ((prev: CanvasEditPillState | null) => CanvasEditPillState | null),
  ) => {
    const resolved = typeof next === 'function' ? next(get(baseCanvasEditPillAtom)) : next;
    set(baseCanvasEditPillAtom, resolved);
    pillUpdatedAt = resolved ? Date.now() : null;
    trace.state('canvas-presence:pill', resolved ? { runId: resolved.runId, phase: resolved.phase } : { pill: null });
    schedulePresenceExpiry();
  },
);

export function markFrameWorking(frameKey: string, label: string): void {
  const now = Date.now();
  pruneExpiredPresence(now);
  const store = getDefaultStore();
  const prev = store.get(workingFramesAtom);
  const idx = prev.findIndex((entry) => entry.frameKey === frameKey);
  const entry: WorkingFrameEntry = { frameKey, label, startedAt: now };
  const next = idx >= 0 ? prev.map((item, i) => (i === idx ? entry : item)) : [...prev, entry];
  store.set(workingFramesAtom, next);
  trace.action('canvas-presence:mark-frame-working', { frameKey, label });
  trace.state('canvas-presence:working-frames', { count: next.length });
  schedulePresenceExpiry(now);
}

export function clearWorkingFrames(): void {
  const store = getDefaultStore();
  const prev = store.get(workingFramesAtom);
  if (prev.length === 0) return;
  store.set(workingFramesAtom, []);
  trace.action('canvas-presence:clear-working-frames', { count: prev.length });
  trace.state('canvas-presence:working-frames', { count: 0 });
  schedulePresenceExpiry();
}

export function holdWorkingFrames(waitingOn: string): void {
  const now = Date.now();
  pruneExpiredPresence(now);
  const store = getDefaultStore();
  store.set(agentWaitingOnAtom, waitingOn);
  waitingOnUpdatedAt = now;

  const pill = store.get(baseCanvasEditPillAtom);
  if (pill && (pill.phase === 'working' || pill.phase === 'waiting')) {
    store.set(canvasEditPillAtom, { ...pill, phase: 'waiting', waitingOn });
  }

  trace.action('canvas-presence:hold-working-frames', { waitingOn });
  trace.state('canvas-presence:waiting-on', { waitingOn });
  schedulePresenceExpiry(now);
}

export function resumeWorkingFrames(): void {
  const now = Date.now();
  const store = getDefaultStore();
  const hadWaiting = store.get(agentWaitingOnAtom) !== null;
  waitingOnUpdatedAt = null;
  if (hadWaiting) {
    store.set(agentWaitingOnAtom, null);
    trace.action('canvas-presence:resume-working-frames', {});
    trace.state('canvas-presence:waiting-on', { waitingOn: null });
  }

  const pill = store.get(baseCanvasEditPillAtom);
  if (pill?.phase === 'waiting') {
    store.set(canvasEditPillAtom, { ...pill, phase: 'working', waitingOn: undefined });
  }

  schedulePresenceExpiry(now);
}

export function placeFrameQuote(frameKey: string, text: string): void {
  const now = Date.now();
  pruneExpiredPresence(now);
  const store = getDefaultStore();
  const prev = store.get(frameQuotesAtom);
  const idx = prev.findIndex((entry) => entry.frameKey === frameKey);
  const entry: FrameQuoteEntry = { frameKey, text, placedAt: now };
  const next = idx >= 0 ? prev.map((item, i) => (i === idx ? entry : item)) : [...prev, entry];
  store.set(frameQuotesAtom, next);
  trace.action('canvas-presence:place-frame-quote', { frameKey, chars: text.length });
  trace.state('canvas-presence:frame-quotes', { count: next.length });
  schedulePresenceExpiry(now);
}

export function liftFrameQuote(frameKey: string): void {
  const store = getDefaultStore();
  const prev = store.get(frameQuotesAtom);
  const next = prev.filter((entry) => entry.frameKey !== frameKey);
  if (next.length !== prev.length) {
    store.set(frameQuotesAtom, next);
    trace.action('canvas-presence:lift-frame-quote', { frameKey });
    trace.state('canvas-presence:frame-quotes', { count: next.length });
  }
  schedulePresenceExpiry();
}

export function clearCanvasPresence(): void {
  clearExpiryTimer();
  waitingOnUpdatedAt = null;
  pillUpdatedAt = null;
  const store = getDefaultStore();
  store.set(workingFramesAtom, []);
  store.set(frameQuotesAtom, []);
  store.set(agentWaitingOnAtom, null);
  store.set(baseCanvasEditPillAtom, null);
  trace.action('canvas-presence:clear', {});
  trace.state('canvas-presence:cleared', {});
}

export function extractToolTargetNodeId(input?: Record<string, unknown>): string | null {
  if (!input) return null;
  const raw = typeof input.node_id === 'string'
    ? input.node_id
    : typeof input.nodeId === 'string'
      ? input.nodeId
      : typeof input.targetNodeId === 'string'
        ? input.targetNodeId
        : null;
  return raw && raw.trim() ? raw.trim() : null;
}

export function extractToolFrameKey(input?: Record<string, unknown>, fallback = 'desktop'): string {
  if (!input) return fallback;
  const raw = typeof input.viewport === 'string'
    ? input.viewport
    : typeof input.frameKey === 'string'
      ? input.frameKey
      : typeof input.variant === 'string'
        ? input.variant
        : null;
  return raw && raw.trim() ? raw.trim() : fallback;
}

export function beginCanvasRunPresence(runId: string, instruction: string, frameKey: string): void {
  clearWorkingFrames();
  resumeWorkingFrames();
  markFrameWorking(frameKey, instruction);
  getDefaultStore().set(canvasEditPillAtom, {
    runId,
    phase: 'working',
    instruction,
    targetNodeIds: [],
  });
}

export function extractWaitingOnReason(input?: Record<string, unknown>): string {
  const raw = typeof input?.waitingOn === 'string'
    ? input.waitingOn.trim()
    : typeof input?.reason === 'string'
      ? input.reason.trim()
      : typeof input?.message === 'string'
        ? input.message.trim()
        : '';
  return raw || 'Waiting for input';
}

export function extractFrameQuoteText(input?: Record<string, unknown>): string {
  const raw = typeof input?.quote === 'string'
    ? input.quote.trim()
    : typeof input?.text === 'string'
      ? input.text.trim()
      : typeof input?.message === 'string'
        ? input.message.trim()
        : '';
  return raw;
}

export function handleFrameQuotePresenceTool(
  toolName: string,
  input: Record<string, unknown> | undefined,
  fallbackFrameKey: string,
): { handled: true; action: 'placed' | 'lifted'; frameKey: string; text?: string } | { handled: false } {
  if (toolName === 'frame_quote' || toolName === 'place_quote') {
    const frameKey = extractToolFrameKey(input, fallbackFrameKey);
    const text = extractFrameQuoteText(input);
    if (text) {
      placeFrameQuote(frameKey, text);
    }
    return { handled: true, action: 'placed', frameKey, text };
  }
  if (toolName === 'lift_quote') {
    const frameKey = extractToolFrameKey(input, fallbackFrameKey);
    liftFrameQuote(frameKey);
    return { handled: true, action: 'lifted', frameKey };
  }
  return { handled: false };
}

export function stepCanvasRunTool(
  runId: string,
  toolName: string,
  input: Record<string, unknown> | undefined,
  fallbackFrameKey: string,
): void {
  const store = getDefaultStore();
  const prev = store.get(canvasEditPillAtom);
  if (!prev || prev.runId !== runId || (prev.phase !== 'working' && prev.phase !== 'waiting')) {
    return;
  }

  if (toolName === 'waiting_on') {
    holdWorkingFrames(extractWaitingOnReason(input));
    return;
  }

  if (prev.phase === 'waiting' || store.get(agentWaitingOnAtom) !== null) {
    resumeWorkingFrames();
  }

  const nodeId = extractToolTargetNodeId(input);
  const frameKey = extractToolFrameKey(input, fallbackFrameKey);
  markFrameWorking(frameKey, nodeId ? `${toolName} (${nodeId})` : toolName);

  const currentPill = store.get(canvasEditPillAtom);
  if (!currentPill || currentPill.runId !== runId) return;

  const targetSet = new Set(currentPill.targetNodeIds);
  if (nodeId) targetSet.add(nodeId);
  const nextTargets = [...targetSet];
  if (nextTargets.length !== currentPill.targetNodeIds.length) {
    store.set(canvasEditPillAtom, { ...currentPill, targetNodeIds: nextTargets });
  }
}

export function collectChangedNodeIds(
  changes: ReadonlyArray<{ addedIds?: string[]; changedIds?: string[] }>,
): string[] {
  const out: string[] = [];
  for (const change of changes) {
    for (const id of change.addedIds ?? []) out.push(id);
    for (const id of change.changedIds ?? []) out.push(id);
  }
  return out;
}

export function endCanvasRunPresence(
  runId: string,
  opts: {
    stopped?: boolean;
    failed?: boolean;
    summary?: string;
    waitingOn?: string;
    targetNodeIds?: string[];
  } = {},
): void {
  clearWorkingFrames();
  resumeWorkingFrames();
  const store = getDefaultStore();
  const prev = store.get(canvasEditPillAtom);
  const sameRun = prev?.runId === runId;
  const targets = new Set<string>(sameRun ? prev.targetNodeIds : []);
  for (const id of opts.targetNodeIds ?? []) {
    if (id) targets.add(id);
  }
  const failed = Boolean(opts.stopped || opts.failed);
  const instruction = opts.summary?.trim()
    || (sameRun ? prev.instruction : '')
    || (opts.stopped ? 'Stopped from the editor.' : 'Edit applied');
  const waitingOn = opts.waitingOn ?? (opts.stopped ? 'Stopped from the editor.' : undefined);

  store.set(canvasEditPillAtom, {
    runId,
    phase: failed ? 'failed' : 'done',
    instruction,
    ...(waitingOn ? { waitingOn } : {}),
    targetNodeIds: [...targets],
  });
}
