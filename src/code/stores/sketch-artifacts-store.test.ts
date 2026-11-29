import { getDefaultStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { projectFS } from '@/code/project/project-fs';
import {
  SKETCH_ARTIFACTS_FILE_PATH,
  deleteSketchArtifact,
  forkSketchArtifact,
  parseSketchArtifactsJson,
  sketchArtifactsAtom,
  syncSketchArtifactsFromProjectFS,
  upsertSketchArtifact,
} from './sketch-artifacts-store';

describe('sketch-artifacts-store', () => {
  beforeEach(() => {
    projectFS.deleteFile(SKETCH_ARTIFACTS_FILE_PATH);
    getDefaultStore().set(sketchArtifactsAtom, []);
  });

  afterEach(() => {
    projectFS.deleteFile(SKETCH_ARTIFACTS_FILE_PATH);
    getDefaultStore().set(sketchArtifactsAtom, []);
  });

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

  it('syncs sketchArtifactsAtom from _meta/artifacts.json when present and preserves in-memory state when missing', () => {
    const inMemory = {
      id: 'mem-1',
      title: 'In Memory',
      html: '<div>Mem</div>',
      x: 10,
      y: 20,
      width: 300,
      height: 200,
      updatedAt: 50,
    };
    upsertSketchArtifact(inMemory);
    expect(syncSketchArtifactsFromProjectFS()).toBe(false);
    expect(getDefaultStore().get(sketchArtifactsAtom)).toEqual([inMemory]);

    const fsArtifact = {
      id: 'fs-1',
      title: 'FS Sketch',
      html: '<section>From ProjectFS</section>',
      x: 40,
      y: 80,
      width: 420,
      height: 310,
      updatedAt: 123,
    };
    projectFS.writeFile(
      SKETCH_ARTIFACTS_FILE_PATH,
      JSON.stringify([fsArtifact, { id: 'bad-entry', title: 42 }]),
    );

    expect(parseSketchArtifactsJson('not-json')).toEqual([]);
    expect(syncSketchArtifactsFromProjectFS()).toBe(true);
    expect(getDefaultStore().get(sketchArtifactsAtom)).toEqual([fsArtifact]);
  });
});
