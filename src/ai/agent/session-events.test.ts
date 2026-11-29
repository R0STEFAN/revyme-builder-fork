import { describe, expect, it } from 'vitest';
import { foldAgentSession } from './session-events';

describe('foldAgentSession', () => {
  it('folds in-app and external-mcp events identically including mid-turn steering', () => {
    const view = foldAgentSession([
      { seq: 1, ts: 1, origin: 'user', type: 'turn_started', turnId: 't1', text: 'Build hero' },
      { seq: 2, ts: 2, origin: 'user', type: 'text_delta', text: 'Working...' },
      { seq: 3, ts: 3, origin: 'user', type: 'turn_steered', text: 'Make it dark' },
      { seq: 4, ts: 4, origin: 'user', type: 'turn_completed' },
    ]);
    expect(view.status).toBe('idle');
    expect(view.turns.map((t) => t.role)).toEqual(['user', 'assistant', 'user']);
    expect(view.turns[2]?.text).toBe('Make it dark');
  });

  it('coalesces adjacent text, reasoning, and tool blocks chronologically and updates tool completion', () => {
    const view = foldAgentSession([
      { seq: 1, ts: 1, origin: 'external-mcp', type: 'turn_started', turnId: 'r1', text: 'Style card', via: 'Claude Code', skills: ['seo-check'] },
      { seq: 2, ts: 2, origin: 'external-mcp', type: 'reasoning_delta', text: 'Checking ' },
      { seq: 3, ts: 3, origin: 'external-mcp', type: 'reasoning_delta', text: 'tokens' },
      { seq: 4, ts: 4, origin: 'external-mcp', type: 'tool_started', id: 'c1', name: 'get_node_tree', count: 1, note: 'Checking tokens' },
      { seq: 5, ts: 5, origin: 'external-mcp', type: 'tool_finished', id: 'c1', ok: true, ms: 42 },
      { seq: 6, ts: 6, origin: 'external-mcp', type: 'tool_started', id: 'c2', name: 'set_styles', count: 2 },
      { seq: 7, ts: 7, origin: 'external-mcp', type: 'tool_finished', id: 'c2', ok: false, detail: 'Adjusted', ms: 15, image: 'data:image/png;base64,X' },
      { seq: 8, ts: 8, origin: 'external-mcp', type: 'text_delta', text: 'All ' },
      { seq: 9, ts: 9, origin: 'external-mcp', type: 'text_delta', text: 'done.' },
    ]);

    expect(view.status).toBe('running');
    expect(view.error).toBeNull();
    expect(view.turns).toEqual([{ role: 'user', text: 'Style card', via: 'Claude Code', skills: ['seo-check'] }]);
    expect(view.liveTurn).not.toBeNull();
    expect(view.liveTurn?.text).toBe('All done.');
    expect(view.liveTurn?.reasoning).toBe('Checking tokens');
    expect(view.liveTurn?.tools).toEqual([
      { id: 'c1', name: 'get_node_tree', ok: true, count: 1, note: 'Checking tokens', ms: 42 },
      { id: 'c2', name: 'set_styles', ok: false, detail: 'Adjusted', count: 2, ms: 15, image: 'data:image/png;base64,X' },
    ]);
    expect(view.liveTurn?.blocks?.map((b) => b.kind)).toEqual(['reasoning', 'tools', 'text']);
  });

  it('does not flush an empty assistant turn when turn_steered arrives before any output', () => {
    const view = foldAgentSession([
      { seq: 1, ts: 1, origin: 'user', type: 'turn_started', turnId: 't1', text: 'Build hero' },
      { seq: 2, ts: 2, origin: 'user', type: 'turn_steered', text: 'Make it dark' },
      { seq: 3, ts: 3, origin: 'user', type: 'text_delta', text: 'Dark hero built.' },
      { seq: 4, ts: 4, origin: 'user', type: 'turn_completed', changes: [{ path: 'app/page.client.tsx', changedIds: ['hero'] }] },
    ]);

    expect(view.status).toBe('idle');
    expect(view.liveTurn).toBeNull();
    expect(view.turns.map((t) => [t.role, t.text])).toEqual([
      ['user', 'Build hero'],
      ['user', 'Make it dark'],
      ['assistant', 'Dark hero built.'],
    ]);
    expect(view.turns[2]?.changes).toEqual([{ path: 'app/page.client.tsx', changedIds: ['hero'] }]);
  });

  it('commits summary and changes on turn_completed and preserves error on turn_failed', () => {
    const completed = foldAgentSession([
      { seq: 1, ts: 1, origin: 'external-mcp', type: 'turn_started', turnId: 'r2', text: 'Update footer' },
      { seq: 2, ts: 2, origin: 'external-mcp', type: 'turn_completed', summary: 'Updated footer.', changes: [{ path: 'app/footer.tsx' }] },
    ]);
    expect(completed.status).toBe('idle');
    expect(completed.turns[1]?.text).toBe('Updated footer.');
    expect(completed.turns[1]?.changes).toEqual([{ path: 'app/footer.tsx' }]);

    const failed = foldAgentSession([
      { seq: 1, ts: 1, origin: 'user', type: 'turn_started', turnId: 't2', text: 'Make hero pink' },
      { seq: 2, ts: 2, origin: 'user', type: 'text_delta', text: 'Setting the pink.' },
      { seq: 3, ts: 3, origin: 'system', type: 'turn_failed', message: 'Gate failed' },
    ]);
    expect(failed.status).toBe('error');
    expect(failed.error).toBe('Gate failed');
    expect(failed.liveTurn).toBeNull();
    expect(failed.turns[1]?.error).toBe('Gate failed');
    expect(failed.turns[1]?.text).toBe('Setting the pink.');
  });
});
