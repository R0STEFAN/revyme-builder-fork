// WorkingFramesOverlay.tsx — Canvas-space overlay rendering active agent
// working-frame highlights and per-frame quote pills without touching iframe DOM.

import React, { useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { transformManager } from '@/canvas/transform';
import {
  frameQuotesAtom,
  workingFramesAtom,
} from '@/code/stores/agent-canvas-presence-store';
import {
  viewportPositionsAtom,
  viewportWidthsAtom,
  viewportsConfigAtom,
} from '@/code/stores/viewport-store';

function useTransform() {
  const [transform, setTransform] = useState(() => transformManager.getTransform());
  useEffect(
    () => transformManager.subscribe(() => setTransform(transformManager.getTransform())),
    [],
  );
  return transform;
}

interface ResolvedViewportBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function resolveViewportBox(
  frameKey: string,
  viewports: ReturnType<typeof useAtomValue<typeof viewportsConfigAtom>>,
  positions: Record<string, { x: number; y: number }>,
  widths: Record<string, number>,
): ResolvedViewportBox | null {
  const vp = viewports.find((item) => item.id === frameKey && !item.hidden);
  if (!vp) return null;

  const pos = positions[vp.id] ?? (Number.isFinite(vp.x) && Number.isFinite(vp.y) ? { x: vp.x, y: vp.y } : null);
  if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return null;

  const rawWidth = widths[vp.id] ?? (vp.designWidth && vp.designWidth > 0 ? vp.designWidth : vp.width);
  const width = Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : 320;
  const height = typeof vp.height === 'number' && Number.isFinite(vp.height) && vp.height > 0 ? vp.height : 200;

  return { x: pos.x, y: pos.y, width, height };
}

export const WorkingFramesOverlay: React.FC = () => {
  const workingFrames = useAtomValue(workingFramesAtom);
  const frameQuotes = useAtomValue(frameQuotesAtom);
  const viewports = useAtomValue(viewportsConfigAtom);
  const positions = useAtomValue(viewportPositionsAtom);
  const widths = useAtomValue(viewportWidthsAtom);
  const transform = useTransform();

  if (workingFrames.length === 0 && frameQuotes.length === 0) return null;

  const anchoredFrames: Array<{ entry: (typeof workingFrames)[number]; box: ResolvedViewportBox }> = [];
  const fallbackFrames: Array<(typeof workingFrames)[number]> = [];
  for (const entry of workingFrames) {
    const box = resolveViewportBox(entry.frameKey, viewports, positions, widths);
    if (box) anchoredFrames.push({ entry, box });
    else fallbackFrames.push(entry);
  }

  const anchoredQuotes: Array<{ quote: (typeof frameQuotes)[number]; box: ResolvedViewportBox }> = [];
  const fallbackQuotes: Array<(typeof frameQuotes)[number]> = [];
  for (const quote of frameQuotes) {
    const box = resolveViewportBox(quote.frameKey, viewports, positions, widths);
    if (box) anchoredQuotes.push({ quote, box });
    else fallbackQuotes.push(quote);
  }

  const workingKeys = new Set(workingFrames.map((f) => f.frameKey));

  return (
    <>
      {(anchoredFrames.length > 0 || anchoredQuotes.length > 0) && (
        <div
          data-working-frames-layer=""
          style={{
            position: 'absolute',
            inset: 0,
            pointerEvents: 'none',
            transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
            transformOrigin: '0 0',
            zIndex: 3,
          }}
        >
          {anchoredFrames.map(({ entry, box }) => (
            <div
              key={entry.frameKey}
              data-testid="working-frame-badge"
              data-working-frame={entry.frameKey}
              style={{
                position: 'absolute',
                left: box.x,
                top: box.y,
                width: box.width,
                minHeight: box.height,
                borderRadius: 10,
                border: '1.5px solid rgba(59, 130, 246, 0.55)',
                backgroundColor: 'rgba(59, 130, 246, 0.04)',
                boxShadow: '0 0 0 1px rgba(59, 130, 246, 0.14)',
                pointerEvents: 'none',
              }}
            >
              <div
                style={{
                  position: 'absolute',
                  top: 8,
                  left: 8,
                  maxWidth: Math.max(160, box.width - 16),
                  padding: '3px 9px',
                  borderRadius: 9999,
                  backgroundColor: 'rgba(24, 24, 27, 0.9)',
                  border: '1px solid rgba(59, 130, 246, 0.45)',
                  color: '#eff6ff',
                  fontSize: 11,
                  fontWeight: 500,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {entry.label}
              </div>
            </div>
          ))}

          {anchoredQuotes.map(({ quote, box }) => (
            <div
              key={quote.frameKey}
              data-testid="frame-quote-badge"
              data-frame-quote={quote.frameKey}
              style={{
                position: 'absolute',
                left: box.x + 8,
                top: box.y + (workingKeys.has(quote.frameKey) ? 38 : 8),
                maxWidth: Math.max(180, box.width - 16),
                padding: '4px 10px',
                borderRadius: 9999,
                backgroundColor: 'rgba(24, 24, 27, 0.92)',
                border: '1px solid rgba(161, 161, 170, 0.35)',
                color: '#f4f4f5',
                fontSize: 11,
                fontWeight: 500,
                boxShadow: '0 6px 18px rgba(0, 0, 0, 0.18)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                pointerEvents: 'none',
              }}
            >
              {quote.text}
            </div>
          ))}
        </div>
      )}

      {(fallbackFrames.length > 0 || fallbackQuotes.length > 0) && (
        <div
          data-working-frames-fallback=""
          style={{
            position: 'absolute',
            top: 16,
            right: 16,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-end',
            gap: 6,
            pointerEvents: 'none',
            zIndex: 3,
          }}
        >
          {fallbackFrames.map((entry) => (
            <div
              key={entry.frameKey}
              data-testid="working-frame-badge"
              data-working-frame={entry.frameKey}
              style={{
                maxWidth: 280,
                padding: '4px 10px',
                borderRadius: 9999,
                backgroundColor: 'rgba(24, 24, 27, 0.9)',
                border: '1px solid rgba(59, 130, 246, 0.45)',
                color: '#eff6ff',
                fontSize: 11,
                fontWeight: 500,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {entry.label}
            </div>
          ))}
          {fallbackQuotes.map((quote) => (
            <div
              key={quote.frameKey}
              data-testid="frame-quote-badge"
              data-frame-quote={quote.frameKey}
              style={{
                maxWidth: 280,
                padding: '4px 10px',
                borderRadius: 9999,
                backgroundColor: 'rgba(24, 24, 27, 0.92)',
                border: '1px solid rgba(161, 161, 170, 0.35)',
                color: '#f4f4f5',
                fontSize: 11,
                fontWeight: 500,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {quote.text}
            </div>
          ))}
        </div>
      )}
    </>
  );
};

export default WorkingFramesOverlay;
