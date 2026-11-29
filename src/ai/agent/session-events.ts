// session-events.ts — event-sourced session log and pure folder for agent turns.
//
// In-app turns (AgentChat), external MCP runs (external-run.ts), and inline
// canvas triggers emit the same RevymeAgentEvent variants. Folding the log
// deterministically produces the committed transcript, live in-flight turn,
// run status, and error state.

import type {
  AgentBlock,
  AgentChangedFile,
  AgentStatus,
  AgentToolEntry,
  AgentTurn,
  AgentTurnImage,
} from '@/code/stores/agent-chat-store';

export type RevymeEventOrigin = 'user' | 'inline-canvas' | 'external-mcp' | 'system';

export type RevymeAgentEvent = { seq: number; ts: number; origin: RevymeEventOrigin } & (
  | { type: 'turn_started'; turnId: string; text: string; images?: AgentTurnImage[]; skills?: string[]; via?: string }
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_started'; id: string; name: string; count?: number; note?: string }
  | { type: 'tool_finished'; id: string; ok: boolean; detail?: string; ms?: number; image?: string }
  | { type: 'turn_steered'; text: string; images?: AgentTurnImage[]; skills?: string[]; via?: string }
  | { type: 'turn_completed'; changes?: AgentChangedFile[]; summary?: string }
  | { type: 'turn_failed'; message: string }
);

function emptyLiveTurn(): AgentTurn {
  return {
    role: 'assistant',
    text: '',
    blocks: [],
    tools: [],
    reasoning: '',
  };
}

function hasTurnContent(turn: AgentTurn | null): boolean {
  if (!turn) return false;
  return turn.text.length > 0 || (turn.reasoning?.length ?? 0) > 0 || (turn.tools?.length ?? 0) > 0;
}

function buildUserTurn(ev: { text: string; images?: AgentTurnImage[]; skills?: string[]; via?: string }): AgentTurn {
  return {
    role: 'user',
    text: ev.text,
    ...(ev.images?.length ? { images: ev.images } : {}),
    ...(ev.skills?.length ? { skills: ev.skills } : {}),
    ...(ev.via ? { via: ev.via } : {}),
  };
}

function appendTextBlock(turn: AgentTurn, text: string): void {
  if (!text) return;
  turn.text += text;
  const blocks = turn.blocks ?? (turn.blocks = []);
  const last = blocks[blocks.length - 1];
  if (last?.kind === 'text') last.text += text;
  else blocks.push({ kind: 'text', text });
}

function appendReasoningBlock(turn: AgentTurn, text: string): void {
  if (!text) return;
  turn.reasoning = (turn.reasoning ?? '') + text;
  const blocks = turn.blocks ?? (turn.blocks = []);
  const last = blocks[blocks.length - 1];
  if (last?.kind === 'reasoning') last.text += text;
  else blocks.push({ kind: 'reasoning', text });
}

function appendToolBlock(turn: AgentTurn, entry: AgentToolEntry): void {
  const tools = turn.tools ?? (turn.tools = []);
  tools.push(entry);
  const blocks = turn.blocks ?? (turn.blocks = []);
  const last = blocks[blocks.length - 1];
  if (last?.kind === 'tools') last.tools.push(entry);
  else blocks.push({ kind: 'tools', tools: [entry] });
}

/**
 * Fold an ordered sequence of `RevymeAgentEvent`s into the current view of a
 * session (`turns`, `liveTurn`, `status`, `error`). Pure and side-effect-free.
 */
export function foldAgentSession(events: readonly RevymeAgentEvent[]): {
  turns: AgentTurn[];
  liveTurn: AgentTurn | null;
  status: AgentStatus;
  error: string | null;
} {
  const turns: AgentTurn[] = [];
  let liveTurn: AgentTurn | null = null;
  let status: AgentStatus = 'idle';
  let error: string | null = null;

  for (const ev of events) {
    switch (ev.type) {
      case 'turn_started': {
        if (hasTurnContent(liveTurn)) {
          turns.push(liveTurn!);
        }
        turns.push(buildUserTurn(ev));
        liveTurn = emptyLiveTurn();
        status = 'running';
        error = null;
        break;
      }
      case 'text_delta': {
        if (!liveTurn) liveTurn = emptyLiveTurn();
        appendTextBlock(liveTurn, ev.text);
        break;
      }
      case 'reasoning_delta': {
        if (!liveTurn) liveTurn = emptyLiveTurn();
        appendReasoningBlock(liveTurn, ev.text);
        break;
      }
      case 'tool_started': {
        if (!liveTurn) liveTurn = emptyLiveTurn();
        const entry: AgentToolEntry = {
          id: ev.id,
          name: ev.name,
          ok: null,
          ...(ev.count !== undefined ? { count: ev.count } : {}),
          ...(ev.note ? { note: ev.note } : {}),
        };
        appendToolBlock(liveTurn, entry);
        break;
      }
      case 'tool_finished': {
        const entry = liveTurn?.tools?.find((t) => t.id === ev.id);
        if (entry) {
          entry.ok = ev.ok;
          if (ev.detail !== undefined) entry.detail = ev.detail;
          if (ev.ms !== undefined) entry.ms = ev.ms;
          if (ev.image !== undefined) entry.image = ev.image;
        }
        break;
      }
      case 'turn_steered': {
        if (hasTurnContent(liveTurn)) {
          turns.push(liveTurn!);
        }
        turns.push(buildUserTurn(ev));
        liveTurn = emptyLiveTurn();
        status = 'running';
        error = null;
        break;
      }
      case 'turn_completed': {
        const summary = ev.summary?.trim();
        const hasChanges = (ev.changes?.length ?? 0) > 0;
        if (hasTurnContent(liveTurn) || hasChanges || !!summary) {
          const flushed = liveTurn ?? emptyLiveTurn();
          if (summary) {
            if (flushed.text) {
              appendTextBlock(flushed, `\n${summary}`);
            } else {
              appendTextBlock(flushed, summary);
            }
          }
          if (ev.changes !== undefined) {
            flushed.changes = ev.changes;
          }
          turns.push(flushed);
        }
        liveTurn = null;
        status = 'idle';
        break;
      }
      case 'turn_failed': {
        error = ev.message;
        if (liveTurn) {
          turns.push({ ...liveTurn, error: ev.message });
        }
        liveTurn = null;
        status = 'error';
        break;
      }
    }
  }

  return { turns, liveTurn, status, error };
}

export type { AgentBlock, AgentChangedFile, AgentStatus, AgentToolEntry, AgentTurn, AgentTurnImage };
