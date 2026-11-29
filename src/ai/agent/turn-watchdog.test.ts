import { describe, expect, it, vi } from 'vitest';
import { TurnWatchdog } from './turn-watchdog';

describe('TurnWatchdog', () => {
  it('fires onStall after idleMs unless touch resets the timer', () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const wd = new TurnWatchdog(100, onStall);
    vi.advanceTimersByTime(60);
    wd.touch();
    vi.advanceTimersByTime(60);
    expect(onStall).not.toHaveBeenCalled();
    vi.advanceTimersByTime(50);
    expect(onStall).toHaveBeenCalledTimes(1);
    expect(onStall).toHaveBeenCalledWith(100);
    wd.dispose();
    vi.useRealTimers();
  });

  it('does not fire after dispose() even if idleMs elapses or touch() is called', () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const wd = new TurnWatchdog(100, onStall);
    vi.advanceTimersByTime(40);
    wd.dispose();
    wd.touch();
    vi.advanceTimersByTime(200);
    expect(onStall).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});
