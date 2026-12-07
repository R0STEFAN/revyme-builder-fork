// autosave.ts — Debounced project save triggered after mutation queue flush.
// Uses getDefaultStore() to update saveStatusAtom outside of React.

import { getDefaultStore } from 'jotai';
import { CLOUD_ENABLED } from '@/shared/cloud-flag';
import { backend } from './index';
import { getProjectId } from './project-id';
import { saveStatusAtom, saveConflictAtom } from './save-store';
import { getBaseRevision, adoptForOverwrite, setLoadedRevision } from './save-revision';
import { clearPendingRecoverySnapshot } from './local-backend';
import type { ProjectData } from './types';
import { projectFS, projectVersionAtom } from '../code/project/project-fs';
import { trace } from '@/shared/debug-trace';
import { bumpVersionHistorySignal } from './version-history-store';

type SnapshotReinitializer = (
  projectId: string,
  data: ProjectData,
  revision: number | null,
  options?: { clearPendingAutosave?: boolean },
) => void;

let registeredSnapshotReinitializer: SnapshotReinitializer | null = null;

/** Register the full canvas/bridge snapshot re-initializer once mounted. */
export function registerSnapshotReinitializer(fn: SnapshotReinitializer | null): void {
  registeredSnapshotReinitializer = fn;
}

/**
 * Re-initialize live builder state from a fresh ProjectData snapshot via the
 * registered bridge re-initializer, falling back to a direct ProjectFS reload
 * when running headless or before the canvas bridge has mounted.
 */
export function invokeRegisteredSnapshotReinitializer(
  projectId: string,
  data: ProjectData,
  revision: number | null,
  options?: { clearPendingAutosave?: boolean },
): boolean {
  if (registeredSnapshotReinitializer) {
    registeredSnapshotReinitializer(projectId, data, revision, options);
    return true;
  }
  if (data?.files) {
    const activeBranchId = projectFS.getActiveBranchId();
    projectFS.loadSnapshot(new Map(Object.entries(data.files)));
    if (data.branches) {
      projectFS.hydrateBranches(data.branches, activeBranchId);
    }
  }
  if (options?.clearPendingAutosave !== false) {
    cancelPendingAutosave();
  }
  const store = getStore();
  store.set(saveConflictAtom, null);
  store.set(saveStatusAtom, 'saved');
  if (revision !== null) {
    setLoadedRevision(revision);
  }
  store.set(projectVersionAtom, (v) => v + 1);
  return false;
}

const DEBOUNCE_MS = 2000;
/** Bounded auto-retry after a failed save. Without it, `pendingSave` stayed
 *  true but nothing ever re-armed the timer — with no further edits the
 *  project silently never persisted (and there is no visible save status). */
const RETRY_MS = 5000;
const MAX_RETRIES = 3;
const CAMERA_META_PATH = '_meta/page-camera.json';
type DirtyKind = 'none' | 'camera-only' | 'content';
let saveFailures = 0;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSave = false;
let isSaving = false;
let currentSave: Promise<void> | null = null;
let dirtyRevision = 0;
let savedRevision = 0;
let saveGeneration = 0;
let debounceReady = false;
let dirtyKind: DirtyKind = 'none';
let nextSaveMeta: { source: 'manual' | 'autosave' | 'restore'; label?: string } = { source: 'autosave', label: 'Autosave' };

function isRevisionConflictError(err: unknown): err is Error & { currentRevision?: number } {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; status?: unknown; message?: unknown };
  if (e.code === 'BRANCH_MISMATCH') return false;
  return (
    e.code === 'REVISION_CONFLICT' ||
    e.status === 409 ||
    (typeof e.message === 'string' && e.message.includes('REVISION_CONFLICT'))
  );
}

function getStore() {
  return getDefaultStore();
}

/**
 * The ProjectData envelope for the current project state. MAIN's files are
 * `files` — the publish / export / backup truth — and non-main branches ride
 * beside them (`toEnvelope`: v1 while there is no branch, so a project
 * without branches saves byte-identically to before branching; v2 once one
 * exists). This is NOT `getSnapshot()`: that is the ACTIVE branch's map, and
 * saving it as `files` while sitting on a branch wrote the branch OVER main
 * in the DB and dropped every branch on reload (found 2026-09-22 — the port
 * had the envelope but nothing called it).
 */
export function buildProjectData(): ProjectData {
  return projectFS.toEnvelope();
}

async function performSave(): Promise<void> {
  const store = getStore();
  const id = getProjectId();
  const revision = dirtyRevision;
  const generation = saveGeneration;
  const saveDirtyKind = dirtyKind;
  // An unresolved project id means this client never finished booting into a
  // real website (or is a stale HMR generation from before the id resolved) —
  // its PUT /api/websites/local can only 401 or, worse, clobber. Never ship it.
  if (CLOUD_ENABLED && id === 'local') {
    trace.action('autosave:skipped-unresolved-project-id', { id });
    store.set(saveStatusAtom, 'error');
    throw new Error('Cannot save before the project id resolves');
  }
  const data = buildProjectData();
  if (!data.files || Object.keys(data.files).length === 0) {
    trace.error('autosave:aborted-empty-project', { id });
    store.set(saveStatusAtom, 'error');
    throw new Error('Cannot save an empty project');
  }
  const saveMeta = {
    ...nextSaveMeta,
    branchId: projectFS.getActiveBranchId(),
  };
  // Reset back to autosave for subsequent background saves
  nextSaveMeta = { source: 'autosave', label: 'Autosave' };

  store.set(saveStatusAtom, 'saving');
  isSaving = true;
  trace.action('autosave:start', { id, fileCount: Object.keys(data.files).length, branches: data.branches ? Object.keys(data.branches).length : 0, branchId: saveMeta.branchId, source: saveMeta.source });

  const markSuccess = () => {
    savedRevision = Math.max(savedRevision, revision);
    pendingSave = dirtyRevision > savedRevision;
    if (!pendingSave) dirtyKind = 'none';
    store.set(saveConflictAtom, null);
    store.set(saveStatusAtom, pendingSave ? 'unsaved' : 'saved');
    saveFailures = 0;
    trace.action('autosave:success', { id, revision, pendingSave });
    bumpVersionHistorySignal();
    // Best-effort thumbnail capture for dashboard card preview
    import('./thumbnail-capture').then(({ captureAndSaveProjectThumbnail }) => captureAndSaveProjectThumbnail(id)).catch(() => {});
  };

  try {
    await backend.saveProject(id, data, saveMeta);
    if (generation !== saveGeneration || _disposed) return;
    markSuccess();
  } catch (err) {
    if (generation !== saveGeneration || _disposed) throw err;

    if (isRevisionConflictError(err)) {
      // If only camera pan/zoom metadata changed since the last clean sync,
      // catch up to the server snapshot while preserving the local camera, then
      // persist once against the fresh revision instead of trapping the user in 409.
      if (saveDirtyKind === 'camera-only' && typeof backend.loadProject === 'function') {
        try {
          const localCamera = projectFS.readFile(CAMERA_META_PATH);
          const serverData = await backend.loadProject(id);
          if (generation !== saveGeneration || _disposed) return;
          if (serverData?.files && Object.keys(serverData.files).length > 0) {
            const mergedFiles = { ...serverData.files };
            if (localCamera !== null) mergedFiles[CAMERA_META_PATH] = localCamera;
            const mergedData: ProjectData = { ...serverData, files: mergedFiles };
            await backend.saveProject(id, mergedData, saveMeta);
            if (generation !== saveGeneration || _disposed) return;
            if (registeredSnapshotReinitializer) {
              registeredSnapshotReinitializer(id, mergedData, getBaseRevision(), { clearPendingAutosave: false });
            } else {
              const activeBranchId = projectFS.getActiveBranchId();
              projectFS.loadSnapshot(new Map(Object.entries(mergedData.files)));
              if (mergedData.branches) projectFS.hydrateBranches(mergedData.branches, activeBranchId);
              store.set(projectVersionAtom, (v) => v + 1);
            }
            markSuccess();
            trace.action('autosave:camera-conflict-reconciled', { id, revision: getBaseRevision() });
            return;
          }
        } catch (reconcileErr) {
          trace.error('autosave:camera-conflict-reconcile-failed', reconcileErr);
        }
      }

      // Revision conflicts cannot succeed by retrying with the same stale baseRevision.
      saveFailures = MAX_RETRIES + 1;
      pendingSave = true;
      store.set(saveStatusAtom, 'error');
      store.set(saveConflictAtom, {
        projectId: id,
        baseRevision: getBaseRevision(),
        serverRevision: typeof err.currentRevision === 'number' ? err.currentRevision : null,
        message: err.message,
      });
      trace.error('autosave:revision-conflict', {
        id,
        baseRevision: getBaseRevision(),
        serverRevision: err.currentRevision ?? null,
      });
      throw err;
    }

    store.set(saveStatusAtom, 'error');
    pendingSave = true;
    trace.error('autosave:error', err);
    saveFailures++;
    if (saveFailures <= MAX_RETRIES && !_disposed && !isHeld) {
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        debounceReady = true;
        void startSave().catch(() => {});
      }, RETRY_MS);
      trace.action('autosave:retry-scheduled', { attempt: saveFailures, inMs: RETRY_MS });
    }
    throw err;
  } finally {
    isSaving = false;
  }
}

/** Start a save and track its promise so `flushSaveNow` can await it. */
function startSave(): Promise<void> {
  if (currentSave) return currentSave;
  if (_disposed || isHeld) return Promise.reject(new Error('Autosave is unavailable while held or disposed'));
  debounceReady = false;
  const p = performSave().finally(() => {
    if (currentSave === p) {
      currentSave = null;
      if (pendingSave && debounceReady && debounceTimer === null && saveFailures === 0 && !_disposed && !isHeld) {
        void startSave().catch(() => {});
      }
    }
  });
  currentSave = p;
  return p;
}

/** Flush any pending save NOW and resolve once the backend row holds this
 *  tab's CURRENT projectFS snapshot. Publish MUST await this first: the
 *  publish route builds from the stored DB json, so a publish fired inside
 *  the 2s autosave debounce (or while a save snapshotted BEFORE the newest
 *  edit is still in flight) deploys the PREVIOUS save — the "I added a
 *  frame, hit Publish, and the live site doesn't have it" report. The final
 *  save runs UNCONDITIONALLY (not gated on pendingSave): a redundant save
 *  is harmless, and it also covers a non-leader collab tab (whose
 *  triggerAutosave early-returns without ever setting pendingSave). */
export async function flushSaveNow(opts?: { source?: 'manual' | 'autosave' | 'restore'; label?: string }): Promise<void> {
  if (isHeld || _disposed) throw new Error('Cannot save while autosave is held or disposed');
  if (opts?.source) {
    nextSaveMeta = {
      source: opts.source,
      label: opts.label || (opts.source === 'manual' ? 'Manual save' : undefined),
    };
  }
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  dirtyRevision++;
  pendingSave = true;
  debounceReady = true;
  const generation = saveGeneration;
  trace.action('autosave:flush-now');
  while (pendingSave || currentSave) {
    if (generation !== saveGeneration) throw new Error('Save cancelled');
    if (debounceTimer !== null) { clearTimeout(debounceTimer); debounceTimer = null; }
    debounceReady = true;
    await startSave();
    if (generation !== saveGeneration) throw new Error('Save cancelled');
  }
  if (generation !== saveGeneration) throw new Error('Save cancelled');
}

/** Save-leader gate. CollaborationProvider calls `setIsSaveLeader()` on
 *  every `save-leader` socket event. Non-leaders broadcast their
 *  changes via `file-sync` but DON'T persist to the backend — the
 *  leader is the single writer. Default `true` so editors without a
 *  cloud session (no socket connected) still persist normally. */
let isSaveLeader = true;
export function setIsSaveLeader(leader: boolean): void {
  if (isSaveLeader === leader) return;
  isSaveLeader = leader;
  trace.action('autosave:leader-changed', { isSaveLeader: leader });
}

/** Trigger a debounced save. Called from Canvas.tsx onAfterFlush.
 *  `force` bypasses the save-leader gate for authoritative writes that
 *  originate from this client directly (manual Ctrl+S, MCP/bridge file &
 *  CMS commits) rather than from a collaboration peer — those MUST persist
 *  regardless of leader election, otherwise bridge-created content silently
 *  never reaches the backend on a non-leader tab. */
// HMR KILL-SWITCH: a stale hot-update generation of this module holds a
// STALE projectFS in its closures — if its debounced timer (or a late
// trigger) fires after disposal it would persist day-old project state over
// the live tab's (the reverting-component clobber, 2026-07-22). Disposed
// generations refuse to save, and their pending timer is cancelled.
let _disposed = false;
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    _disposed = true;
    if (debounceTimer !== null) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (typeof window !== 'undefined' && (window as any)['__revymeAutosaveUnloadHook'] === onBeforeUnloadSave) {
      window.removeEventListener('beforeunload', onBeforeUnloadSave);
      delete (window as any)['__revymeAutosaveUnloadHook'];
    }
    trace.action('autosave:hmr-disposed', {});
  });
}

/** While held, saves are deferred instead of scheduled. Used by the
 *  fresh-site template prompt: the boot machinery writes into projectFS
 *  even with zero user edits (the initial fit-all persists
 *  `_meta/page-camera.json` and rides the autosave), and that PUT fills
 *  the still-empty backend row — which the remix-into endpoint refuses
 *  to overwrite. Holding keeps the row at `'{}'` for the whole decision
 *  window; release re-schedules anything deferred. */
let isHeld = false;
export function setAutosaveHeld(held: boolean): void {
  if (isHeld === held) return;
  isHeld = held;
  trace.action('autosave:held-changed', { held, pendingSave });
  if (held && debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
    debounceReady = false;
  }
  if (!held && pendingSave && !_disposed) {
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      debounceReady = true;
      void startSave().catch(() => {});
    }, DEBOUNCE_MS);
  }
}

export function triggerAutosave(opts?: { force?: boolean; metadataOnly?: boolean }): void {
  // Shared ProjectFS helpers are also imported by the standalone automation
  // CLI. That process prepares proposed file changes but has no browser storage
  // or autosave lifecycle; persisting here would target a nonexistent local
  // project and can race the MCP plan/commit boundary.
  if (typeof window === 'undefined') {
    trace.action('autosave:skipped-non-browser');
    return;
  }
  if (_disposed) { trace.action('autosave:skipped-disposed-generation'); return; }
  if (!opts?.metadataOnly) {
    dirtyKind = 'content';
  } else if (dirtyKind === 'none') {
    dirtyKind = 'camera-only';
  }
  if (isHeld) {
    // Remember that something wants saving, but don't schedule — the
    // release path re-arms the debounce.
    pendingSave = true;
    dirtyRevision++;
    getStore().set(saveStatusAtom, 'unsaved');
    trace.action('autosave:deferred-while-held');
    return;
  }
  // Cloud AND local mode both persist through the backend singleton —
  // LocalBackend writes localStorage, RevymeBackend PUTs the API. (An old
  // `VITE_REVYME_CLOUD` gate here made local mode silently never save:
  // this is the only call path to backend.saveProject, so refreshing the
  // tab lost all work in standalone mode.)
  // Skip when this client isn't the save-leader. Avoids two clients
  // racing to PUT /api/websites/:id with conflicting versions of the
  // project, which would either lose work or clobber it on reload.
  // The leader's broadcasts already populate our projectFS in real
  // time via `file-sync`, so our local view of the project IS the
  // canonical version — we just don't write it ourselves.
  if (!isSaveLeader && !opts?.force) {
    trace.action('autosave:skipped-non-leader');
    return;
  }

  pendingSave = true;
  dirtyRevision++;
  saveFailures = 0; // fresh user intent — a new edit re-earns the retry budget
  getStore().set(saveStatusAtom, 'unsaved');

  if (debounceTimer !== null) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    debounceReady = true;
    void startSave().catch(() => {});
  }, DEBOUNCE_MS);

  trace.action('autosave:queued', { debounceMs: DEBOUNCE_MS });
}

/** Drop any queued save WITHOUT running it. Used right before a deliberate
 *  full reload after the backend row was rewritten server-side (template
 *  apply into a fresh website): a debounced save or the unload beacon would
 *  PUT this tab's stale empty scaffold OVER the freshly applied template
 *  files. */
export function cancelPendingAutosave(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  pendingSave = false;
  saveGeneration++;
  debounceReady = false;
  dirtyKind = 'none';
  savedRevision = dirtyRevision;
  trace.action('autosave:cancelled-pending');
}

/**
 * Resolve a 409 REVISION_CONFLICT by adopting the latest server revision and
 * persisting this tab's current manual changes over it.
 */
export async function overwriteServerWithLocalChanges(): Promise<void> {
  const store = getStore();
  const id = getProjectId();
  const conflict = store.get(saveConflictAtom);
  let serverRevision = conflict?.serverRevision ?? null;
  if (typeof backend.getProjectRevision === 'function') {
    const latest = await backend.getProjectRevision(id);
    if (typeof latest === 'number') serverRevision = latest;
  }
  if (serverRevision === null) {
    throw new Error('Could not determine latest server revision');
  }
  adoptForOverwrite(serverRevision);
  clearPendingRecoverySnapshot(id);
  saveFailures = 0;
  dirtyKind = 'content';
  store.set(saveConflictAtom, null);
  await flushSaveNow({ source: 'manual', label: 'Manual save (resolved conflict)' });
}

/**
 * Resolve a 409 REVISION_CONFLICT by discarding conflicting local edits and
 * re-initializing the builder from the authoritative server snapshot.
 */
export async function discardLocalAndReloadFromServer(): Promise<void> {
  const store = getStore();
  const id = getProjectId();
  cancelPendingAutosave();
  saveFailures = 0;
  clearPendingRecoverySnapshot(id);
  store.set(saveConflictAtom, null);
  if (typeof backend.loadProject !== 'function') {
    throw new Error('Backend loadProject is unavailable');
  }
  const serverData = await backend.loadProject(id);
  if (!serverData?.files || Object.keys(serverData.files).length === 0) {
    throw new Error('Server project snapshot is unavailable');
  }
  if (registeredSnapshotReinitializer) {
    registeredSnapshotReinitializer(id, serverData, getBaseRevision(), { clearPendingAutosave: true });
  } else {
    const activeBranchId = projectFS.getActiveBranchId();
    projectFS.loadSnapshot(new Map(Object.entries(serverData.files)));
    if (serverData.branches) projectFS.hydrateBranches(serverData.branches, activeBranchId);
    store.set(projectVersionAtom, (v) => v + 1);
  }
  store.set(saveStatusAtom, 'saved');
}

// Register beforeunload handler to flush any pending save synchronously.
// navigator.sendBeacon is used because fetch() is cancelled on unload.
//
// SINGLETON ACROSS HMR GENERATIONS: this used to be an anonymous listener —
// every hot update stacked ANOTHER copy holding its dead generation's STALE
// projectFS snapshot, and a failed save (401 'local' PUTs) left that
// generation's pendingSave=true forever. On tab close/reload EVERY zombie
// listener fired its beacon, so the LAST beacon to land persisted day-old
// project state (the clobber-on-exit reverts, 2026-07-22). The window slot
// guarantees exactly one live listener; dispose also detaches ours.
const UNLOAD_HOOK_KEY = '__revymeAutosaveUnloadHook';
function onBeforeUnloadSave(e: BeforeUnloadEvent): void {
    if (_disposed) return;
    // isSaving counts as unsaved: the in-flight fetch DIES with the page
    // (no keepalive), so "a save is already running" is precisely when the
    // unload path must still act. The old skip here + fetch cancellation
    // lost every import whose PUT was mid-flight when the user clicked
    // Dashboard ("went back and the design was gone", 2026-08-07).
    if (!pendingSave && !isSaving) return;
    if (isHeld) {
      // Held = the fresh-site prompt is still deciding. The only deferred
      // content is the boot scaffold (a reload reseeds it identically) —
      // beaconing it would fill the row the remix-into endpoint needs empty.
      trace.action('autosave:beacon-skipped', { reason: 'held for template prompt' });
      return;
    }

    const id = getProjectId();
    if (CLOUD_ENABLED && id === 'local') {
      trace.action('autosave:beacon-skipped', { reason: 'unresolved project id' });
      return;
    }
    const data = buildProjectData();
    if (!data.files || Object.keys(data.files).length === 0) {
      trace.error('autosave:beacon-skipped-empty-project', { id });
      return;
    }

    if (!CLOUD_ENABLED) {
      // Local mode: LocalBackend's saveProject is a synchronous
      // localStorage.setItem under the hood, so a fire-and-forget call
      // completes before the tab unloads. No beacon transport needed.
      void backend.saveProject(id, data).catch(err => trace.error('autosave:unload-local-save-error', err));
      trace.action('autosave:unload-local-save', { id });
      return;
    }

    // Cloud mode: sendBeacon — fetch() gets cancelled on unload.
    // Hono backend expects `{ json: <JSON-encoded ProjectData> }`.
    // Earlier this beacon sent the legacy Next.js `{ data, sourceWebsiteId }`
    // shape which got silently dropped, losing pending changes on tab close.
    const payload = JSON.stringify({ json: JSON.stringify(data) });
    const blob = new Blob([payload], { type: 'application/json' });
    const sent = navigator.sendBeacon(`/api/websites/${id}`, blob);
    trace.action('autosave:beacon', { id, sent, bytes: blob.size });
    if (!sent) {
      // sendBeacon has a ~64KB quota and returns false WITHOUT sending when
      // the payload exceeds it — which any real project does. There is no
      // unload-safe transport for a multi-MB body (fetch keepalive shares
      // the same quota), so the only remaining protection is the browser's
      // native leave-confirmation. It appears ONLY in the would-lose-work
      // case; choosing to stay kicks an immediate real save.
      e.preventDefault();
      e.returnValue = '';
      setTimeout(() => {
        if (!_disposed && pendingSave && !isSaving && !isHeld) void startSave().catch(() => {});
      }, 0);
    }
}
if (typeof window !== 'undefined') {
  const prev = (window as any)[UNLOAD_HOOK_KEY] as (() => void) | undefined;
  if (prev) window.removeEventListener('beforeunload', prev);
  (window as any)[UNLOAD_HOOK_KEY] = onBeforeUnloadSave;
  window.addEventListener('beforeunload', onBeforeUnloadSave);
}
