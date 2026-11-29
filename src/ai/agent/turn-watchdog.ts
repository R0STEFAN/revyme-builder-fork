// turn-watchdog.ts — idle-stream stall detector for SSE agent turns.

import { trace } from '@/shared/debug-trace';

/**
 * Fires `onStall(silentMs)` if `idleMs` elapses without `touch()` being called.
 * Call `dispose()` in a `finally` block to guarantee timer cleanup.
 */
export class TurnWatchdog {
  private readonly idleMs: number;
  private readonly onStall: (silentMs: number) => void;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastTouchAt: number;
  private disposed = false;

  constructor(idleMs: number, onStall: (silentMs: number) => void) {
    this.idleMs = idleMs;
    this.onStall = onStall;
    this.lastTouchAt = Date.now();
    this.arm();
  }

  /** Reset the inactivity deadline (call on stream start and every chunk). */
  touch(): void {
    if (this.disposed) return;
    this.lastTouchAt = Date.now();
    this.arm();
  }

  /** Cancel any pending timer and prevent future callbacks. */
  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private arm(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.disposed || !Number.isFinite(this.idleMs) || this.idleMs < 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed) return;
      const silentMs = Math.max(this.idleMs, Date.now() - this.lastTouchAt);
      trace.error('turn-watchdog:stalled', { idleMs: this.idleMs, silentMs });
      this.onStall(silentMs);
    }, this.idleMs);
  }
}
