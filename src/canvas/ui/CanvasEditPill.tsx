import React from 'react';
import { useAtom, useAtomValue } from 'jotai';
import {
  agentWaitingOnAtom,
  canvasEditPillAtom,
} from '@/code/stores/agent-canvas-presence-store';
import { useViewerReason } from '@/code/stores/viewer-mode-store';
import { trace } from '@/shared/debug-trace';

export const CanvasEditPill: React.FC = () => {
  const [pill, setPill] = useAtom(canvasEditPillAtom);
  const waitingOnFallback = useAtomValue(agentWaitingOnAtom);
  const viewerReason = useViewerReason();

  if (!pill) return null;

  const waitingText = pill.waitingOn || waitingOnFallback || 'Waiting for input';
  const failedDetail = pill.waitingOn || pill.instruction;
  // BottomToolbar docks at bottom:0 (~44px tall, z-[9998]); viewer/agent/offline
  // banners occupy bottom:68. Stack above whichever top-most bar is active.
  const bottomOffsetClass = viewerReason !== null ? 'bottom-[104px]' : 'bottom-[68px]';

  const handleDismiss = () => {
    trace.action('canvas-edit-pill:dismiss', { runId: pill.runId, phase: pill.phase });
    setPill(null);
  };

  return (
    <div className={`fixed ${bottomOffsetClass} left-1/2 z-[9999] -translate-x-1/2 pointer-events-none`}>
      <div
        data-testid="canvas-edit-pill"
        data-phase={pill.phase}
        data-run-id={pill.runId}
        role="status"
        aria-live="polite"
        className="pointer-events-auto flex items-center gap-2.5 rounded-full border border-[var(--border-light,#333)] bg-[var(--bg-primary,#18181b)]/95 px-3.5 py-1.5 text-xs text-[var(--text-primary,#fff)] shadow-2xl backdrop-blur-md"
      >
        {pill.phase === 'working' && (
          <>
            <span
              aria-hidden
              className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent,#3b82f6)] animate-pulse"
            />
            <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--accent,#3b82f6)]">
              Working
            </span>
            <span className="max-w-[260px] truncate text-[var(--text-primary,#fafafa)]">
              {pill.instruction || 'Applying edit…'}
            </span>
            {pill.targetNodeIds.length > 0 && (
              <span className="rounded-full bg-[var(--bg-secondary,#27272a)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary,#a1a1aa)]">
                {pill.targetNodeIds.length === 1
                  ? pill.targetNodeIds[0]
                  : `${pill.targetNodeIds.length} targets`}
              </span>
            )}
          </>
        )}

        {pill.phase === 'waiting' && (
          <>
            <span
              aria-hidden
              className="h-2 w-2 shrink-0 rounded-full bg-amber-400 animate-pulse"
            />
            <span className="text-[10px] font-semibold uppercase tracking-wider text-amber-400">
              Waiting
            </span>
            <span className="max-w-[280px] truncate font-medium text-[var(--text-primary,#fafafa)]">
              {waitingText}
            </span>
          </>
        )}

        {pill.phase === 'done' && (
          <>
            <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
            <span className="font-medium text-emerald-300">Edit applied</span>
            {pill.instruction && (
              <span className="max-w-[220px] truncate text-[var(--text-secondary,#a1a1aa)]">
                {pill.instruction}
              </span>
            )}
            <button
              type="button"
              onClick={handleDismiss}
              aria-label="Dismiss"
              className="ml-0.5 rounded-full px-1 text-[11px] leading-none text-[var(--text-tertiary,#71717a)] transition-colors hover:text-[var(--text-primary,#fff)]"
            >
              ✕
            </button>
          </>
        )}

        {pill.phase === 'failed' && (
          <>
            <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-danger,#ef4444)]" />
            <span className="font-medium text-red-400">Edit failed</span>
            {failedDetail && (
              <span className="max-w-[240px] truncate text-[var(--text-secondary,#a1a1aa)]">
                {failedDetail}
              </span>
            )}
            <button
              type="button"
              onClick={handleDismiss}
              aria-label="Dismiss"
              className="ml-0.5 rounded-full px-1 text-[11px] leading-none text-[var(--text-tertiary,#71717a)] transition-colors hover:text-[var(--text-primary,#fff)]"
            >
              ✕
            </button>
          </>
        )}
      </div>
    </div>
  );
};

export default CanvasEditPill;
