// save-store.ts — Jotai atoms for the current save status, revision conflicts, and local recovery.

import { atom } from 'jotai';
import type { ProjectData } from './types';

export type SaveStatus = 'saved' | 'saving' | 'unsaved' | 'error';

export interface SaveConflictInfo {
  projectId: string;
  baseRevision: number | null;
  serverRevision: number | null;
  message: string;
}

export interface PendingRecoveryInfo {
  projectId: string;
  storageKey: string;
  baseRevision: number | null;
  data: ProjectData;
}

export const saveStatusAtom = atom<SaveStatus>('saved');
export const saveConflictAtom = atom<SaveConflictInfo | null>(null);
export const pendingRecoveryAtom = atom<PendingRecoveryInfo | null>(null);
