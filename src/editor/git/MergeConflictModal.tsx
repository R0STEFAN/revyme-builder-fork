// MergeConflictModal.tsx — Three-way merge conflict inspector and resolver.

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { t } from '@revyme/editor-i18n';
import Modal from '@/design-system/Modal';
import Button from '@/design-system/Button';
import {
  flushBeforeGitChange,
  notifyProjectGitStatusChanged,
  reloadLocalProjectAfterGitChange,
  resolveProjectGitConflicts,
  type ConflictFileEntry,
  type ConflictResolution,
} from '@/backend/git-client';
import { trace } from '@/shared/debug-trace';

export interface MergeConflictModalProps {
  isOpen: boolean;
  onClose: () => void;
  projectId: string;
  sourceRef: string;
  conflicts: ConflictFileEntry[];
  onResolved?: () => void;
  skipEditorSync?: boolean;
}

interface FileResolutionDraft {
  strategy: 'ours' | 'theirs' | 'manual';
  manualContent: string;
}

function buildInitialManualContent(entry: ConflictFileEntry): string {
  if (entry.ours !== null && entry.theirs !== null) {
    return [
      '<<<<<<< ours',
      entry.ours,
      '=======',
      entry.theirs,
      '>>>>>>> theirs',
    ].join('\n');
  }
  return entry.ours ?? entry.theirs ?? entry.base ?? '';
}

export default function MergeConflictModal({
  isOpen,
  onClose,
  projectId,
  sourceRef,
  conflicts,
  onResolved,
  skipEditorSync = false,
}: MergeConflictModalProps) {
  const [selectedPath, setSelectedPath] = useState<string>('');
  const [drafts, setDrafts] = useState<Record<string, FileResolutionDraft>>({});
  const [commitMessage, setCommitMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const nextDrafts: Record<string, FileResolutionDraft> = {};
    for (const c of conflicts) {
      nextDrafts[c.path] = {
        strategy: 'ours',
        manualContent: buildInitialManualContent(c),
      };
    }
    setDrafts(nextDrafts);
    setSelectedPath(conflicts[0]?.path ?? '');
    setCommitMessage('');
    setError(null);
    setSubmitting(false);
  }, [isOpen, conflicts]);

  const activeEntry = conflicts.find((c) => c.path === selectedPath) ?? conflicts[0] ?? null;
  const activeDraft = activeEntry ? drafts[activeEntry.path] : undefined;

  const updateDraft = (filePath: string, patch: Partial<FileResolutionDraft>) => {
    setDrafts((prev) => ({
      ...prev,
      [filePath]: {
        ...(prev[filePath] ?? { strategy: 'ours', manualContent: '' }),
        ...patch,
      },
    }));
  };

  const handleApply = async () => {
    if (submitting || conflicts.length === 0) return;
    setSubmitting(true);
    setError(null);
    trace.action('git:resolve-conflicts-submit', {
      projectId,
      sourceRef,
      fileCount: conflicts.length,
    });

    try {
      const resolutions: ConflictResolution[] = conflicts.map((c) => {
        const draft = drafts[c.path] ?? { strategy: 'ours' as const, manualContent: '' };
        if (draft.strategy === 'manual') {
          return { path: c.path, strategy: 'manual', content: draft.manualContent };
        }
        return { path: c.path, strategy: draft.strategy };
      });

      if (!skipEditorSync) {
        await flushBeforeGitChange();
      }
      const result = await resolveProjectGitConflicts(
        projectId,
        sourceRef,
        resolutions,
        commitMessage.trim() || undefined,
      );
      if (!skipEditorSync) {
        await reloadLocalProjectAfterGitChange(projectId);
      }
      notifyProjectGitStatusChanged();
      toast.success(t('git.conflict.resolvedToast', { sha: result.commitSha.slice(0, 7) }));
      onResolved?.();
      onClose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to resolve merge conflicts';
      trace.error('git:resolve-conflicts-error', { projectId, sourceRef, error: msg });
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={t('git.conflict.title')} width={720}>
      <div className="p-4 flex flex-col gap-3 text-xs">
        <p className="text-[11px] text-[var(--text-secondary)]">
          {t('git.conflict.subtitle', { sourceRef, count: conflicts.length })}
        </p>

        <div className="grid grid-cols-[200px_1fr] gap-3 min-h-[300px]">
          {/* File list */}
          <div className="border border-[var(--border-light)] cut-corners bg-[var(--bg-input,rgba(0,0,0,0.18))] overflow-y-auto divide-y divide-[var(--border-light)]">
            {conflicts.map((entry) => {
              const draft = drafts[entry.path];
              const isSelected = activeEntry?.path === entry.path;
              return (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() => setSelectedPath(entry.path)}
                  className={`w-full text-left px-2.5 py-2 transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-[var(--accent)]/15 text-[var(--text-primary)]'
                      : 'hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]'
                  }`}
                >
                  <div className="truncate font-mono text-[11px] font-medium">{entry.path}</div>
                  <div className="flex items-center justify-between mt-1 text-[10px] text-[var(--text-tertiary)]">
                    <span>{entry.status}</span>
                    <span className="uppercase font-semibold text-[var(--accent)]">
                      {draft?.strategy ?? 'ours'}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Conflict details + strategy */}
          {activeEntry && activeDraft && (
            <div className="flex flex-col gap-2.5 min-w-0">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="font-mono text-[11px] font-semibold text-[var(--text-primary)] truncate">
                  {activeEntry.path}
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant={activeDraft.strategy === 'ours' ? 'primary' : 'secondary'}
                    onClick={() => updateDraft(activeEntry.path, { strategy: 'ours' })}
                    disabled={submitting}
                  >
                    {t('git.conflict.keepOurs')}
                  </Button>
                  <Button
                    size="sm"
                    variant={activeDraft.strategy === 'theirs' ? 'primary' : 'secondary'}
                    onClick={() => updateDraft(activeEntry.path, { strategy: 'theirs' })}
                    disabled={submitting}
                  >
                    {t('git.conflict.useTheirs')}
                  </Button>
                  <Button
                    size="sm"
                    variant={activeDraft.strategy === 'manual' ? 'primary' : 'secondary'}
                    onClick={() => updateDraft(activeEntry.path, { strategy: 'manual' })}
                    disabled={submitting}
                  >
                    {t('git.conflict.editManually')}
                  </Button>
                </div>
              </div>

              {activeDraft.strategy === 'manual' ? (
                <textarea
                  rows={12}
                  value={activeDraft.manualContent}
                  disabled={submitting}
                  onChange={(e) =>
                    updateDraft(activeEntry.path, { manualContent: e.target.value })
                  }
                  className="w-full flex-1 p-2.5 font-mono text-[11px] bg-[var(--bg-input,rgba(0,0,0,0.28))] border border-[var(--border-light)] cut-corners text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent)] resize-none"
                />
              ) : (
                <div className="grid grid-cols-2 gap-2 flex-1 min-h-0">
                  <div className="flex flex-col border border-[var(--border-light)] cut-corners overflow-hidden">
                    <div className="px-2 py-1 text-[10px] font-semibold bg-[var(--bg-hover)] border-b border-[var(--border-light)] text-[var(--text-secondary)]">
                      {t('git.conflict.ours')}
                    </div>
                    <pre className="p-2 text-[10px] font-mono overflow-auto max-h-48 text-[var(--text-primary)] whitespace-pre-wrap break-all">
                      {activeEntry.ours ?? t('git.conflict.empty')}
                    </pre>
                  </div>
                  <div className="flex flex-col border border-[var(--border-light)] cut-corners overflow-hidden">
                    <div className="px-2 py-1 text-[10px] font-semibold bg-[var(--bg-hover)] border-b border-[var(--border-light)] text-[var(--text-secondary)]">
                      {t('git.conflict.theirs')}
                    </div>
                    <pre className="p-2 text-[10px] font-mono overflow-auto max-h-48 text-[var(--text-primary)] whitespace-pre-wrap break-all">
                      {activeEntry.theirs ?? t('git.conflict.empty')}
                    </pre>
                  </div>
                  {activeEntry.base !== null && (
                    <div className="col-span-2 flex flex-col border border-[var(--border-light)] cut-corners overflow-hidden">
                      <div className="px-2 py-1 text-[10px] font-semibold bg-[var(--bg-hover)] border-b border-[var(--border-light)] text-[var(--text-tertiary)]">
                        {t('git.conflict.base')}
                      </div>
                      <pre className="p-2 text-[10px] font-mono overflow-auto max-h-24 text-[var(--text-secondary)] whitespace-pre-wrap break-all">
                        {activeEntry.base}
                      </pre>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <input
          type="text"
          value={commitMessage}
          disabled={submitting}
          onChange={(e) => setCommitMessage(e.target.value)}
          placeholder={t('git.conflict.commitMessage')}
          className="w-full px-2.5 py-1.5 text-xs bg-[var(--bg-input,rgba(0,0,0,0.22))] border border-[var(--border-light)] cut-corners text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none focus:border-[var(--accent)]"
        />

        {error && (
          <div className="px-2.5 py-1.5 text-[11px] text-red-400 bg-red-500/10 border border-red-500/30 cut-corners">
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button variant="ghost" size="md" onClick={onClose} disabled={submitting}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="primary"
            size="md"
            loading={submitting}
            disabled={submitting || conflicts.length === 0}
            onClick={() => void handleApply()}
          >
            {t('git.conflict.applyButton')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
