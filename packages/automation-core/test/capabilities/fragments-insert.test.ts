// packages/automation-core/test/capabilities/fragments-insert.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { defaultRegistry } from '../../src/registry';
import type { Snapshot, OperationContext, FileChange, Issue } from '../../src/contracts';
import { prepareOperation } from '../../src/session';
import { createPlan } from '../../src/plan';
import { validatePlan } from '../../src/validate';
import { parseJSXToNodes } from '@/code/parsing/parser';
import { checkFile } from '@/code/oracle/check-file';
import { parseCanvasConfig } from '@/code/project/canvas-config';
import '../../src/operations/fragments';
import '../../src/operations/nodes';

function createMockContext(): OperationContext {
  let counter = 0;
  return {
    createId: (prefix = 'node') => `${prefix}-${++counter}`,
    signal: new AbortController().signal,
    trace: () => {},
    adapters: {},
  };
}

describe('fragments.insert: Semantic JSX Section Composition', () => {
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
      <header data-id="header-1" data-name="Header" style={{ position: 'relative', display: 'flex', width: '100%' }}>
        <h1 data-id="title-1" style={{ position: 'relative' }}>Original Title</h1>
      </header>
    </div>
  );
}
`;

  const BUTTON_COMPONENT_CODE = `'use client';

/** @name "Button" */

import React from 'react';

export default function Button({
  style,
  label = 'Click me',
  variant = 'primary',
}: {
  style?: React.CSSProperties;
  label?: string;
  variant?: string;
}) {
  return (
    <button data-id="btn-root" style={{ position: 'relative', ...style }}>
      {label}
    </button>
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
    files = new Map([
      ['app/page.client.tsx', INITIAL_PAGE_CODE],
      ['components/Button.tsx', BUTTON_COMPONENT_CODE],
    ]);
    snapshot = {
      scope: { projectId: 'test-project', branchId: 'main' },
      revision: 1,
      config: {},
      files,
    };
  });

  it('inserts a pure HTML semantic section with nested nodes and design tokens', async () => {
    const fragment = `
      <section data-name="Hero Section" style={{ padding: '80px 24px', backgroundColor: 'var(--bg-canvas)' }}>
        <div style={{ maxWidth: '1200px', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '24px' }}>
          <h2 style={{ fontSize: '48px', color: 'var(--ink-primary)' }}>Impact Studio</h2>
          <p style={{ fontSize: '18px', color: 'var(--ink-secondary)' }}>We craft digital experiences.</p>
        </div>
      </section>
    `;

    const op = defaultRegistry.get('fragments.insert');
    expect(op).toBeDefined();

    const result = await op!.execute(snapshot, {
      parentId: 'root',
      fragment,
    }, context);

    expect(result.changes).toHaveLength(1);
    expect(result.changes[0].path).toBe('app/page.client.tsx');
    expect(result.insertedIds.length).toBeGreaterThanOrEqual(4);

    applyChanges(result.changes);
    const updatedCode = files.get('app/page.client.tsx')!;

    // Verify code contains section, headings, and styles
    expect(updatedCode).toContain('data-name="Hero Section"');
    expect(updatedCode).toContain('padding: \'80px 24px\'');
    expect(updatedCode).toContain('var(--bg-canvas)');
    expect(updatedCode).toContain('Impact Studio');
    expect(updatedCode).toContain('We craft digital experiences.');

    // Verify parseJSXToNodes parses all new nodes into native canvas nodes
    const nodes = parseJSXToNodes(updatedCode);
    const root = nodes.get('root');
    expect(root).toBeDefined();
    expect(root!.children).toContain(result.rootId);

    const sectionNode = nodes.get(result.rootId);
    expect(sectionNode).toBeDefined();
    expect(sectionNode!.type).toBe('section');
    expect(sectionNode!.name).toBe('Hero Section');

    // Verify Oracle checks pass cleanly with 0 tier-3 errors
    const violations = checkFile(updatedCode, { kind: 'page' });
    const tier3 = violations.filter((v) => v.tier === 3);
    expect(tier3).toHaveLength(0);
  });

  it('resolves Design Component instance and injects required import', async () => {
    const fragment = `
      <section data-name="CTA Section" style={{ padding: '40px 20px' }}>
        <h3 style={{ fontSize: '24px' }}>Ready to start?</h3>
        <Button variant="primary" label="Get in touch" />
      </section>
    `;

    const op = defaultRegistry.get('fragments.insert');
    const result = await op!.execute(snapshot, {
      parentId: 'root',
      fragment,
    }, context);

    applyChanges(result.changes);
    const updatedCode = files.get('app/page.client.tsx')!;

    // Verify import was added
    expect(updatedCode).toContain("import Button from '@/components/Button';");

    // Verify Button instance rendered in JSX
    expect(updatedCode).toContain('<Button');
    expect(updatedCode).toContain('label="Get in touch"');
    expect(updatedCode).toContain('variant="primary"');

    // Verify parseJSXToNodes finds the Button instance
    const nodes = parseJSXToNodes(updatedCode);
    const buttonNode = Array.from(nodes.values()).find((n) => n.type === 'Button');
    expect(buttonNode).toBeDefined();
    expect(buttonNode!.attrs.label).toBe('Get in touch');
    expect(buttonNode!.attrs.variant).toBe('primary');

    // Verify clean Oracle check
    const violations = checkFile(updatedCode, { kind: 'page' });
    const tier3 = violations.filter((v) => v.tier === 3);
    expect(tier3).toHaveLength(0);
  });

  it('throws COMPONENT_NOT_FOUND if a referenced component does not exist', async () => {
    const fragment = `
      <section>
        <UnregisteredWidget title="Fails" />
      </section>
    `;

    const op = defaultRegistry.get('fragments.insert');
    await expect(
      op!.execute(snapshot, {
        parentId: 'root',
        fragment,
      }, context)
    ).rejects.toThrow('COMPONENT_NOT_FOUND');
  });

  it('inserts multiple sibling elements wrapped in a JSX fragment', async () => {
    const fragment = `
      <>
        <section data-id="custom-sec-1" style={{ height: '200px' }}>
          <h2>First Section</h2>
        </section>
        <section data-id="custom-sec-2" style={{ height: '300px' }}>
          <h2>Second Section</h2>
        </section>
      </>
    `;

    const op = defaultRegistry.get('fragments.insert');
    const result = await op!.execute(snapshot, {
      parentId: 'root',
      fragment,
    }, context);

    expect(result.insertedIds).toContain('custom-sec-1');
    expect(result.insertedIds).toContain('custom-sec-2');

    applyChanges(result.changes);
    const updatedCode = files.get('app/page.client.tsx')!;

    expect(updatedCode).toContain('data-id="custom-sec-1"');
    expect(updatedCode).toContain('data-id="custom-sec-2"');

    const nodes = parseJSXToNodes(updatedCode);
    expect(nodes.has('custom-sec-1')).toBe(true);
    expect(nodes.has('custom-sec-2')).toBe(true);
  });

  it('enforces position: relative by default and data-pinned for absolute nodes', async () => {
    const fragment = `
      <div style={{ width: '100%' }}>
        <div style={{ position: 'absolute', top: '10px', left: '10px' }}>
          <span>Absolute Badge</span>
        </div>
      </div>
    `;

    const op = defaultRegistry.get('fragments.insert');
    const result = await op!.execute(snapshot, {
      parentId: 'root',
      fragment,
    }, context);

    applyChanges(result.changes);
    const updatedCode = files.get('app/page.client.tsx')!;

    // Check that relative position was assigned to the outer div
    expect(updatedCode).toContain('position: \'relative\'');

    // Check that data-pinned="true" was added to the absolute child
    expect(updatedCode).toContain('data-pinned="true"');

    // Oracle should have zero NODE_MISSING_POSITION or PIN_ABSOLUTE_NODE violations
    const violations = checkFile(updatedCode, { kind: 'page' });
    const positionViolations = violations.filter(
      (v) => v.code === 'NODE_MISSING_POSITION' || v.code === 'PIN_ABSOLUTE_NODE'
    );
    expect(positionViolations).toHaveLength(0);
  });

  it('fails cleanly on non-existent parent ID', async () => {
    const op = defaultRegistry.get('fragments.insert');
    await expect(
      op!.execute(snapshot, {
        parentId: 'non-existent-parent',
        fragment: '<section><h2>Hi</h2></section>',
      }, context)
    ).rejects.toThrow('PARENT_NOT_FOUND');
  });

  it('fails cleanly on malformed JSX syntax', async () => {
    const op = defaultRegistry.get('fragments.insert');
    await expect(
      op!.execute(snapshot, {
        parentId: 'root',
        fragment: '<section><h2>Unclosed header</section>',
      }, context)
    ).rejects.toThrow('INVALID_FRAGMENT');
  });

  it('binds typography presets (SSOT), stripping redundant inline styles and injecting responsive rules', async () => {
    // Add globals.css with custom typography preset
    files.set(
      'app/globals.css',
      `:root {
  --dp-color-bright: #f2f2f2;
  --dp-color-read: #a6a9ad;
  --dp-typography-face: 'Geist', sans-serif;
  --typo-display-statement-tag: h1;
  --typo-display-statement-font: var(--dp-typography-face);
  --typo-display-statement-weight: 400;
  --typo-display-statement-color: var(--dp-color-bright);
  --typo-display-statement-size: 72px;
  --typo-display-statement-spacing: -0.035em;
  --typo-display-statement-line-height: 1.02;
  --typo-display-statement-min-default: 1200;
  --typo-display-statement-min-md: 600;
  --typo-display-statement-size-md: 54px;
  --typo-display-statement-size-sm: 38px;
  --typo-section-title-tag: h2;
  --typo-section-title-font: var(--dp-typography-face);
  --typo-section-title-weight: 400;
  --typo-section-title-color: var(--dp-color-bright);
  --typo-section-title-size: 36px;
  --typo-section-title-line-height: 1.2;
}
`
    );

    const fragment = `
      <section data-id="sec-hero">
        <h1 preset="display-statement" data-id="h1-hero">Hero Statement</h1>
        <h2 data-id="h2-sub">Sub Heading</h2>
      </section>
    `;

    const op = defaultRegistry.get('fragments.insert')!;
    const res = await op.execute(
      snapshot,
      {
        parentId: 'root',
        fragment,
      },
      context
    );

    applyChanges(res.changes);
    const updatedCode = files.get('app/page.client.tsx')!;
    const nodes = parseJSXToNodes(updatedCode);

    const h1Node = nodes.get('h1-hero');
    expect(h1Node).toBeDefined();
    // 1. Font family and color reference preset variables, NOT hardcoded literals
    expect(h1Node?.styles.fontFamily).toBe('var(--typo-display-statement-font)');
    expect(h1Node?.styles.color).toBe('var(--typo-display-statement-color)');
    expect(h1Node?.styles.fontSize).toBe('var(--typo-display-statement-size)');
    expect(h1Node?.styles.lineHeight).toBe('var(--typo-display-statement-line-height)');
    // 2. Preset attribute was stripped from DOM attrs
    expect(h1Node?.attrs?.['preset']).toBeUndefined();

    // 3. Smart tag matching bound h2 to section-title
    const h2Node = nodes.get('h2-sub');
    expect(h2Node).toBeDefined();
    expect(h2Node?.styles.fontFamily).toBe('var(--typo-section-title-font)');
    expect(h2Node?.styles.color).toBe('var(--typo-section-title-color)');

    // 4. Responsive rule was injected for display-statement (has md/sm tiers)
    expect(updatedCode).toContain('@media (max-width: 1199px)');
    expect(updatedCode).toContain('font-size: var(--typo-display-statement-size-md) !important');
    expect(updatedCode).toContain('@media (max-width: 599px)');
    expect(updatedCode).toContain('font-size: var(--typo-display-statement-size-sm) !important');

    // 5. Oracle check verifies code is 100% valid
    const violations = checkFile(updatedCode, { kind: 'page' });
    expect(violations.filter((v) => v.tier === 3)).toHaveLength(0);
  });

  it('preserves explicit color and typography overrides when binding a preset via --typo-* fontFamily', async () => {
    files.set(
      'app/globals.css',
      `:root {
  --color-accent: #ff3300;
  --typo-h2-fluid-tag: h2;
  --typo-h2-fluid-font: Compacta Mobsters, sans-serif;
  --typo-h2-fluid-weight: 900;
  --typo-h2-fluid-color: #09090b;
  --typo-h2-fluid-transform: uppercase;
  --typo-h2-fluid-size: clamp(3.4375rem, 8vw, 6.25rem);
  --typo-h2-fluid-line-height: 0.92;
}
`
    );

    const fragment = `
      <section data-id="sec-accent">
        <span data-id="span-accent" style={{ fontFamily: 'var(--typo-h2-fluid-font)', fontSize: 'var(--typo-h2-fluid-size)', color: 'var(--color-accent)' }}>РЕЗУЛЬТАТУ</span>
      </section>
    `;

    const op = defaultRegistry.get('fragments.insert')!;
    const res = await op.execute(snapshot, { parentId: 'root', fragment }, context);
    applyChanges(res.changes);

    const nodes = parseJSXToNodes(files.get('app/page.client.tsx')!);
    const spanNode = nodes.get('span-accent');
    expect(spanNode).toBeDefined();
    expect(spanNode?.styles.fontFamily).toBe('var(--typo-h2-fluid-font)');
    expect(spanNode?.styles.color).toBe('var(--color-accent)');
    expect(spanNode?.styles.fontWeight).toBe('var(--typo-h2-fluid-weight)');
  });

  it('wires onSubmit, data-form destination, and input names when inserting forms', async () => {
    const fragment = `
      <form style={{ display: 'flex', gap: '8px' }}>
        <input type="email" placeholder="Enter email" style={{ padding: '8px 12px' }} />
        <button type="submit" style={{ padding: '8px 16px' }}>Submit</button>
      </form>
    `;

    const op = defaultRegistry.get('fragments.insert');
    const result = await op!.execute(snapshot, {
      parentId: 'root',
      fragment,
    }, context);

    applyChanges(result.changes);
    const updatedCode = files.get('app/page.client.tsx')!;

    expect(updatedCode).toContain('onSubmit={async (e) =>');
    expect(updatedCode).toContain('data-form=');
    expect(updatedCode).toContain('name=');
    expect(files.has('app/api/form/route.ts')).toBe(true);

    const violations = checkFile(updatedCode, { kind: 'page' });
    const formViolations = violations.filter(
      (v) => v.code === 'FORM_MISSING_ONSUBMIT' || v.code === 'FORM_NO_DESTINATION' || v.code === 'FORM_INPUT_MISSING_NAME'
    );
    expect(formViolations).toHaveLength(0);
  });

  it('auto-heals raw screenshot-style JSX so fragments.insert passes Oracle in one shot', async () => {
    const existing = files.get('app/page.client.tsx')!;
    files.set(
      'app/page.client.tsx',
      existing.replace(
        "'use client';",
        `'use client';\n/** @canvas { "viewports": [ { "id": "desktop", "label": "Desktop", "width": 1200, "height": "auto", "isPrimary": true, "order": 0 }, { "id": "tablet", "label": "Tablet", "width": 810, "height": "auto", "isPrimary": false, "order": 1 }, { "id": "mobile", "label": "Mobile", "width": 390, "height": "auto", "isPrimary": false, "order": 2 } ], "positions": { "desktop": { "x": 0, "y": 0 }, "tablet": { "x": 1360, "y": 0 }, "mobile": { "x": 2330, "y": 0 } } } */`
      )
    );

    const fragment = `
      <section style={{ background: '#0f172a', color: '#f8fafc', fontFamily: 'Inter', padding: '48px 24px', minHeight: 'min-content' }}>
        <h2>Pricing Features</h2>
        <div style={{ display: 'flex', gap: '16px', alignItems: 'baseline' }}>
          <div style={{ width: '100%', border: '1px solid rgba(255,255,255,0.1)', borderColor: 'transparent', transition: 'all 0.2s ease', padding: '16px', position: 'relative' }}>
            <span style={{ position: 'absolute', inset: '12px 12px auto auto', lineHeight: '1.25 /* tight */' }}>Popular</span>
            <p>Starter tier with generous limits</p>
            <img src="https://example.com/card.jpg" alt="Card preview" />
          </div>
          <div style={{ width: '100%', padding: '16px' }}>
            <ul style={{ listStyleType: 'disc', paddingLeft: '20px', overflow: 'auto', maxHeight: '240px' }}>
              <li style={{ fontSize: '14px' }}>Unlimited blocks</li>
              <li style={{ fontSize: '14px' }}>Native JSX source</li>
            </ul>
          </div>
        </div>
      </section>
    `;

    const op = defaultRegistry.get('fragments.insert');
    const result = await op!.execute(snapshot, {
      parentId: 'root',
      fragment,
    }, context);

    applyChanges(result.changes);
    const updatedCode = files.get('app/page.client.tsx')!;

    expect(updatedCode).toContain("backgroundColor: '#0f172a'");
    expect(updatedCode).not.toContain("minHeight: 'min-content'");
    expect(updatedCode).toContain("transition: 'all 0.2s ease'");
    expect(updatedCode).toContain('rgba(0, 0, 0, 0)');
    expect(updatedCode).toContain("data-pinned=\"true\"");
    expect(updatedCode).toContain("flex: '1 0 0px'");
    expect(updatedCode).toContain("flex: '0 0 auto'");
    expect(updatedCode).toContain("order: '0'");
    expect(updatedCode).toContain("order: '1'");
    expect(updatedCode).toContain("lineHeight: '1.25'");
    expect(updatedCode).toContain("objectFit: 'cover'");

    const violations = checkFile(updatedCode, { kind: 'page' });
    expect(violations).toEqual([]);
  });

  it('supports targetId + where (before, after, prepend) placement with synchronized flex order', async () => {
    files.set(
      'app/page.client.tsx',
      `'use client';
import React from 'react';
export default function Page() {
  return (
    <div data-id="root" data-name="Page" style={{ position: 'relative', display: 'flex', flexDirection: 'column', width: '100%' }}>
      <header data-id="header-1" style={{ position: 'relative', flex: '0 0 auto', order: '0' }}>
        <h1 data-id="title-1" style={{ position: 'relative' }}>Original Title</h1>
      </header>
    </div>
  );
}
`
    );

    const insertOp = defaultRegistry.get('fragments.insert')!;

    // Seed two sibling blocks inside root
    const seedRes = await insertOp.execute(snapshot, {
      parentId: 'root',
      fragment: `
        <section style={{ padding: '24px' }}><p>First</p></section>
        <section style={{ padding: '24px' }}><p>Third</p></section>
      `,
    }, context);
    applyChanges(seedRes.changes);

    const firstId = seedRes.insertedIds[0];

    // Insert "Middle" right after first section
    const afterRes = await insertOp.execute(snapshot, {
      targetId: firstId,
      where: 'after',
      fragment: `<section style={{ padding: '24px' }}><p>Middle</p></section>`,
    }, context);
    applyChanges(afterRes.changes);
    const middleId = afterRes.rootId;

    // Insert "Banner" right before first section
    const beforeRes = await insertOp.execute(snapshot, {
      targetId: firstId,
      where: 'before',
      fragment: `<div style={{ padding: '16px' }}><p>Top Banner</p></div>`,
    }, context);
    applyChanges(beforeRes.changes);
    const bannerId = beforeRes.rootId;

    // Prepend badge inside middle section
    const prependRes = await insertOp.execute(snapshot, {
      targetId: middleId,
      where: 'prepend',
      fragment: `<span>Badge</span>`,
    }, context);
    applyChanges(prependRes.changes);
    const badgeId = prependRes.rootId;

    const nodes = parseJSXToNodes(files.get('app/page.client.tsx')!);
    const thirdId = seedRes.insertedIds[2];
    expect(nodes.get('root')?.children).toEqual(['header-1', bannerId, firstId, middleId, thirdId]);
    expect(nodes.get('header-1')?.styles.order).toBe('0');
    expect(nodes.get(bannerId)?.styles.order).toBe('1');
    expect(nodes.get(firstId)?.styles.order).toBe('2');
    expect(nodes.get(middleId)?.styles.order).toBe('3');
    expect(nodes.get(thirdId)?.styles.order).toBe('4');
    expect(nodes.get(middleId)?.children[0]).toBe(badgeId);
  });

  it('atomically replaces an existing node in place via fragments.replace', async () => {
    files.set(
      'app/page.client.tsx',
      `'use client';
import React from 'react';
export default function Page() {
  return (
    <div data-id="root" data-name="Page" style={{ position: 'relative', display: 'flex', flexDirection: 'column', width: '100%' }}>
      <header data-id="header-1" style={{ position: 'relative', flex: '0 0 auto', order: '0' }}>
        <h1 data-id="title-1" style={{ position: 'relative' }}>Original Title</h1>
      </header>
    </div>
  );
}
`
    );

    const insertOp = defaultRegistry.get('fragments.insert')!;
    const replaceOp = defaultRegistry.get('fragments.replace')!;

    const seedRes = await insertOp.execute(snapshot, {
      parentId: 'root',
      fragment: `
        <section style={{ padding: '24px' }}><p>Hero</p></section>
        <section style={{ padding: '24px' }}><p>Old Pricing</p></section>
        <footer style={{ padding: '24px' }}><p>Footer</p></footer>
      `,
    }, context);
    applyChanges(seedRes.changes);

    const nodesBefore = parseJSXToNodes(files.get('app/page.client.tsx')!);
    const rootChildrenBefore = nodesBefore.get('root')!.children;
    expect(rootChildrenBefore).toHaveLength(4);
    const [existingHeaderId, heroId, oldPricingId, footerId] = rootChildrenBefore;

    const replaceRes = await replaceOp.execute(snapshot, {
      targetId: oldPricingId,
      fragment: `<section style={{ padding: '32px', backgroundColor: '#111827' }}><h2 style={{ color: '#ffffff' }}>New Pricing</h2></section>`,
    }, context);
    applyChanges(replaceRes.changes);

    const updatedCode = files.get('app/page.client.tsx')!;
    const nodesAfter = parseJSXToNodes(updatedCode);
    expect(nodesAfter.has(oldPricingId)).toBe(false);
    expect(replaceRes.replacedId).toBe(oldPricingId);
    expect(nodesAfter.get('root')?.children).toEqual([existingHeaderId, heroId, replaceRes.rootId, footerId]);
    expect(nodesAfter.get(existingHeaderId)?.styles.order).toBe('0');
    expect(nodesAfter.get(heroId)?.styles.order).toBe('1');
    expect(nodesAfter.get(replaceRes.rootId)?.styles.order).toBe('2');
    expect(nodesAfter.get(footerId)?.styles.order).toBe('3');
    expect(updatedCode).not.toContain('Old Pricing');
    expect(updatedCode).toContain('New Pricing');
  });

  it('auto-heals bgColor+bgImage, logical props, shorthand ordering, icon buttons, and HTML tables to 0 Oracle violations', async () => {
    const existing = files.get('app/page.client.tsx')!;
    files.set(
      'app/page.client.tsx',
      existing.replace(
        "'use client';",
        `'use client';\n/** @canvas { "viewports": [ { "id": "desktop", "label": "Desktop", "width": 1200, "height": "auto", "isPrimary": true, "order": 0 }, { "id": "tablet", "label": "Tablet", "width": 810, "height": "auto", "isPrimary": false, "order": 1 }, { "id": "mobile", "label": "Mobile", "width": 390, "height": "auto", "isPrimary": false, "order": 2 } ], "positions": { "desktop": { "x": 0, "y": 0 }, "tablet": { "x": 1360, "y": 0 }, "mobile": { "x": 2330, "y": 0 } } } */`
      )
    );

    const fragment = `
      <section style={{ backgroundColor: '#0f172a', backgroundImage: 'radial-gradient(circle, rgba(59,130,246,0.2), transparent)', paddingInline: '24px', marginBlock: '16px', paddingTop: '8px', padding: '16px' }}>
        <button style={{ color: '#ffffff', textDecoration: 'none', padding: '10px 16px', backgroundColor: '#2563eb' }}>
          <svg viewBox="0 0 16 16" style={{ width: '16px', height: '16px' }}><path d="M0 0h16v16H0z" /></svg>
          <span>Launch</span>
        </button>
        <table style={{ width: '100%' }}>
          <tbody>
            <tr>
              <td>Cell 1</td>
              <td>Cell 2</td>
            </tr>
          </tbody>
        </table>
      </section>
    `;

    const op = defaultRegistry.get('fragments.insert')!;
    const result = await op.execute(snapshot, {
      parentId: 'root',
      fragment,
    }, context);
    applyChanges(result.changes);

    const updatedCode = files.get('app/page.client.tsx')!;
    expect(updatedCode).toContain('linear-gradient(#0f172a, #0f172a)');
    expect(updatedCode).not.toContain('backgroundColor: \'#0f172a\'');
    expect(updatedCode).toContain('paddingLeft');
    expect(updatedCode).not.toContain('<table');
    expect(updatedCode).not.toContain('<tr');
    expect(updatedCode).not.toContain('<td');

    const violations = checkFile(updatedCode, { kind: 'page' });
    expect(violations).toEqual([]);
  });

  it('commits rem, em, and clamp() spacing cleanly via prepareOperation + validatePlan without rootFontSize config', async () => {
    const bareSnapshot: Snapshot = {
      ...snapshot,
      config: {},
    };
    const prep = await prepareOperation(
      bareSnapshot,
      'fragments.insert',
      {
        parentId: 'root',
        fragment:
          '<section style={{ padding: "3rem 1.5rem", borderRadius: "1rem", marginTop: "2em", gap: "clamp(12px, 2vw, 24px)" }}><p>Fluid spacing</p></section>',
      },
      context
    );
    expect(prep.ok).toBe(true);
    const prepData = prep.data as any;
    const plan = createPlan({
      scope: bareSnapshot.scope,
      baseRevision: bareSnapshot.revision,
      operationId: 'op-rem-spacing',
      changes: prepData.changes,
      normalizations: prepData.normalizations,
      issues: prepData.issues,
    });
    const validation = validatePlan(bareSnapshot, plan);
    expect(validation).toEqual({ ok: true, issues: [] });
  });

  // ── responsive={{ tablet: {…}, mobile: {…} }} per-breakpoint overrides ──────────
  const FLAT_VIEWPORTS_BLOCK = `/** @canvas { "viewports": [ { "id": "desktop", "label": "Desktop", "width": 1200, "height": "auto", "isPrimary": true, "order": 0 }, { "id": "tablet", "label": "Tablet", "width": 810, "height": "auto", "isPrimary": false, "order": 1 }, { "id": "mobile", "label": "Mobile", "width": 390, "height": "auto", "isPrimary": false, "order": 2 } ], "positions": { "desktop": { "x": 0, "y": 0 }, "tablet": { "x": 1360, "y": 0 }, "mobile": { "x": 2330, "y": 0 } } } */`;
  const DESKTOP_ONLY_BLOCK = `/** @canvas { "viewports": [ { "id": "desktop", "label": "Desktop", "width": 1200, "height": "auto", "isPrimary": true, "order": 0 } ], "positions": { "desktop": { "x": 0, "y": 0 } } } */`;
  const START_MODEL_BLOCK = `/** @canvas { "viewports": [ { "id": "desktop", "label": "Desktop", "width": 1200, "height": "auto", "isPrimary": true, "order": 0 }, { "id": "tablet", "label": "Tablet", "width": 1199, "designWidth": 810, "height": "auto", "isPrimary": false, "order": 1 }, { "id": "mobile", "label": "Mobile", "width": 809, "designWidth": 390, "height": "auto", "isPrimary": false, "order": 2 } ], "positions": { "desktop": { "x": 0, "y": 0 }, "tablet": { "x": 1360, "y": 0 }, "mobile": { "x": 2250, "y": 0 } } } */`;

  function setPageCanvas(block: string | null): void {
    const placeholder = '/* @canvas { single: true, height: \'auto\' } */';
    const code = block === null ? INITIAL_PAGE_CODE.replace(placeholder, '') : INITIAL_PAGE_CODE.replace(placeholder, block);
    files.set('app/page.client.tsx', code);
  }

  function styleBlockOf(code: string): string {
    const match = /<style\b[^>]*>\s*\{[`']([\s\S]*?)[`']\}\s*<\/style>/.exec(code);
    return match ? match[1] : '';
  }

  function viewportIdsOf(code: string): string[] {
    return (parseCanvasConfig(code)?.viewports ?? []).map((v) => v.id);
  }

  it('writes responsive overrides as @media bands for the right data-ids on a flat 1200/810/390 page', async () => {
    setPageCanvas(FLAT_VIEWPORTS_BLOCK);

    const fragment = `
      <section data-id="hero-sec" data-name="Hero" style={{ display: 'flex', flexDirection: 'row', gap: 'var(--space-gutter)', padding: 'var(--space-section-medium)' }}
        responsive={{ tablet: { padding: 'var(--space-section-medium-md)' }, mobile: { flexDirection: 'column', gap: 'var(--space-4)', padding: 'var(--space-section-medium-sm)' } }}>
        <div data-id="hero-copy" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }} responsive={{ mobile: { gap: '8px' } }}>
          <h2 data-id="hero-title">Impact Studio</h2>
        </div>
      </section>
    `;

    const op = defaultRegistry.get('fragments.insert')!;
    const result = await op.execute(snapshot, { parentId: 'root', fragment }, context);
    applyChanges(result.changes);

    const code = files.get('app/page.client.tsx')!;
    const css = styleBlockOf(code);

    expect(result.warnings).toEqual([]);
    expect(result.insertedIds).toContain('hero-sec');

    // Tablet band is keyed by the tablet viewport's width and floored just above mobile's
    expect(css).toContain('@media (max-width: 810px) and (min-width: 390.02px) {');
    expect(css).toContain('[data-id="hero-sec"] { padding: var(--space-section-medium-md) !important; }');
    expect(css).not.toContain('[data-id="hero-copy"] { gap: 8px !important; }\n    }\n    @media (max-width: 810px)');
    // Mobile is the smallest band, so it stays open
    expect(css).toContain('@media (max-width: 390px) {');
    expect(css).toContain('[data-id="hero-sec"] { gap: var(--space-4) !important; padding: var(--space-section-medium-sm) !important; flex-direction: column !important; }');
    expect(css).toContain('[data-id="hero-copy"] { gap: 8px !important; }');
    // A node without `responsive` gets no band, and the base (desktop) styles stay inline
    expect(css).not.toContain('hero-title');
    expect(css).not.toContain('var(--space-gutter)');
    expect(code).toContain("padding: 'var(--space-section-medium)'");

    // The directive never reaches the generated JSX
    expect(code).not.toMatch(/<[^>]*\bresponsive=/);
    const nodes = parseJSXToNodes(code);
    expect(nodes.get('hero-sec')?.attrs?.responsive).toBeUndefined();
    expect(nodes.get('hero-copy')?.attrs?.responsive).toBeUndefined();

    // A page that already declares the standard viewports keeps them as they were
    expect(viewportIdsOf(code)).toEqual(['desktop', 'tablet', 'mobile']);

    const violations = checkFile(code, { kind: 'page' });
    expect(violations.filter((v) => v.tier === 3)).toHaveLength(0);
    expect(violations.map((v) => v.code)).not.toContain('CANVAS_VIEWPORT_BREAKPOINT_MISMATCH');
  });

  it('resolves the md/sm aliases and pixel keys to the same bands as tablet/mobile', async () => {
    setPageCanvas(FLAT_VIEWPORTS_BLOCK);
    const op = defaultRegistry.get('fragments.insert')!;

    const body = (tabletKey: string, mobileKey: string) => `
      <section data-id="alias-sec" style={{ padding: '40px' }}
        responsive={{ ${tabletKey}: { padding: '24px' }, ${mobileKey}: { padding: '16px' } }}>
        <p>Aliased</p>
      </section>
    `;
    const canonical = await op.execute(snapshot, { parentId: 'root', fragment: body('tablet', 'mobile') }, context);
    const expectedCss = styleBlockOf(canonical.changes[0].content!);
    expect(expectedCss).toContain('@media (max-width: 810px)');
    expect(expectedCss).toContain('@media (max-width: 390px)');
    expect(canonical.warnings).toEqual([]);

    for (const [tabletKey, mobileKey] of [
      ['md', 'sm'],
      ["'810'", '390'],
      ['"810"', '"390"'],
      ['810', '390'],
      ['Tablet', 'MOBILE'],
    ] as Array<[string, string]>) {
      const result = await op.execute(snapshot, { parentId: 'root', fragment: body(tabletKey, mobileKey) }, context);
      expect(result.warnings).toEqual([]);
      expect(styleBlockOf(result.changes[0].content!)).toBe(expectedCss);
    }
  });

  it('normalizes responsive overrides: logical props expand, numbers become px, transparent becomes rgba', async () => {
    setPageCanvas(FLAT_VIEWPORTS_BLOCK);
    const fragment = `
      <section data-id="norm-sec" style={{ padding: '40px' }}
        responsive={{ tablet: { paddingInline: 24, backgroundColor: 'transparent', top: 8 }, mobile: { gap: 12, opacity: 0.5, lineHeight: 1.2 } }}>
        <p>Normalized</p>
      </section>
    `;

    const op = defaultRegistry.get('fragments.insert')!;
    const result = await op.execute(snapshot, { parentId: 'root', fragment }, context);
    applyChanges(result.changes);
    const css = styleBlockOf(files.get('app/page.client.tsx')!);

    expect(result.warnings).toEqual([]);
    expect(css).toContain('[data-id="norm-sec"] { padding-left: 24px !important; padding-right: 24px !important; background-color: rgba(0, 0, 0, 0) !important; top: 8px !important; }');
    expect(css).toContain('[data-id="norm-sec"] { gap: 12px !important; opacity: 0.5 !important; line-height: 1.2 !important; }');
    expect(css).not.toContain('paddingInline');
    expect(css).not.toContain('transparent');
    expect(css).not.toMatch(/gap: 12 !important/);
  });

  it('declares desktop, tablet and mobile on a desktop-only page when the fragment carries responsive overrides', async () => {
    setPageCanvas(DESKTOP_ONLY_BLOCK);

    const fragment = `
      <section data-id="ladder-sec" style={{ padding: '40px' }} responsive={{ tablet: { padding: '24px' }, mobile: { padding: '16px' } }}>
        <p>Ladder</p>
      </section>
    `;

    const op = defaultRegistry.get('fragments.insert')!;
    const result = await op.execute(snapshot, { parentId: 'root', fragment }, context);
    applyChanges(result.changes);
    const code = files.get('app/page.client.tsx')!;
    const config = parseCanvasConfig(code)!;

    expect(result.warnings).toEqual([]);
    expect(config.viewports.map((v) => v.id)).toEqual(['desktop', 'tablet', 'mobile']);
    expect(config.viewports.find((v) => v.id === 'desktop')).toMatchObject({ width: 1200, isPrimary: true, height: 'auto' });
    expect(config.viewports.find((v) => v.id === 'tablet')).toMatchObject({ width: 1199, designWidth: 810, isPrimary: false });
    expect(config.viewports.find((v) => v.id === 'mobile')).toMatchObject({ width: 809, designWidth: 390, isPrimary: false });
    for (const v of config.viewports) {
      expect(config.positions[v.id]).toBeDefined();
    }
    // Start-model bands cover tablets (809.02–1199px) and all phones (<= 809px) while keeping 810/390 canvas tiles
    const css = styleBlockOf(code);
    expect(css).toContain('@media (max-width: 1199px) and (min-width: 809.02px) {');
    expect(css).toContain('@media (max-width: 809px) {');

    expect(checkFile(code, { kind: 'page' }).map((v) => v.code)).not.toContain('CANVAS_VIEWPORT_BREAKPOINT_MISMATCH');
  });

  it('adds a @canvas block with desktop, tablet and mobile to a page that has none when the fragment carries responsive overrides', async () => {
    // The fixture's `/* @canvas { single: true } */` is not a @canvas block: the page declares no viewports.
    setPageCanvas(null);
    expect(parseCanvasConfig(files.get('app/page.client.tsx')!)).toBeNull();

    const fragment = `
      <section data-id="noblock-sec" style={{ padding: '40px' }} responsive={{ md: { padding: '24px' }, sm: { padding: '16px' } }}>
        <p>No block</p>
      </section>
    `;

    const op = defaultRegistry.get('fragments.insert')!;
    const result = await op.execute(snapshot, { parentId: 'root', fragment }, context);
    applyChanges(result.changes);
    const code = files.get('app/page.client.tsx')!;
    const config = parseCanvasConfig(code);

    expect(result.warnings).toEqual([]);
    expect(config).not.toBeNull();
    expect(config!.viewports.map((v) => v.id)).toEqual(['desktop', 'tablet', 'mobile']);
    expect(config!.viewports.filter((v) => v.isPrimary)).toHaveLength(1);
    // Inserted after 'use client', ahead of the imports
    expect(code.indexOf('/** @canvas')).toBeGreaterThan(code.indexOf("'use client'"));
    expect(code.indexOf('/** @canvas')).toBeLessThan(code.indexOf("import React"));
    const css = styleBlockOf(code);
    expect(css).toContain('@media (max-width: 1199px) and (min-width: 809.02px) {');
    expect(css).toContain('@media (max-width: 809px) {');
  });

  it('leaves the viewports of a page that declares none alone when the fragment has no responsive overrides', async () => {
    // Existing behaviour: a page WITHOUT a @canvas block (or with an empty viewport list)
    // is never given one; a page that already declares viewports is always completed.
    setPageCanvas(null);

    const op = defaultRegistry.get('fragments.insert')!;
    const result = await op.execute(snapshot, { parentId: 'root', fragment: '<section><p>Plain</p></section>' }, context);
    applyChanges(result.changes);
    const code = files.get('app/page.client.tsx')!;

    expect(result.warnings).toEqual([]);
    expect(parseCanvasConfig(code)).toBeNull();
    expect(styleBlockOf(code)).toBe('');
  });

  it('completes a desktop-only page to desktop, tablet and mobile (existing always-ensure behaviour)', async () => {
    setPageCanvas(DESKTOP_ONLY_BLOCK);

    const op = defaultRegistry.get('fragments.insert')!;
    const result = await op.execute(snapshot, { parentId: 'root', fragment: '<section><p>Plain</p></section>' }, context);
    applyChanges(result.changes);

    expect(viewportIdsOf(files.get('app/page.client.tsx')!)).toEqual(['desktop', 'tablet', 'mobile']);
  });

  it('keys the bands by the stored range widths on a start-model page without adding duplicate viewports', async () => {
    setPageCanvas(START_MODEL_BLOCK);

    const fragment = `
      <section data-id="start-sec" style={{ padding: '40px' }} responsive={{ tablet: { padding: '24px' }, mobile: { padding: '16px' } }}>
        <p>Start model</p>
      </section>
    `;

    const op = defaultRegistry.get('fragments.insert')!;
    const result = await op.execute(snapshot, { parentId: 'root', fragment }, context);
    applyChanges(result.changes);
    const code = files.get('app/page.client.tsx')!;
    const css = styleBlockOf(code);

    expect(result.warnings).toEqual([]);
    // tablet = width 1199 (drawn at 810), mobile = width 809 (drawn at 390)
    expect(css).toContain('@media (max-width: 1199px) and (min-width: 809.02px) {');
    expect(css).toContain('@media (max-width: 809px) {');
    expect(css).not.toContain('max-width: 810px');
    expect(css).not.toContain('max-width: 390px');
    expect(viewportIdsOf(code)).toEqual(['desktop', 'tablet', 'mobile']);
    expect(parseCanvasConfig(code)?.viewports.find((v) => v.id === 'tablet')?.designWidth).toBe(810);
  });

  it('lets the three-level --space-* tokens pass through untouched', async () => {
    setPageCanvas(FLAT_VIEWPORTS_BLOCK);

    const fragment = `
      <section data-id="tokens-sec" style={{ padding: 'var(--space-section-medium)', gap: 'var(--space-gutter)' }}
        responsive={{ tablet: { padding: 'var(--space-section-medium-md)' }, mobile: { padding: 'var(--space-section-medium-sm)', gap: 'var(--space-4)' } }}>
        <p>Tokens</p>
      </section>
    `;

    const op = defaultRegistry.get('fragments.insert')!;
    const result = await op.execute(snapshot, { parentId: 'root', fragment }, context);
    applyChanges(result.changes);
    const code = files.get('app/page.client.tsx')!;
    const section = parseJSXToNodes(code).get('tokens-sec');

    expect(section?.styles.padding).toBe('var(--space-section-medium)');
    expect(section?.styles.gap).toBe('var(--space-gutter)');
    expect(styleBlockOf(code)).toContain('padding: var(--space-section-medium-md) !important;');
    expect(styleBlockOf(code)).toContain('padding: var(--space-section-medium-sm) !important; gap: var(--space-4) !important;');
  });

  it('applies responsive overrides through fragments.replace and removes the old node', async () => {
    setPageCanvas(FLAT_VIEWPORTS_BLOCK);
    const insertOp = defaultRegistry.get('fragments.insert')!;
    const replaceOp = defaultRegistry.get('fragments.replace')!;

    const seedRes = await insertOp.execute(
      snapshot,
      { parentId: 'root', fragment: '<section data-id="old-pricing" style={{ padding: \'24px\' }}><p>Old Pricing</p></section>' },
      context
    );
    applyChanges(seedRes.changes);

    const replaceRes = await replaceOp.execute(
      snapshot,
      {
        targetId: 'old-pricing',
        fragment: `<section data-id="new-pricing" style={{ padding: '32px' }} responsive={{ md: { padding: '24px' }, sm: { padding: '16px' } }}><h2>New Pricing</h2></section>`,
      },
      context
    );
    applyChanges(replaceRes.changes);

    const code = files.get('app/page.client.tsx')!;
    const nodes = parseJSXToNodes(code);
    expect(replaceRes.warnings).toEqual([]);
    expect(replaceRes.replacedId).toBe('old-pricing');
    expect(nodes.has('old-pricing')).toBe(false);
    expect(nodes.get('root')?.children).toContain('new-pricing');
    expect(code).not.toContain('Old Pricing');
    expect(code).toContain('New Pricing');
    expect(styleBlockOf(code)).toContain('@media (max-width: 810px) and (min-width: 390.02px) {');
    expect(styleBlockOf(code)).toContain('@media (max-width: 390px) {\n      [data-id="new-pricing"] { padding: 16px !important; }');
    expect(styleBlockOf(code)).not.toContain('old-pricing');
    expect(code).not.toMatch(/<[^>]*\bresponsive=/);
  });

  it('reports and skips a breakpoint key that matches no viewport, without failing the insert', async () => {
    setPageCanvas(FLAT_VIEWPORTS_BLOCK);

    const fragment = `
      <section data-id="holo-sec" style={{ padding: '40px' }} responsive={{ hologram: { padding: '99px' }, mobile: { padding: '16px' } }}>
        <p>Hologram</p>
      </section>
    `;

    const op = defaultRegistry.get('fragments.insert')!;
    const input = { parentId: 'root', fragment };
    const result = await op.execute(snapshot, input, context);
    applyChanges(result.changes);
    const code = files.get('app/page.client.tsx')!;

    expect(result.insertedIds).toContain('holo-sec');
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0].code).toBe('UNRESOLVED_RESPONSIVE_BREAKPOINT');
    expect(result.warnings[0].path).toEqual(['holo-sec', 'hologram']);
    expect(result.warnings[0].message).toContain('hologram');

    const css = styleBlockOf(code);
    expect(css).not.toContain('99px');
    expect(css).not.toContain('hologram');
    expect(css).toContain('@media (max-width: 390px) {');
    expect(css).toContain('[data-id="holo-sec"] { padding: 16px !important; }');

    // The skip is a warning, not a plan issue: through prepareOperation the
    // change still validates clean and the warning stays out of the plan's issues
    const prep = await prepareOperation(snapshot, 'fragments.insert', input, context);
    expect(prep.ok).toBe(true);
    const prepData = prep.data as { changes: FileChange[]; warnings: Issue[]; issues?: Issue[] };
    expect(prepData.warnings.map((w) => w.code)).toEqual(['UNRESOLVED_RESPONSIVE_BREAKPOINT']);
    expect(prepData.issues ?? []).toEqual([]);
    const validation = validatePlan(snapshot, createPlan({
      scope: snapshot.scope,
      baseRevision: snapshot.revision,
      operationId: 'op-unresolved-breakpoint',
      changes: prepData.changes,
    }));
    expect(validation).toEqual({ ok: true, issues: [] });
  });

  it('does not cascade inline color onto className-styled controls and preserves explicit fontSize against preset responsive rules', async () => {
    setPageCanvas(FLAT_VIEWPORTS_BLOCK);
    files.set(
      'app/globals.css',
      `:root {
  --typo-display-font: "Cormorant Garamond", serif;
  --typo-display-size: 64px;
  --typo-display-size-md: 48px;
  --typo-display-size-sm: 36px;
}
`
    );

    const fragment = `
      <div style={{ color: 'var(--color-text, #232824)' }}>
        <span data-id="brand-wordmark" style={{ fontFamily: 'var(--typo-display-font)', fontSize: '21px' }}>Studio</span>
        <a data-id="cta-pill" href="#contact" className="sv-btn-primary">Book now</a>
      </div>
    `;

    const op = defaultRegistry.get('fragments.insert')!;
    const result = await op.execute(snapshot, { parentId: 'root', fragment }, context);
    applyChanges(result.changes);

    const code = files.get('app/page.client.tsx')!;
    const nodes = parseJSXToNodes(code);
    expect(nodes.get('cta-pill')?.styles.color).toBeUndefined();
    expect(code).not.toContain('[data-id="brand-wordmark"] { font-size: var(--typo-display-size-md)');
    expect(code).not.toContain('[data-id="brand-wordmark"] { font-size: var(--typo-display-size-sm)');
  });
});
