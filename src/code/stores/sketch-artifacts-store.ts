// sketch-artifacts-store.ts — Jotai store for null-origin HTML/CSS/JS sketch artifacts
// rendered on the infinite canvas prior to canonical TSX promotion.

import { atom, getDefaultStore } from 'jotai';
import { projectFS } from '@/code/project/project-fs';
import { trace } from '@/shared/debug-trace';

export const SKETCH_ARTIFACTS_FILE_PATH = '_meta/artifacts.json';

export interface SketchArtifact {
  id: string;
  title: string;
  html: string;
  x: number;
  y: number;
  width: number;
  height: number;
  updatedAt: number;
}

export const sketchArtifactsAtom = atom<SketchArtifact[]>([]);

function isValidSketchArtifact(value: unknown): value is SketchArtifact {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === 'string' &&
    typeof item.title === 'string' &&
    typeof item.html === 'string' &&
    typeof item.x === 'number' &&
    typeof item.y === 'number' &&
    typeof item.width === 'number' &&
    typeof item.height === 'number' &&
    typeof item.updatedAt === 'number' &&
    Number.isFinite(item.x) &&
    Number.isFinite(item.y) &&
    Number.isFinite(item.width) &&
    Number.isFinite(item.height) &&
    Number.isFinite(item.updatedAt)
  );
}

/** Parse `_meta/artifacts.json` content into valid `SketchArtifact[]` entries. */
export function parseSketchArtifactsJson(raw: string | null | undefined): SketchArtifact[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidSketchArtifact);
  } catch {
    return [];
  }
}

/**
 * Sync `sketchArtifactsAtom` from `projectFS._meta/artifacts.json` when present.
 * When `_meta/artifacts.json` does not exist in `projectFS`, preserves direct
 * in-memory `sketchArtifactsAtom` state untouched.
 */
export function syncSketchArtifactsFromProjectFS(): boolean {
  const raw = projectFS.readFile(SKETCH_ARTIFACTS_FILE_PATH);
  if (raw === null) return false;
  const parsed = parseSketchArtifactsJson(raw);
  getDefaultStore().set(sketchArtifactsAtom, parsed);
  trace.state('sketch-artifacts:sync-from-project-fs', { count: parsed.length });
  return true;
}

function nextForkArtifactId(sourceId: string, existingIds: Set<string>): string {
  const randomSuffix = () =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  let candidate = `${sourceId}-fork-${randomSuffix()}`;
  while (existingIds.has(candidate)) {
    candidate = `${sourceId}-fork-${randomSuffix()}`;
  }
  return candidate;
}

/**
 * Insert or update a sketch artifact. When `expectedUpdatedAt` is supplied,
 * enforces optimistic CAS against an existing artifact with matching `id`.
 */
export function upsertSketchArtifact(
  artifact: SketchArtifact,
  expectedUpdatedAt?: number,
): boolean {
  const store = getDefaultStore();
  const prev = store.get(sketchArtifactsAtom);
  const existingIdx = prev.findIndex((item) => item.id === artifact.id);

  if (expectedUpdatedAt !== undefined) {
    const current = existingIdx >= 0 ? prev[existingIdx] : undefined;
    if (!current || current.updatedAt !== expectedUpdatedAt) {
      trace.action('sketch-artifacts:upsert-conflict', {
        id: artifact.id,
        expectedUpdatedAt,
        actualUpdatedAt: current?.updatedAt ?? null,
      });
      return false;
    }
  }

  const entry: SketchArtifact = { ...artifact };
  const next = existingIdx >= 0
    ? prev.map((item, idx) => (idx === existingIdx ? entry : item))
    : [...prev, entry];

  store.set(sketchArtifactsAtom, next);
  trace.action('sketch-artifacts:upsert', {
    id: entry.id,
    updatedAt: entry.updatedAt,
    created: existingIdx === -1,
  });
  return true;
}

/**
 * Clone an existing sketch artifact at a canvas-space offset and insert the fork.
 * Returns null if the source artifact id is not found.
 */
export function forkSketchArtifact(
  id: string,
  offset: { x: number; y: number },
): SketchArtifact | null {
  const store = getDefaultStore();
  const prev = store.get(sketchArtifactsAtom);
  const orig = prev.find((item) => item.id === id);
  if (!orig) return null;

  const existingIds = new Set(prev.map((item) => item.id));
  const forked: SketchArtifact = {
    ...orig,
    id: nextForkArtifactId(orig.id, existingIds),
    x: orig.x + offset.x,
    y: orig.y + offset.y,
    updatedAt: Math.max(Date.now(), orig.updatedAt + 1),
  };

  store.set(sketchArtifactsAtom, [...prev, forked]);
  trace.action('sketch-artifacts:fork', {
    sourceId: id,
    forkedId: forked.id,
    offset,
  });
  return forked;
}

/** Remove a sketch artifact by id. */
export function deleteSketchArtifact(id: string): void {
  const store = getDefaultStore();
  const prev = store.get(sketchArtifactsAtom);
  const next = prev.filter((item) => item.id !== id);
  if (next.length !== prev.length) {
    store.set(sketchArtifactsAtom, next);
  }
  trace.action('sketch-artifacts:delete', {
    id,
    removed: next.length !== prev.length,
  });
}
