// packages/automation-core/src/replay.ts
import type {
  FileChange,
  Issue,
  Normalization,
  Plan,
  ProjectAction,
  Scope,
} from './contracts';
import { createOperationContext, createSnapshot, prepareOperation } from './session';
import { createPlan } from './plan';
import { validatePlan } from './validate';
import './register-operations';

export interface RecordedMcpStep {
  tool: string;
  input: unknown;
  expectedOk: boolean;
  expectedErrorCode?: string;
}

export interface RecordedMcpSession {
  version: 1;
  initialFiles: Record<string, string>;
  scope?: Partial<Scope>;
  steps: RecordedMcpStep[];
}

export interface ReplayDivergence {
  stepIndex: number;
  tool: string;
  reason: string;
}

interface StepFailureInfo {
  codes: Set<string>;
  primaryCode: string;
  summary: string;
}

function isPlanLike(value: unknown): value is Plan {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.planHash === 'string' && Array.isArray(candidate.changes);
}

function buildPlanFromData(
  data: unknown,
  scope: Scope,
  revision: number,
  createId: (kind?: string) => string,
): Plan | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;

  if (isPlanLike(record.plan)) return record.plan;
  if (isPlanLike(record)) return record;

  const hasChanges = Array.isArray(record.changes);
  const hasProjectAction = Boolean(record.projectAction);
  if (!hasChanges && !hasProjectAction) return null;

  const createdIds = Array.isArray(record.createdIds)
    ? (record.createdIds as string[])
    : record.page && typeof record.page === 'object' && typeof (record.page as Record<string, unknown>).id === 'string'
      ? [String((record.page as Record<string, unknown>).id)]
      : [];

  return createPlan({
    scope,
    baseRevision: revision,
    operationId: createId('op'),
    changes: hasChanges ? (record.changes as FileChange[]) : [],
    createdIds,
    normalizations: Array.isArray(record.normalizations) ? (record.normalizations as Normalization[]) : undefined,
    issues: Array.isArray(record.issues) ? (record.issues as Issue[]) : undefined,
    projectAction: hasProjectAction ? (record.projectAction as ProjectAction) : undefined,
  });
}

function extractOperationFailure(
  error: { code: string; message: string; issues: Issue[] } | undefined,
): StepFailureInfo {
  const primaryCode = error?.code ?? 'UNKNOWN_ERROR';
  const codes = new Set<string>([primaryCode]);
  const message = error?.message ?? 'Operation failed without error payload';

  const prefixMatch = message.match(/^([A-Z][A-Z0-9_]+):/);
  if (prefixMatch?.[1]) {
    codes.add(prefixMatch[1]);
  }
  for (const issue of error?.issues ?? []) {
    if (issue.code) codes.add(issue.code);
  }

  return {
    codes,
    primaryCode,
    summary: `${primaryCode}: ${message}`,
  };
}

function extractValidationFailure(issues: Issue[]): StepFailureInfo {
  const hasStaleRevision = issues.some((issue) => issue.code === 'STALE_REVISION');
  const primaryCode = hasStaleRevision ? 'REVISION_CONFLICT' : 'PLAN_VALIDATION_FAILED';
  const codes = new Set<string>([primaryCode]);
  for (const issue of issues) {
    if (issue.code) codes.add(issue.code);
  }

  const summary = issues.map((issue) => `${issue.code}: ${issue.message}`).join('; ');
  return {
    codes,
    primaryCode,
    summary: `${primaryCode}: ${summary}`,
  };
}

function applyValidatedChanges(files: Map<string, string>, changes: FileChange[]): void {
  for (const change of changes) {
    const kind = (change as FileChange & { kind?: string }).kind;
    if (change.content === null || kind === 'delete') {
      files.delete(change.path);
    } else {
      files.set(change.path, change.content ?? '');
    }
  }
}

/**
 * Replays a recorded sequence of MCP operations offline against an in-memory snapshot,
 * validating every produced plan and reporting any divergence from expected outcomes.
 */
export async function replayRecordedSession(
  session: RecordedMcpSession,
): Promise<{ passed: boolean; divergences: ReplayDivergence[]; finalFiles: Record<string, string> }> {
  const files = new Map<string, string>(Object.entries(session.initialFiles));
  let revision = 1;
  const scope: Scope = {
    projectId: session.scope?.projectId ?? 'replay-proj',
    branchId: session.scope?.branchId ?? 'main',
    ...(session.scope?.filePath ? { filePath: session.scope.filePath } : {}),
  };
  const divergences: ReplayDivergence[] = [];

  let idCounter = 1;
  const deterministicCreateId = (kind = 'id') => `${kind || 'id'}-replay-${(idCounter++).toString(36)}`;

  for (let stepIndex = 0; stepIndex < session.steps.length; stepIndex++) {
    const step = session.steps[stepIndex];
    const snapshot = createSnapshot(scope, revision, files);
    const context = createOperationContext({ createId: deterministicCreateId });

    const res = await prepareOperation(snapshot, step.tool, step.input, context);

    let actualOk = res.ok;
    let failure: StepFailureInfo | null = res.ok ? null : extractOperationFailure(res.error);
    let validatedPlan: Plan | null = null;

    if (res.ok) {
      const plan = buildPlanFromData(res.data, scope, revision, context.createId);
      if (plan) {
        const validation = validatePlan(snapshot, plan);
        if (!validation.ok) {
          actualOk = false;
          failure = extractValidationFailure(validation.issues);
        } else {
          validatedPlan = plan;
        }
      }
    }

    if (actualOk !== step.expectedOk) {
      const reason = step.expectedOk
        ? `Expected ok: true, got ok: false (${failure?.summary ?? 'unknown error'})`
        : step.expectedErrorCode
          ? `Expected failure (${step.expectedErrorCode}), got ok: true`
          : 'Expected ok: false, got ok: true';
      divergences.push({ stepIndex, tool: step.tool, reason });
    } else if (!actualOk && step.expectedErrorCode && failure && !failure.codes.has(step.expectedErrorCode)) {
      divergences.push({
        stepIndex,
        tool: step.tool,
        reason: `Expected error code "${step.expectedErrorCode}", got "${[...failure.codes].join(', ')}" (${failure.summary})`,
      });
    }

    if (actualOk && validatedPlan) {
      applyValidatedChanges(files, validatedPlan.changes);
      if (validatedPlan.changes.length > 0 || validatedPlan.projectAction) {
        revision += 1;
      }
    }
  }

  return {
    passed: divergences.length === 0,
    divergences,
    finalFiles: Object.fromEntries(files),
  };
}
