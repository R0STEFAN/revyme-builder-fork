import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/shared/debug-trace', () => ({
  trace: { action: vi.fn(), fn: vi.fn(), dom: vi.fn(), error: vi.fn() },
}));

import {
  composeSystemInstructions,
  DIALECT_CARD,
  getOfflineManual,
  SHARED_WRITER_DIRECTIVE,
} from './index';
import { componentExampleTool, getDialectTool, loadSkillTool } from '@/ai/agent/tools/skills';
import type { ToolContext } from '@/ai/agent';

const dummyCtx: ToolContext = {
  ensureCheckpoint: vi.fn(),
  vpWidth: 1440,
  signal: new AbortController().signal,
};

function parseToolText(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  return first?.type === 'text' ? (first.text ?? '') : '';
}

describe('src/ai/instructions purity & directives', () => {
  it('stays free of React/Jotai/Node/@/ imports', () => {
    const indexSrc = readFileSync('src/ai/instructions/index.ts', 'utf8');
    const writerSrc = readFileSync('src/ai/instructions/shared-writer.ts', 'utf8');
    for (const src of [indexSrc, writerSrc]) {
      expect(src).not.toMatch(/from\s+['"](react|jotai|node:|@\/)/);
      expect(src).not.toMatch(/require\(\s*['"](react|jotai|node:|@\/)/);
      expect(src).not.toMatch(/import\(\s*['"](react|jotai|node:|@\/)/);
    }
  });

  it('exports SHARED_WRITER_DIRECTIVE with outcome framing, recommend-first rule, and tool discipline', () => {
    expect(SHARED_WRITER_DIRECTIVE).toMatch(/outcome/i);
    expect(SHARED_WRITER_DIRECTIVE).toMatch(/recommend/i);
    expect(SHARED_WRITER_DIRECTIVE).toContain('fragments.insert');
    expect(SHARED_WRITER_DIRECTIVE).toContain('codeFiles.submit');
    expect(SHARED_WRITER_DIRECTIVE).toContain('PLAN_VALIDATION_FAILED');
  });

  it('exports DIALECT_CARD with all required oracle violation markers', () => {
    for (const marker of [
      'Revyme dialect',
      'NODE_MISSING_POSITION',
      'FLEX_CHILD_MISSING_ORDER',
      'MINMAX_SIZE_UNIT',
      'IMAGES',
      'LISTS_AND_SPACING',
      'FLEX_CHILD_SHRINKS',
      'PIN_VALUE_NOT_PX',
    ]) {
      expect(DIALECT_CARD).toContain(marker);
    }
  });

  it('composes harness- and surface-specific system instructions containing SHARED_WRITER_DIRECTIVE', () => {
    const mcp = composeSystemInstructions({ harness: 'mcp-cli' });
    const inApp = composeSystemInstructions({ harness: 'in-app' });
    expect(mcp).toContain(SHARED_WRITER_DIRECTIVE);
    expect(mcp).toContain('call_mcp_tool');
    expect(inApp).toContain(SHARED_WRITER_DIRECTIVE);
    expect(inApp).toContain('set_styles');
    expect(mcp).not.toBe(inApp);

    const surfaced = composeSystemInstructions({ harness: 'in-app', surface: 'code-component' });
    expect(surfaced).toContain(SHARED_WRITER_DIRECTIVE);
    expect(surfaced).toContain('code-component');
    expect(surfaced).toContain('useStaticCanvas');

    const customSurface = composeSystemInstructions({ harness: 'mcp-cli', surface: 'custom-panel' });
    expect(customSurface).toContain('custom-panel');
  });
});

describe('getOfflineManual', () => {
  it.each(['dialect', 'page', 'component'])('returns dialect rules for %s', (topic) => {
    const manual = getOfflineManual(topic);
    expect(manual).toBeTruthy();
    expect(manual).toContain('Revyme dialect');
    expect(manual).toContain('NODE_MISSING_POSITION');
    expect(manual).toContain('FLEX_CHILD_MISSING_ORDER');
    expect(manual).toContain('variantConfig');
  });

  it('returns the code-component manual with annotations, render modes, and allowed imports', () => {
    const manual = getOfflineManual('code-component');
    expect(manual).toBeTruthy();
    expect(manual).toContain('Manual: code components');
    expect(manual).toContain('@controls');
    expect(manual).toContain('use client');
    expect(manual).toContain('useStaticCanvas');
    expect(manual).toContain('Allowed imports');
  });

  it('returns the cms manual with schema, items, and translations rules', () => {
    const manual = getOfflineManual('cms');
    expect(manual).toBeTruthy();
    expect(manual).toContain('# Manual: cms');
    expect(manual).toContain('field_id');
    expect(manual).toContain('cms_set_item_translation');
  });

  it('returns the plugin manual with @revyme/plugin-sdk, createPlugin, and createRoot', () => {
    const manual = getOfflineManual('plugin');
    expect(manual).toBeTruthy();
    expect(manual).toContain('Manual: plugins');
    expect(manual).toContain('@revyme/plugin-sdk');
    expect(manual).toContain('createPlugin');
    expect(manual).toContain('createRoot');
  });

  it.each([
    'two-state-toggle',
    'hover-state',
    'animate-presence',
    'declared-props',
    'motion-variants',
    'many-variants',
    'minimal',
    'patterns',
  ])('returns component example for %s with variantConfig, initialVariant, and data-id', (pattern) => {
    const example = getOfflineManual(pattern);
    expect(example).toBeTruthy();
    expect(example).toContain('variantConfig');
    expect(example).toContain('initialVariant');
    expect(example).toContain('data-id');
  });

  it('returns null for unknown or empty topics', () => {
    expect(getOfflineManual('unknown-topic')).toBeNull();
    expect(getOfflineManual('')).toBeNull();
  });
});

describe('offline knowledge tools in skills.ts', () => {
  it('load_manual resolves code-component, cms, and plugin offline and rejects unknown manuals', async () => {
    const codeComp = await loadSkillTool.execute({ name: 'code-component' }, dummyCtx);
    expect(codeComp.isError).toBe(false);
    expect(parseToolText(codeComp)).toContain('Manual: code components');

    const cms = await loadSkillTool.execute({ name: 'cms' }, dummyCtx);
    expect(cms.isError).toBe(false);
    expect(parseToolText(cms)).toContain('# Manual: cms');

    const plugin = await loadSkillTool.execute({ name: 'plugin' }, dummyCtx);
    expect(plugin.isError).toBe(false);
    expect(parseToolText(plugin)).toContain('Manual: plugins');

    const unknown = await loadSkillTool.execute({ name: 'nope' }, dummyCtx);
    expect(unknown.isError).toBe(true);
    expect(JSON.parse(parseToolText(unknown)).error).toBeTruthy();
  });

  it('component_example returns named patterns, defaults when omitted, and rejects unknown patterns', async () => {
    const toggle = await componentExampleTool.execute({ pattern: 'two-state-toggle' }, dummyCtx);
    expect(toggle.isError).toBe(false);
    expect(parseToolText(toggle)).toContain('variantConfig');
    expect(parseToolText(toggle)).toContain('initialVariant');

    const omitted = await componentExampleTool.execute({}, dummyCtx);
    expect(omitted.isError).toBe(false);
    expect(parseToolText(omitted)).toContain('variantConfig');
    expect(parseToolText(omitted)).toContain('two-state-toggle');

    const unknown = await componentExampleTool.execute({ pattern: 'bogus-pattern' }, dummyCtx);
    expect(unknown.isError).toBe(true);
    expect(JSON.parse(parseToolText(unknown)).error).toContain('bogus-pattern');
  });

  it('get_dialect resolves page, component, and code-component offline and rejects unknown kinds', async () => {
    for (const kind of ['page', 'component', 'code-component']) {
      const res = await getDialectTool.execute({ kind }, dummyCtx);
      expect(res.isError).toBe(false);
      expect(parseToolText(res).length).toBeGreaterThan(50);
    }
    const pageText = parseToolText(await getDialectTool.execute({ kind: 'page' }, dummyCtx));
    expect(pageText).toContain('Revyme dialect');
    expect(pageText).toContain('NODE_MISSING_POSITION');

    const unknown = await getDialectTool.execute({ kind: 'unknown' }, dummyCtx);
    expect(unknown.isError).toBe(true);
  });
});
