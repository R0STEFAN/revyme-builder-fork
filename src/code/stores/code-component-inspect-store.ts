import { atom, type Atom, type PrimitiveAtom, type WritableAtom } from 'jotai';
import type { CodeComponentVisualReport } from '@/code/components/visual-editability';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import { trace } from '@/shared/debug-trace';

export type CodeComponentInteractionMode = 'select' | 'interact';

export interface CodeComponentInspectContext {
  filePath: string;
  editability: CodeComponentVisualReport;
  previewProps: Record<string, any>;
  artboardWidth: number;
  artboardHeight: number | 'auto';
  interactionMode: CodeComponentInteractionMode;
  activeCloneIndex: number;
  /** Incremented by "Reset state" button to remount live React state cleanly */
  remountNonce: number;
  /** Optional propName -> cmsSlug map inferred from the clicked page instance */
  propCmsMap?: Record<string, string>;
  /** When set in Visual Code Component Mode, panel edits target `@media (max-width: Npx)` instead of base styles. */
  activeBreakpointWidth?: number | null;
}

/** Active Visual Code Component inspection session, or null when inactive. */
export const codeComponentInspectContextAtom: PrimitiveAtom<CodeComponentInspectContext | null> =
  atom<CodeComponentInspectContext | null>(null);

/** True only when an inspect context exists and matches the active file path. */
export const isVisualCodeComponentModeAtom: Atom<boolean> = atom((get) => {
  const ctx = get(codeComponentInspectContextAtom);
  if (!ctx) return false;
  return get(activeFilePathAtom) === ctx.filePath;
});

/** Reads/writes the canvas interaction mode ('select' vs 'interact'), defaulting to 'select' when inactive. */
export const codeComponentInteractionModeAtom: WritableAtom<
  CodeComponentInteractionMode,
  [CodeComponentInteractionMode],
  void
> = atom(
  (get) => (get(isVisualCodeComponentModeAtom) ? get(codeComponentInspectContextAtom)?.interactionMode ?? 'select' : 'select'),
  (get, set, mode: CodeComponentInteractionMode) => {
    const ctx = get(codeComponentInspectContextAtom);
    if (!ctx || ctx.interactionMode === mode) return;
    trace.action('code-component-inspect:interaction-mode', {
      filePath: ctx.filePath,
      from: ctx.interactionMode,
      to: mode,
    });
    set(codeComponentInspectContextAtom, { ...ctx, interactionMode: mode });
  },
);

export const codeComponentActiveBreakpointAtom: Atom<number | null> = atom((get) => {
  if (!get(isVisualCodeComponentModeAtom)) return null;
  const w = get(codeComponentInspectContextAtom)?.activeBreakpointWidth;
  return typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : null;
});

export const codeComponentArtboardWidthAtom: Atom<number | null> = atom((get) => {
  if (!get(isVisualCodeComponentModeAtom)) return null;
  const w = get(codeComponentInspectContextAtom)?.artboardWidth;
  return typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : null;
});

/** Map of element ID -> clone bounding rects for repeated `.map()` elements in inspect mode. */
export const codeComponentLinkedCloneRectsAtom: PrimitiveAtom<Map<string, DOMRect[]>> =
  atom<Map<string, DOMRect[]>>(new Map());
