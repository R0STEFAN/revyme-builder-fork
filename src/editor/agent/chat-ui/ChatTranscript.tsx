// chat-ui/ChatTranscript.tsx — pure props-only transcript renderer.
//
// Zero Jotai atoms, zero network calls. Receives folded turns + liveTurn
// (from foldAgentSession) and renders the exact transcript UI.

import { useState } from 'react';
import type React from 'react';
import type { AgentBlock, AgentStatus, AgentTurn, AgentTurnImage } from '@/code/stores/agent-chat-store';
import { SkillText } from '../SkillMenu';
import { renderMarkdown } from '../markdown';
import { ActivityList } from '../ActivityCard';
import { ReasoningCard } from '../ReasoningCard';
import ChangesCard from '../ChangesCard';
import { visibleBlocks } from '../transcript-io';

export function BusyDots() {
  return (
    <span className="inline-flex gap-[2px] align-middle">
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="h-[3px] w-[3px] animate-pulse rounded-full bg-current opacity-60"
          style={{ animationDelay: `${i * 0.16}s` }}
        />
      ))}
    </span>
  );
}

/**
 * The model's deliberation: collapsed by default, muted, and visually separate
 * from the answer. Kept for legacy saved turns that hold `reasoning` without
 * a reasoning block.
 */
function ThoughtBlock({ text, live }: { text: string; live?: boolean }) {
  const [open, setOpen] = useState(false);
  if (!text.trim()) return null;
  return (
    <div className="px-0.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-baseline gap-1.5 text-left text-[12px] leading-relaxed text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-secondary)]"
      >
        {live && <BusyDots />}
        <span>Thought</span>
        <span className="text-[10px] text-[var(--text-disabled)]">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <p className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-[12px] leading-relaxed text-[var(--text-secondary)]">
          {text}
        </p>
      )}
    </div>
  );
}

function Bubble({ role, children }: { role: 'user' | 'assistant'; children: React.ReactNode }) {
  if (role === 'assistant') {
    return (
      <div className="px-0.5 text-[12px] leading-relaxed text-[var(--text-prose)] break-words">
        {children}
      </div>
    );
  }
  return (
    <div className="cut-corners bg-[var(--bg-hover)]/50 px-2.5 py-1.5 text-[12px] leading-relaxed whitespace-pre-wrap break-words text-[var(--text-secondary)]">
      {children}
    </div>
  );
}

function AssistantText({ text }: { text: string }) {
  return <Bubble role="assistant">{renderMarkdown(text)}</Bubble>;
}

/**
 * Pasted images — shared by the composer's pending strip and sent turns.
 */
export function ImageStrip({
  images,
  onRemove,
}: {
  images: readonly (AgentTurnImage & { id?: string })[];
  onRemove?: (index: number) => void;
}) {
  if (images.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {images.map((im, i) => (
        <div key={im.id ?? i} className="group relative h-12 w-12 shrink-0">
          <img
            src={im.thumb}
            alt={onRemove ? 'Image to send with your message' : 'Image sent with this message'}
            className="h-full w-full cut-corners border border-[var(--border-default)] object-cover"
          />
          {onRemove && (
            <button
              type="button"
              title="Remove image"
              aria-label="Remove image"
              onClick={() => onRemove(i)}
              className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--bg-panel)] text-[11px] leading-none text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
            >
              &times;
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

function blocksForLiveTurn(liveTurn: AgentTurn | null): AgentBlock[] {
  if (!liveTurn) return [];
  if (liveTurn.blocks && liveTurn.blocks.length > 0) return visibleBlocks(liveTurn.blocks);
  const fallback: AgentBlock[] = [];
  if (liveTurn.reasoning?.trim()) fallback.push({ kind: 'reasoning', text: liveTurn.reasoning });
  if (liveTurn.tools && liveTurn.tools.length > 0) fallback.push({ kind: 'tools', tools: liveTurn.tools });
  if (liveTurn.text.trim()) fallback.push({ kind: 'text', text: liveTurn.text });
  return fallback;
}

export interface ChatTranscriptProps {
  turns: readonly AgentTurn[];
  liveTurn: AgentTurn | null;
  status: AgentStatus;
  error: string | null;
  emptyMessage: string;
  pendingQueued?: { text: string; nonce: number } | null;
  onRetryQueued?: (text: string, nonce: number) => void;
  scrollRef?: React.RefObject<HTMLDivElement | null>;
  onScroll?: React.UIEventHandler<HTMLDivElement>;
}

export function ChatTranscript({
  turns,
  liveTurn,
  status,
  error,
  emptyMessage,
  pendingQueued,
  onRetryQueued,
  scrollRef,
  onScroll,
}: ChatTranscriptProps) {
  const shownLiveBlocks = blocksForLiveTurn(liveTurn);
  const hasLiveContent = !!liveTurn && (
    !!liveTurn.text
    || !!liveTurn.reasoning
    || (liveTurn.tools?.length ?? 0) > 0
    || shownLiveBlocks.length > 0
  );
  const showLiveSection = hasLiveContent || status === 'running';
  const lastTurnError = turns[turns.length - 1]?.error;
  const showLooseError = !!error && error !== lastTurnError;

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={scrollRef} onScroll={onScroll} className="agent-scroll-fade h-full overflow-auto scrollbar-hide px-3">
        {turns.length === 0 && !hasLiveContent && status !== 'running' && (
          <p className="py-6 text-center text-[11px] leading-relaxed text-[var(--text-tertiary)]">
            {emptyMessage}
          </p>
        )}

        <div className="flex flex-col gap-3">
          {turns.map((turn, i) => (
            <div key={i} className="flex flex-col gap-3">
              {turn.role === 'assistant' && turn.reasoning && !turn.blocks?.some((b) => b.kind === 'reasoning') && (
                <ThoughtBlock text={turn.reasoning} />
              )}
              {turn.role === 'user' || !turn.blocks ? (
                (turn.text || turn.role === 'user') && (turn.role === 'user'
                  ? (
                    <>
                      {turn.images && <ImageStrip images={turn.images} />}
                      {(turn.text || !turn.images?.length) && (
                        <Bubble role="user">{turn.skills?.length ? <SkillText text={turn.text} names={turn.skills} /> : turn.text}</Bubble>
                      )}
                      {turn.via && (
                        <span className="-mt-2 px-0.5 text-[10px] text-[var(--text-tertiary)]" data-testid="agent-turn-via">
                          via {turn.via}
                        </span>
                      )}
                      {turn.skills && turn.skills.length > 0 && (
                        <span className="-mt-2 px-0.5 text-[10px] text-[var(--text-tertiary)]" data-testid="agent-turn-skills">
                          Used {turn.skills.map((n) => `/${n}`).join(', ')}
                        </span>
                      )}
                    </>
                  )
                  : <AssistantText text={turn.text} />)
              ) : (
                visibleBlocks(turn.blocks).map((b, bi) => (b.kind === 'text'
                  ? (b.text.trim() && <AssistantText key={bi} text={b.text} />)
                  : b.kind === 'reasoning'
                    ? <ReasoningCard key={bi} text={b.text} live={false} />
                    : <ActivityList key={bi} tools={b.tools} />))
              )}
              {turn.role === 'assistant' && !turn.blocks && turn.tools && turn.tools.length > 0 && (
                <ActivityList tools={turn.tools} />
              )}
              {turn.role === 'assistant' && turn.error && (
                <div className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-[var(--accent-danger,#dc2626)]" data-testid="agent-turn-error">
                  {turn.error}
                </div>
              )}
              {turn.role === 'assistant' && turn.changes && turn.changes.length > 0 && (
                <ChangesCard
                  files={turn.changes}
                  canRevert={i === turns.length - 1 && status !== 'running'}
                />
              )}
            </div>
          ))}

          {showLiveSection && (
            <div className="flex flex-col gap-3">
              {shownLiveBlocks.map((b, bi, shown) => {
                const last = bi === shown.length - 1;
                if (b.kind === 'reasoning') return <ReasoningCard key={bi} text={b.text} live={last && status === 'running'} />;
                if (b.kind === 'text') {
                  if (!b.text.trim()) return null;
                  return (
                    <Bubble key={bi} role="assistant">
                      {renderMarkdown(b.text)}
                      {last && status === 'running' && <span className="text-[var(--text-tertiary)]"><BusyDots /></span>}
                    </Bubble>
                  );
                }
                return <ActivityList key={bi} tools={b.tools} live={last && status === 'running'} />;
              })}
              {status === 'running' && shownLiveBlocks.length === 0 && (
                <div className="flex items-center gap-1.5 px-0.5 text-[11px] text-[var(--text-tertiary)]">
                  <BusyDots />
                  <span>Working…</span>
                </div>
              )}
            </div>
          )}
        </div>

        {showLooseError && (
          <div className="py-2 text-[11px] text-[var(--accent-danger,#dc2626)]">{error}</div>
        )}
        {pendingQueued && onRetryQueued && (
          <div data-testid="agent-queued-retry" role="status" className="flex items-center gap-2 py-2 text-[11px] text-[var(--text-secondary)]">
            <span className="min-w-0 flex-1 truncate" title={pendingQueued.text}>Settings request: {pendingQueued.text}</span>
            <button
              type="button"
              aria-label="Retry queued request"
              disabled={status === 'running'}
              onClick={() => onRetryQueued(pendingQueued.text, pendingQueued.nonce)}
              className="shrink-0 text-[var(--accent-secondary)] underline"
            >
              Retry
            </button>
          </div>
        )}
      </div>
      <div aria-hidden className="agent-edge-blur agent-edge-blur-top" />
      <div aria-hidden className="agent-edge-blur agent-edge-blur-bottom" />
    </div>
  );
}
