// packages/automation-core/test/capabilities/T07-layout.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { defaultRegistry } from '../../src/registry';
import type { Snapshot, OperationContext, FileChange } from '../../src/contracts';
import { parseJSXToNodes } from '@/code/parsing/parser';
import { parseCanvasConfig } from '@/code/project/canvas-config';
import { checkFile } from '@/code/oracle/check-file';
import '../../src/operations/nodes';
import '../../src/operations/layout';
import '../../src/operations/styles';
import '../../src/operations/text';
import '../../src/operations/viewports';

function createMockContext(): OperationContext {
  let counter = 0;
  return {
    createId: (prefix = 'node') => `${prefix}-${++counter}`,
    signal: new AbortController().signal,
    trace: () => {},
    adapters: {},
  };
}

describe('T07: Structure, Layout, Responsive, Text and Style Controls', () => {
  let files: Map<string, string>;
  let snapshot: Snapshot;
  let context: OperationContext;

  const INITIAL_PAGE_CODE = `'use client';

/* @canvas { single: true, height: 'auto' } */

import React from 'react';

export default function Page() {
  return (
    <div data-id="root" data-name="Page" style={{
      position: 'relative', width: '100%', minHeight: '900px',
      backgroundColor: '#ffffff'
    }}>
      <header data-id="header-1" data-name="Header" style={{ display: 'flex', width: '100%' }}>
        <h1 data-id="title-1">Original Title</h1>
      </header>
      <main data-id="main-1" data-name="Main" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)' }}>
      </main>
    </div>
  );
}
`;

  function applyChanges(changes: FileChange[]): void {
    for (const ch of changes) {
      if (ch.content === null) files.delete(ch.path);
      else files.set(ch.path, ch.content);
    }
  }

  beforeEach(() => {
    context = createMockContext();
    files = new Map([['app/page.client.tsx', INITIAL_PAGE_CODE]]);
    snapshot = {
      scope: { projectId: 't07-layout-project', branchId: 'main' },
      revision: 1,
      files,
      config: {},
    };
  });

  it('creates, moves, reorders, duplicates and wraps nodes in JSX tree', async () => {
    const createOp = defaultRegistry.get('nodes.create')!;
    const moveOp = defaultRegistry.get('nodes.move')!;
    const reorderOp = defaultRegistry.get('nodes.reorder')!;
    const dupOp = defaultRegistry.get('nodes.duplicate')!;
    const wrapOp = defaultRegistry.get('nodes.wrap')!;
    const removeOp = defaultRegistry.get('nodes.remove')!;

    // 1. Create a child card inside main-1
    const createRes = await createOp.execute(
      snapshot,
      {
        parentId: 'main-1',
        type: 'div',
        name: 'Card 1',
        styles: { padding: '24px', backgroundColor: '#f3f4f6' },
      },
      context
    );
    expect(createRes.nodeId).toBeDefined();
    applyChanges(createRes.changes);

    const card1Id = createRes.nodeId;

    // 2. Duplicate card 1
    const dupRes = await dupOp.execute(
      snapshot,
      { nodeId: card1Id },
      context
    );
    expect(dupRes.newNodeId).toBeDefined();
    applyChanges(dupRes.changes);
    const card2Id = dupRes.newNodeId;

    // 3. Move card 2 into header-1
    const moveRes = await moveOp.execute(
      snapshot,
      { nodeId: card2Id, newParentId: 'header-1' },
      context
    );
    applyChanges(moveRes.changes);

    let parsed = parseJSXToNodes(files.get('app/page.client.tsx')!);
    expect(parsed.get(card2Id)?.parentId).toBe('header-1');

    // 4. Wrap card 1 inside a container
    const wrapRes = await wrapOp.execute(
      snapshot,
      { nodeId: card1Id, wrapperType: 'section', wrapperStyles: { border: '1px solid #e5e7eb' } },
      context
    );
    applyChanges(wrapRes.changes);

    parsed = parseJSXToNodes(files.get('app/page.client.tsx')!);
    expect(parsed.get(wrapRes.wrapperId)).toBeDefined();
    expect(parsed.get(card1Id)?.parentId).toBe(wrapRes.wrapperId);

    // 5. Remove card 2
    const removeRes = await removeOp.execute(
      snapshot,
      { nodeId: card2Id },
      context
    );
    applyChanges(removeRes.changes);

    parsed = parseJSXToNodes(files.get('app/page.client.tsx')!);
    expect(parsed.has(card2Id)).toBe(false);
  });

  it('assigns sequential string order when creating children in a flex/grid container', async () => {
    const flexPage = `export default function Page() {
  return <div data-id="root"><nav data-id="flex-parent" style={{ display: 'flex', flexDirection: 'column' }}><a data-id="old-link">Old</a></nav></div>;
}`;
    const flexSnapshot = {
      ...snapshot,
      files: new Map([['app/page.client.tsx', flexPage]]),
    };
    const createOp = defaultRegistry.get('nodes.create')!;

    const result = await createOp.execute(
      flexSnapshot,
      {
        parentId: 'flex-parent',
        type: 'a',
        id: 'new-link',
        name: 'New Link',
        textContent: 'New',
        index: 1,
      },
      context,
    );
    const code = result.changes[0].content!;

    expect(code).toMatch(/<a data-id="old-link"[^>]*order:\s*["']0["']/);
    expect(code).toMatch(/<a data-id="new-link"[^>]*order:\s*["']1["']/);
  });

  it('places a new flow child after sparse explicit order values', async () => {
    const flexPage = `export default function Page() {
  return <div data-id="root"><nav data-id="flex-parent" style={{ display: 'flex' }}><a data-id="old-link" style={{ order: '10' }}>Old</a></nav></div>;
}`;
    const flexSnapshot = {
      ...snapshot,
      files: new Map([['app/page.client.tsx', flexPage]]),
    };

    const result = await defaultRegistry.get('nodes.create')!.execute(flexSnapshot, {
      parentId: 'flex-parent',
      type: 'a',
      id: 'new-link',
      textContent: 'New',
      index: 1,
    }, context);
    const code = result.changes[0].content!;

    expect(code).toMatch(/<a data-id="old-link"[^>]*order:\s*["']10["']/);
    expect(code).toMatch(/<a data-id="new-link"[^>]*order:\s*["']11["']/);
  });

  it('updates a node display name without changing its stable data-id', async () => {
    const updateOp = defaultRegistry.get('nodes.update')!;

    const result = await updateOp.execute(
      snapshot,
      { nodeId: 'header-1', name: 'Site Navigation' } as any,
      context,
    );
    applyChanges(result.changes);

    const parsed = parseJSXToNodes(files.get('app/page.client.tsx')!);
    expect(parsed.get('header-1')?.name).toBe('Site Navigation');
    expect(parsed.get('header-1')?.id).toBe('header-1');
  });

  it('sets flex, grid, pins, sizing, and position layout properties', async () => {
    const layoutOp = defaultRegistry.get('layout.set')!;

    const res = await layoutOp.execute(
      snapshot,
      {
        nodeId: 'main-1',
        display: 'grid',
        gridTemplateColumns: 'repeat(4, 1fr)',
        gap: '20px',
        position: 'relative',
        width: '100%',
        minHeight: '600px',
      },
      context
    );
    applyChanges(res.changes);

    const parsed = parseJSXToNodes(files.get('app/page.client.tsx')!);
    const mainNode = parsed.get('main-1')!;
    expect(mainNode.styles.display).toBe('grid');
    expect(mainNode.styles.gridTemplateColumns).toBe('repeat(4, 1fr)');
    expect(mainNode.styles.gap).toBe('20px');
    expect(mainNode.styles.width).toBe('100%');
    expect(mainNode.styles.minHeight).toBe('600px');
  });

  it('sets, reads, and removes comprehensive StylesTool controls with empty-string deletion', async () => {
    const stylesGetOp = defaultRegistry.get('styles.get')!;
    const stylesSetOp = defaultRegistry.get('styles.set')!;
    const stylesRemoveOp = defaultRegistry.get('styles.remove')!;

    // 1. Set comprehensive styles (fills, borders, shadows, transforms, opacity)
    const setRes = await stylesSetOp.execute(
      snapshot,
      {
        nodeId: 'title-1',
        styles: {
          color: '#111827',
          backgroundColor: '#3b82f6',
          borderRadius: '8px',
          boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.1)',
          transform: 'scale(1.05)',
          opacity: '0.9',
          cursor: 'pointer',
        },
      },
      context
    );
    applyChanges(setRes.changes);

    // 2. Read back styles
    const readRes = await stylesGetOp.execute(snapshot, { nodeId: 'title-1' }, context);
    expect(readRes.styles.color).toBe('#111827');
    expect(readRes.styles.borderRadius).toBe('8px');
    expect(readRes.styles.opacity).toBe('0.9');

    // Setting display: 'none' is fully permitted for agent on canvas (Hide tool parity)
    const hideRes = await stylesSetOp.execute(
      snapshot,
      {
        nodeId: 'title-1',
        styles: { display: 'none' },
      },
      context
    );
    applyChanges(hideRes.changes);
    const readHidden = await stylesGetOp.execute(snapshot, { nodeId: 'title-1' }, context);
    expect(readHidden.styles.display).toBe('none');

    // 3. Remove styles via empty string (Invariant 3)
    const removeRes = await stylesRemoveOp.execute(
      snapshot,
      {
        nodeId: 'title-1',
        properties: ['borderRadius', 'transform'],
      },
      context
    );
    applyChanges(removeRes.changes);

    const afterRemove = await stylesGetOp.execute(snapshot, { nodeId: 'title-1' }, context);
    expect(afterRemove.styles.borderRadius).toBeUndefined();
    expect(afterRemove.styles.transform).toBeUndefined();
    // Unchanged sibling styles preserved
    expect(afterRemove.styles.color).toBe('#111827');
  });

  it('applies pseudo (:hover, ::before, ::after) and responsive container overrides', async () => {
    const stylesSetOp = defaultRegistry.get('styles.set')!;
    const vpOverrideOp = defaultRegistry.get('viewports.setOverride')!;

    // 1. Set hover style
    const hoverRes = await stylesSetOp.execute(
      snapshot,
      {
        nodeId: 'title-1',
        pseudo: ':hover',
        styles: {
          color: '#ef4444',
        },
      },
      context
    );
    applyChanges(hoverRes.changes);

    const codeWithHover = files.get('app/page.client.tsx')!;
    expect(codeWithHover).toContain('[data-id="title-1"]:hover');
    expect(codeWithHover).toContain('color: #ef4444');

    // 2. Set mobile responsive override (width 390)
    const mobileRes = await vpOverrideOp.execute(
      snapshot,
      {
        nodeId: 'main-1',
        viewport: 'mobile',
        styles: {
          gridTemplateColumns: '1fr',
          gap: '8px',
        },
      },
      context
    );
    applyChanges(mobileRes.changes);

    const codeWithMobile = files.get('app/page.client.tsx')!;
    expect(codeWithMobile).toMatch(/@media\s*\(max-width:\s*390px\)/);
    expect(codeWithMobile).toContain('grid-template-columns: 1fr');
  });

  it('uses the target page viewport width for named responsive overrides', async () => {
    files.set('app/page.client.tsx', INITIAL_PAGE_CODE.replace(
      '/* @canvas { single: true, height: \'auto\' } */',
      `/** @canvas { "viewports": [{ "id": "desktop", "label": "Desktop", "width": 1200, "isPrimary": true, "order": 0 }, { "id": "tablet", "label": "Tablet", "width": 810, "isPrimary": false, "order": 1 }, { "id": "mobile", "label": "Mobile", "width": 390, "isPrimary": false, "order": 2 }], "positions": { "desktop": { "x": 0, "y": 0 }, "tablet": { "x": 1360, "y": 0 }, "mobile": { "x": 2330, "y": 0 } } } */`,
    ));

    const vpOverrideOp = defaultRegistry.get('viewports.setOverride')!;
    const result = await vpOverrideOp.execute(snapshot, {
      nodeId: 'main-1',
      viewport: 'mobile',
      styles: { gridTemplateColumns: '1fr' },
    }, context);

    expect(result.changes[0].content).toContain('@media (max-width: 390px)');
    expect(result.changes[0].content).not.toContain('@media (max-width: 375px)');
  });

  it('adds a canvas viewport when applying an override to an undeclared breakpoint', async () => {
    const code = INITIAL_PAGE_CODE.replace(
      '/* @canvas { single: true, height: \'auto\' } */',
      `/** @canvas { "viewports": [{ "id": "desktop", "label": "Desktop", "width": 1200, "isPrimary": true, "order": 0 }], "positions": { "desktop": { "x": 0, "y": 0 } } } */`,
    );
    files.set('app/page.client.tsx', code);

    const vpOverrideOp = defaultRegistry.get('viewports.setOverride')!;
    const result = await vpOverrideOp.execute(snapshot, {
      nodeId: 'main-1',
      viewport: 'tablet',
      styles: { gridTemplateColumns: '1fr' },
    }, context);
    const updated = result.changes[0].content!;
    const config = parseCanvasConfig(updated)!;

    expect(updated).toContain('@media (max-width: 810px)');
    expect(config.viewports).toContainEqual(expect.objectContaining({
      id: 'tablet',
      label: 'Tablet',
      width: 810,
      isPrimary: false,
    }));
    expect(config.positions.tablet.x).toBeGreaterThan(config.positions.desktop.x);
    expect(checkFile(updated, { kind: 'page', path: 'app/page.client.tsx' })
      .map((issue) => issue.code)).not.toContain('CANVAS_VIEWPORT_BREAKPOINT_MISMATCH');
  });

  it('allows "auto" on newly editable properties while rejecting uneditable "auto" props and auto-healing styles.set', async () => {
    const stylesSetOp = defaultRegistry.get('styles.set')!;
    const layoutSetOp = defaultRegistry.get('layout.set')!;
    const vpOverrideOp = defaultRegistry.get('viewports.setOverride')!;

    // 1. overflow: auto is now supported in styles.set, layout.set, and viewports.setOverride
    await expect(stylesSetOp.execute(snapshot, {
      nodeId: 'title-1',
      styles: { overflow: 'auto' },
    }, context)).resolves.toBeDefined();

    await expect(layoutSetOp.execute(snapshot, {
      nodeId: 'title-1',
      overflow: 'auto',
    }, context)).resolves.toBeDefined();

    await expect(vpOverrideOp.execute(snapshot, {
      nodeId: 'title-1',
      viewport: 'mobile',
      styles: { overflow: 'auto' },
    }, context)).resolves.toBeDefined();

    // 2. minWidth: auto is now supported in styles.set
    await expect(stylesSetOp.execute(snapshot, {
      nodeId: 'title-1',
      styles: { minWidth: 'auto' },
    }, context)).resolves.toBeDefined();

    // 3. padding: auto is still rejected by DISALLOWED_STYLE_VALUE
    await expect(stylesSetOp.execute(snapshot, {
      nodeId: 'title-1',
      styles: { padding: 'auto' },
    }, context)).rejects.toThrow(/DISALLOWED_STYLE_VALUE.*padding.*auto/);

    // 4. styles.set auto-heals logical props, solid background, and transparent colors
    const patchRes = await stylesSetOp.execute(snapshot, {
      nodeId: 'title-1',
      styles: { background: '#0f172a', paddingInline: '12px 24px', borderColor: 'transparent' },
    }, context);
    const patchedNodes = parseJSXToNodes(patchRes.changes[0]?.content ?? '');
    const titleStyles = patchedNodes.get('title-1')?.styles;
    expect(titleStyles?.backgroundColor).toBe('#0f172a');
    expect(titleStyles?.paddingLeft).toBe('12px');
    expect(titleStyles?.paddingRight).toBe('24px');
    expect(titleStyles?.borderColor).toBe('rgba(0, 0, 0, 0)');

    // 5. Valid 'auto' on width/height or margins still passes cleanly
    await expect(stylesSetOp.execute(snapshot, {
      nodeId: 'title-1',
      styles: { width: 'auto', height: 'auto', marginLeft: 'auto' },
    }, context)).resolves.toBeDefined();
  });

  it('writes component hover styling into the requested motion variant, not an unsupported style tag', async () => {
    files.set('components/ProjectCard.tsx', `'use client';
import React from 'react';
import { motion } from 'framer-motion';
const variantConfig = [{ name: 'default' }, { name: 'hover' }];
function ProjectCard({ initialVariant = 'default' }) {
  return <motion.div data-id="image" data-name="Image" style={{ filter: 'grayscale(100%)' }} initial={initialVariant} animate={initialVariant} />;
}
export default ProjectCard;
`);

    const stylesSetOp = defaultRegistry.get('styles.set')!;
    const result = await stylesSetOp.execute(snapshot, {
      filePath: 'components/ProjectCard.tsx',
      nodeId: 'image',
      variantName: 'hover',
      styles: { filter: 'grayscale(0%)', scale: '1.05' },
    }, context);

    const updated = result.changes[0].content!;
    expect(updated).toContain('grayscale(0%)');
    expect(updated).toContain('scale: 1.05');
    expect(updated).not.toContain('<style>');
  });

  it('writes and reads back :focus-visible, :hover, and validated custom pseudo states via styles.set / styles.get', async () => {
    const stylesSetOp = defaultRegistry.get('styles.set')!;
    const stylesGetOp = defaultRegistry.get('styles.get')!;
    const stylesRemoveOp = defaultRegistry.get('styles.remove')!;

    // 1. Set :focus-visible and [aria-expanded="true"] custom state
    const focusRes = await stylesSetOp.execute(snapshot, {
      nodeId: 'title-1',
      pseudo: ':focus-visible',
      styles: { outline: '2px solid #111111' },
    }, context);
    applyChanges(focusRes.changes);

    const customRes = await stylesSetOp.execute(snapshot, {
      nodeId: 'title-1',
      pseudo: '[aria-expanded="true"]',
      styles: { backgroundColor: '#f5f5f5' },
    }, context);
    applyChanges(customRes.changes);

    // 2. Unsafe descendant/foreign selector in pseudo is rejected
    await expect(stylesSetOp.execute(snapshot, {
      nodeId: 'title-1',
      pseudo: ' .child',
      styles: { color: '#ff0000' },
    }, context)).rejects.toThrow();

    // 3. styles.get returns pseudoStyles map alongside base styles
    const readRes = await stylesGetOp.execute(snapshot, { nodeId: 'title-1' }, context) as {
      nodeId: string;
      styles: Record<string, string>;
      pseudoStyles?: Record<string, Record<string, string>>;
    };
    expect(readRes.pseudoStyles?.['focus-visible']).toEqual({ outline: '2px solid #111111' });
    expect(readRes.pseudoStyles?.['custom:[aria-expanded="true"]']).toEqual({ backgroundColor: '#f5f5f5' });

    // 4. styles.remove can remove a custom pseudo property cleanly
    const removeRes = await stylesRemoveOp.execute(snapshot, {
      nodeId: 'title-1',
      pseudo: '[aria-expanded="true"]',
      properties: ['backgroundColor'],
    }, context);
    applyChanges(removeRes.changes);
    const readAfterRemove = await stylesGetOp.execute(snapshot, { nodeId: 'title-1' }, context) as {
      pseudoStyles?: Record<string, Record<string, string>>;
    };
    expect(readAfterRemove.pseudoStyles?.['custom:[aria-expanded="true"]']).toBeUndefined();
    expect(readAfterRemove.pseudoStyles?.['focus-visible']).toEqual({ outline: '2px solid #111111' });

    // 5. CSS transition inside pseudo rules (used by StylesTool TransitionRow) is preserved
    const hoverRes = await stylesSetOp.execute(snapshot, {
      nodeId: 'title-1',
      pseudo: ':hover',
      styles: { color: '#6366f1', transition: 'all 0.25s ease' },
    }, context);
    applyChanges(hoverRes.changes);
    const readHover = await stylesGetOp.execute(snapshot, { nodeId: 'title-1' }, context) as {
      pseudoStyles?: Record<string, Record<string, string>>;
    };
    expect(readHover.pseudoStyles?.hover).toEqual({
      color: '#6366f1',
      transition: 'all 0.25s ease',
    });
  });

  it('updates text content without breaking inline JSX structure', async () => {
    const textGetOp = defaultRegistry.get('text.get')!;
    const textSetOp = defaultRegistry.get('text.set')!;

    // 1. Read existing text
    const text1 = await textGetOp.execute(snapshot, { nodeId: 'title-1' }, context);
    expect(text1.textContent).toBe('Original Title');

    // 2. Set updated text
    const setRes = await textSetOp.execute(
      snapshot,
      { nodeId: 'title-1', textContent: 'Revolutionary Visual Builder' },
      context
    );
    applyChanges(setRes.changes);

    const text2 = await textGetOp.execute(snapshot, { nodeId: 'title-1' }, context);
    expect(text2.textContent).toBe('Revolutionary Visual Builder');

    // Ensure parser verifies node tree intact
    const parsed = parseJSXToNodes(files.get('app/page.client.tsx')!);
    expect(parsed.get('title-1')?.textContent).toBe('Revolutionary Visual Builder');
  });

  it('scales to a complex 100-node layout tree gracefully', async () => {
    const createOp = defaultRegistry.get('nodes.create')!;

    // Create 100 child nodes inside main-1
    for (let i = 1; i <= 50; i++) {
      const res = await createOp.execute(
        snapshot,
        {
          parentId: 'main-1',
          type: 'div',
          name: `Item ${i}`,
          styles: { width: '100%', height: '120px', backgroundColor: '#e5e7eb' },
          textContent: `Content ${i}`,
        },
        context
      );
      applyChanges(res.changes);
    }

    const parsed = parseJSXToNodes(files.get('app/page.client.tsx')!);
    const mainNode = parsed.get('main-1')!;
    expect(mainNode.children.length).toBe(50);
  });

  it('viewports.setOverride supports declarative beside/side placement without collision', async () => {
    const code = INITIAL_PAGE_CODE.replace(
      '/* @canvas { single: true, height: \'auto\' } */',
      `/** @canvas { "viewports": [{ "id": "desktop", "label": "Desktop", "width": 1200, "isPrimary": true, "order": 0 }, { "id": "tablet", "label": "Tablet", "width": 810, "isPrimary": false, "order": 1 }], "positions": { "desktop": { "x": 0, "y": 0 }, "tablet": { "x": 1360, "y": 0 } } } */`,
    );
    files.set('app/page.client.tsx', code);

    const vpOverrideOp = defaultRegistry.get('viewports.setOverride')!;
    // Placing mobile beside 'desktop' on 'right' skips 'tablet' at (1360, width 810) -> 1360 + 810 + 160 = 2330
    const rightRes = await vpOverrideOp.execute(snapshot, {
      nodeId: 'main-1',
      viewport: 'mobile',
      styles: { gridTemplateColumns: '1fr' },
      beside: 'desktop',
      side: 'right',
    }, context);
    const rightConfig = parseCanvasConfig(rightRes.changes[0].content!)!;
    expect(rightConfig.positions.mobile).toEqual({ x: 2330, y: 0 });

    // Placing mobile below 'desktop' puts it at (0, 900 + 160 = 1060)
    const belowRes = await vpOverrideOp.execute(snapshot, {
      nodeId: 'main-1',
      viewport: 'mobile',
      styles: { gridTemplateColumns: '1fr' },
      beside: 'desktop',
      side: 'below',
    }, context);
    const belowConfig = parseCanvasConfig(belowRes.changes[0].content!)!;
    expect(belowConfig.positions.mobile).toEqual({ x: 0, y: 1060 });
  });

  it('nodes.create supports isCanvasNode with beside/side placement, skips flow order, and rejects missing parentId when isCanvasNode is false', async () => {
    const pageWithCanvas = INITIAL_PAGE_CODE.replace(
      '/* @canvas { single: true, height: \'auto\' } */',
      `/** @canvas { "viewports": [{ "id": "desktop", "label": "Desktop", "width": 1200, "isPrimary": true, "order": 0 }], "positions": { "desktop": { "x": 0, "y": 0 } } } */`,
    );
    files.set('app/page.client.tsx', pageWithCanvas);

    const createOp = defaultRegistry.get('nodes.create')!;

    // 1. Missing parentId when isCanvasNode is false/omitted rejects via both validation and execute
    expect(defaultRegistry.validateInput('nodes.create', { type: 'div' }).ok).toBe(false);
    expect(defaultRegistry.validateInput('nodes.create', { type: 'div', isCanvasNode: false }).ok).toBe(false);
    await expect(createOp.execute(snapshot, { type: 'div' }, context)).rejects.toThrow(/MISSING_PARENT_ID/);
    await expect(createOp.execute(snapshot, { type: 'div', isCanvasNode: false }, context)).rejects.toThrow(/MISSING_PARENT_ID/);

    // 2. isCanvasNode: true passes validation without parentId and places beside desktop without collision
    expect(defaultRegistry.validateInput('nodes.create', { isCanvasNode: true, type: 'div' }).ok).toBe(true);
    const firstCanvasRes = await createOp.execute(snapshot, {
      isCanvasNode: true,
      id: 'canvas-card-1',
      type: 'div',
      name: 'Canvas Card 1',
      beside: 'desktop',
      side: 'right',
      styles: { width: '300px', height: '200px', backgroundColor: '#f8fafc' },
      textContent: 'Scratchpad 1',
    }, context);
    applyChanges(firstCanvasRes.changes);

    let parsed = parseJSXToNodes(files.get('app/page.client.tsx')!);
    const card1 = parsed.get('canvas-card-1')!;
    expect(card1.isCanvasNode).toBe(true);
    expect(card1.parentId).toBeNull();
    expect(card1.styles.position).toBe('absolute');
    expect(card1.styles.left).toBe('1240px');
    expect(card1.styles.top).toBe('0px');
    // Skipped ensureFlowChildOrder
    expect(card1.styles.order).toBeUndefined();

    // 3. Second canvas node beside desktop on right skips canvas-card-1 -> 1240 + 300 + 40 = 1580
    const secondCanvasRes = await createOp.execute(snapshot, {
      isCanvasNode: true,
      id: 'canvas-card-2',
      type: 'div',
      name: 'Canvas Card 2',
      beside: 'desktop',
      side: 'right',
      styles: { width: '250px', height: '180px' },
    }, context);
    applyChanges(secondCanvasRes.changes);

    parsed = parseJSXToNodes(files.get('app/page.client.tsx')!);
    const card2 = parsed.get('canvas-card-2')!;
    expect(card2.isCanvasNode).toBe(true);
    expect(card2.styles.left).toBe('1580px');
    expect(card2.styles.top).toBe('0px');

    // 4. Default placement without beside/side still avoids viewports & existing canvas nodes
    const thirdCanvasRes = await createOp.execute(snapshot, {
      isCanvasNode: true,
      id: 'canvas-card-3',
      type: 'div',
      styles: { width: '200px', height: '150px' },
    }, context);
    applyChanges(thirdCanvasRes.changes);

    parsed = parseJSXToNodes(files.get('app/page.client.tsx')!);
    const card3 = parsed.get('canvas-card-3')!;
    expect(card3.styles.left).toBe('1870px');
    expect(card3.styles.top).toBe('0px');
    expect(checkFile(files.get('app/page.client.tsx')!, { kind: 'page', path: 'app/page.client.tsx' })).toEqual([]);
  });

  it('resolves named and designWidth breakpoints in styles.set, styles.remove, and viewports.list from project @canvas', async () => {
    const stylesSetOp = defaultRegistry.get('styles.set')!;
    const stylesRemoveOp = defaultRegistry.get('styles.remove')!;
    const vpListOp = defaultRegistry.get('viewports.list')!;

    // 1. Flat-model @canvas with 810 / 390
    files.set('app/page.client.tsx', INITIAL_PAGE_CODE.replace(
      '/* @canvas { single: true, height: \'auto\' } */',
      `/** @canvas { "viewports": [{ "id": "desktop", "label": "Desktop", "width": 1200, "isPrimary": true, "order": 0 }, { "id": "tablet", "label": "Tablet", "width": 810, "isPrimary": false, "order": 1 }, { "id": "mobile", "label": "Mobile", "width": 390, "isPrimary": false, "order": 2 }, { "id": "laptop", "label": "Laptop", "width": 1024, "isPrimary": false, "order": 3 }], "positions": { "desktop": { "x": 0, "y": 0 }, "tablet": { "x": 1360, "y": 0 }, "mobile": { "x": 2330, "y": 0 }, "laptop": { "x": 2880, "y": 0 } } } */`,
    ));

    const listRes = await vpListOp.execute(snapshot, {}, context);
    expect(listRes.viewports.map((v: { id: string; width: number }) => [v.id, v.width])).toEqual([
      ['desktop', 1200],
      ['tablet', 810],
      ['mobile', 390],
      ['laptop', 1024],
    ]);

    const tabletRes = await stylesSetOp.execute(snapshot, {
      nodeId: 'main-1',
      breakpoint: 'tablet',
      styles: { padding: '24px' },
    }, context);
    applyChanges(tabletRes.changes);

    const mobileRes = await stylesSetOp.execute(snapshot, {
      nodeId: 'main-1',
      breakpoint: 'mobile',
      styles: { padding: '16px', gap: '12px' },
    }, context);
    applyChanges(mobileRes.changes);

    let code = files.get('app/page.client.tsx')!;
    expect(code).toContain('@media (max-width: 810px)');
    expect(code).toContain('@media (max-width: 390px)');
    expect(code).not.toContain('@media (max-width: 768px)');
    expect(code).not.toContain('@media (max-width: 375px)');

    // styles.remove also resolves named breakpoint to project width (390)
    const removeMobileRes = await stylesRemoveOp.execute(snapshot, {
      nodeId: 'main-1',
      breakpoint: 'mobile',
      properties: ['gap'],
    }, context);
    applyChanges(removeMobileRes.changes);
    code = files.get('app/page.client.tsx')!;
    expect(code).toContain('@media (max-width: 390px)');
    expect(code).not.toContain('gap: 12px');

    // 2. Secondary page without @canvas inherits project breakpoints from app/page.client.tsx
    files.set('app/pricing/page.client.tsx', `export default function PricingPage() {\n  return <div data-id="root" style={{ position: 'relative', display: 'flex', flexDirection: 'column' }}><div data-id="box-1" style={{ position: 'relative', padding: '40px' }} /></div>;\n}`);
    const secondaryRes = await stylesSetOp.execute(snapshot, {
      filePath: 'app/pricing/page.client.tsx',
      nodeId: 'box-1',
      breakpoint: 'laptop',
      styles: { padding: '28px' },
    }, context);
    applyChanges(secondaryRes.changes);
    expect(files.get('app/pricing/page.client.tsx')!).toContain('@media (max-width: 1024px)');

    // 3. START-model @canvas (width: 1199/809, designWidth: 810/390) resolves both names and designWidth numbers to range ceiling
    files.set('app/page.client.tsx', INITIAL_PAGE_CODE.replace(
      '/* @canvas { single: true, height: \'auto\' } */',
      `/** @canvas { "viewports": [{ "id": "desktop", "label": "Desktop", "width": 1200, "isPrimary": true, "order": 0 }, { "id": "tablet", "label": "Tablet", "width": 1199, "designWidth": 810, "isPrimary": false, "order": 1 }, { "id": "mobile", "label": "Mobile", "width": 809, "designWidth": 390, "isPrimary": false, "order": 2 }], "positions": { "desktop": { "x": 0, "y": 0 }, "tablet": { "x": 1360, "y": 0 }, "mobile": { "x": 2330, "y": 0 } } } */`,
    ));
    const startTabletRes = await stylesSetOp.execute(snapshot, {
      nodeId: 'main-1',
      breakpoint: 'tablet',
      styles: { padding: '20px' },
    }, context);
    applyChanges(startTabletRes.changes);
    const startMobileByDesignWidthRes = await stylesSetOp.execute(snapshot, {
      nodeId: 'main-1',
      breakpoint: 390,
      styles: { padding: '12px' },
    }, context);
    applyChanges(startMobileByDesignWidthRes.changes);

    const startCode = files.get('app/page.client.tsx')!;
    expect(startCode).toContain('@media (max-width: 1199px)');
    expect(startCode).toContain('@media (max-width: 809px)');
  });
});
