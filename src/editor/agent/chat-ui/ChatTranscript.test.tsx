import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ChatTranscript } from './ChatTranscript';
import { foldAgentSession } from '@/ai/agent/session-events';

describe('ChatTranscript (pure chat-ui)', () => {
  it('has zero jotai imports or fetch calls', () => {
    const src = readFileSync(resolve(__dirname, './ChatTranscript.tsx'), 'utf8');
    expect(src).not.toMatch(/from\s+['"]jotai/);
    expect(src).not.toMatch(/\bfetch\s*\(/);
  });

  it('renders empty state, turns, live reasoning/steps, errors, via/skills badges, and retry banner purely from props', () => {
    render(
      <ChatTranscript
        turns={[]}
        liveTurn={null}
        status="idle"
        error={null}
        emptyMessage="Ask me to build something."
      />,
    );
    expect(screen.getByText('Ask me to build something.')).toBeTruthy();

    cleanup();
    const view = foldAgentSession([
      { seq: 1, ts: 1, origin: 'external-mcp', type: 'turn_started', turnId: 'r1', text: '/seo-check home', via: 'Claude Code', skills: ['seo-check'] },
      { seq: 2, ts: 2, origin: 'external-mcp', type: 'reasoning_delta', text: 'Checking meta tags.' },
      { seq: 3, ts: 3, origin: 'external-mcp', type: 'tool_started', id: 'c1', name: 'set_styles' },
      { seq: 4, ts: 4, origin: 'external-mcp', type: 'tool_finished', id: 'c1', ok: true, ms: 10 },
      { seq: 5, ts: 5, origin: 'external-mcp', type: 'text_delta', text: 'Streaming reply' },
    ]);

    const onRetryQueued = vi.fn();
    render(
      <ChatTranscript
        turns={view.turns}
        liveTurn={view.liveTurn}
        status={view.status}
        error={null}
        emptyMessage="Ask me to build something."
        pendingQueued={{ text: 'Generate skill', nonce: 7 }}
        onRetryQueued={onRetryQueued}
      />,
    );

    expect(screen.getByTestId('agent-turn-via').textContent).toBe('via Claude Code');
    expect(screen.getByTestId('agent-turn-skills').textContent).toBe('Used /seo-check');
    expect(screen.getByTestId('agent-reasoning-card').getAttribute('data-live')).toBeNull();
    expect(screen.getByTestId('agent-steps-card')).toBeTruthy();
    expect(screen.getByText('Streaming reply')).toBeTruthy();

    const retryBanner = screen.getByTestId('agent-queued-retry');
    expect(retryBanner.textContent).toContain('Generate skill');
    expect((screen.getByRole('button', { name: 'Retry queued request' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('renders failed turn error once and triggers retry when idle', () => {
    const view = foldAgentSession([
      { seq: 1, ts: 1, origin: 'user', type: 'turn_started', turnId: 't1', text: 'Break it' },
      { seq: 2, ts: 2, origin: 'system', type: 'turn_failed', message: 'Gate blocked' },
    ]);
    const onRetryQueued = vi.fn();
    render(
      <ChatTranscript
        turns={view.turns}
        liveTurn={view.liveTurn}
        status={view.status}
        error={view.error}
        emptyMessage="Empty"
        pendingQueued={{ text: 'Retry me', nonce: 9 }}
        onRetryQueued={onRetryQueued}
      />,
    );

    expect(screen.getAllByText('Gate blocked')).toHaveLength(1);
    expect(screen.getByTestId('agent-turn-error').textContent).toBe('Gate blocked');
    fireEvent.click(screen.getByRole('button', { name: 'Retry queued request' }));
    expect(onRetryQueued).toHaveBeenCalledWith('Retry me', 9);
  });
});
