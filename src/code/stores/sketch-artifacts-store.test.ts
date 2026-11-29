import { getDefaultStore } from 'jotai';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  deleteSketchArtifact,
  forkSketchArtifact,
  sketchArtifactsAtom,
  upsertSketchArtifact,
} from './sketch-artifacts-store';

describe('sketch-artifacts-store', () => {
  beforeEach(() => getDefaultStore().set(sketchArtifactsAtom, []));

  it('enforces optimistic expectedUpdatedAt CAS and explicit fork/delete', () => {
    const a = {
      id: 'art-1',
      title: 'Hero A',
      html: '<div>A</div>',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
      updatedAt: 100,
    };
    expect(upsertSketchArtifact(a)).toBe(true);
    expect(upsertSketchArtifact({ ...a, html: '<div>B</div>', updatedAt: 200 }, 999)).toBe(false);
    expect(upsertSketchArtifact({ ...a, html: '<div>B</div>', updatedAt: 200 }, 100)).toBe(true);
    expect(getDefaultStore().get(sketchArtifactsAtom)[0]?.html).toBe('<div>B</div>');

    const forked = forkSketchArtifact('art-1', { x: 440, y: 0 });
    expect(forked).not.toBeNull();
    expect(forked?.id).not.toBe('art-1');
    expect(forked?.x).toBe(440);
    expect(forked?.y).toBe(0);
    expect(forked?.html).toBe('<div>B</div>');

    deleteSketchArtifact('art-1');
    expect(getDefaultStore().get(sketchArtifactsAtom)).toHaveLength(1);
    expect(getDefaultStore().get(sketchArtifactsAtom)[0]?.id).toBe(forked?.id);
  });

  it('returns false on expectedUpdatedAt CAS for missing artifact and null when forking missing id', () => {
    expect(
      upsertSketchArtifact(
        { id: 'missing', title: 'Missing', html: '<div />', x: 0, y: 0, width: 100, height: 100, updatedAt: 1 },
        100,
      ),
    ).toBe(false);
    expect(forkSketchArtifact('missing', { x: 10, y: 20 })).toBeNull();
  });
});
