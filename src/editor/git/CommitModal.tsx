// CommitModal.tsx — Selective file staging + commit (and optional push) dialog.

import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { t } from '@revyme/editor-i18n';
import Modal from '@/design-system/Modal';
import Button from '@/design-system/Button';
import {
  commitProjectGitChanges,
  flushBeforeGitChange,
  notifyProjectGitStatusChanged,
  pushProjectGitBranch,
  type CommitChangesResult,
  type GitWorkingTreeChange,
} from '@/backend/git-client';
import { trace } from '@/shared/debug-trace';

export interface CommitModalProps {
  isOpen: boolean;
  onClose: () => void;
  projectId: string;
  changes: GitWorkingTreeChange[];
  branch: string;
  hasRemote?: boolean;
  onCommitted?: (result: CommitChangesResult) => void;
}

function formatStatusCode(status: string): { code: string; colorClass: string } {
  switch (status) {
    case 'modified':
      return { code: 'M', colorClass: 'text-amber-400 bg-amber-500/15 border-amber-500/30' };
    case 'added':
      return { code: 'A', colorClass: 'text-emerald-400 bg-emerald-500/15 border-emerald-500/30' };
    case 'deleted':
      return { code: 'D', colorClass: 'text-red-400 bg-red-500/15 border-red-500/30' };
    case 'untracked':
      return { code: '?', colorClass: 'text-sky-400 bg-sky-500/15 border-sky-500/30' };
    case 'renamed':
      return { code: 'R', colorClass: 'text-purple-400 bg-purple-500/15 border-purple-500/30' };
    case 'unmerged':
      return { code: 'U', colorClass: 'text-red-400 bg-red-500/20 border-red-500/40' };
    default:
      return { code: status.slice(0, 1).toUpperCase() || 'M', colorClass: 'text-[var(--text-secondary)] bg-[var(--bg-hover)] border-[var(--border-light)]' };
  }
}

export default function CommitModal({
  isOpen,
  onClose,
  projectId,
  changes,
  branch,
  hasRemote = false,
  onCommitted,
}: CommitModalProps) {
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prevOpenRef = useRef(false);

  useEffect(() => {
    if (!isOpen) {
      prevOpenRef.current = false;
      return;
    }
    const justOpened = !prevOpenRef.current;
    prevOpenRef.current = true;
    if (justOpened) {
      setSelectedPaths(new Set(changes.map((c) => c.path)));
      setMessage('');
      setError(null);
      setSubmitting(false);
      return;
    }
    const validPaths = new Set(changes.map((c) => c.path));
    setSelectedPaths((prev) => {
      const next = new Set<string>();
      for (const p of prev) {
        if (validPaths.has(p)) next.add(p);
      }
      return next.size === prev.size ? prev : next;
    });
  }, [isOpen, changes]);

  const selectedCount = useMemo(
    () => changes.filter((c) => selectedPaths.has(c.path)).length,
    [changes, selectedPaths],
  );

  const togglePath = (filePath: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  };

  const selectAll = () => setSelectedPaths(new Set(changes.map((c) => c.path)));
  const selectNone = () => setSelectedPaths(new Set());

  const handleSubmit = async (andPush: boolean) => {
    const trimmed = message.trim();
    if (!trimmed) {
      setError(t('git.commit.messageRequired'));
      return;
    }
    if (selectedCount === 0 || submitting) return;

    setSubmitting(true);
    setError(null);
    trace.action('git:commit-submit', { projectId, branch, andPush, selectedCount });

    try {
      await flushBeforeGitChange();
      const allSelected = selectedCount === changes.length;
      const paths = changes.filter((c) => selectedPaths.has(c.path)).map((c) => c.path);
      const result = await commitProjectGitChanges(projectId, {
        message: trimmed,
        ...(allSelected ? { all: true } : { paths }),
      });

      if (andPush) {
        await pushProjectGitBranch(projectId, { branch: result.branch });
        toast.success(
          t('git.commit.committedAndPushedToast', { sha: result.shortSha }),
        );
      } else {
        toast.success(
          t('git.commit.committedToast', { sha: result.shortSha, branch: result.branch }),
        );
      }

      notifyProjectGitStatusChanged();
      onCommitted?.(result);
      onClose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to commit changes';
      trace.error('git:commit-error', { projectId, error: msg });
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={`${t('git.commit.title')} (${branch})`} width={460}>
      <div className="p-4 flex flex-col gap-3 text-xs">
        {/* Selection controls */}
        <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
          <span>
            {t('git.commit.selectedCount', { selected: selectedCount, total: changes.length })}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={selectAll}
              disabled={submitting || changes.length === 0}
              className="hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-40"
            >
              {t('git.commit.selectAll')}
            </button>
            <span className="text-[var(--border-light)]">|</span>
            <button
              type="button"
              onClick={selectNone}
              disabled={submitting || changes.length === 0}
              className="hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-40"
            >
              {t('git.commit.selectNone')}
            </button>
          </div>
        </div>

        {/* Changed files list */}
        <div className="max-h-48 overflow-y-auto border border-[var(--border-light)] cut-corners bg-[var(--bg-input,rgba(0,0,0,0.18))] divide-y divide-[var(--border-light)]">
          {changes.length === 0 ? (
            <div className="px-3 py-5 text-center text-[var(--text-tertiary)]">
              {t('git.commit.noChanges')}
            </div>
          ) : (
            changes.map((change) => {
              const checked = selectedPaths.has(change.path);
              const badge = formatStatusCode(change.status);
              return (
                <label
                  key={change.path}
                  className="flex items-center gap-2 px-2.5 py-1.5 hover:bg-[var(--bg-hover)] cursor-pointer select-none"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={submitting}
                    onChange={() => togglePath(change.path)}
                    className="accent-[var(--accent)] cursor-pointer"
                  />
                  <span
                    className={`px-1 py-0.2 text-[10px] font-mono font-bold border rounded shrink-0 ${badge.colorClass}`}
                  >
                    {badge.code}
                  </span>
                  <span className="truncate font-mono text-[11px] text-[var(--text-primary)]">
                    {change.path}
                  </span>
                </label>
              );
            })
          )}
        </div>

        {/* Commit message */}
        <div className="flex flex-col gap-1">
          <label className="text-[11px] font-medium text-[var(--text-secondary)]">
            {t('git.commit.messageLabel')}
          </label>
          <textarea
            rows={3}
            value={message}
            disabled={submitting}
            onChange={(e) => {
              setMessage(e.target.value);
              if (error) setError(null);
            }}
            placeholder={t('git.commit.messagePlaceholder')}
            className="w-full px-2.5 py-2 text-xs bg-[var(--bg-input,rgba(0,0,0,0.22))] border border-[var(--border-light)] cut-corners text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none focus:border-[var(--accent)] resize-none"
          />
        </div>

        {error && (
          <div className="px-2.5 py-1.5 text-[11px] text-red-400 bg-red-500/10 border border-red-500/30 cut-corners">
            {error}
          </div>
        )}

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 pt-1">
          <Button variant="ghost" size="md" onClick={onClose} disabled={submitting}>
            {t('common.cancel')}
          </Button>
          <Button
            variant={hasRemote ? 'secondary' : 'primary'}
            size="md"
            loading={submitting}
            disabled={submitting || selectedCount === 0}
            onClick={() => void handleSubmit(false)}
          >
            {t('git.commit.submit')}
          </Button>
          {hasRemote && (
            <Button
              variant="primary"
              size="md"
              loading={submitting}
              disabled={submitting || selectedCount === 0}
              onClick={() => void handleSubmit(true)}
            >
              {t('git.commit.submitAndPush')}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
