import { act, fireEvent, render, screen } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { transformManager } from '@/canvas/transform';
import { projectFS, projectVersionAtom } from '@/code/project/project-fs';
import { SKETCH_ARTIFACTS_FILE_PATH, sketchArtifactsAtom } from '@/code/stores/sketch-artifacts-store';
import { SketchArtifactLayer } from './SketchArtifactLayer';

describe('<SketchArtifactLayer />', () => {
  beforeEach(() => {
    projectFS.deleteFile(SKETCH_ARTIFACTS_FILE_PATH);
    getDefaultStore().set(sketchArtifactsAtom, []);
    transformManager.setTransform({ x: 200, y: 100, scale: 0.5 });
  });

  afterEach(() => {
    projectFS.deleteFile(SKETCH_ARTIFACTS_FILE_PATH);
    getDefaultStore().set(sketchArtifactsAtom, []);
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

  it('syncs from _meta/artifacts.json on projectVersionAtom bump and persists dismiss back to ProjectFS', () => {
    const store = getDefaultStore();
    const { container } = render(<SketchArtifactLayer />);
    expect(container.firstChild).toBeNull();

    const artifact = {
      id: 'art-sync-1',
      title: 'Synced Hero',
      html: '<main>Hero Sketch</main>',
      x: 24,
      y: 48,
      width: 480,
      height: 320,
      updatedAt: 500,
    };

    act(() => {
      projectFS.writeFile(SKETCH_ARTIFACTS_FILE_PATH, JSON.stringify([artifact]));
      store.set(projectVersionAtom, (v) => v + 1);
    });

    expect(screen.getByText('Synced Hero')).toBeTruthy();
    const iframe = container.querySelector('iframe');
    expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe?.getAttribute('sandbox')).not.toContain('allow-same-origin');

    fireEvent.click(screen.getByRole('button', { name: 'Remove sketch' }));
    expect(store.get(sketchArtifactsAtom)).toEqual([]);
    expect(JSON.parse(projectFS.readFile(SKETCH_ARTIFACTS_FILE_PATH)!)).toEqual([]);
    expect(container.firstChild).toBeNull();
  });

  it('preserves direct sketchArtifactsAtom writes when _meta/artifacts.json is absent even if projectVersionAtom bumps', () => {
    const store = getDefaultStore();
    const direct = {
      id: 'art-direct',
      title: 'Direct In-Memory',
      html: '<div>Direct</div>',
      x: 0,
      y: 0,
      width: 300,
      height: 200,
      updatedAt: 10,
    };
    store.set(sketchArtifactsAtom, [direct]);

    render(<SketchArtifactLayer />);
    act(() => {
      store.set(projectVersionAtom, (v) => v + 1);
    });

    expect(screen.getByText('Direct In-Memory')).toBeTruthy();
    expect(store.get(sketchArtifactsAtom)).toEqual([direct]);
  });
});
