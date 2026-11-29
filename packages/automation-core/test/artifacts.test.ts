import { describe, it, expect } from 'vitest';
import {
  createSnapshot,
  createOperationContext,
  defaultRegistry,
  prepareOperation,
  validatePlan,
  metaToolsOperation,
  ARTIFACTS_FILE_PATH,
  artifactsCreateOperation,
  artifactsUpdateOperation,
  artifactsForkOperation,
  artifactsPromoteOperation,
} from '../src/index';
import { createPlan } from '../src/plan';
import { parseJSXToNodes } from '@/code/parsing/parser';
import type { FileChange, Snapshot } from '../src/contracts';

const BASE_PAGE = `'use client';
import React from 'react';

/** @canvas { "viewports": [ { "id": "desktop", "label": "Desktop", "width": 1200, "height": "auto", "isPrimary": true, "order": 0 } ], "positions": { "desktop": { "x": 0, "y": 0 } } } */

export default function Page() {
  return (
    <div data-id="root" style={{ position: 'relative', width: '100%', height: 'auto', display: 'flex', flexDirection: 'column' }}>
      <h1 data-id="title" style={{ position: 'relative', fontSize: '32px' }}>Hello</h1>
    </div>
  );
}
`;

function applyChangesToSnapshot(snapshot: Snapshot, changes: FileChange[]): Snapshot {
  const nextFiles = new Map(snapshot.files);
  for (const ch of changes) {
    if (ch.content === null) nextFiles.delete(ch.path);
    else nextFiles.set(ch.path, ch.content);
  }
  return {
    ...snapshot,
    revision: snapshot.revision + 1,
    files: nextFiles,
  };
}

describe('artifacts operations (create, update, fork, promote)', () => {
  it('registers all 4 artifact operations on defaultRegistry with schema-valid examples', async () => {
    const names = ['artifacts.create', 'artifacts.update', 'artifacts.fork', 'artifacts.promote'];
    for (const name of names) {
      expect(defaultRegistry.get(name)).toBeDefined();
    }

    const snap = createSnapshot({ projectId: 'p1', branchId: 'main' }, 1, { 'app/page.client.tsx': BASE_PAGE });
    const toolsRes = await metaToolsOperation.execute(snap, { names }, createOperationContext());
    expect(toolsRes.tools).toHaveLength(4);
    for (const tool of toolsRes.tools) {
      const op = defaultRegistry.get(tool.name)!;
      expect(op.inputSchema.safeParse(tool.example).success, tool.name).toBe(true);
    }
  });

  it('creates, updates with expectedUpdatedAt CAS, and forks artifacts in _meta/artifacts.json', async () => {
    const context = createOperationContext();
    let snap = createSnapshot({ projectId: 'p1', branchId: 'main' }, 1, {
      'app/page.client.tsx': BASE_PAGE,
    });

    const created = await artifactsCreateOperation.execute(
      snap,
      {
        id: 'art-hero',
        title: 'Hero Draft',
        html: '<div class="hero">Hello</div>',
        x: 20,
        y: 40,
        width: 480,
        height: 320,
        updatedAt: 100,
      },
      context,
    );

    expect(created.artifact.id).toBe('art-hero');
    expect(created.artifact.updatedAt).toBe(100);
    expect(created.changes).toHaveLength(1);
    expect(created.changes[0].path).toBe(ARTIFACTS_FILE_PATH);
    expect(created.changes[0].beforeHash).toBeNull();
    snap = applyChangesToSnapshot(snap, created.changes);

    // Mismatched CAS fails with ARTIFACT_CAS_CONFLICT
    await expect(
      artifactsUpdateOperation.execute(
        snap,
        { id: 'art-hero', expectedUpdatedAt: 999, title: 'Stale Write' },
        context,
      ),
    ).rejects.toThrow(/ARTIFACT_CAS_CONFLICT/);

    // Matching CAS succeeds
    const updated = await artifactsUpdateOperation.execute(
      snap,
      {
        id: 'art-hero',
        expectedUpdatedAt: 100,
        title: 'Hero Draft v2',
        html: '<section style="padding: 24px; background-color: #111827;"><p style="color: #fff;">Updated</p></section>',
        updatedAt: 200,
      },
      context,
    );
    expect(updated.artifact.title).toBe('Hero Draft v2');
    expect(updated.artifact.updatedAt).toBe(200);
    expect(updated.changes[0].beforeHash).not.toBeNull();
    snap = applyChangesToSnapshot(snap, updated.changes);

    // Fork clones with offset
    const forked = await artifactsForkOperation.execute(
      snap,
      { id: 'art-hero', offset: { x: 520, y: 40 } },
      context,
    );
    expect(forked.artifact.id).not.toBe('art-hero');
    expect(forked.artifact.x).toBe(540);
    expect(forked.artifact.y).toBe(80);
    expect(forked.artifact.html).toContain('Updated');
    snap = applyChangesToSnapshot(snap, forked.changes);

    const stored = JSON.parse(snap.files.get(ARTIFACTS_FILE_PATH)!);
    expect(stored).toHaveLength(2);
  });

  it('normalizes full HTML document (doctype/wrappers/scripts/class/for/style/void tags) and promotes via fragments.insert', async () => {
    const context = createOperationContext();
    const rawHtml = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>Untrusted Sketch</title>
    <style>.card { border: 1px solid #ccc; }</style>
    <script>window.localStorage.setItem('pwn', '1');</script>
  </head>
  <body class="bg-canvas">
    <!-- Sketch comment -->
    <div class="card" style="padding: 24px; background-color: #18181b; font-family: 'Inter', sans-serif;" onclick="alert(1)">
      <label for="email-input" style="color: #fafafa; font-size: 14px;">Email</label>
      <input id="email-input" type="email" placeholder="you@example.com">
      <br>
      <img src="/assets/hero.png" alt="Hero preview">
      <hr style="border-color: #27272a;">
    </div>
    <script>console.log(document.cookie)</script>
  </body>
</html>`;

    let snap = createSnapshot({ projectId: 'p1', branchId: 'main' }, 1, {
      'app/page.client.tsx': BASE_PAGE,
    });

    const created = await artifactsCreateOperation.execute(
      snap,
      {
        id: 'art-signup',
        title: 'Signup Card',
        html: rawHtml,
        x: 0,
        y: 0,
        width: 420,
        height: 300,
      },
      context,
    );
    snap = applyChangesToSnapshot(snap, created.changes);

    const prep = await prepareOperation(
      snap,
      'artifacts.promote',
      {
        id: 'art-signup',
        targetFile: 'app/page.client.tsx',
        parentId: 'root',
        removeArtifact: true,
      },
      context,
    );
    expect(prep.ok).toBe(true);
    const data = prep.data as {
      rootId: string;
      insertedIds: string[];
      targetFile: string;
      removedArtifact: boolean;
      changes: FileChange[];
    };
    expect(data.targetFile).toBe('app/page.client.tsx');
    expect(data.insertedIds.length).toBeGreaterThanOrEqual(5);
    expect(data.removedArtifact).toBe(true);

    const plan = createPlan({
      scope: snap.scope,
      baseRevision: snap.revision,
      operationId: context.createId('op'),
      changes: data.changes,
      createdIds: data.insertedIds,
    });
    const validation = validatePlan(snap, plan);
    expect(validation.issues).toEqual([]);
    expect(validation.ok).toBe(true);

    const pageChange = data.changes.find((c) => c.path === 'app/page.client.tsx');
    expect(pageChange?.content).toBeDefined();
    const code = pageChange!.content!;
    expect(code).not.toContain('<script');
    expect(code).not.toContain('localStorage');
    expect(code).not.toContain('<!DOCTYPE');
    expect(code).not.toContain('<html');
    expect(code).not.toContain('<head');
    expect(code).not.toContain('<body');
    expect(code).not.toContain('onclick');
    expect(code).toContain('className="card"');
    expect(code).toContain('htmlFor="email-input"');
    expect(code).toContain('backgroundColor');
    expect(code).toContain('#18181b');

    const nodes = parseJSXToNodes(code);
    expect(nodes.has(data.rootId)).toBe(true);

    const metaChange = data.changes.find((c) => c.path === ARTIFACTS_FILE_PATH);
    expect(metaChange).toBeDefined();
    expect(JSON.parse(metaChange!.content!)).toEqual([]);
  });

  it('supports promoting inline html directly without looking up _meta/artifacts.json', async () => {
    const context = createOperationContext();
    const snap = createSnapshot({ projectId: 'p1', branchId: 'main' }, 1, {
      'app/page.client.tsx': BASE_PAGE,
    });

    const result = await artifactsPromoteOperation.execute(
      snap,
      {
        html: '<section class="banner" style="padding: 16px; color: #0f172a;"><p>Inline Sketch</p><img src="/img.png" alt="pic"></section>',
        targetFile: 'app/page.client.tsx',
        parentId: 'root',
      },
      context,
    );

    expect(result.insertedIds.length).toBeGreaterThanOrEqual(3);
    const pageChange = result.changes.find((c) => c.path === 'app/page.client.tsx')!;
    expect(pageChange.content).toContain('className="banner"');
    expect(pageChange.content).toContain('Inline Sketch');
    expect(pageChange.content).toContain('<img');
  });
});
