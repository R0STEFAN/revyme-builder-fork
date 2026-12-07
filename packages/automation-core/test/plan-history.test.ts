import { describe, it, expect } from 'vitest';
import {
  addPlanHistory,
  HISTORY_PATH,
  MAX_MCP_PLAN_HISTORY,
  MAX_MCP_PLAN_HISTORY_BYTES,
} from '../src/plan-history';
import { createPlan } from '../src/plan';
import { createIdFactory, createSnapshot } from '../src/session';

function makeCodePlan(
  snapshotFiles: Record<string, string>,
  filePath: string,
  newContent: string
) {
  const snapshot = createSnapshot(
    { projectId: 'proj-hist', branchId: 'main', filePath },
    1,
    snapshotFiles
  );
  const plan = createPlan({
    scope: snapshot.scope,
    baseRevision: snapshot.revision,
    operationId: 'op-1',
    changes: [
      {
        path: filePath,
        beforeHash: null,
        content: newContent,
      },
    ],
  });
  return { snapshot, plan };
}

describe('addPlanHistory', () => {
  it('caps undoStack at MAX_MCP_PLAN_HISTORY (25) entries', () => {
    expect(MAX_MCP_PLAN_HISTORY).toBe(25);
    const createId = createIdFactory('hist');

    const existingEntries = Array.from({ length: 28 }, (_, i) => ({
      id: `hist-old-${i}`,
      timestamp: 1000 + i,
      activeFile: 'app/page.tsx',
      branchId: 'main',
      diffs: [{ path: 'app/page.tsx', oldContent: `v${i}`, newContent: `v${i + 1}` }],
    }));

    const { snapshot, plan } = makeCodePlan(
      {
        'app/page.tsx': 'v28',
        [HISTORY_PATH]: JSON.stringify({ undoStack: existingEntries, redoStack: [{ id: 'stale' }] }),
      },
      'app/page.tsx',
      'v29'
    );

    const withHistory = addPlanHistory(plan, snapshot, createId);
    const historyChange = withHistory.changes.find((c) => c.path === HISTORY_PATH);
    expect(historyChange).toBeDefined();

    const parsed = JSON.parse(historyChange!.content!);
    expect(parsed.redoStack).toEqual([]);
    expect(parsed.undoStack).toHaveLength(25);
    expect(parsed.undoStack[0].id).toBe('hist-old-4');
    expect(parsed.undoStack[23].id).toBe('hist-old-27');
    expect(parsed.undoStack[24].diffs[0].newContent).toBe('v29');
  });

  it('trims oldest entries when serialized history exceeds MAX_MCP_PLAN_HISTORY_BYTES (2 MiB)', () => {
    expect(MAX_MCP_PLAN_HISTORY_BYTES).toBe(2 * 1024 * 1024);
    const createId = createIdFactory('hist');

    // 4 existing entries of ~600 KB each (~2.4 MB total)
    const bigPayload = 'x'.repeat(600 * 1024);
    const existingEntries = Array.from({ length: 4 }, (_, i) => ({
      id: `hist-big-${i}`,
      timestamp: 1000 + i,
      activeFile: 'app/page.tsx',
      branchId: 'main',
      diffs: [{ path: 'app/page.tsx', oldContent: `${i}`, newContent: `${i}:${bigPayload}` }],
    }));

    const newPayload = 'y'.repeat(600 * 1024);
    const { snapshot, plan } = makeCodePlan(
      {
        'app/page.tsx': 'current',
        [HISTORY_PATH]: JSON.stringify({ undoStack: existingEntries, redoStack: [] }),
      },
      'app/page.tsx',
      newPayload
    );

    const withHistory = addPlanHistory(plan, snapshot, createId);
    const historyChange = withHistory.changes.find((c) => c.path === HISTORY_PATH);
    expect(historyChange).toBeDefined();

    const raw = historyChange!.content!;
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(MAX_MCP_PLAN_HISTORY_BYTES);

    const parsed = JSON.parse(raw);
    expect(parsed.undoStack.length).toBeGreaterThanOrEqual(1);
    expect(parsed.undoStack.length).toBeLessThan(5);
    expect(parsed.undoStack[parsed.undoStack.length - 1].diffs[0].newContent).toBe(newPayload);
  });

  it('always preserves at least the newest 1 entry even when a single entry exceeds MAX_MCP_PLAN_HISTORY_BYTES', () => {
    const createId = createIdFactory('hist');

    const existingEntries = [
      {
        id: 'hist-older',
        timestamp: 1000,
        activeFile: 'app/page.tsx',
        branchId: 'main',
        diffs: [{ path: 'app/page.tsx', oldContent: 'a', newContent: 'b' }],
      },
    ];

    // Single entry > 2 MiB
    const hugeContent = 'z'.repeat(2 * 1024 * 1024 + 50_000);
    const { snapshot, plan } = makeCodePlan(
      {
        'app/page.tsx': 'b',
        [HISTORY_PATH]: JSON.stringify({ undoStack: existingEntries, redoStack: [] }),
      },
      'app/page.tsx',
      hugeContent
    );

    const withHistory = addPlanHistory(plan, snapshot, createId);
    const historyChange = withHistory.changes.find((c) => c.path === HISTORY_PATH);
    expect(historyChange).toBeDefined();

    const parsed = JSON.parse(historyChange!.content!);
    expect(parsed.undoStack).toHaveLength(1);
    expect(parsed.undoStack[0].diffs[0].newContent).toBe(hugeContent);
  });
});
