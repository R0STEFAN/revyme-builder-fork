import { describe, expect, it } from 'vitest';
import { replayRecordedSession } from '../src/replay';

describe('replayRecordedSession', () => {
  it('replays a multi-step MCP session deterministically and reports divergences', async () => {
    const initialFiles = {
      'app/page.client.tsx': `export default function Page() { return <div data-id="root"><h1 data-id="h1-1">Hello</h1></div>; }`,
    };
    const ok = await replayRecordedSession({
      version: 1,
      initialFiles,
      steps: [
        { tool: 'textEffects.set', input: { targetFile: 'app/page.client.tsx', nodeId: 'h1-1', split: 'words' }, expectedOk: true },
        { tool: 'textEffects.remove', input: { targetFile: 'app/page.client.tsx', nodeId: 'h1-1' }, expectedOk: true },
      ],
    });
    expect(ok.passed).toBe(true);
    expect(ok.divergences).toEqual([]);
    expect(ok.finalFiles['app/page.client.tsx']).not.toContain('RevymeSplitText');
    expect(ok.finalFiles['app/page.client.tsx']).not.toContain('@revyme/runtime');

    const bad = await replayRecordedSession({
      version: 1,
      initialFiles,
      steps: [{ tool: 'styles.set', input: { nodeId: 'missing', styles: { color: 'red' } }, expectedOk: true }],
    });
    expect(bad.passed).toBe(false);
    expect(bad.divergences[0]?.stepIndex).toBe(0);
    expect(bad.divergences[0]?.tool).toBe('styles.set');
    expect(bad.divergences[0]?.reason).toContain('NODE_NOT_FOUND');
  });

  it('produces byte-identical finalFiles across repeated runs with generated IDs and multi-revision evolution', async () => {
    const initialFiles = {
      'app/page.client.tsx': `'use client';\nexport default function Page() { return <div data-id="root" style={{ position: 'relative' }}><h1 data-id="h1-1" style={{ color: '#111111' }}>Hello</h1></div>; }`,
    };
    const session = {
      version: 1 as const,
      scope: { projectId: 'det-proj', branchId: 'main' },
      initialFiles,
      steps: [
        {
          tool: 'nodes.create',
          input: { filePath: 'app/page.client.tsx', parentId: 'root', type: 'p', textContent: 'Added' },
          expectedOk: true,
        },
        {
          tool: 'styles.set',
          input: { filePath: 'app/page.client.tsx', nodeId: 'h1-1', styles: { color: '#2563eb' } },
          expectedOk: true,
        },
        {
          tool: 'pages.create',
          input: { slug: 'about', title: 'About' },
          expectedOk: true,
        },
        {
          tool: 'pages.remove',
          input: { slug: 'about' },
          expectedOk: true,
        },
      ],
    };

    const runA = await replayRecordedSession(session);
    const runB = await replayRecordedSession(session);

    expect(runA.passed).toBe(true);
    expect(runB.passed).toBe(true);
    expect(runA.finalFiles).toEqual(runB.finalFiles);
    expect(runA.finalFiles['app/page.client.tsx']).toContain('Added');
    expect(runA.finalFiles['app/page.client.tsx']).toContain('#2563eb');
    expect(runA.finalFiles['app/about/page.client.tsx']).toBeUndefined();
    expect(runA.finalFiles['app/about/page.tsx']).toBeUndefined();
  });

  it('validates expectedErrorCode matches and mismatches accurately', async () => {
    const initialFiles = {
      'app/page.client.tsx': `export default function Page() { return <div data-id="root"><h1 data-id="h1-1">Hello</h1></div>; }`,
    };

    const matchedFailure = await replayRecordedSession({
      version: 1,
      initialFiles,
      steps: [
        {
          tool: 'styles.set',
          input: { nodeId: 'missing', styles: { color: 'red' } },
          expectedOk: false,
          expectedErrorCode: 'NODE_NOT_FOUND',
        },
        {
          tool: 'does.not.exist',
          input: {},
          expectedOk: false,
          expectedErrorCode: 'UNKNOWN_OPERATION',
        },
      ],
    });
    expect(matchedFailure.passed).toBe(true);
    expect(matchedFailure.divergences).toEqual([]);

    const mismatchedCode = await replayRecordedSession({
      version: 1,
      initialFiles,
      steps: [
        {
          tool: 'styles.set',
          input: { nodeId: 'missing', styles: { color: 'red' } },
          expectedOk: false,
          expectedErrorCode: 'FILE_NOT_FOUND',
        },
      ],
    });
    expect(mismatchedCode.passed).toBe(false);
    expect(mismatchedCode.divergences).toHaveLength(1);
    expect(mismatchedCode.divergences[0]?.stepIndex).toBe(0);
    expect(mismatchedCode.divergences[0]?.reason).toContain('FILE_NOT_FOUND');

    const unexpectedSuccess = await replayRecordedSession({
      version: 1,
      initialFiles,
      steps: [
        {
          tool: 'styles.get',
          input: { nodeId: 'h1-1' },
          expectedOk: false,
          expectedErrorCode: 'NODE_NOT_FOUND',
        },
      ],
    });
    expect(unexpectedSuccess.passed).toBe(false);
    expect(unexpectedSuccess.divergences).toHaveLength(1);
    expect(unexpectedSuccess.divergences[0]?.stepIndex).toBe(0);
  });

  it('validates returned Plans from workflow.batch and rejects plan validation errors', async () => {
    const initialFiles = {
      'app/page.client.tsx': `'use client';\nexport default function Page() { return <div data-id="root" style={{ position: 'relative' }}><h1 data-id="h1-1" style={{ color: '#111111' }}>Hello</h1></div>; }`,
    };

    const batchOk = await replayRecordedSession({
      version: 1,
      initialFiles,
      steps: [
        {
          tool: 'workflow.batch',
          input: {
            operations: [
              { tool: 'styles.set', input: { filePath: 'app/page.client.tsx', nodeId: 'h1-1', styles: { color: '#ef4444' } } },
              { tool: 'text.set', input: { filePath: 'app/page.client.tsx', nodeId: 'h1-1', textContent: 'Updated' } },
            ],
          },
          expectedOk: true,
        },
        {
          tool: 'text.get',
          input: { filePath: 'app/page.client.tsx', nodeId: 'h1-1' },
          expectedOk: true,
        },
      ],
    });
    expect(batchOk.passed).toBe(true);
    expect(batchOk.finalFiles['app/page.client.tsx']).toContain('#ef4444');
    expect(batchOk.finalFiles['app/page.client.tsx']).toContain('Updated');

    // Plan validation catches duplicate data-id introduced via codeFiles.submit (if non-canvas) or syntax/import error
    const badScope = await replayRecordedSession({
      version: 1,
      scope: { projectId: 'proj-a', branchId: 'main', filePath: 'app/page.client.tsx' },
      initialFiles: {
        ...initialFiles,
        'app/other/page.client.tsx': `export default function Other() { return <div data-id="root">Other</div>; }`,
      },
      steps: [
        {
          tool: 'codeFiles.submit',
          input: {
            files: [
              {
                path: 'lib/broken.ts',
                code: `import { nope } from './nonexistent'; export const x = nope;`,
              },
            ],
          },
          expectedOk: true,
        },
      ],
    });
    expect(badScope.passed).toBe(false);
    expect(badScope.divergences[0]?.stepIndex).toBe(0);
    expect(badScope.divergences[0]?.reason).toContain('UNRESOLVED_IMPORT');
  });
});
