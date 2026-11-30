// SketchArtifactLayer.tsx — Canvas-space overlay rendering untrusted HTML sketch
// artifacts inside null-origin sandboxed iframes (strictly without allow-same-origin).

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getDefaultStore, useAtomValue } from 'jotai';
import { transformManager } from '@/canvas/transform';
import { projectFS, projectVersionAtom } from '@/code/project/project-fs';
import {
  SKETCH_ARTIFACTS_FILE_PATH,
  deleteSketchArtifact,
  sketchArtifactsAtom,
  syncSketchArtifactsFromProjectFS,
  upsertSketchArtifact,
} from '@/code/stores/sketch-artifacts-store';
import { trace } from '@/shared/debug-trace';

function useTransform() {
  const [transform, setTransform] = useState(() => transformManager.getTransform());
  useEffect(
    () => transformManager.subscribe(() => setTransform(transformManager.getTransform())),
    [],
  );
  return transform;
}

export const SketchArtifactLayer: React.FC = () => {
  const artifacts = useAtomValue(sketchArtifactsAtom);
  const projectVersion = useAtomValue(projectVersionAtom);
  const transform = useTransform();
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const dragRef = useRef<{
    id: string;
    startClientX: number;
    startClientY: number;
    startX: number;
    startY: number;
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    syncSketchArtifactsFromProjectFS();
  }, [projectVersion]);

  const persistArtifactsIfBacked = useCallback(() => {
    if (projectFS.exists(SKETCH_ARTIFACTS_FILE_PATH)) {
      const current = getDefaultStore().get(sketchArtifactsAtom);
      projectFS.writeFile(SKETCH_ARTIFACTS_FILE_PATH, JSON.stringify(current, null, 2));
    }
  }, []);

  useEffect(() => {
    if (!draggingId) return;

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const drag = dragRef.current;
      if (!drag) return;

      const scale = transformManager.getTransform().scale || 1;
      const dx = (moveEvent.clientX - drag.startClientX) / scale;
      const dy = (moveEvent.clientY - drag.startClientY) / scale;
      const nextX = Math.round(drag.startX + dx);
      const nextY = Math.round(drag.startY + dy);

      const list = getDefaultStore().get(sketchArtifactsAtom);
      const current = list.find((item) => item.id === drag.id);
      if (!current) return;
      if (current.x === nextX && current.y === nextY) return;

      drag.moved = true;
      upsertSketchArtifact({
        ...current,
        x: nextX,
        y: nextY,
        updatedAt: Math.max(Date.now(), current.updatedAt + 1),
      });
    };

    const finishDrag = () => {
      const drag = dragRef.current;
      dragRef.current = null;
      setDraggingId(null);
      if (!drag || !drag.moved) return;

      const latest = getDefaultStore().get(sketchArtifactsAtom).find((item) => item.id === drag.id);
      trace.action('sketch-artifacts:drag-move', {
        id: drag.id,
        x: latest?.x ?? null,
        y: latest?.y ?? null,
      });
      persistArtifactsIfBacked();
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', finishDrag);
    window.addEventListener('blur', finishDrag);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', finishDrag);
      window.removeEventListener('blur', finishDrag);
    };
  }, [draggingId, persistArtifactsIfBacked]);

  const handleHeaderMouseDown = (
    e: React.MouseEvent<HTMLDivElement>,
    artifact: { id: string; x: number; y: number },
  ) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement | null)?.closest('button')) return;
    e.preventDefault();
    e.stopPropagation();

    dragRef.current = {
      id: artifact.id,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startX: artifact.x,
      startY: artifact.y,
      moved: false,
    };
    setDraggingId(artifact.id);
  };

  const handleRemove = (id: string) => {
    deleteSketchArtifact(id);
    persistArtifactsIfBacked();
  };

  if (artifacts.length === 0) return null;

  return (
    <div
      data-sketch-artifact-layer=""
      style={{
        position: 'absolute',
        inset: 0,
        pointerEvents: 'none',
        transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
        transformOrigin: '0 0',
        zIndex: 2,
      }}
    >
      {artifacts.map((artifact) => {
        const isDragging = draggingId === artifact.id;
        return (
        <div
          key={artifact.id}
          data-sketch-artifact-id={artifact.id}
          style={{
            position: 'absolute',
            left: artifact.x,
            top: artifact.y,
            width: artifact.width,
            height: artifact.height,
            pointerEvents: 'auto',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
            borderRadius: 8,
            border: '1px solid var(--border-light, #e5e7eb)',
            backgroundColor: 'var(--bg-primary, #ffffff)',
            boxShadow: isDragging
              ? '0 16px 36px rgba(0, 0, 0, 0.2)'
              : '0 8px 24px rgba(0, 0, 0, 0.12)',
          }}
        >
          <div
            data-sketch-artifact-header={artifact.id}
            onMouseDown={(e) => handleHeaderMouseDown(e, artifact)}
            style={{
              height: 28,
              padding: '0 10px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontSize: 11,
              fontWeight: 500,
              color: 'var(--text-secondary, #52525b)',
              borderBottom: '1px solid var(--border-light, #e5e7eb)',
              backgroundColor: 'var(--bg-secondary, #f4f4f5)',
              cursor: isDragging ? 'grabbing' : 'grab',
              userSelect: 'none',
              flexShrink: 0,
            }}
          >
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {artifact.title}
            </span>
            <button
              type="button"
              aria-label="Remove sketch"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => handleRemove(artifact.id)}
              style={{
                border: 'none',
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
                padding: '0 2px',
                marginLeft: 8,
                fontSize: 12,
                lineHeight: 1,
                flexShrink: 0,
              }}
            >
              ×
            </button>
          </div>
          <iframe
            sandbox="allow-scripts"
            srcDoc={artifact.html}
            title={artifact.title}
            style={{
              flex: 1,
              width: '100%',
              height: '100%',
              border: 'none',
              background: '#ffffff',
              pointerEvents: draggingId ? 'none' : 'auto',
            }}
          />
        </div>
        );
      })}
    </div>
  );
};

export default SketchArtifactLayer;
