import { afterEach, describe, expect, it, vi } from 'vitest';
import { streamAgentTurn, type AgentEvent } from './agent-client';

const encoder = new TextEncoder();

describe('streamAgentTurn', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('surfaces a stall error when a response stream stops emitting chunks', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"type":"text","text":"Working"}\n\n'));
        // Never enqueue another chunk or close the stream.
      },
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })));

    const events: AgentEvent[] = [];
    for await (const ev of streamAgentTurn({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      config: { provider: 'revyme', model: 'anthropic/claude-sonnet-5', apiKey: '' },
      idleTimeoutMs: 30,
    })) {
      events.push(ev);
    }

    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ type: 'text', text: 'Working' });
    expect(events[1]?.type).toBe('error');
    if (events[1]?.type === 'error') {
      expect(events[1].message).toMatch(/stalled/i);
    }
  });

  it('resets the stall timer on every chunk so steady streams complete normally', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"type":"text","text":"Part 1 "}\n\n'));
        setTimeout(() => {
          controller.enqueue(encoder.encode('data: {"type":"text","text":"Part 2"}\n\n'));
        }, 20);
        setTimeout(() => {
          controller.enqueue(encoder.encode('data: {"type":"done"}\n\n'));
          controller.close();
        }, 40);
      },
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })));

    const events: AgentEvent[] = [];
    for await (const ev of streamAgentTurn({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      config: { provider: 'revyme', model: 'anthropic/claude-sonnet-5', apiKey: '' },
      idleTimeoutMs: 35,
    })) {
      events.push(ev);
    }

    expect(events).toEqual([
      { type: 'text', text: 'Part 1 ' },
      { type: 'text', text: 'Part 2' },
      { type: 'done' },
    ]);
  });
});
