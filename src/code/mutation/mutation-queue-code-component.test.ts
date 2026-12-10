/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { getDefaultStore } from 'jotai';
import { projectFS } from '@/code/project/project-fs';
import { switchActiveFile } from '@/code/project/active-file-store';
import { selectedIdsAtom } from '@/code/stores/store';
import {
  codeComponentInspectContextAtom,
  codeComponentInteractionModeAtom,
} from '@/code/stores/code-component-inspect-store';
import { initMutationQueue, queueMutation, flushNow, getCurrentCode } from './mutation-queue';

const SAMPLE_CODE_COMPONENT = `/** @controls { "title": { "type": "text", "default": "Works" } } */
import React, { useState } from 'react';
import works from '@/cms/works.json';

export default function Gallery({ title = 'Works' }) {
  const [active, setActive] = useState(0);
  const filtered = works.filter((w) => w.featured);
  return (
    <section style={{ padding: '24px', opacity: active === 0 ? 1 : 0.8 }}>
      <header><h2>{title}</h2></header>
      <div className="cards">
        {filtered.map((item) => (
          <article key={item.id}>
            <h3>{item.title}</h3>
          </article>
        ))}
      </div>
    </section>
  );
}
`;

describe('mutation-queue Code Component surgical routing & guards', () => {
  let lastFlushedCode = '';

  beforeEach(() => {
    for (const f of projectFS.listFiles()) projectFS.deleteFile(f);
    lastFlushedCode = '';
    getDefaultStore().set(selectedIdsAtom, []);
    initMutationQueue(
      SAMPLE_CODE_COMPONENT,
      (code) => { lastFlushedCode = code; },
      () => {},
      () => {},
    );
  });

  it('routes updateStyles to updateCodeComponentStyleSurgical, skips dynamic keys, preserves JS logic, and promotes selectedIdsAtom on lazy data-id mint', () => {
    getDefaultStore().set(selectedIdsAtom, ['__cc_0']);

    queueMutation({
      type: 'updateStyles',
      nodeId: '__cc_0',
      styles: { padding: '40px', opacity: '0.2' },
    });
    flushNow();

    expect(lastFlushedCode).toContain("padding: '40px'");
    // Dynamic opacity expression preserved!
    expect(lastFlushedCode).toContain('opacity: active === 0 ? 1 : 0.8');
    // JS logic untouched
    expect(lastFlushedCode).toContain('const [active, setActive] = useState(0);');
    expect(lastFlushedCode).toContain('const filtered = works.filter((w) => w.featured);');
    // Lazy data-id minted and selectedIdsAtom updated
    const mintedMatch = lastFlushedCode.match(/<section\s+data-id="(cc-[^"]+)"/);
    expect(mintedMatch).not.toBeNull();
    expect(getDefaultStore().get(selectedIdsAtom)).toEqual([mintedMatch![1]]);
  });

  it('routes setNodeClasses through lazy data-id injection and updates selectedIdsAtom', () => {
    getDefaultStore().set(selectedIdsAtom, ['__cc_1']);

    queueMutation({
      type: 'setNodeClasses',
      nodeId: '__cc_1',
      className: 'hero-header',
    });
    flushNow();

    expect(lastFlushedCode).toContain('className="hero-header"');
    const mintedMatch = lastFlushedCode.match(/<header\s+data-id="(cc-[^"]+)"/);
    expect(mintedMatch).not.toBeNull();
    expect(getDefaultStore().get(selectedIdsAtom)).toEqual([mintedMatch![1]]);
  });

  it('routes reorder and move (with non-null newParentId) to reorderCodeComponentNodeSurgical', () => {
    // Move <div className="cards"> (__cc_3) before <header> (__cc_1) inside <section> (__cc_0)
    queueMutation({
      type: 'reorder',
      nodeId: '__cc_3',
      parentId: '__cc_0',
      index: 0,
    });
    flushNow();

    expect(lastFlushedCode.indexOf('<div className="cards">')).toBeLessThan(
      lastFlushedCode.indexOf('<header>'),
    );

    // After reorder, <div className="cards"> (__cc_1), <article> (__cc_2), <h3> (__cc_3), <header> (__cc_4).
    // Move <header> (__cc_4) back before <div className="cards"> via 'move' with non-null newParentId
    queueMutation({
      type: 'move',
      nodeId: '__cc_4',
      newParentId: '__cc_0',
      index: 0,
    });
    flushNow();

    expect(lastFlushedCode.indexOf('<header>')).toBeLessThan(
      lastFlushedCode.indexOf('<div className="cards">'),
    );

    // Move with newParentId: null is a no-op (never hoists to canvasNodes)
    const beforeNullMove = getCurrentCode();
    queueMutation({
      type: 'move',
      nodeId: '__cc_1',
      newParentId: null,
    });
    flushNow();
    expect(getCurrentCode()).toBe(beforeNullMove);
    expect(getCurrentCode()).not.toContain('canvasNodes');
  });

  it('routes rebindCodeComponentCmsField to rebindCodeComponentCmsFieldSurgical', () => {
    queueMutation({
      type: 'rebindCodeComponentCmsField',
      nodeId: '__cc_5', // <h3>{item.title}</h3>
      itemVar: 'item',
      target: { kind: 'text' },
      newFieldId: 'subtitle',
    });
    flushNow();

    expect(lastFlushedCode).toContain('<h3>{item.subtitle}</h3>');
    expect(lastFlushedCode).not.toContain('<h3>{item.title}</h3>');
  });

  it('safely no-ops unsupported destructive mutations on Code Components', () => {
    const baseline = getCurrentCode();

    queueMutation({
      type: 'addNode',
      parentId: '__cc_0',
      node: { id: 'new-box', type: 'div', styles: { width: '100px' } },
    });
    queueMutation({
      type: 'addCanvasNode',
      node: { id: 'floating-box', type: 'div', styles: { width: '100px' } },
    });
    queueMutation({
      type: 'removeNode',
      nodeId: '__cc_1',
    });
    queueMutation({
      type: 'updateChildrenHTML',
      nodeId: '__cc_2',
      html: '<span>Replaced</span>',
    });
    flushNow();

    expect(getCurrentCode()).toBe(baseline);
    expect(lastFlushedCode).toBe(baseline);
  });

  it('routes updateContainerStyle to updateCodeComponentBreakpointStyleSurgical with lazy data-id', () => {
    queueMutation({
      type: 'updateContainerStyle',
      nodeId: '__cc_0',
      maxWidth: 680,
      styles: { padding: '12px' },
    });
    flushNow();

    expect(lastFlushedCode).toContain('data-id="');
    expect(lastFlushedCode).toContain('@media (max-width: 680px)');
    expect(lastFlushedCode).toContain('padding: 12px !important;');
  });

  it('switchActiveFile skips healMissingInstanceDataIds on Code Components', () => {
    const codeCompWithIcon = `/** @controls { "title": { "type": "text", "default": "Hi" } } */
import { ArrowRight } from 'lucide-react';
export default function Hero({ title = 'Hi' }) {
  return <section><div>{title}</div><ArrowRight /></section>;
}
`;
    projectFS.writeFile('app/page.client.tsx', 'export default function Page() { return <div data-id="root" />; }');
    projectFS.writeFile('components/Hero.tsx', codeCompWithIcon);

    switchActiveFile(
      'app/page.client.tsx',
      'components/Hero.tsx',
      {
        setActiveFile: () => {},
        setSelectedIds: () => {},
        setUpdatingFromCanvas: () => {},
      },
      {
        syncQueueCode: () => {},
        flushNow: () => {},
      },
    );

    expect(projectFS.readFile('components/Hero.tsx')).toBe(codeCompWithIcon);
  });

  it('defers selectedIdsAtom promotion until AFTER onFlush so history captures pre-mint __cc_N id', () => {
    let selectionDuringFlush: string[] = [];
    initMutationQueue(
      SAMPLE_CODE_COMPONENT,
      (code) => {
        lastFlushedCode = code;
        selectionDuringFlush = getDefaultStore().get(selectedIdsAtom);
      },
      () => {},
      () => {},
    );
    getDefaultStore().set(selectedIdsAtom, ['__cc_0']);
    queueMutation({ type: 'updateStyles', nodeId: '__cc_0', styles: { padding: '48px' } });
    flushNow();

    expect(selectionDuringFlush).toEqual(['__cc_0']);
    expect(getDefaultStore().get(selectedIdsAtom)[0]).toMatch(/^cc-/);
  });

  it('guards setNodeClasses from overwriting dynamic className={clsx(...)} expressions', () => {
    const dynComp = `/** @controls { "active": { "type": "toggle", "default": true } } */
export default function Btn({ active = true }) {
  return <button className={active ? 'btn is-active' : 'btn'}>Go</button>;
}
`;
    initMutationQueue(dynComp, (code) => { lastFlushedCode = code; }, () => {}, () => {});
    queueMutation({ type: 'setNodeClasses', nodeId: '__cc_0', className: 'overwritten' });
    flushNow();
    expect(getCurrentCode()).toBe(dynComp);
  });

  it('clears codeComponentInspectContextAtom when switchActiveFile navigates to a different file', () => {
    const store = getDefaultStore();
    store.set(codeComponentInspectContextAtom, {
      filePath: 'components/Hero.tsx',
      editability: { level: 2, reason: 'ok', editableElementCount: 3, hasCssClasses: false, hasCmsBindings: false, supportsStructuralReorder: true },
      previewProps: {},
      artboardWidth: 1200,
      artboardHeight: 'auto',
      interactionMode: 'interact',
      activeCloneIndex: 0,
      remountNonce: 0,
    });
    expect(store.get(codeComponentInteractionModeAtom)).toBe('select'); // gated on activeFile matching

    projectFS.writeFile('components/Hero.tsx', 'export default function Hero() { return <div />; }');
    projectFS.writeFile('app/page.client.tsx', 'export default function Page() { return <div data-id="root" />; }');
    switchActiveFile(
      'components/Hero.tsx',
      'app/page.client.tsx',
      { setActiveFile: () => {}, setSelectedIds: () => {}, setUpdatingFromCanvas: () => {} },
      { syncQueueCode: () => {}, flushNow: () => {} },
    );
    expect(store.get(codeComponentInspectContextAtom)).toBeNull();
  });
});
