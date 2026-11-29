import { act, render, screen } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { beforeEach, describe, expect, it } from 'vitest';
import { transformManager } from '@/canvas/transform';
import { sketchArtifactsAtom } from '@/code/stores/sketch-artifacts-store';
import { SketchArtifactLayer } from './SketchArtifactLayer';

describe('<SketchArtifactLayer />', () => {
  beforeEach(() => {
    getDefaultStore().set(sketchArtifactsAtom, []);
    transformManager.setTransform({ x: 200, y: 100, scale: 0.5 });
  });

  it('mounts sandbox="allow-scripts" strictly WITHOUT allow-same-origin', () => {
    getDefaultStore().set(sketchArtifactsAtom, [
      {
        id: 'art-1',
        title: 'Sketch',
        html: '<div>Hi</div>',
        x: 10,
        y: 20,
        width: 320,
        height: 240,
        updatedAt: 1,
      },
    ]);
    const { container } = render(<SketchArtifactLayer />);
    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe?.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(iframe?.getAttribute('srcdoc')).toBe('<div>Hi</div>');
    expect(iframe?.getAttribute('title')).toBe('Sketch');
    expect(screen.getByText('Sketch')).toBeTruthy();
  });

  it('renders nothing when there are no sketch artifacts and updates transform when camera changes', async () => {
    const { container, rerender } = render(<SketchArtifactLayer />);
    expect(container.firstChild).toBeNull();

    act(() => {
      getDefaultStore().set(sketchArtifactsAtom, [
        {
          id: 'art-2',
          title: 'Card Draft',
          html: '<p>Hello</p>',
          x: 50,
          y: 80,
          width: 360,
          height: 220,
          updatedAt: 2,
        },
      ]);
      transformManager.setTransform({ x: 120, y: 60, scale: 1.25 });
    });
    rerender(<SketchArtifactLayer />);

    const layer = container.querySelector('[data-sketch-artifact-layer]') as HTMLElement | null;
    expect(layer).not.toBeNull();
    expect(layer?.style.pointerEvents).toBe('none');
    expect(layer?.style.transformOrigin).toBe('0 0');
    const card = container.querySelector('[data-sketch-artifact-id="art-2"]') as HTMLElement | null;
    expect(card).not.toBeNull();
    expect(card?.style.left).toBe('50px');
    expect(card?.style.top).toBe('80px');
    expect(card?.style.width).toBe('360px');
    expect(card?.style.height).toBe('220px');
    expect(card?.style.pointerEvents).toBe('auto');
  });
});
