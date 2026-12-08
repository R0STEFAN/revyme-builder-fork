// style-target-store.ts — Active style editing target (Inline vs CSS Class vs Pseudo-state).

import { atom } from 'jotai';
import type { PseudoKind } from '@/code/parsing/pseudo-parser';

export type StyleTarget =
  | { kind: 'inline'; pseudo?: PseudoKind }
  | { kind: 'class'; classes: string[]; pseudo?: PseudoKind; descendant?: string; filePath: string; langScoped?: boolean };

export const DEFAULT_STYLE_TARGET: StyleTarget = { kind: 'inline' };

export const styleTargetAtom = atom<StyleTarget>(DEFAULT_STYLE_TARGET);
export const defaultStyleTargetAtom = atom<StyleTarget>(DEFAULT_STYLE_TARGET);
export const styleStatePreviewAtom = atom<boolean>(true);
