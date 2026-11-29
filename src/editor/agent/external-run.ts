// agent/external-run.ts — work asked for OUTSIDE the builder, shown inside it.
//
// An external agent (the user's Claude Code / Claude Desktop through the
// Revyme MCP connector) drives the same tools through the same bridge as the
// builder's own agent. What it did not get was the chat: the request, the
// live activity, Stop, the Changes card and the saved transcript. This module
// drives the SAME chat state an in-house turn drives — agentStatusAtom,
// agentToolsAtom, agentBlocksAtom, the conversation — from the bridge's
// external-run events (ai/agent/bridge-tools.ts `ExternalRunObserver`), so
// an MCP run looks exactly like a chat run: the VIBE icon works, the panel
// shows the rows as they happen, Stop stops it, and the turn lands in the
// open chat with its Changes card.
//
// Imperative (getDefaultStore), not a hook: the chat panel may be closed
// while the work happens, and the transcript must still record it.
// Registered by `startMcpBridge()` — external runs only ever arrive through
// the bridge — and never at import: bridge-tools' own import graph reaches
// this file (tools/assets → bridge-client), and registering while that graph
// is still evaluating hit bridge-tools' observer in its TDZ.

import { getDefaultStore } from 'jotai';
import { setExternalRunObserver, type ExternalRunObserver } from '@/ai/agent/bridge-tools';
import { foldAgentSession, type RevymeAgentEvent } from '@/ai/agent/session-events';
import {
  agentStatusAtom, agentErrorAtom, agentConversationAtom, agentStreamAtom, agentToolsAtom,
  agentBlocksAtom, agentReasoningAtom, agentChangedFilesAtom,
  type AgentTurn, type AgentChangedFile,
} from '@/code/stores/agent-chat-store';
import {
  activeAgentChatIdAtom, loadedAgentChatIdAtom, resolveAgentChatId, newAgentChatId, getAgentChat, saveAgentChat,
} from '@/code/stores/agent-chats-store';
import {
  beginCanvasRunPresence,
  clearWorkingFrames,
  collectChangedNodeIds,
  endCanvasRunPresence,
  handleFrameQuotePresenceTool,
  resumeWorkingFrames,
  stepCanvasRunTool,
} from '@/code/stores/agent-canvas-presence-store';
import { interactingViewportIdAtom } from '@/code/stores/viewport-store';
import { projectVersionAtom } from '@/code/project/project-fs';
import { turnsFromStored, storedFromTurns } from './transcript-io';
import { countFor } from './activity';
import { humanizeFailure } from './humanize-failure';
import { trace } from '@/shared/debug-trace';

const store = getDefaultStore();

function activeFrameKey(): string {
  try {
    return store.get(interactingViewportIdAtom) || 'desktop';
  } catch {
    return 'desktop';
  }
}

/** The run being mirrored — module state, like the chat's own run handle. */
let mirror: {
  runId: string;
  instruction: string;
  events: RevymeAgentEvent[];
  seq: number;
  baseTurns: AgentTurn[];
  toolNames: Map<string, string>;
} | null = null;

/** The chat the work lands in: the open one, loaded if the panel never
 *  loaded it this session, or a fresh one when there is none. */
function openChatForWork(): string {
  const resolved = resolveAgentChatId(store.get(activeAgentChatIdAtom));
  if (!resolved) {
    const id = newAgentChatId();
    store.set(loadedAgentChatIdAtom, id);
    store.set(activeAgentChatIdAtom, id);
    store.set(agentConversationAtom, []);
    return id;
  }
  if (store.get(activeAgentChatIdAtom) !== resolved) store.set(activeAgentChatIdAtom, resolved);
  if (store.get(loadedAgentChatIdAtom) !== resolved) {
    store.set(loadedAgentChatIdAtom, resolved);
    store.set(agentConversationAtom, turnsFromStored(getAgentChat(resolved)?.messages ?? []));
  }
  return resolved;
}

/** "claude-code" → "Claude Code"; unknown names are shown as given. */
export function clientLabel(client: string | undefined): string {
  if (!client) return 'MCP';
  const known: Record<string, string> = { 'claude-code': 'Claude Code', 'claude-ai': 'Claude', 'claude desktop': 'Claude Desktop', cursor: 'Cursor' };
  return known[client.toLowerCase()] ?? client;
}

function syncFoldedState(
  run: NonNullable<typeof mirror>,
  opts: { trailingAssistant?: AgentTurn; changes?: AgentChangedFile[] } = {},
): AgentTurn[] {
  const view = foldAgentSession(run.events);
  const runTurns = [...view.turns];
  if (opts.trailingAssistant && runTurns[runTurns.length - 1]?.role !== 'assistant') {
    runTurns.push(opts.trailingAssistant);
  }
  const conversation = [...run.baseTurns, ...runTurns];
  store.set(agentConversationAtom, conversation);
  store.set(agentStreamAtom, view.liveTurn?.text ?? '');
  store.set(agentToolsAtom, [...(view.liveTurn?.tools ?? [])]);
  store.set(agentBlocksAtom, [...(view.liveTurn?.blocks ?? [])]);
  store.set(agentReasoningAtom, view.liveTurn?.reasoning ?? '');
  if (opts.changes !== undefined) {
    store.set(agentChangedFilesAtom, opts.changes);
  }
  store.set(agentErrorAtom, view.error);
  store.set(agentStatusAtom, view.status);
  return conversation;
}

export const externalRunMirror: ExternalRunObserver = {
  begin({ runId, request, client }) {
    const via = clientLabel(client);
    openChatForWork();
    const instruction = request?.trim() || `Work asked for in ${via}`;
    const baseTurns = [...store.get(agentConversationAtom)];
    mirror = {
      runId,
      instruction,
      events: [
        { seq: 1, ts: Date.now(), origin: 'external-mcp', type: 'turn_started', turnId: runId, text: instruction, via },
      ],
      seq: 1,
      baseTurns,
      toolNames: new Map(),
    };
    syncFoldedState(mirror, { changes: [] });
    beginCanvasRunPresence(runId, instruction, activeFrameKey());
    trace.action('agent-external-run:begin', { runId, via });
  },

  toolStart({ id, name, input }) {
    if (!mirror) return;
    mirror.toolNames.set(id, name);
    mirror.events.push({
      seq: ++mirror.seq,
      ts: Date.now(),
      origin: 'external-mcp',
      type: 'tool_started',
      id,
      name,
      count: countFor(input),
    });
    syncFoldedState(mirror);
    handleFrameQuotePresenceTool(name, input, activeFrameKey());
    stepCanvasRunTool(mirror.runId, name, input, activeFrameKey());
  },

  toolEnd({ id, ok, content, image, ms }) {
    if (!mirror) return;
    const name = mirror.toolNames.get(id);
    if (!name) return;
    mirror.events.push({
      seq: ++mirror.seq,
      ts: Date.now(),
      origin: 'external-mcp',
      type: 'tool_finished',
      id,
      ok,
      ...(!ok ? { detail: humanizeFailure(content) } : {}),
      ...(ms !== undefined ? { ms } : {}),
      ...(image ? { image } : {}),
    });
    syncFoldedState(mirror);
    if (name === 'waiting_on' && ok) {
      resumeWorkingFrames();
    }
    // A tool landed — refresh every panel that reads the project (as the chat does).
    store.set(projectVersionAtom, (v) => v + 1);
  },

  end({ runId, changes, summary, stopped }) {
    const run = mirror && mirror.runId === runId ? mirror : null;
    mirror = null;
    const closing = summary?.trim() || (stopped ? 'Stopped from the editor.' : '');
    const typedChanges = changes as AgentChangedFile[];
    let conversation: AgentTurn[];

    if (run) {
      run.events.push({
        seq: ++run.seq,
        ts: Date.now(),
        origin: 'external-mcp',
        type: 'turn_completed',
        changes: typedChanges,
        ...(closing ? { summary: closing } : {}),
      });
      conversation = syncFoldedState(run, {
        changes: typedChanges,
        trailingAssistant: {
          role: 'assistant',
          text: closing,
          blocks: closing ? [{ kind: 'text', text: closing }] : [],
          tools: [],
          changes: typedChanges,
        },
      });
    } else {
      const reply: AgentTurn = {
        role: 'assistant',
        text: closing,
        blocks: closing ? [{ kind: 'text', text: closing }] : [],
        tools: [],
        changes: typedChanges,
      };
      conversation = [...store.get(agentConversationAtom), reply];
      store.set(agentConversationAtom, conversation);
      store.set(agentChangedFilesAtom, typedChanges);
      store.set(agentStreamAtom, '');
      store.set(agentToolsAtom, []);
      store.set(agentBlocksAtom, []);
      store.set(agentReasoningAtom, '');
      store.set(agentErrorAtom, null);
      store.set(agentStatusAtom, 'idle');
    }
    store.set(projectVersionAtom, (v) => v + 1);

    if (run) {
      endCanvasRunPresence(runId, {
        stopped,
        summary,
        targetNodeIds: collectChangedNodeIds(typedChanges),
      });
    } else {
      clearWorkingFrames();
      resumeWorkingFrames();
    }

    // Saved HERE, not only by the panel's effect: the panel may be closed.
    const chatId = store.get(activeAgentChatIdAtom);
    if (chatId && store.get(loadedAgentChatIdAtom) === chatId) saveAgentChat(chatId, storedFromTurns(conversation));
    trace.action('agent-external-run:end', { runId, files: changes.length, stopped });
  },
};

/** Idempotent. */
export function registerExternalRunMirror(): void {
  setExternalRunObserver(externalRunMirror);
}
