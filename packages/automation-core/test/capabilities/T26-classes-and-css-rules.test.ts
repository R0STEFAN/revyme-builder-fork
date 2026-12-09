// packages/automation-core/test/capabilities/T26-classes-and-css-rules.test.ts
import { describe, it, expect } from 'vitest';
import { defaultRegistry } from '../../src/registry';
import '../../src/register-operations';
import { prepareOperation, createOperationContext } from '../../src/session';
import { createPlan } from '../../src/plan';
import { validatePlan } from '../../src/validate';
import { parseCssClassRules } from '@/code/parsing/css-rules-parser';
import { extractStyleCSS, parseJSXToNodes } from '@/code/parsing/parser';
import type { FileChange, Snapshot } from '../../src/contracts';

function makeSnapshot(files: Map<string, string>): Snapshot {
  return {
    scope: { projectId: 'proj-t26', branchId: 'main', filePath: 'app/page.client.tsx' },
    revision: 1,
    files,
    config: {},
  };
}

describe('T26: classes.*, cssRules.*, fragments({ css }), and meta.guide', () => {
  const baseFiles = new Map([
    ['app/globals.css', ':root { --color-bg: #faf7f2; }\n'],
    [
      'app/page.client.tsx',
      `'use client';\nimport React from 'react';\nexport default function Page() {\n  return (\n    <div data-id="root" style={{ position: 'relative', width: '100%' }}>\n      <div data-id="card-1" style={{ position: 'relative', width: '320px' }}>Card</div>\n    </div>\n  );\n}\n`,
    ],
  ]);

  it('registers and executes classes.add, classes.set, and classes.remove', async () => {
    const addOp = defaultRegistry.get('classes.add')!;
    const setOp = defaultRegistry.get('classes.set')!;
    const removeOp = defaultRegistry.get('classes.remove')!;
    expect(addOp).toBeDefined();
    expect(setOp).toBeDefined();
    expect(removeOp).toBeDefined();

    const ctx = createOperationContext();
    const snap1 = makeSnapshot(new Map(baseFiles));

    const resAdd = await addOp.execute(
      snap1,
      { nodeId: 'card-1', classes: ['editorial-card', 'hover-lift', 'editorial-card'] },
      ctx,
    );
    expect(resAdd.changes).toHaveLength(1);
    expect(resAdd.changes[0].content).toContain('className="editorial-card hover-lift"');

    const files2 = new Map(baseFiles);
    files2.set('app/page.client.tsx', resAdd.changes[0].content!);
    const snap2 = makeSnapshot(files2);

    const resRemove = await removeOp.execute(
      snap2,
      { nodeId: 'card-1', classes: ['hover-lift'] },
      ctx,
    );
    expect(resRemove.changes[0].content).toContain('className="editorial-card"');
    expect(resRemove.changes[0].content).not.toContain('hover-lift');

    const files3 = new Map(baseFiles);
    files3.set('app/page.client.tsx', resRemove.changes[0].content!);
    const snap3 = makeSnapshot(files3);

    const resClear = await setOp.execute(
      snap3,
      { nodeId: 'card-1', className: '   ' },
      ctx,
    );
    expect(resClear.changes[0].content).not.toContain('className=');
  });

  it('executes cssRules.batchSet, cssRules.set (with breakpoint aliases), cssRules.list, and cssRules.remove without @layer or !important', async () => {
    const listOp = defaultRegistry.get('cssRules.list')!;
    const setOp = defaultRegistry.get('cssRules.set')!;
    const batchOp = defaultRegistry.get('cssRules.batchSet')!;
    const removeOp = defaultRegistry.get('cssRules.remove')!;
    expect(listOp).toBeDefined();
    expect(setOp).toBeDefined();
    expect(batchOp).toBeDefined();
    expect(removeOp).toBeDefined();

    const ctx = createOperationContext();
    const snap1 = makeSnapshot(new Map(baseFiles));

    const resBatch = await batchOp.execute(
      snap1,
      {
        filePath: 'app/globals.css',
        rules: [
          {
            selector: '.editorial-card',
            styles: { borderRadius: '16px !important', transition: 'transform 300ms ease', padding: '24px' },
          },
          {
            selector: '.editorial-card:hover',
            styles: { transform: 'translateY(-6px)' },
          },
          {
            selector: '.editorial-card:hover img',
            styles: { transform: 'scale(1.05)' },
          },
          {
            selector: '.editorial-card',
            breakpoint: 'tablet',
            styles: { padding: '16px' },
          },
        ],
      },
      ctx,
    );

    expect(resBatch.changes).toHaveLength(1);
    expect(resBatch.changes[0].path).toBe('app/globals.css');
    const css1 = resBatch.changes[0].content!;
    expect(css1).toContain(':root { --color-bg: #faf7f2; }');
    expect(css1).toContain('.editorial-card:hover img');
    expect(css1).toContain('@media (max-width: 810px)');
    expect(css1).not.toContain('!important');
    expect(css1).not.toContain('@layer');

    const files2 = new Map(baseFiles);
    files2.set('app/globals.css', css1);
    const snap2 = makeSnapshot(files2);

    const listed = await listOp.execute(snap2, {}, ctx);
    expect(listed.rules.some((r: any) => r.selector === '.editorial-card' && r.mediaMaxWidth === undefined)).toBe(true);
    expect(listed.rules.some((r: any) => r.selector === '.editorial-card' && r.mediaMaxWidth === 810)).toBe(true);
    expect(listed.rules.some((r: any) => r.selector === '.editorial-card:hover img')).toBe(true);

    // Update mobile rule and delete a property via ''
    const resSetMobile = await setOp.execute(
      snap2,
      {
        filePath: 'app/globals.css',
        selector: '.editorial-card',
        breakpoint: 'mobile',
        styles: { padding: '12px' },
      },
      ctx,
    );
    expect(resSetMobile.changes[0].content).toContain('@media (max-width: 390px)');

    const files3 = new Map(files2);
    files3.set('app/globals.css', resSetMobile.changes[0].content!);
    const snap3 = makeSnapshot(files3);

    const resRemove = await removeOp.execute(
      snap3,
      { filePath: 'app/globals.css', selector: '.editorial-card', breakpoint: 'mobile' },
      ctx,
    );
    expect(resRemove.changes[0].content).not.toContain('@media (max-width: 390px)');
  });

  it('rejects unrecognized keys like vpWidth on cssRules and styles schemas instead of stripping them', () => {
    const batchOp = defaultRegistry.get('cssRules.batchSet')!;
    const setOp = defaultRegistry.get('cssRules.set')!;
    const stylesSetOp = defaultRegistry.get('styles.set')!;

    expect(
      batchOp.inputSchema.safeParse({
        rules: [{ selector: '.card', vpWidth: 810, styles: { padding: '12px' } }],
      }).success,
    ).toBe(false);

    expect(
      setOp.inputSchema.safeParse({
        selector: '.card',
        vpWidth: 810,
        styles: { padding: '12px' },
      }).success,
    ).toBe(false);

    expect(
      stylesSetOp.inputSchema.safeParse({
        nodeId: 'n1',
        vpWidth: 810,
        styles: { padding: '12px' },
      }).success,
    ).toBe(false);
  });

  it('supports cssRules.set and cssRules.remove targeting a page <style> block', async () => {
    const setOp = defaultRegistry.get('cssRules.set')!;
    const removeOp = defaultRegistry.get('cssRules.remove')!;
    const listOp = defaultRegistry.get('cssRules.list')!;
    const ctx = createOperationContext();
    const snap1 = makeSnapshot(new Map(baseFiles));

    const resSet = await setOp.execute(
      snap1,
      {
        filePath: 'app/page.client.tsx',
        selector: '.local-pill:hover',
        styles: { opacity: '0.85' },
      },
      ctx,
    );
    const pageCode = resSet.changes[0].content!;
    expect(pageCode).toContain('<style>{`');
    expect(pageCode).toContain('.local-pill:hover');
    expect(pageCode).not.toContain('!important');

    const files2 = new Map(baseFiles);
    files2.set('app/page.client.tsx', pageCode);
    const snap2 = makeSnapshot(files2);

    const listed = await listOp.execute(snap2, {}, ctx);
    expect(listed.rules.some((r: any) => r.selector === '.local-pill:hover' && r.source === 'page-style')).toBe(true);

    const resDel = await removeOp.execute(
      snap2,
      { filePath: 'app/page.client.tsx', selector: '.local-pill:hover' },
      ctx,
    );
    const rulesAfter = parseCssClassRules(extractStyleCSS(resDel.changes[0].content!), 'app/page.client.tsx', 'page-style');
    expect(rulesAfter).toHaveLength(0);
  });

  it('fragments.insert merges optional css into app/globals.css (default) and validates cleanly', async () => {
    const snap = makeSnapshot(new Map(baseFiles));
    const prep = await prepareOperation(snap, 'fragments.insert', {
      parentId: 'root',
      fragment: `<article className="editorial-card" style={{ transition: 'transform 250ms ease' }}><h2 style={{ fontSize: '28px' }}>Title</h2></article>`,
      css: `
        @layer components {
          .editorial-card {
            padding: 24px !important;
            border-radius: 16px;
          }
        }
        .editorial-card:hover {
          transform: translateY(-4px);
        }
        @keyframes pulseGlow {
          0% { opacity: 0.5; }
          100% { opacity: 1; }
        }
      `,
    });

    expect(prep.ok).toBe(true);
    const data = prep.data as { changes: any[]; insertedIds?: string[] };
    const plan = createPlan({
      scope: snap.scope,
      baseRevision: snap.revision,
      operationId: 'op-t26-insert',
      changes: data.changes,
      createdIds: data.insertedIds ?? [],
    });
    const val = validatePlan(snap, plan);
    expect(val.ok).toBe(true);
    expect(val.issues).toHaveLength(0);

    const pageChange = plan.changes.find((c) => c.path === 'app/page.client.tsx')!;
    const globalsChange = plan.changes.find((c) => c.path === 'app/globals.css')!;
    expect(pageChange).toBeDefined();
    expect(globalsChange).toBeDefined();

    const nodes = parseJSXToNodes(pageChange.content!);
    const article = Array.from(nodes.values()).find((n) => n.type === 'article')!;
    expect(article.className).toBe('editorial-card');
    expect(article.styles.transition).toBe('transform 250ms ease');

    const globalsCss = globalsChange.content!;
    expect(globalsCss).toContain(':root { --color-bg: #faf7f2; }');
    expect(globalsCss).toContain('.editorial-card');
    expect(globalsCss).toContain('.editorial-card:hover');
    expect(globalsCss).toContain('@keyframes pulseGlow');
    expect(globalsCss).not.toContain('!important');
    expect(globalsCss).not.toContain('@layer');
  });

  it('fragments.insert with cssTarget: "page" and fragments.replace with css merge CSS cleanly', async () => {
    const insertOp = defaultRegistry.get('fragments.insert')!;
    const replaceOp = defaultRegistry.get('fragments.replace')!;
    const ctx = createOperationContext();
    const snap = makeSnapshot(new Map(baseFiles));

    const resInsertPage = await insertOp.execute(
      snap,
      {
        parentId: 'root',
        fragment: `<div className="badge-pill">New</div>`,
        css: `.badge-pill { padding: 6px 12px; }`,
        cssTarget: 'page',
      },
      ctx,
    );
    expect(resInsertPage.changes).toHaveLength(1);
    expect(resInsertPage.changes[0].path).toBe('app/page.client.tsx');
    expect(resInsertPage.changes[0].content).toContain('.badge-pill');

    const resReplace = await replaceOp.execute(
      snap,
      {
        targetId: 'card-1',
        fragment: `<section className="feature-box">Replaced</section>`,
        css: `.feature-box { border-radius: 20px; }`,
      },
      ctx,
    );
    const repPage = (resReplace.changes as FileChange[]).find((c) => c.path === 'app/page.client.tsx')!;
    const repGlobals = (resReplace.changes as FileChange[]).find((c) => c.path === 'app/globals.css')!;
    expect(repPage.content).not.toContain('data-id="card-1"');
    expect(repPage.content).toContain('className="feature-box"');
    expect(repGlobals.content).toContain('.feature-box');
    expect(repGlobals.content).not.toContain('!important');
  });

  it('updates meta.guide TASK_SCOPES without stale CSS transition warning and includes new tools', async () => {
    const guideOp = defaultRegistry.get('meta.guide')!;
    const ctx = createOperationContext();
    const snap = makeSnapshot(new Map(baseFiles));

    const motionGuide = await guideOp.execute(snap, { taskScope: 'motion-and-interactions' }, ctx);
    expect(motionGuide.fastPathRule).not.toContain('stripped automatically');
    expect(motionGuide.recommendedTools).toContain('cssRules.batchSet');
    expect(motionGuide.recommendedTools).toContain('classes.add');

    const quickGuide = await guideOp.execute(snap, { taskScope: 'quick-ui-insert' }, ctx);
    expect(quickGuide.recommendedTools).toContain('cssRules.batchSet');
    expect(quickGuide.recommendedTools).toContain('classes.add');
    expect(quickGuide.recommendedWorkflow.length).toBeLessThanOrEqual(3);

    const fullGuide = await guideOp.execute(snap, { taskScope: 'full-page-pipeline' }, ctx);
    expect(fullGuide.recommendedTools).toContain('cssRules.batchSet');
    expect(fullGuide.recommendedTools).toContain('observe.screenshot');

    const auditGuide = await guideOp.execute(snap, { taskScope: 'read-only-audit' }, ctx);
    expect(JSON.stringify(auditGuide)).toContain('slices');
  });

  it('rejects missing nodes, dynamic className on classes.add, and invalid CSS selectors', async () => {
    const addOp = defaultRegistry.get('classes.add')!;
    const setRuleOp = defaultRegistry.get('cssRules.set')!;
    const ctx = createOperationContext();

    const files = new Map(baseFiles);
    files.set(
      'app/page.client.tsx',
      `'use client';\nexport default function Page() { const active = true; return <div data-id="root" style={{ width: '100%' }}><div data-id="dyn-1" className={active ? 'a' : 'b'} /></div>; }`,
    );
    const snap = makeSnapshot(files);

    await expect(
      addOp.execute(snap, { nodeId: 'missing-id', classes: ['card'] }, ctx),
    ).rejects.toThrow('NODE_NOT_FOUND');

    await expect(
      addOp.execute(snap, { nodeId: 'dyn-1', classes: ['card'] }, ctx),
    ).rejects.toThrow('DYNAMIC_CLASSNAME');

    await expect(
      setRuleOp.execute(snap, { selector: 'div > p', styles: { color: 'red' } }, ctx),
    ).rejects.toThrow('INVALID_SELECTOR');
  });
});
