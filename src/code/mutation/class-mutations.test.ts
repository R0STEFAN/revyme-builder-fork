import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createStore, getDefaultStore } from 'jotai';

const refreshCanvasClassesMock = vi.fn();
const refreshCanvasTokensMock = vi.fn();

vi.mock('@/canvas/node-ops', async (orig) => {
  const actual = await orig<typeof import('@/canvas/node-ops')>();
  return {
    ...actual,
    refreshCanvasTokens: (...args: any[]) => refreshCanvasTokensMock(...args),
    refreshCanvasClasses: (...args: any[]) => refreshCanvasClassesMock(...args),
  };
});

import { resetProjectFS, projectFS } from '@/code/project/project-fs';
import { initMutationQueue, queueMutation, flushNow, coalesceClassRules, switchQueueFile } from './mutation-queue';
import { parseCssClassRules } from '@/code/parsing/css-rules-parser';
import { stableCodeAtom } from '@/code/stores/store';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import { cssRulesIndexAtom, projectClassNamesAtom, findMatchedClassRule } from '@/code/stores/css-rules-store';
import { styleTargetAtom, styleStatePreviewAtom, type StyleTarget } from '@/code/stores/style-target-store';

describe('class mutations in mutation-queue', () => {
  const initialPage = `'use client';\nexport default function Page() { return <div data-id="root" style={{ width: '100%' }}><div data-id="card-1" style={{ padding: '16px' }} /></div>; }`;
  const initialGlobals = `:root { --color-bg: #faf7f2; }\n`;

  beforeEach(() => {
    refreshCanvasClassesMock.mockReset();
    refreshCanvasTokensMock.mockReset();
    resetProjectFS(new Map([
      ['app/page.client.tsx', initialPage],
      ['app/globals.css', initialGlobals],
    ]));
    const store = getDefaultStore();
    store.set(activeFilePathAtom, 'app/page.client.tsx');
    store.set(stableCodeAtom, initialPage);
    initMutationQueue(initialPage, (nextCode) => {
      projectFS.writeFile('app/page.client.tsx', nextCode);
      store.set(stableCodeAtom, nextCode);
    });
    switchQueueFile('app/page.client.tsx');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('commits setNodeClasses to page file and updateClassRule to app/globals.css', () => {
    queueMutation({ type: 'setNodeClasses', nodeId: 'card-1', className: 'hero-card glass' });
    queueMutation({
      type: 'updateClassRule',
      filePath: 'app/globals.css',
      selector: '.hero-card:hover',
      styles: { transform: 'translateY(-4px)', transition: 'transform 250ms ease' },
    });
    flushNow();

    expect(projectFS.readFile('app/page.client.tsx')).toContain('className="hero-card glass"');
    const rules = parseCssClassRules(projectFS.readFile('app/globals.css') || '', 'app/globals.css', 'globals');
    expect(rules.find((r) => r.selector === '.hero-card:hover')?.styles).toEqual({
      transform: 'translateY(-4px)',
      transition: 'transform 250ms ease',
    });
    expect(refreshCanvasClassesMock).toHaveBeenCalled();

    // Stores reflect updated rules immediately
    const store = getDefaultStore();
    const indexed = store.get(cssRulesIndexAtom);
    expect(indexed.find((r) => r.selector === '.hero-card:hover')?.styles.transform).toBe('translateY(-4px)');
    expect(store.get(projectClassNamesAtom)).toContain('hero-card');
  });

  it('supports responsive vpWidth and removeClassRule on app/globals.css', () => {
    queueMutation({
      type: 'updateClassRule',
      filePath: 'app/globals.css',
      selector: '.hero-card',
      styles: { padding: '32px' },
    });
    queueMutation({
      type: 'updateClassRule',
      filePath: 'app/globals.css',
      selector: '.hero-card',
      vpWidth: 810,
      styles: { padding: '20px' },
    });
    flushNow();

    let rules = parseCssClassRules(projectFS.readFile('app/globals.css') || '', 'app/globals.css', 'globals');
    expect(findMatchedClassRule(rules, '.hero-card')?.styles).toEqual({ padding: '32px' });
    expect(findMatchedClassRule(rules, '.hero-card', 810)?.styles).toEqual({ padding: '20px' });

    queueMutation({
      type: 'removeClassRule',
      filePath: 'app/globals.css',
      selector: '.hero-card',
      vpWidth: 810,
    });
    flushNow();

    rules = parseCssClassRules(projectFS.readFile('app/globals.css') || '', 'app/globals.css', 'globals');
    expect(rules.find((r) => r.selector === '.hero-card' && r.mediaMaxWidth === 810)).toBeUndefined();
    expect(projectFS.readFile('app/globals.css')).not.toContain('@media');
  });

  it('commits updateClassRule and removeClassRule to page <style> block when filePath is the page file', () => {
    queueMutation({
      type: 'updateClassRule',
      filePath: 'app/page.client.tsx',
      selector: '.page-badge',
      styles: { color: '#111111', letterSpacing: '0.08em' },
    });
    flushNow();

    const pageAfterAdd = projectFS.readFile('app/page.client.tsx') || '';
    expect(pageAfterAdd).toContain('<style>');
    expect(pageAfterAdd).toContain('.page-badge');

    const indexed = getDefaultStore().get(cssRulesIndexAtom);
    expect(indexed.find((r) => r.source === 'page-style' && r.selector === '.page-badge')?.styles).toEqual({
      color: '#111111',
      letterSpacing: '0.08em',
    });

    queueMutation({
      type: 'removeClassRule',
      filePath: 'app/page.client.tsx',
      selector: '.page-badge',
    });
    flushNow();

    const pageAfterRemove = projectFS.readFile('app/page.client.tsx') || '';
    expect(pageAfterRemove).not.toContain('.page-badge');
  });

  it('coalesces consecutive updateClassRule mutations sharing (filePath, selector, vpWidth)', () => {
    const out = coalesceClassRules([
      {
        type: 'updateClassRule',
        filePath: 'app/globals.css',
        selector: '.hero-card',
        vpWidth: 810,
        styles: { padding: '16px', color: '#111' },
      },
      {
        type: 'updateClassRule',
        filePath: 'app/globals.css',
        selector: '.hero-card',
        vpWidth: 810,
        styles: { padding: '24px', borderRadius: '12px' },
      },
      {
        type: 'updateClassRule',
        filePath: 'app/globals.css',
        selector: '.hero-card',
        styles: { padding: '32px' },
      },
    ]);

    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      type: 'updateClassRule',
      filePath: 'app/globals.css',
      selector: '.hero-card',
      vpWidth: 810,
      styles: { padding: '24px', color: '#111', borderRadius: '12px' },
    });
    expect(out[1]).toMatchObject({
      type: 'updateClassRule',
      filePath: 'app/globals.css',
      selector: '.hero-card',
      styles: { padding: '32px' },
    });
  });

  it('does not coalesce updateClassRule across removeClassRule barrier', () => {
    const out = coalesceClassRules([
      { type: 'updateClassRule', filePath: 'app/globals.css', selector: '.hero-card', styles: { padding: '10px' } },
      { type: 'removeClassRule', filePath: 'app/globals.css', selector: '.hero-card' },
      { type: 'updateClassRule', filePath: 'app/globals.css', selector: '.hero-card', styles: { margin: '8px' } },
    ]);
    expect(out).toHaveLength(3);
  });
});

describe('css-rules-store and style-target-store helpers', () => {
  it('findMatchedClassRule resolves exact viewport, narrowest matching @media, and base fallback', () => {
    const rules = parseCssClassRules(
      `
        .card { padding: 32px; background: white; }
        @media (max-width: 1024px) {
          .card { padding: 24px; }
        }
        @media (max-width: 810px) {
          .card { padding: 16px; }
        }
        @media (max-width: 390px) {
          .mobile-only { display: block; }
        }
      `,
      'app/globals.css',
      'globals',
    );

    expect(findMatchedClassRule(rules, '.card')?.mediaMaxWidth).toBeUndefined();
    expect(findMatchedClassRule(rules, '.card', 1440)?.mediaMaxWidth).toBeUndefined();
    expect(findMatchedClassRule(rules, '.card', 810)?.mediaMaxWidth).toBe(810);
    expect(findMatchedClassRule(rules, '.card', 390)?.mediaMaxWidth).toBe(810);
    expect(findMatchedClassRule(rules, '.mobile-only', 810)).toBeUndefined();
    expect(findMatchedClassRule(rules, '.mobile-only', 390)?.styles).toEqual({ display: 'block' });
  });

  it('styleTargetAtom defaults to inline and styleStatePreviewAtom defaults to true', () => {
    const store = createStore();
    const target: StyleTarget = store.get(styleTargetAtom);
    expect(target).toEqual({ kind: 'inline' });
    expect(store.get(styleStatePreviewAtom)).toBe(true);
  });
});
