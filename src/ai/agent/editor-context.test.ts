import { describe, it, expect, beforeEach } from 'vitest';
import { getDefaultStore } from 'jotai';
import { buildAgentContextBlock, TOKENS_CAP } from './editor-context';
import { resetProjectFS, createEmptyProject } from '@/code/project/project-fs';
import { activeFilePathAtom } from '@/code/project/active-file-store';

const PAGE = `'use client';
import React from 'react';
export default function Page() {
  return (<div data-id="root" data-name="Page" style={{ position: 'relative' }}>
    <div data-id="hero" data-name="Hero" style={{ position: 'relative' }}></div>
  </div>);
}`;

describe('agent editor context', () => {
  beforeEach(() => {
    resetProjectFS(new Map([['app/page.client.tsx', PAGE]]));
    getDefaultStore().set(activeFilePathAtom, 'app/page.client.tsx');
  });

  it('names the file being edited and the active breakpoint', () => {
    const block = buildAgentContextBlock();
    expect(block).toContain('## Current editor context');
    expect(block).toContain('app/page.client.tsx');
    expect(block).toMatch(/Active viewport width: \d+px/);
  });

  it('always carries the dialect card — the rules a written file must pass', () => {
    const block = buildAgentContextBlock();
    expect(block).toContain('Revyme dialect');
    expect(block).toContain('NODE_MISSING_POSITION');
    expect(block).toContain('FLEX_CHILD_MISSING_ORDER');
  });

  it('reports the selection state explicitly rather than omitting it', () => {
    expect(buildAgentContextBlock()).toContain('No element selected.');
  });

  it('never throws, even with an empty project', () => {
    resetProjectFS(new Map());
    expect(() => buildAgentContextBlock()).not.toThrow();
    expect(buildAgentContextBlock()).toContain('Revyme dialect');
  });

  it('is a plain string safe to send as a message', () => {
    const block = buildAgentContextBlock();
    expect(typeof block).toBe('string');
    expect(JSON.parse(JSON.stringify({ block })).block).toBe(block);
  });

  describe('the design-token summary', () => {
    const STARTER_CSS = createEmptyProject().get('app/globals.css')!;

    beforeEach(() => {
      resetProjectFS(new Map([['app/page.client.tsx', PAGE], ['app/globals.css', STARTER_CSS]]));
      getDefaultStore().set(activeFilePathAtom, 'app/page.client.tsx');
    });

    /** The tokens section of the context block: from its header to the next section. */
    const tokensSection = (block: string) => {
      const start = block.indexOf('## Design tokens');
      expect(start).toBeGreaterThanOrEqual(0);
      const rest = block.slice(start + 1);
      const next = rest.indexOf('\n## ');
      return next === -1 ? block.slice(start) : block.slice(start, start + 1 + next);
    };

    it('carries the whole starter system — every preset, every level, the dark palette — inside the cap', () => {
      const section = tokensSection(buildAgentContextBlock());

      // The starter is ~260 tokens; the summary folds them into one line per kind.
      expect(section.length).toBeLessThanOrEqual(TOKENS_CAP);
      expect(section).not.toContain('not shown');
      expect(section).toContain('Colors: color-surface #ffffff (dark #111114)');
      expect(section).toContain('color-brand #4f46e5 (dark #818cf8)');
      expect(section).toContain('color-text #18181b (dark #fafafa)');
      expect(section).toContain('h1 (76px / md 60px / sm 44px, Inter 600, lh 1.05)');
      expect(section).toContain('body (17px / md 16px / sm 16px, Inter 400, lh 1.55)');
      expect(section).toContain('space-section-medium (112px / md 88px / sm 64px)');
      expect(section).toContain('radius-main 16px');
      expect(section).toContain('container-max-main 1360px');
    });

    it('shrinks a larger token set by dropping the least design-critical groups first', () => {
      const extra = Array.from({ length: 60 }, (_, i) => `--misc-x${i}: value${i};`).join('\n');
      resetProjectFS(new Map([['app/page.client.tsx', PAGE], ['app/globals.css', STARTER_CSS.replace('/* Other */', `/* Other */\n  ${extra}`)]]));

      const section = tokensSection(buildAgentContextBlock());

      expect(section.length).toBeLessThanOrEqual(TOKENS_CAP);
      expect(section).toContain('not shown');
      // The "other" group gives up its tail; the design-critical groups are intact.
      expect(section).toContain('Other: misc-x0 value0');
      expect(section).not.toContain('misc-x59');
      expect(section).toContain('Colors: color-surface #ffffff (dark #111114)');
      expect(section).toContain('h1 (76px / md 60px / sm 44px');
      expect(section).toContain('space-section-medium (112px');
    });
  });
});
