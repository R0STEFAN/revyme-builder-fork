// AgentChat.tsx — the conversational agent's transcript + composer.
//
// Thin on purpose. The turn loop runs in the ai-generator service and the
// tools run in this tab over the MCP bridge, so by the time an event reaches
// this component the edit is already on the canvas: what it renders is a
// record of what happened, not a request for it.
//
// Shell-agnostic: this is the BODY the VIBE surfaces host — the docked
// `VibeDockShell`, the detached `AIChatSheet`, and the CMS / component /
// plugin panels. Each shell owns its own chrome; the conversation is the
// same one everywhere, so a user learns it once.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import { useAtom, useAtomValue, useSetAtom, useStore } from 'jotai';
import type { AgentAttachedNode, AgentTurn, AgentTurnImage } from '@/code/stores/agent-chat-store';
import {
  agentStatusAtom, agentErrorAtom, agentConversationAtom, agentStreamAtom,
  agentToolsAtom, agentBlocksAtom, agentReasoningAtom, agentChangedFilesAtom, effectiveAgentConfigAtom, agentEnginesAtom, agentServiceReachableAtom,
  isAgentConfiguredAtom, agentEffortAtom, effortFor, effortWire, agentQueuedRequestAtom, agentAttachedNodeAtom, agentDraftPromptAtom, agentStagedTasksAtom, type AgentToolEntry, type AgentChangedFile,
} from '@/code/stores/agent-chat-store';
import { useProjectSkills, listProjectSkills } from '@/code/stores/project-skills-store';
import { invokedSkillNames } from '@/code/project/skills-config';
import { SkillMenu, SkillText, slashQueryAt, applySkillPick, matchSkills, skillSegments } from './SkillMenu';
import { settingsOverlayOpenAtom, settingsSectionAtom } from '@/code/stores/website-settings-store';
import { countFor } from './activity';
import { ChatTranscript, ImageStrip } from './chat-ui/ChatTranscript';
import {
  buildAgentHistory, fileToAttachment, imageFilesFromClipboard, roomFor,
  MAX_ATTACHMENTS, type AgentAttachment,
} from './attachments';
import { streamAgentTurn, fetchAgentEngines } from '@/ai/agent/agent-client';
import { foldAgentSession, type RevymeAgentEvent } from '@/ai/agent/session-events';
import { buildAgentContextBlock } from '@/ai/agent/editor-context';
import { surfaceForRequest, resolveAgentSurface, surfaceCopy } from '@/ai/agent/surface';
import { readAgentSurface } from '@/ai/agent/surface-state';
import { runBeforeAgentTurn } from '@/ai/agent/turn-hooks';
import { projectVersionAtom } from '@/code/project/project-fs';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import { componentEditorFileAtom } from '@/code/stores/component-editor-store';
import { cmsEditorOpenAtom } from '@/code/stores/cms-editor-store';
import {
  activeAgentChatIdAtom, loadedAgentChatIdAtom, listAgentChats, getAgentChat, saveAgentChat, deleteAgentChat,
  setAgentChatConversationId, migrateFileKeyedHistory, newAgentChatId, resolveAgentChatId,
} from '@/code/stores/agent-chats-store';
import { NEW_CHAT_TITLE, chatTitleFrom, relativeAge, type AgentChat as StoredAgentChat } from '@/code/project/agent-chats-config';
import { turnsFromStored, storedFromTurns } from './transcript-io';
import DropdownMenu, { type DropdownMenuEntry } from '@/design-system/DropdownMenu';
import ConfirmDialog from '@/design-system/ConfirmDialog';
import { BranchSelector, BranchCreateModal } from './BranchSwitcher';
import { ModelSelector } from './ModelSelector';
import { trace } from '@/shared/debug-trace';
import { agentRunEnd, stopExternalRun, isExternalRunActive } from '@/ai/agent/bridge-tools';
import { refreshCredits } from '@/code/stores/credits-store';


// humanizeFailure lives in ./humanize-failure (the MCP run mirror uses it
// too); re-exported for the existing importers.
import { humanizeFailure } from './humanize-failure';
export { humanizeFailure };

/** The last queued request sent (agentQueuedRequestAtom). Module-level: the
 *  chat body is mounted by several panels at once, and only ONE may send it. */
let consumedQueuedNonce = -1;
/** A refused Settings request waits for an explicit Retry, never an incidental rerender. */
let attemptedQueuedNonce = -1;

function CheckIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="text-[var(--text-tertiary)]">
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

/**
 * Which chat is open, and the way to another one or a new one.
 *
 * The LIST is read when the menu opens, never during render: this body
 * re-renders on every streamed token, and the chats file (transcripts,
 * screenshots) is not something to re-parse sixty times a second for a menu
 * that is closed.
 *
 * Disabled during a run — the reply is streaming into the transcript that is
 * loaded, and swapping it mid-flight would commit that reply to the wrong chat.
 */
function ChatSwitcher({ activeId, title, disabled, onPick, onNew, onDelete }: {
  activeId: string | null;
  title: string;
  disabled: boolean;
  onPick: (id: string) => void;
  onNew: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // The menu hangs off the whole ROW (name + "+"), not the name button: that
  // is the panel's inner width, which is the width the menu should have.
  const rowRef = useRef<HTMLDivElement>(null);
  const chats: StoredAgentChat[] = useMemo(() => (open ? listAgentChats() : []), [open]);

  const items: DropdownMenuEntry[] = useMemo(() => {
    if (!open) return [];
    const now = Date.now();
    const rows: DropdownMenuEntry[] = chats.map((c) => ({
      id: c.id,
      label: c.title,
      shortcut: relativeAge(c.updatedAt, now),
      // The open chat is marked with a check, not a colour: the accent is the
      // selection colour everywhere else in the editor, and a tinted row in a
      // list of plain ones read as a warning rather than "you are here".
      trailingIcon: c.id === activeId ? <CheckIcon /> : undefined,
      onClick: () => onPick(c.id),
    }));
    if (rows.length === 0) rows.push({ id: 'none', label: 'No earlier chats', disabled: true, onClick: () => {} });
    // Only a STORED chat can be deleted; a new one has nothing to delete yet.
    if (activeId && chats.some((c) => c.id === activeId)) {
      rows.push({ type: 'separator' }, { id: 'delete', label: 'Delete this chat', onClick: () => setConfirming(true) });
    }
    return rows;
  }, [open, chats, activeId, onPick]);

  return (
    <div className="px-2 pt-2">
      <div ref={rowRef} className="flex items-center gap-1.5">
        <button
          type="button"
          disabled={disabled}
          title={disabled ? 'Available when the agent has finished' : 'Switch chat'}
          onClick={() => setOpen((v) => !v)}
          className="flex h-7 min-w-0 flex-1 items-center justify-between gap-2 px-[var(--control-pad-x)] text-xs bg-[var(--grid-line)] border border-[var(--control-border)] [--cut-border-color:var(--control-border)] hover:border-[var(--control-border-hover)] hover:[--cut-border-color:var(--control-border-hover)] text-[var(--text-primary)] cut-corners cut-border transition-colors focus:outline-none focus-visible:border-[var(--control-border-hover)] focus-visible:[--cut-border-color:var(--control-border-hover)] disabled:opacity-40 disabled:cursor-default"
        >
          <span className="truncate">{title}</span>
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-[var(--text-tertiary)]">
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </button>
        <button
          type="button"
          title="New chat"
          aria-label="New chat"
          disabled={disabled || !activeId}
          onClick={onNew}
          className="flex h-7 w-7 shrink-0 items-center justify-center cut-corners cut-border bg-[var(--grid-line)] border border-[var(--control-border)] [--cut-border-color:var(--control-border)] text-[var(--text-secondary)] transition-colors enabled:hover:border-[var(--control-border-hover)] enabled:hover:[--cut-border-color:var(--control-border-hover)] enabled:hover:text-[var(--text-primary)] focus:outline-none disabled:opacity-40 disabled:cursor-default"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
            <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        </button>
      </div>
      <DropdownMenu
        isOpen={open}
        onClose={() => setOpen(false)}
        anchorRef={rowRef}
        position="bottom-left"
        matchAnchorWidth
        hoverStyle="subtle"
        items={items}
      />
      {/* One click in a menu, and a chat has no undo — it is not part of the
          document's history. */}
      <ConfirmDialog
        isOpen={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => { setConfirming(false); onDelete(); }}
        title="Delete this chat?"
        message={`"${title}" and its transcript will be removed for everyone on this project. What the agent built stays exactly as it is.`}
        confirmLabel="Delete chat"
        danger
      />
    </div>
  );
}

/** How tall the composer may grow before it scrolls instead (~10 lines). */
const COMPOSER_MAX_HEIGHT = 200;

interface ActiveChatRun {
  chatId: string | null;
  conversationId?: string;
  abort: AbortController;
  events: RevymeAgentEvent[];
  seq: number;
  baseTurns: AgentTurn[];
  changes: AgentChangedFile[];
  pendingNote: string;
  startedAt: Map<string, number>;
  finalized: boolean;
  failed: boolean;
}

/** The in-flight run handle. Module-level for the same reason the chat ids
 *  are atoms: Stop and mid-turn steering have to work from whichever panel
 *  the user is looking at, not only from the one that started the run. */
let runAbort: AbortController | null = null;
let activeRun: ActiveChatRun | null = null;

function formatAttachedContextLines(ref: AgentAttachedNode): string[] {
  const lines: string[] = [];
  if (ref.branch) lines.push(`- Branch: ${ref.branch}`);
  if (ref.parentId) lines.push(`- Parent ID: ${ref.parentId}`);
  if (ref.componentFile) lines.push(`- Component File: ${ref.componentFile}`);
  if (ref.insideComponentInstance) lines.push(`- Inside Component Instance: true (edit component master to style internals)`);
  if (ref.isComponentRoot) lines.push(`- Component Root: true`);
  if (ref.isMotionElement) lines.push(`- Motion Element: true`);
  if (ref.rect) lines.push(`- Rect (px): x=${ref.rect.x}, y=${ref.rect.y}, width=${ref.rect.width}, height=${ref.rect.height}`);
  if (ref.styles && Object.keys(ref.styles).length > 0) lines.push(`- Inline Styles: ${JSON.stringify(ref.styles)}`);
  if (ref.computed && Object.keys(ref.computed).length > 0) lines.push(`- Computed Styles: ${JSON.stringify(ref.computed)}`);
  if (ref.bindings && Object.keys(ref.bindings).length > 0) lines.push(`- Bindings: ${JSON.stringify(ref.bindings)}`);
  if (ref.children && ref.children.length > 0) {
    const kids = ref.children.map((c) => `${c.nodeId} <${c.type}>`).join(', ');
    const more = ref.childrenTotal && ref.childrenTotal > ref.children.length ? ` (+${ref.childrenTotal - ref.children.length} more)` : '';
    lines.push(`- Children: ${kids}${more}`);
  }
  return lines;
}

export default function AgentChat() {
  const store = useStore();
  const [status, setStatus] = useAtom(agentStatusAtom);
  const [error, setError] = useAtom(agentErrorAtom);
  const [conversation, setConversation] = useAtom(agentConversationAtom);
  const [stream, setStream] = useAtom(agentStreamAtom);
  const [tools, setTools] = useAtom(agentToolsAtom);
  const [liveBlocks, setLiveBlocks] = useAtom(agentBlocksAtom);
  const [reasoning, setReasoning] = useAtom(agentReasoningAtom);
  const setChanged = useSetAtom(agentChangedFilesAtom);
  // What the turn runs with — the stored choice, or credits on cloud when the
  // stored one is not offered there (effectiveAgentConfig).
  const config = useAtomValue(effectiveAgentConfigAtom);
  // The chosen model's thinking effort (picked in the model select).
  const efforts = useAtomValue(agentEffortAtom);
  // Element on canvas targeted for the next prompt (via context menu / comment).
  const [attachedNode, setAttachedNode] = useAtom(agentAttachedNodeAtom);
  // Staged tasks queued up from canvas comments waiting to be sent in batch.
  const [stagedTasks, setStagedTasks] = useAtom(agentStagedTasksAtom);
  // Which engines the connected service runs — asked once; none when there
  // is no service (the open-source builder), and the panel says so.
  const [engines, setEngines] = useAtom(agentEnginesAtom);
  const [reachable, setReachable] = useAtom(agentServiceReachableAtom);
  // Ask until the service answers: an unreachable one (restarting, killed,
  // not started yet) is retried every few seconds and on window focus, so
  // the chat unblocks by itself the moment it is back.
  // Re-armed only when the NEED changes (answered ↔ not yet): a failed ask
  // flips `reachable` to false but must not re-run this at once — the timer
  // and window focus do the retrying.
  const needsAsk = engines === null || reachable !== true;
  useEffect(() => {
    if (!needsAsk) return;
    let live = true;
    const ask = () => {
      void fetchAgentEngines().then((e) => {
        if (!live) return;
        if (e === null) { setReachable(false); return; }
        setEngines(e);
        setReachable(true);
      });
    };
    ask();
    const timer = window.setInterval(ask, 5_000);
    window.addEventListener('focus', ask);
    return () => { live = false; window.clearInterval(timer); window.removeEventListener('focus', ask); };
  }, [needsAsk, setEngines, setReachable]);
  const configured = useAtomValue(isAgentConfiguredAtom);
  const bump = useSetAtom(projectVersionAtom);

  const activeFile = useAtomValue(activeFilePathAtom);
  // Which panel this chat is sitting in — for its COPY only. What the agent is
  // told is read fresh at send time (readAgentSurface), never from a render.
  const componentEditorFile = useAtomValue(componentEditorFileAtom);
  const cmsOpen = useAtomValue(cmsEditorOpenAtom);
  const copy = surfaceCopy(resolveAgentSurface({
    activeFilePath: activeFile ?? null, componentEditorFile, cmsOpen,
    cmsCollection: null, cmsExpandedItem: null, cmsFocusedField: null,
  }).kind);
  // CHATS. A conversation belongs to the PROJECT and to a task, not to the file
  // that happens to be open — there is one agent, and "make a blog: the
  // collection and the page" is one conversation across two panels. Stored in
  // `_meta/agent-chats.json` (code/project/agent-chats-config.ts).
  //
  // Both ids live in ATOMS, not refs: several panels mount this body at once
  // over one transcript, and a per-instance "loaded yet?" flag made each newly
  // opened panel reload it — wiping a reply streaming in another.
  const [activeChatId, setActiveChatId] = useAtom(activeAgentChatIdAtom);
  const [loadedChatId, setLoadedChatId] = useAtom(loadedAgentChatIdAtom);
  useEffect(() => {
    // Never swap the transcript under a live run: its reply is still streaming
    // into these atoms and is committed to whatever chat is loaded when it ends.
    if (status === 'running') return;
    migrateFileKeyedHistory();                        // one-time; a no-op ever after
    const id = resolveAgentChatId(activeChatId);
    if (id !== activeChatId) { setActiveChatId(id); return; }
    if (loadedChatId === id) return;
    setLoadedChatId(id);
    setConversation(turnsFromStored(getAgentChat(id)?.messages ?? []));
    setStream('');
    setTools([]);
    setLiveBlocks([]);
    setReasoning('');
    setChanged([]);
    setError(null);
    trace.action('agent-panel:chat-loaded', { id });
  }, [activeChatId, loadedChatId, status, setActiveChatId, setLoadedChatId, setConversation, setStream, setTools, setLiveBlocks, setReasoning, setChanged, setError]);

  // Persist whenever the transcript settles. Guarded on loaded === active: for
  // one render after a switch the atoms still hold the PREVIOUS chat, and
  // saving then would write chat A's transcript into chat B.
  useEffect(() => {
    if (status === 'running') return;
    if (!activeChatId || loadedChatId !== activeChatId) return;
    saveAgentChat(activeChatId, storedFromTurns(conversation));
  }, [activeChatId, loadedChatId, conversation, status]);

  // The stored title is fixed when the chat is created; a chat not stored yet
  // is named by what is being asked right now. Read on a switch or when a run
  // settles — not per render (see ChatSwitcher).
  const chatTitle = useMemo(() => {
    const stored = getAgentChat(activeChatId ?? null)?.title;
    if (stored) return stored;
    const first = conversation.find((t) => t.role === 'user');
    return first ? chatTitleFrom(first.text, !!first.images?.length) : NEW_CHAT_TITLE;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChatId, loadedChatId, status, conversation.length]);

  const pickChat = useCallback((id: string) => {
    trace.action('agent-panel:chat-switch', { id });
    setActiveChatId(id);
  }, [setActiveChatId]);
  const newChat = useCallback(() => {
    trace.action('agent-panel:chat-new', {});
    setActiveChatId(null);
  }, [setActiveChatId]);
  const deleteChat = useCallback(() => {
    if (!activeChatId) return;
    trace.action('agent-panel:chat-delete', { id: activeChatId });
    const idToDelete = activeChatId;
    deleteAgentChat(idToDelete);
    // "Not chosen" — resolves to the most recently active chat that is left,
    // or a new one. Same render as the delete, so the save effect never sees
    // the deleted chat as active and writes it back.
    setActiveChatId(undefined);
    void fetch(`http://localhost:8082/api/agent/session/${encodeURIComponent(idToDelete)}`, { method: 'DELETE' }).catch(() => {});
  }, [activeChatId, setActiveChatId]);

  // STICKY SCROLL. Follow the newest row while the user is already at the
  // bottom, and stop the moment they scroll up to read something — yanking
  // the view back mid-read is worse than missing a row. `nearBottom` carries a
  // few px of slack so sub-pixel layout never reads as "scrolled away".
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  }, []);

  const [input, setInput] = useState('');
  const [draftPrompt, setDraftPrompt] = useAtom(agentDraftPromptAtom);
  useEffect(() => {
    if (draftPrompt) {
      setInput(draftPrompt);
      setDraftPrompt('');
      setTimeout(() => {
        composerRef.current?.focus();
      }, 50);
    }
  }, [draftPrompt, setDraftPrompt]);
  const [attachments, setAttachments] = useState<AgentAttachment[]>([]);
  const [pendingQueued, setPendingQueued] = useState<{ text: string; nonce: number } | null>(null);
  // THE COMPOSER GROWS WITH WHAT IS TYPED. It was a fixed two rows, so a real
  // request — a few sentences — scrolled out of its own box after the second
  // line and had to be written blind. Two rows at rest, growing to a cap, then
  // scrolling; measured from the element because only the browser knows how the
  // text wrapped.
  const composerRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = 'auto';
    // No layout (a hidden panel, a test DOM) reports 0 — leave the rows to size it.
    if (el.scrollHeight > 0) el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX_HEIGHT)}px`;
    if (mirrorRef.current) mirrorRef.current.scrollTop = el.scrollTop;
  }, [input]);
  const [attachNote, setAttachNote] = useState<string | null>(null);
  // The `/` skill menu (SkillMenu.tsx): the query being typed at the caret,
  // and the highlighted row.
  const skills = useProjectSkills();
  const [slash, setSlash] = useState<{ query: string; start: number } | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const slashMatches = slash ? matchSkills(skills, slash.query) : [];
  // Open on a bare "/" even with no skills yet (it points to Settings); once
  // letters are typed, only while something matches — "/tmp" is not a menu.
  const slashOpen = !!slash && (slash.query === '' || slashMatches.length > 0);
  // Skill commands in the draft show as badges (SkillMenu SkillText): a
  // layer under the text box draws the text, the box's own glyphs go
  // transparent. Only while the draft HAS a command — plain typing stays a
  // plain text box.
  const skillNames = skills.map((k) => k.name);
  const draftHasSkill = skillSegments(input, skillNames).some((seg) => seg.skill);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const readSlash = (el: HTMLTextAreaElement) => {
    const next = slashQueryAt(el.value, el.selectionStart ?? el.value.length);
    setSlash((prev) => (prev?.query === next?.query && prev?.start === next?.start ? prev : next));
    if (next?.query !== slash?.query) setSlashIndex(0);
  };
  const pickSkill = (name: string) => {
    const el = composerRef.current;
    if (!el || !slash) return;
    const next = applySkillPick(input, el.selectionStart ?? input.length, slash.start, name);
    setInput(next.text);
    setSlash(null);
    trace.action('agent-panel:skill-picked', { name });
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(next.caret, next.caret); });
  };
  const setSettingsOpen = useSetAtom(settingsOverlayOpenAtom);
  const setSettingsSection = useSetAtom(settingsSectionAtom);
  const manageSkills = () => {
    setSlash(null);
    setSettingsSection('skills');
    setSettingsOpen(true);
  };
  const [creatingBranch, setCreatingBranch] = useState(false);

  useEffect(() => {
    if (!stick.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  });

  // PASTE AN IMAGE. Only a paste that IS an image is taken over — text pastes
  // (including the ones that carry a rendered bitmap beside the text) fall
  // through to the textarea untouched; see imageFilesFromClipboard.
  const onPaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = imageFilesFromClipboard(e.clipboardData);
    if (files.length === 0) return;
    e.preventDefault();
    const room = roomFor(attachments.length);
    const taken = files.slice(0, room);
    trace.action('agent-panel:paste-image', { pasted: files.length, taken: taken.length });
    setAttachNote(files.length > room ? `Up to ${MAX_ATTACHMENTS} images per message.` : null);
    if (taken.length === 0) return;
    void Promise.all(taken.map(fileToAttachment)).then((made) => {
      const ok = made.filter((a): a is AgentAttachment => !!a);
      if (ok.length < made.length) setAttachNote('That image could not be read.');
      // Re-check the room at commit time: two quick pastes both measured it
      // against the same stale count.
      if (ok.length > 0) setAttachments((cur) => [...cur, ...ok.slice(0, roomFor(cur.length))]);
    });
  }, [attachments.length]);

  const removeAttachment = useCallback((index: number) => {
    setAttachments((cur) => cur.filter((_, i) => i !== index));
    setAttachNote(null);
  }, []);

  const syncRun = useCallback((run: ActiveChatRun) => {
    const view = foldAgentSession(run.events);
    setConversation([...run.baseTurns, ...view.turns]);
    setStream(view.liveTurn?.text ?? '');
    setTools([...(view.liveTurn?.tools ?? [])]);
    setLiveBlocks([...(view.liveTurn?.blocks ?? [])]);
    setReasoning(view.liveTurn?.reasoning ?? '');
    const lastCommitted = view.turns[view.turns.length - 1];
    setError(view.error && lastCommitted?.error !== view.error ? view.error : null);
    setStatus(view.status);
  }, [setConversation, setStream, setTools, setLiveBlocks, setReasoning, setError, setStatus]);

  // `override`: a request queued from outside the chat (Settings → Skills) —
  // sent as is, leaving whatever the user is typing (and attaching) alone.
  const send = useCallback(async (override?: string, queuedNonce?: number) => {
    const fromDraft = override === undefined;
    let text = fromDraft ? input.trim() : override!;
    const hasPayload = !!text.trim() || stagedTasks.length > 0 || !!attachedNode || (fromDraft && attachments.length > 0);
    if (!hasPayload) return;
    if (queuedNonce !== undefined && status === 'running') return;

    // Settle buffered editor changes before consuming the draft or creating a
    // chat turn. A refused save must leave the user's request available.
    if (!runBeforeAgentTurn()) {
      setError('Could not save the current editor changes. Fix the save issue and try again.');
      if (queuedNonce !== undefined) setPendingQueued({ text, nonce: queuedNonce });
      trace.action('agent-panel:turn-blocked-unsaved-editor', {});
      return;
    }

    if (stagedTasks.length > 0) {
      const taskBlocks = stagedTasks.map((t, i) => [
        `Task ${i + 1}:`,
        `- Target Element: ${t.nodeName || t.nodeId}`,
        `- Node ID: ${t.nodeId}`,
        `- File: ${t.filePath}`,
        t.nodeType ? `- Tag: <${t.nodeType}>` : null,
        ...formatAttachedContextLines(t.refData),
        `- Instruction: ${t.comment}`,
      ].filter(Boolean).join('\n')).join('\n\n');

      const parts = [
        `[Staged Tasks to Execute (${stagedTasks.length})]`,
        `Please perform the following tasks on the specified elements using revyme-builder MCP tools:`,
        '',
        taskBlocks,
        '',
        text ? `[Additional Instructions]\n${text}` : null,
      ].filter(Boolean).join('\n');

      text = parts;
      setStagedTasks([]);
      if (attachedNode) setAttachedNode(null);
    } else if (attachedNode) {
      const parts = [
        `[Target Element]`,
        `- File: ${attachedNode.filePath}`,
        `- Node ID: ${attachedNode.nodeId}`,
        attachedNode.type ? `- Type: <${attachedNode.type}>` : null,
        attachedNode.textContent ? `- Content: "${attachedNode.textContent}"` : null,
        attachedNode.variant ? `- Variant: ${attachedNode.variant}` : null,
        attachedNode.viewport ? `- Viewport: ${attachedNode.viewport}` : null,
        ...formatAttachedContextLines(attachedNode),
        '',
        `[User Instructions]`,
        text,
      ].filter(Boolean).join('\n');
      text = parts;
      setAttachedNode(null);
    }

    if (queuedNonce !== undefined) {
      consumedQueuedNonce = queuedNonce;
      setPendingQueued(null);
    }

    const images: AgentTurnImage[] = fromDraft ? attachments.map(({ full, thumb, width, height }) => ({ full, thumb, width, height })) : [];
    // Skills the message names with /name ride this turn's context.
    const invoked = invokedSkillNames(text, listProjectSkills());
    stick.current = true;   // sending is an explicit "show me"
    // A NEW chat becomes a real one with its first message. Mark it loaded in
    // the same breath, or the load effect would "open" it — empty — over this
    // very message.
    let currentChatId = activeChatId;
    if (!currentChatId) {
      currentChatId = newAgentChatId();
      setLoadedChatId(currentChatId);
      setActiveChatId(currentChatId);
    }
    if (fromDraft) {
      setInput('');
      setAttachments([]);
      setAttachNote(null);
    }
    setSlash(null);

    const ac = new AbortController();
    runAbort = ac;

    let run: ActiveChatRun;
    const steeringActiveInApp = status === 'running' && !!activeRun && !activeRun.finalized;
    if (steeringActiveInApp) {
      run = activeRun!;
      const prevAbort = run.abort;
      run.abort = ac;
      run.chatId = currentChatId ?? run.chatId;
      run.changes = [];
      run.pendingNote = '';
      run.startedAt.clear();
      run.failed = false;
      run.events.push({
        seq: ++run.seq,
        ts: Date.now(),
        origin: 'user',
        type: 'turn_steered',
        text,
        ...(images.length > 0 ? { images } : {}),
        ...(invoked.length > 0 ? { skills: invoked } : {}),
      });
      setChanged([]);
      syncRun(run);
      prevAbort.abort('steered');
      try {
        agentRunEnd({});
      } catch (err) {
        trace.error('agent-panel:steer-run-end-failed', err);
      }
      trace.action('agent-panel:turn-steered', { chars: text.length, images: images.length });
    } else {
      if (status === 'running' && isExternalRunActive()) {
        stopExternalRun();
      }
      if (activeRun && !activeRun.finalized) {
        activeRun.finalized = true;
        activeRun.abort.abort('superseded');
      }
      const turnId = `turn-${Date.now().toString(36)}`;
      const baseTurns = [...store.get(agentConversationAtom)];
      const seedEvents: RevymeAgentEvent[] = [];
      let seq = 0;
      if (status === 'running') {
        const liveStream = store.get(agentStreamAtom);
        const liveReasoning = store.get(agentReasoningAtom);
        const liveTools = store.get(agentToolsAtom);
        if (liveReasoning) seedEvents.push({ seq: ++seq, ts: Date.now(), origin: 'user', type: 'reasoning_delta', text: liveReasoning });
        for (const t of liveTools) {
          seedEvents.push({ seq: ++seq, ts: Date.now(), origin: 'user', type: 'tool_started', id: t.id, name: t.name, count: t.count, note: t.note });
          if (t.ok !== null) {
            seedEvents.push({ seq: ++seq, ts: Date.now(), origin: 'user', type: 'tool_finished', id: t.id, ok: t.ok, detail: t.detail, ms: t.ms, image: t.image });
          }
        }
        if (liveStream) seedEvents.push({ seq: ++seq, ts: Date.now(), origin: 'user', type: 'text_delta', text: liveStream });
        seedEvents.push({
          seq: ++seq,
          ts: Date.now(),
          origin: 'user',
          type: 'turn_steered',
          text,
          ...(images.length > 0 ? { images } : {}),
          ...(invoked.length > 0 ? { skills: invoked } : {}),
        });
      } else {
        seedEvents.push({
          seq: ++seq,
          ts: Date.now(),
          origin: 'user',
          type: 'turn_started',
          turnId,
          text,
          ...(images.length > 0 ? { images } : {}),
          ...(invoked.length > 0 ? { skills: invoked } : {}),
        });
      }
      run = {
        chatId: currentChatId ?? null,
        abort: ac,
        events: seedEvents,
        seq,
        baseTurns,
        changes: [],
        pendingNote: '',
        startedAt: new Map(),
        finalized: false,
        failed: false,
      };
      activeRun = run;
      setChanged([]);
      syncRun(run);
    }

    const viewBeforeStream = foldAgentSession(run.events);
    const history = buildAgentHistory([...run.baseTurns, ...viewBeforeStream.turns.slice(0, -1)], { text, images });

    try {
      // Read the surface after the pre-turn commit, so the description and
      // manual the service attaches agree about where the user is working.
      const surface = readAgentSurface();
      trace.action('agent-panel:turn-start', { surface: surface.kind, images: images.length });
      const existingConvId = (currentChatId ? getAgentChat(currentChatId)?.conversationId : undefined) ?? run.conversationId;
      const iter = streamAgentTurn({
        messages: history,
        config,
        chatId: currentChatId ?? undefined,
        conversationId: existingConvId,
        contextBlock: buildAgentContextBlock(surface, invoked),
        surface: surfaceForRequest(surface),
        reasoning: effortWire(effortFor(efforts, config.provider, config.model)),
        signal: ac.signal,
      })[Symbol.asyncIterator]();

      const abortPromise = new Promise<{ aborted: true }>((resolve) => {
        if (ac.signal.aborted) {
          resolve({ aborted: true });
        } else {
          ac.signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true });
        }
      });

      while (true) {
        const next = await Promise.race([
          iter.next().then((r) => ({ aborted: false as const, r })),
          abortPromise,
        ]);
        if (next.aborted || ac.signal.aborted || activeRun !== run || run.abort !== ac) {
          void iter.return?.(undefined).catch(() => {});
          break;
        }
        if (next.r.done) break;
        const ev = next.r.value;

        if (ev.type === 'conversation_id') {
          run.conversationId = ev.conversationId;
          if (currentChatId) {
            setAgentChatConversationId(currentChatId, ev.conversationId);
          }
        } else if (ev.type === 'text') {
          run.events.push({ seq: ++run.seq, ts: Date.now(), origin: 'user', type: 'text_delta', text: ev.text });
          syncRun(run);
        } else if (ev.type === 'reasoning') {
          run.pendingNote += ev.text;
          run.events.push({ seq: ++run.seq, ts: Date.now(), origin: 'user', type: 'reasoning_delta', text: ev.text });
          syncRun(run);
        } else if (ev.type === 'tool_call') {
          const note = run.pendingNote.trim() || undefined;
          run.pendingNote = '';
          run.startedAt.set(ev.id, Date.now());
          run.events.push({
            seq: ++run.seq,
            ts: Date.now(),
            origin: 'user',
            type: 'tool_started',
            id: ev.id,
            name: ev.name,
            count: countFor(ev.input),
            ...(note ? { note } : {}),
          });
          syncRun(run);
        } else if (ev.type === 'tool_result') {
          const began = run.startedAt.get(ev.id);
          const ms = began !== undefined ? Date.now() - began : undefined;
          run.events.push({
            seq: ++run.seq,
            ts: Date.now(),
            origin: 'user',
            type: 'tool_finished',
            id: ev.id,
            ok: ev.ok,
            ...(!ev.ok ? { detail: humanizeFailure(ev.content) } : {}),
            ...(ms !== undefined ? { ms } : {}),
            ...(ev.image ? { image: ev.image } : {}),
          });
          syncRun(run);
          // A tool landed — refresh every panel that reads the project.
          bump((v) => v + 1);
        } else if (ev.type === 'turn_changes') {
          run.changes = ev.changes;
          setChanged(ev.changes);
        } else if (ev.type === 'error') {
          run.failed = true;
          run.events.push({ seq: ++run.seq, ts: Date.now(), origin: 'system', type: 'turn_failed', message: ev.message });
          syncRun(run);
        }
      }
    } catch (err) {
      if (!ac.signal.aborted && activeRun === run && run.abort === ac) {
        const message = err instanceof Error ? err.message : String(err);
        run.failed = true;
        run.events.push({ seq: ++run.seq, ts: Date.now(), origin: 'system', type: 'turn_failed', message });
        syncRun(run);
      }
    } finally {
      // If a newer steered turn took over `run.abort`, or `stop()` already finalized
      // the run, leave the active run and atoms alone.
      if (activeRun === run && run.abort === ac && !run.finalized) {
        run.finalized = true;
        activeRun = null;
        if (runAbort === ac) runAbort = null;
        // The service ends the run over the bridge (run_end releases the branch
        // lock). When the stream DIES instead — the service crashed or
        // restarted, the network dropped — that message never comes, and the
        // tab stayed locked read-only ("Agent is editing main") until a reload
        // (2026-09-22). The panel is the one place that knows the turn is over,
        // so it closes any run still open. A normal turn has already been
        // ended by the service, and this is a no-op; if the service is in fact
        // still alive and calls another tool, that call opens a fresh run.
        try {
          const orphan = agentRunEnd({});
          if (orphan.runId) trace.action('agent-panel:orphan-run-closed', { runId: orphan.runId, files: orphan.changes.length });
        } catch (err) { trace.error('agent-panel:orphan-run-close-failed', err); }
        if (!run.failed) {
          run.events.push({ seq: ++run.seq, ts: Date.now(), origin: 'user', type: 'turn_completed', changes: run.changes });
        }
        syncRun(run);
        bump((v) => v + 1);
        // A credits run was billed when it ended — show the new balance (after
        // the service's write lands, like the other AI panels do).
        if (config.provider === 'revyme') window.setTimeout(() => { void refreshCredits(); }, 1200);
        const lastView = foldAgentSession(run.events);
        const lastAssistant = [...lastView.turns].reverse().find((t) => t.role === 'assistant');
        trace.action('agent-panel:turn-end', { tools: lastAssistant?.tools?.length ?? 0, chars: lastAssistant?.text.length ?? 0 });
      }
    }
  }, [input, attachments, stagedTasks, attachedNode, status, config, efforts, activeChatId, store, syncRun, setActiveChatId, setLoadedChatId, setStagedTasks, setAttachedNode, setChanged, setError, bump]);

  // Stop whichever run is live: the chat's own (abort its stream — the
  // service ends the turn), or an EXTERNAL agent's (end it here; its client
  // is out of reach, so its next calls are refused with the reason).
  // A request queued from outside the chat (Settings → Skills → Generate).
  // Sent once, by whichever mounted chat gets here first.
  const queued = useAtomValue(agentQueuedRequestAtom);
  useEffect(() => {
    if (!queued) { setPendingQueued(null); return; }
    if (consumedQueuedNonce === queued.nonce) {
      setPendingQueued(prev => prev?.nonce === queued.nonce ? null : prev);
      return;
    }
    if (status === 'running' || !configured) return;
    if (attemptedQueuedNonce === queued.nonce) {
      setPendingQueued(prev => prev?.nonce === queued.nonce ? prev : { text: queued.text, nonce: queued.nonce });
      return;
    }
    attemptedQueuedNonce = queued.nonce;
    trace.action('agent-panel:queued-request', { chars: queued.text.length });
    void send(queued.text, queued.nonce);
  }, [queued, status, configured, send]);

  const stop = () => {
    if (activeRun && !activeRun.finalized) {
      const run = activeRun;
      const ac = run.abort;
      run.finalized = true;
      activeRun = null;
      if (runAbort === ac) runAbort = null;
      if (!run.failed) {
        run.events.push({ seq: ++run.seq, ts: Date.now(), origin: 'user', type: 'turn_completed', changes: run.changes });
      }
      syncRun(run);
      ac.abort('stopped');
      try {
        agentRunEnd({});
      } catch (err) {
        trace.error('agent-panel:stop-run-end-failed', err);
      }
      bump((v) => v + 1);
      return;
    }
    if (runAbort) {
      runAbort.abort('stopped');
      runAbort = null;
    } else if (isExternalRunActive()) {
      stopExternalRun();
    }
    setStatus('idle');
  };

  const hasLiveAtoms = !!(stream || reasoning || tools.length > 0 || liveBlocks.length > 0 || status === 'running');
  const liveTurn: AgentTurn | null = hasLiveAtoms
    ? {
        role: 'assistant',
        text: stream,
        blocks: liveBlocks,
        tools,
        reasoning,
      }
    : null;
  const emptyMessage = configured
    ? copy.empty
    : 'The agent runs on Revyme credits, which this AI service does not offer.';
  const visiblePendingQueued = pendingQueued && queued?.nonce === pendingQueued.nonce && consumedQueuedNonce !== pendingQueued.nonce
    ? pendingQueued
    : null;

  return (
    <div className="flex h-full flex-col">
      <ChatSwitcher
        activeId={activeChatId ?? null}
        title={chatTitle}
        disabled={status === 'running'}
        onPick={pickChat}
        onNew={newChat}
        onDelete={deleteChat}
      />
      <ChatTranscript
        turns={conversation}
        liveTurn={liveTurn}
        status={status}
        error={error}
        emptyMessage={emptyMessage}
        pendingQueued={visiblePendingQueued}
        onRetryQueued={(t, n) => void send(t, n)}
        scrollRef={scrollRef}
        onScroll={onScroll}
      />

      {/* Breathing room under the field: the footer's buttons sat on the
          panel's bottom edge with the symmetric p-2. */}
      <div className="relative px-2 pt-2 pb-4">
        {slashOpen && (
          <SkillMenu skills={slashMatches} activeIndex={Math.min(slashIndex, Math.max(0, slashMatches.length - 1))} onPick={pickSkill} onHover={setSlashIndex} onManage={manageSkills} />
        )}
        {(attachments.length > 0 || attachNote) && (
          <div className="flex flex-col gap-1 pb-1.5 pt-1">
            <ImageStrip images={attachments} onRemove={removeAttachment} />
            {attachNote && <span className="text-[11px] text-[var(--text-tertiary)]">{attachNote}</span>}
          </div>
        )}
        {stagedTasks.length > 0 && (
          <div data-testid="agent-staged-tasks" className="flex flex-col gap-1.5 p-2 mb-2 bg-[var(--bg-secondary)] border border-[var(--border-light)] cut-corners text-xs animate-fadeIn">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <span className="flex h-4 w-4 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--accent-fg)] text-[10px] font-bold">
                  {stagedTasks.length}
                </span>
                <span className="font-semibold text-[var(--text-primary)] text-xs">
                  Staged Tasks ({stagedTasks.length})
                </span>
              </div>
              <button
                type="button"
                onClick={() => setStagedTasks([])}
                className="text-[10px] text-[var(--text-tertiary)] hover:text-[var(--accent-danger,#dc2626)] transition-colors"
              >
                Clear all
              </button>
            </div>
            <div className="flex flex-col gap-1 max-h-[140px] overflow-y-auto pr-0.5">
              {stagedTasks.map((t, idx) => (
                <div
                  key={t.id}
                  className="flex items-start gap-1.5 p-1.5 rounded bg-[var(--bg-primary)] border border-[var(--border-light)] text-xs"
                >
                  <span className="shrink-0 px-1 py-0.2 rounded text-[9px] font-mono font-bold bg-[var(--accent)] text-[var(--accent-fg)]">
                    #{idx + 1}
                  </span>
                  <div className="flex flex-col min-w-0 flex-1">
                    <div className="flex items-center gap-1">
                      <span className="font-mono text-[10px] font-semibold text-[var(--accent)] truncate max-w-[130px]">
                        {t.nodeName || t.nodeId}
                      </span>
                      {t.nodeType && (
                        <span className="text-[9px] text-[var(--text-tertiary)]">
                          &lt;{t.nodeType}&gt;
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-[var(--text-primary)] break-words leading-tight mt-0.5">
                      {t.comment}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setStagedTasks((prev) => prev.filter((item) => item.id !== t.id))}
                    className="text-[var(--text-tertiary)] hover:text-[var(--accent-danger,#dc2626)] p-0.5 text-xs leading-none"
                    title="Remove task"
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
        {attachedNode && (
          <div className="flex items-center gap-1.5 px-2 py-1 mb-1.5 bg-[var(--bg-secondary)] border border-[var(--border-light)] cut-corners text-xs text-[var(--text-primary)] animate-fadeIn">
            <span className="text-[10px] uppercase font-bold text-[var(--accent)] tracking-wider">Target</span>
            <span className="font-mono text-[11px] truncate max-w-[120px]">{attachedNode.name || attachedNode.nodeId}</span>
            <span className="text-[10px] text-[var(--text-tertiary)] truncate">({attachedNode.filePath})</span>
            <button
              type="button"
              onClick={() => setAttachedNode(null)}
              className="ml-auto text-[var(--text-tertiary)] hover:text-[var(--text-primary)] p-0.5 text-xs leading-none"
              title="Remove target"
            >
              ✕
            </button>
          </div>
        )}
        {/* ONE box: the text area on top, a footer inside it — a hairline, the
            model and branch chips on the left, Send / Stop on the right. The border and
            its hover / focus steps live on the wrapper (focus-within), so the
            footer is part of the field rather than a row floating under it.
            NEUTRAL focus, not --border-focus: that token is the accent, and the
            accent means "selected" everywhere else in this editor — a composer
            ringed in it the whole time you type reads as an alarm. */}
        <div
          data-testid="agent-composer"
          className={`flex flex-col bg-[var(--grid-line)] border border-[var(--control-border)] [--cut-border-color:var(--control-border)] hover:border-[var(--control-border-hover)] hover:[--cut-border-color:var(--control-border-hover)] focus-within:border-[var(--control-border-hover)] focus-within:[--cut-border-color:var(--control-border-hover)] cut-corners cut-border transition-colors ${configured ? '' : 'opacity-40'}`}
        >
          <div className="relative">
          {draftHasSkill && (
            <div
              ref={mirrorRef}
              aria-hidden
              data-testid="agent-composer-mirror"
              // Same box as the textarea below: padding, size, line height,
              // wrapping — so every glyph lands where the caret thinks it is.
              className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap [overflow-wrap:break-word] px-3 py-2.5 text-xs leading-relaxed text-[var(--text-primary)]"
            >
              {/* A trailing newline needs a glyph after it to take its line. */}
              <SkillText text={`${input}\u200b`} names={skillNames} />
            </div>
          )}
          <textarea
            ref={composerRef}
            // Two lines empty; it grows with the text (the effect above) up
            // to COMPOSER_MAX_HEIGHT. Three empty lines was mostly blank box.
            rows={2}
            value={input}
            disabled={!configured}
            onChange={(e) => { setInput(e.target.value); readSlash(e.target); }}
            onPaste={onPaste}
            onClick={(e) => readSlash(e.currentTarget)}
            onKeyUp={(e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') readSlash(e.currentTarget); }}
            onBlur={() => setSlash(null)}
            onKeyDown={(e) => {
              // The skill menu takes the keys while it is open.
              if (slashOpen) {
                if (e.key === 'ArrowDown' && slashMatches.length > 0) { e.preventDefault(); setSlashIndex((i) => (i + 1) % slashMatches.length); return; }
                if (e.key === 'ArrowUp' && slashMatches.length > 0) { e.preventDefault(); setSlashIndex((i) => (i - 1 + slashMatches.length) % slashMatches.length); return; }
                if ((e.key === 'Enter' || e.key === 'Tab') && slashMatches.length > 0 && !e.shiftKey) {
                  e.preventDefault();
                  pickSkill(slashMatches[Math.min(slashIndex, slashMatches.length - 1)].name);
                  return;
                }
                if (e.key === 'Escape') { e.preventDefault(); setSlash(null); return; }
              }
              if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); }
            }}
            placeholder={configured ? copy.placeholder
              : reachable === false ? 'Can\u2019t reach the Revyme AI service — retrying…'
              : engines && engines.length === 0 ? 'No agent runs on this server'
              : 'This AI service does not run Revyme credits'}
            onScroll={(e) => { if (mirrorRef.current) mirrorRef.current.scrollTop = e.currentTarget.scrollTop; }}
            className={`relative block w-full resize-none bg-transparent px-3 py-2.5 text-xs leading-relaxed placeholder:text-[var(--text-tertiary)] focus:outline-none ${
              draftHasSkill ? 'scrollbar-hide text-transparent caret-[var(--text-primary)]' : 'text-[var(--text-primary)]'
            }`}
          />
          </div>
          {/* The chips SHRINK and truncate; the send never does. The chip
              buttons kept their full text width and ran under the send
              circle in a narrow panel (2026-09-23). */}
          <div className="flex items-center justify-between gap-2 border-t border-[var(--border-light)] px-2 py-1.5">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              {/* The credit model the next turn runs on — ModelSelector.tsx. */}
              <ModelSelector />
              <span aria-hidden className="h-4 w-px shrink-0 bg-[var(--border-light)]" />
              {/* The branch the next turn lands on — see BranchSwitcher.tsx. */}
              <BranchSelector disabled={status === 'running'} onRequestCreate={() => setCreatingBranch(true)} />
            </div>
            {/* The comment box's round send — same glyph, same 24px circle —
                and while a run is live the same circle in red with a square:
                stop. One spot, one shape, the meaning in the colour. */}
            <div className="flex items-center gap-1.5">
              {status === 'running' && (
                <button
                  type="button"
                  onClick={stop}
                  title="Stop the run"
                  aria-label="Stop"
                  data-testid="agent-stop"
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--accent-danger,#dc2626)] text-white transition-[filter] hover:brightness-110"
                >
                  <svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor" style={{ pointerEvents: 'none' }}>
                    <rect x="4" y="4" width="16" height="16" rx="2" />
                  </svg>
                </button>
              )}
              <button
                type="button"
                onClick={() => void send()}
                disabled={!configured || (!input.trim() && attachments.length === 0 && stagedTasks.length === 0)}
                title={status === 'running' ? 'Steer the run' : 'Send'}
                aria-label="Send"
                data-testid="agent-send"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-colors enabled:bg-[var(--accent)] enabled:text-[var(--accent-fg)] enabled:hover:brightness-110 disabled:bg-[var(--bg-hover)] disabled:text-[var(--text-tertiary)] disabled:cursor-not-allowed"
              >
                <svg width="12" height="12" viewBox="0 0 24 24" style={{ pointerEvents: 'none' }}>
                  <path fill="currentColor" d="M19.5 2.001a3.5 3.5 0 0 1 3.03 5.249l-7.5 12.99a3.5 3.5 0 0 1-6.411-.842l-1.5-5.595l8.77-5.064a1 1 0 0 0-1-1.732L6.12 12.07L2.026 7.975A3.5 3.5 0 0 1 4.5 2z" />
                </svg>
              </button>
            </div>
          </div>
        </div>
      </div>

      <BranchCreateModal isOpen={creatingBranch} onClose={() => setCreatingBranch(false)} />
    </div>
  );
}
