// BranchesPanel.tsx — create, switch between and apply branches.
//
// In cloud / non-Git projects, a branch is a ProjectFS map + base snapshot.
// In standalone folder projects with Git initialized, branch operations route
// through the real Git backend (with Branch Parking + disk snapshot reload).

import { useCallback, useEffect, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { toast } from 'sonner';
import { t } from '@revyme/editor-i18n';
import SectionLabel from '@/design-system/SectionLabel';
import AddButton from '@/design-system/AddButton';
import SidebarRow from '@/design-system/SidebarRow';
import ConfirmDialog from '@/design-system/ConfirmDialog';
import type { DropdownMenuEntry } from '@/design-system/DropdownMenu';
import { projectFS, projectVersionAtom, MAIN_BRANCH_ID, type BranchInfo } from '@/code/project/project-fs';
import { branchesAtom, activeBranchIdAtom } from '@/code/stores/branch-store';
import { switchBranchFile } from '@/code/branching/switch-workspace';
import { isBranchLocked } from '@/code/stores/agent-run-lock-store';
import BranchChangesModal from './branches/BranchChangesModal';
import SearchBar from '@/design-system/SearchBar';
import { BranchCreateModal } from './branches/BranchCreateModal';
import NameInputModal from '@/editor/ui/NameInputModal';
import MergeConflictModal from '@/editor/git/MergeConflictModal';
import { BranchIcon } from '@/shared/icons';
import { trace } from '@/shared/debug-trace';
import { CLOUD_ENABLED } from '@/shared/cloud-flag';
import { getProjectId } from '@/backend/project-id';
import {
  checkoutProjectGitBranch,
  createProjectGitBranch,
  deleteProjectGitBranch,
  flushBeforeGitChange,
  getProjectGitStatus,
  listProjectGitBranches,
  mergeProjectGitBranch,
  notifyProjectGitStatusChanged,
  PROJECT_GIT_STATUS_CHANGED_EVENT,
  reloadLocalProjectAfterGitChange,
  type ConflictFileEntry,
  type ProjectBranchInfo,
} from '@/backend/git-client';

const STATUS_TEXT: Record<BranchInfo['status'], string> = {
  clean: '', dirty: 'edited', conflict: 'conflict',
};

export default function BranchesPanel() {
  const branches = useAtomValue(branchesAtom);
  const activeId = useAtomValue(activeBranchIdAtom);
  const bump = useSetAtom(projectVersionAtom);

  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState('');
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Real Git branch state for standalone folder projects
  const [gitInitialized, setGitInitialized] = useState(false);
  const [gitBranches, setGitBranches] = useState<ProjectBranchInfo[]>([]);
  const [gitBusy, setGitBusy] = useState(false);
  const [conflictState, setConflictState] = useState<{
    sourceRef: string;
    conflicts: ConflictFileEntry[];
  } | null>(null);

  const projectId = getProjectId();
  const isGitMode = !CLOUD_ENABLED && gitInitialized;

  const refresh = useCallback(() => bump((v) => v + 1), [bump]);

  const refreshGitBranches = useCallback(async () => {
    if (CLOUD_ENABLED || !projectId || projectId === 'local') {
      setGitInitialized(false);
      setGitBranches([]);
      return;
    }
    try {
      const status = await getProjectGitStatus(projectId);
      if (!status.initialized) {
        setGitInitialized(false);
        setGitBranches([]);
        return;
      }
      const list = await listProjectGitBranches(projectId);
      setGitInitialized(true);
      setGitBranches(list);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      trace.error('branch-panel:git-status-error', { projectId, error: msg });
      setGitInitialized(false);
    }
  }, [projectId]);

  useEffect(() => {
    if (CLOUD_ENABLED) return;
    let active = true;
    void (async () => {
      if (active) await refreshGitBranches();
    })();
    const onGitChange = () => {
      if (active) void refreshGitBranches();
    };
    window.addEventListener(PROJECT_GIT_STATUS_CHANGED_EVENT, onGitChange);
    return () => {
      active = false;
      window.removeEventListener(PROJECT_GIT_STATUS_CHANGED_EVENT, onGitChange);
    };
  }, [refreshGitBranches]);

  const activeGitBranch = gitBranches.find((b) => b.current)?.name ?? 'main';

  const goTo = useCallback((id: string) => {
    if (isGitMode) {
      if (id === activeGitBranch || gitBusy) return;
      void (async () => {
        setGitBusy(true);
        setError(null);
        trace.action('branch-panel:git-checkout', { projectId, branch: id });
        try {
          await flushBeforeGitChange();
          await checkoutProjectGitBranch(projectId, id);
          await reloadLocalProjectAfterGitChange(projectId);
          await refreshGitBranches();
          toast.success(t('git.branches.switchedToast', { branch: id }));
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : 'Failed to switch branch';
          setError(msg);
          trace.error('branch-panel:git-checkout-error', { projectId, branch: id, error: msg });
        } finally {
          setGitBusy(false);
        }
      })();
      return;
    }

    if (id === activeId) return;
    const refusal = switchBranchFile(id);
    setError(refusal);
    trace.action('branch-panel:switch', { id, refused: !!refusal });
    refresh();
  }, [isGitMode, activeGitBranch, gitBusy, projectId, refreshGitBranches, activeId, refresh]);

  const remove = useCallback((id: string) => {
    if (isGitMode) {
      if (gitBusy) return;
      void (async () => {
        setGitBusy(true);
        setError(null);
        trace.action('branch-panel:git-delete', { projectId, branch: id });
        try {
          await deleteProjectGitBranch(projectId, id);
          setConfirmDelete(null);
          notifyProjectGitStatusChanged();
          await refreshGitBranches();
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : 'Failed to delete branch';
          setError(msg);
          setConfirmDelete(null);
          trace.error('branch-panel:git-delete-error', { projectId, branch: id, error: msg });
        } finally {
          setGitBusy(false);
        }
      })();
      return;
    }

    // Leave the branch before deleting it, or the editor would be pointing at
    // a map that no longer exists.
    if (id === activeId) switchBranchFile(MAIN_BRANCH_ID);
    const refusal = projectFS.deleteBranch(id);
    setError(refusal);
    trace.action('branch-panel:delete', { id, refused: !!refusal });
    setConfirmDelete(null);
    refresh();
  }, [isGitMode, gitBusy, projectId, refreshGitBranches, activeId, refresh]);

  const handleGitCreate = useCallback(async (rawName: string) => {
    const branchName = rawName.trim();
    if (!branchName || gitBusy) return;
    setGitBusy(true);
    setError(null);
    trace.action('branch-panel:git-create', { projectId, branch: branchName, from: activeGitBranch });
    try {
      await flushBeforeGitChange();
      await createProjectGitBranch(projectId, branchName, activeGitBranch);
      await reloadLocalProjectAfterGitChange(projectId);
      await refreshGitBranches();
      setCreating(false);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to create branch';
      setError(msg);
      toast.error(msg);
      trace.error('branch-panel:git-create-error', { projectId, branch: branchName, error: msg });
    } finally {
      setGitBusy(false);
    }
  }, [gitBusy, projectId, activeGitBranch, refreshGitBranches]);

  const handleGitMerge = useCallback(async (sourceBranch: string) => {
    if (gitBusy) return;
    setGitBusy(true);
    setError(null);
    trace.action('branch-panel:git-merge', { projectId, sourceBranch, target: activeGitBranch });
    try {
      await flushBeforeGitChange();
      const res = await mergeProjectGitBranch(projectId, sourceBranch);
      if (!res.merged && res.conflicts && res.conflicts.length > 0) {
        setConflictState({ sourceRef: sourceBranch, conflicts: res.conflicts });
        return;
      }
      await reloadLocalProjectAfterGitChange(projectId);
      await refreshGitBranches();
      toast.success(t('git.branches.mergedToast', { source: sourceBranch, target: activeGitBranch }));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to merge branch';
      setError(msg);
      trace.error('branch-panel:git-merge-error', { projectId, sourceBranch, error: msg });
    } finally {
      setGitBusy(false);
    }
  }, [gitBusy, projectId, activeGitBranch, refreshGitBranches]);

  const menuFor = (b: BranchInfo): DropdownMenuEntry[] | undefined => {
    if (b.protected) return undefined;
    return [
      { id: 'review', label: 'Review changes…', onClick: () => setReviewing(b.id) },
      { id: 'delete', label: 'Delete', danger: true, onClick: () => setConfirmDelete(b.id) },
    ];
  };

  const menuForGit = (b: ProjectBranchInfo): DropdownMenuEntry[] | undefined => {
    if (b.current) return undefined;
    const entries: DropdownMenuEntry[] = [
      {
        id: 'merge',
        label: t('git.branches.mergeIntoActive', { branch: activeGitBranch }),
        onClick: () => void handleGitMerge(b.name),
      },
    ];
    if (b.name !== 'main') {
      entries.push({
        id: 'delete',
        label: t('git.branches.delete'),
        danger: true,
        onClick: () => setConfirmDelete(b.name),
      });
    }
    return entries;
  };

  const q = search.trim().toLowerCase();
  const shown = q ? branches.filter((b) => b.id.toLowerCase().includes(q)) : branches;
  const shownGit = q
    ? gitBranches.filter((b) => b.name.toLowerCase().includes(q))
    : gitBranches;

  const validateGitBranchName = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (!trimmed || /\s/.test(trimmed)) return 'Enter a valid branch name without spaces.';
    if (gitBranches.some((b) => b.name === trimmed)) return `“${trimmed}” already exists.`;
    return null;
  };

  return (
    <div className="flex h-full flex-col">
      {/* The left-toolbar panel chrome the Localization / CMS panels use —
          search, divider, section label with "+", rows inset by px-2 — so a
          branch row sits exactly where a locale row sits. */}
      <div className="px-3 pt-3 pb-1.5 shrink-0">
        <SearchBar value={search} onChange={setSearch} placeholder="Search branches…" />
      </div>
      <div data-tool-divider className="h-px bg-[var(--border-light)] mx-3 mt-1.5 mb-0" />

      <SectionLabel size="md" right={<AddButton title="New branch" onClick={() => { setError(null); setCreating(true); }} />}>
        Branches
      </SectionLabel>

      <div className="min-h-0 flex-1 overflow-y-auto px-2">
        <div className="flex flex-col">
          {isGitMode ? (
            <>
              {shownGit.map((b) => {
                const badges: string[] = [];
                if (b.parked) badges.push(t('git.branches.parked'));
                if (b.ahead > 0) badges.push(`↑${b.ahead}`);
                if (b.behind > 0) badges.push(`↓${b.behind}`);
                const note = badges.join(' ');
                return (
                  <SidebarRow
                    key={b.name}
                    icon={<BranchIcon size={14} style={{ color: b.current ? 'var(--accent)' : 'var(--text-secondary)' }} />}
                    label={b.name}
                    isActive={b.current}
                    onClick={() => goTo(b.name)}
                    menuItems={menuForGit(b)}
                    right={note ? <span className="text-[10px] text-[var(--text-tertiary)] tabular-nums">{note}</span> : undefined}
                  />
                );
              })}
              {q && shownGit.length === 0 && (
                <div className="px-2 py-2 text-[11px] text-[var(--text-tertiary)]">No branch matches “{search.trim()}”.</div>
              )}
            </>
          ) : (
            <>
              {shown.map((b) => {
                const locked = isBranchLocked(b.id);
                const note = locked ? 'in use' : STATUS_TEXT[b.status];
                return (
                  <SidebarRow
                    key={b.id}
                    icon={<BranchIcon size={14} style={{ color: b.id === activeId ? 'var(--accent)' : 'var(--text-secondary)' }} />}
                    label={b.id}
                    isActive={b.id === activeId}
                    onClick={() => goTo(b.id)}
                    menuItems={menuFor(b)}
                    right={note ? <span className="text-[10px] text-[var(--text-tertiary)]">{note}</span> : undefined}
                  />
                );
              })}
              {q && shown.length === 0 && (
                <div className="px-2 py-2 text-[11px] text-[var(--text-tertiary)]">No branch matches “{search.trim()}”.</div>
              )}
            </>
          )}
        </div>
      </div>

      {isGitMode ? (
        <NameInputModal
          isOpen={creating}
          onClose={() => setCreating(false)}
          onSubmit={(name) => void handleGitCreate(name)}
          title={t('git.branches.createTitle')}
          description={t('git.branches.createDescription', { branch: activeGitBranch })}
          placeholder={t('git.branches.createPlaceholder')}
          submitLabel={t('git.branches.createSubmit')}
          validate={validateGitBranchName}
        />
      ) : (
        /* The same "New Branch" dialog the agent chat's switcher opens — the
           Name Component modal shape, not a bespoke inline field. */
        <BranchCreateModal
          isOpen={creating}
          onClose={() => setCreating(false)}
          onCreated={(id) => { trace.action('branch-panel:create', { id }); setError(null); refresh(); }}
        />
      )}

      {error && (
        <div className="border-t border-[var(--border-default)] px-3 py-2 text-[11px] text-[var(--accent-danger,#dc2626)]">
          {error}
        </div>
      )}

      {reviewing && !isGitMode && (
        <BranchChangesModal
          branchId={reviewing}
          isOpen
          onClose={() => { setReviewing(null); refresh(); }}
        />
      )}

      {conflictState && (
        <MergeConflictModal
          isOpen
          onClose={() => setConflictState(null)}
          projectId={projectId}
          sourceRef={conflictState.sourceRef}
          conflicts={conflictState.conflicts}
          onResolved={() => {
            setConflictState(null);
            void refreshGitBranches();
          }}
        />
      )}

      <ConfirmDialog
        isOpen={!!confirmDelete}
        onClose={() => setConfirmDelete(null)}
        onConfirm={() => confirmDelete && remove(confirmDelete)}
        title={isGitMode ? t('git.branches.deleteTitle') : 'Delete branch'}
        message={
          isGitMode
            ? t('git.branches.deleteMessage', { branch: confirmDelete ?? '' })
            : `“${confirmDelete}” and everything changed on it will be discarded. Main is untouched.`
        }
        confirmLabel="Delete"
        danger
      />
    </div>
  );
}
