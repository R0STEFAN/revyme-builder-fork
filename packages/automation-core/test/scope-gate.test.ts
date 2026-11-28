import { describe, expect, it } from 'vitest';
import {
  createSnapshot,
  createOperationContext,
  prepareOperation,
  validatePlan,
  workflowBatchOperation,
} from '../src/index';
import { createPlan } from '../src/plan';

describe('ScopeGate & workflow.batch branch guard', () => {
  it('rejects workflow.batch steps targeting a different branchId with BATCH_BRANCH_MISMATCH', async () => {
    const snapshot = createSnapshot(
      { projectId: 'proj-1', branchId: 'main' },
      1,
      new Map([['app/page.client.tsx', 'export default function Page() { return <div data-id="root" />; }']]),
    );
    const input = {
      operations: [
        { tool: 'styles.set', input: { branchId: 'feat-x', nodeId: 'root', styles: { color: 'red' } } },
      ],
    };

    const res = await prepareOperation(snapshot, 'workflow.batch', input, createOperationContext());
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('OPERATION_EXECUTION_FAILED');
    expect(res.error?.message).toMatch(/BATCH_BRANCH_MISMATCH/);

    await expect(
      workflowBatchOperation.execute(snapshot, input, createOperationContext()),
    ).rejects.toThrow(/BATCH_BRANCH_MISMATCH/);
  });

  it('allows workflow.batch steps matching snapshot.scope.branchId and strips wrapper branchId', async () => {
    const snapshot = createSnapshot(
      { projectId: 'proj-1', branchId: 'feat-1' },
      1,
      new Map([
        [
          'app/page.client.tsx',
          `export default function Page() { return <div data-id="root" style={{ color: 'black' }} />; }`,
        ],
      ]),
    );
    const res = await prepareOperation(
      snapshot,
      'workflow.batch',
      {
        operations: [
          { tool: 'styles.set', input: { branchId: 'feat-1', nodeId: 'root', styles: { color: 'blue' } } },
        ],
      },
      createOperationContext(),
    );

    expect(res.ok).toBe(true);
  });

  it('rejects plans whose scope.filePath diverges from snapshot.scope.filePath', () => {
    const snapshot = createSnapshot(
      { projectId: 'proj-1', branchId: 'main', filePath: 'app/page.client.tsx' },
      1,
      new Map(),
    );
    const plan = createPlan({
      scope: { projectId: 'proj-1', branchId: 'main', filePath: 'app/about/page.client.tsx' },
      baseRevision: 1,
      operationId: 'op-1',
      changes: [],
    });
    const res = validatePlan(snapshot, plan);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.code === 'SCOPE_MISMATCH')).toBe(true);
  });
});
