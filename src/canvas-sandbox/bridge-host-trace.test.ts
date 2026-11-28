import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { trace } from '@/shared/debug-trace';
import { PostMessageBridge } from './bridge-host';

describe('PostMessageBridge — warn traceEvent ferry', () => {
  let bridge: PostMessageBridge;
  const prevEnabled = trace.enabled;

  beforeEach(() => {
    trace.enabled = true;
    trace.clear();
    bridge = new PostMessageBridge();
  });

  afterEach(() => {
    bridge.destroy();
    trace.enabled = prevEnabled;
    trace.clear();
    vi.restoreAllMocks();
  });

  it('forwards sandbox warn traceEvents to parent trace.warn with sanitized payload', () => {
    const warnConsoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const traceWarnSpy = vi.spyOn(trace, 'warn');

    const msg = {
      data: {
        __sandbox: true,
        payload: {
          type: 'traceEvent',
          traceType: 'warn',
          category: 'canvas-sandbox:captureElement:blank-frame-retry',
          data: {
            attempt: 1,
            token: 'secret-token-value',
            snapshotUri: 'data:image/png;base64,AAAA',
          },
        },
      },
    } as MessageEvent;

    (bridge as any).handleMessage(msg);

    expect(traceWarnSpy).toHaveBeenCalledWith(
      'sandbox:canvas-sandbox:captureElement:blank-frame-retry',
      {
        attempt: 1,
        token: 'secret-token-value',
        snapshotUri: 'data:image/png;base64,AAAA',
      },
    );
    expect(warnConsoleSpy).toHaveBeenCalledWith(
      '[sandbox:canvas-sandbox:captureElement:blank-frame-retry]',
      {
        attempt: 1,
        token: '[redacted]',
        snapshotUri: '[redacted]',
      },
    );

    const warnEntries = trace.getByType('warn');
    expect(warnEntries).toHaveLength(1);
    expect(warnEntries[0].category).toBe('sandbox:canvas-sandbox:captureElement:blank-frame-retry');
    expect(warnEntries[0].data).toEqual({
      attempt: 1,
      token: '[redacted]',
      snapshotUri: '[redacted]',
    });
  });
});
