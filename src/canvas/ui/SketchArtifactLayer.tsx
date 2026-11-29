// SketchArtifactLayer.tsx — Canvas-space overlay rendering untrusted HTML sketch
// artifacts inside null-origin sandboxed iframes (strictly without allow-same-origin).

import React, { useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { transformManager } from '@/canvas/transform';
import { sketchArtifactsAtom } from '@/code/stores/sketch-artifacts-store';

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
  const transform = useTransform();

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
      {artifacts.map((artifact) => (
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
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.12)',
          }}
        >
          <div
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
              flexShrink: 0,
            }}
          >
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {artifact.title}
            </span>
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
            }}
          />
        </div>
      ))}
    </div>
  );
};

export default SketchArtifactLayer;
