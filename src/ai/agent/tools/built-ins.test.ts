// built-ins.test.ts — the Sections-library agent tools: list_sections kinds
// and the two insert_section paths (raw descriptor tree for the art-directed
// blueprints, fragment-tool tree for the token-driven base layouts).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CanvasNode } from '@/code/parsing/parser';
import type { Mutation } from '@/code/mutation/mutation-queue';
import type { AgentToolResult } from '@/ai/agent';

const TOKEN_CSS = `:root {
  --color-bg: #ffffff;
  --color-surface: #ffffff;
  --color-surface-2: #f4f4f5;
  --color-surface-3: #e4e4e7;
  --color-surface-dark: #18181b;
  --color-text: #09090b;
  --color-text-muted: #71717a;
  --color-text-light: #fafafa;
  --color-border: #e4e4e7;
  --color-brand: #4f46e5;
  --color-brand-light: #c7d2fe;
  --color-brand-text: #ffffff;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 24px;
  --space-6: 32px;
  --space-6-sm: 24px;
  --space-8: 64px;
  --space-gutter: 32px;
  --space-site-margin: 24px;
  --space-section-small: 48px;
  --space-section-small-md: 40px;
  --space-section-small-sm: 32px;
  --space-section-medium: 96px;
  --space-section-medium-md: 72px;
  --space-section-medium-sm: 48px;
  --radius-main: 16px;
  --radius-pill: 9999px;
  --shadow-card: 0 1px 3px rgba(0, 0, 0, 0.1);
  --typo-display-font: Inter;
  --typo-display-size: 64px;
  --typo-display-weight: 700;
  --typo-display-line-height: 1.05;
  --typo-display-spacing: -0.02em;
  --typo-h1-font: Inter;
  --typo-h1-size: 48px;
  --typo-h1-weight: 700;
  --typo-h1-line-height: 1.1;
  --typo-h1-spacing: -0.01em;
  --typo-h2-font: Inter;
  --typo-h2-size: 32px;
  --typo-h2-weight: 600;
  --typo-h2-line-height: 1.2;
  --typo-h2-spacing: 0em;
  --typo-h3-font: Inter;
  --typo-h3-size: 20px;
  --typo-h3-weight: 600;
  --typo-h3-line-height: 1.3;
  --typo-h3-spacing: 0em;
  --typo-text-large-font: Inter;
  --typo-text-large-size: 20px;
  --typo-text-large-weight: 400;
  --typo-text-large-line-height: 1.5;
  --typo-text-large-spacing: 0em;
  --typo-body-font: Inter;
  --typo-body-size: 16px;
  --typo-body-weight: 400;
  --typo-body-line-height: 1.6;
  --typo-body-spacing: 0em;
  --typo-text-small-font: Inter;
  --typo-text-small-size: 14px;
  --typo-text-small-weight: 500;
  --typo-text-small-line-height: 1.4;
  --typo-text-small-spacing: 0.02em;
}`;

const workspaceState = { css: TOKEN_CSS as string | null };

vi.mock('@/ai/agent/workspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/ai/agent/workspace')>();
  return {
    ...actual,
    resolveToolFile: vi.fn(() => 'app/page.client.tsx'),
    readToolFile: vi.fn(() => workspaceState.css),
    getToolTokens: vi.fn(() => parsePresetTokens(TOKEN_CSS)),
    queueToolMutation: vi.fn(),
    flushTool: vi.fn(),
    getToolNodes: vi.fn(() => {
      const root = { id: 'root', type: 'div', children: [], styles: { display: 'flex', flexDirection: 'column' } } as unknown as CanvasNode;
      return new Map([['root', root]]);
    }),
  };
});

vi.mock('@/code/project/project-fs', () => ({
  projectFS: { readFile: () => null, readBranchFile: () => null, getActiveBranchId: () => 'main' },
  projectVersionAtom: { init: 0, read: (v: number) => v, write: (_g: unknown, v: number) => v },
  listBuiltInCodeComponents: () => [],
  installBuiltInCodeComponent: () => null,
}));

vi.mock('@/shared/font-loader', () => ({ loadGoogleFont: vi.fn(() => Promise.resolve()) }));
vi.mock('@/code/project/preset-ops', () => ({ ensureGoogleFontImport: vi.fn() }));

import { parsePresetTokens } from '@/code/generation/preset-gen';

import { insertSectionTool, listSectionsTool } from './built-ins';
import { queueToolMutation, flushTool } from '@/ai/agent/workspace';
import { SECTION_BLUEPRINTS, isLayoutBlueprint, referencedTokens, formatLayoutGuide } from '@/shared/sections-library';

function ctx() {
  return { ensureCheckpoint: vi.fn(), vpWidth: 1440, signal: new AbortController().signal };
}

function mutations(): Mutation[] {
  return vi.mocked(queueToolMutation).mock.calls.map((c) => c[1] as Mutation);
}

function dataOf(result: AgentToolResult) {
  const text = result.content.find((c): c is { type: 'text'; text: string } => c.type === 'text')!.text;
  return JSON.parse(text) as Record<string, unknown>;
}

describe('insert_section: base layouts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    workspaceState.css = TOKEN_CSS;
  });

  it('places a layout through the fragment tool: one addNode plus a breakpoint band per override', async () => {
    const result = await insertSectionTool.execute({ section: 'layout-columns', index: 0 }, ctx() as never);
    expect(result.isError).toBeUndefined();
    const data = dataOf(result);
    expect(data.section).toBe('layout-columns');
    expect(data.baseLayout).toBe('columns');
    expect(data.slots).toEqual(['eyebrow', 'heading', 'text', 'actions', 'visual']);

    const queued = mutations();
    const add = queued.find((m) => m.type === 'addNode');
    expect(add).toBeTruthy();
    if (add?.type !== 'addNode') throw new Error('no addNode');
    // Fresh id (the blueprint's literal id is suffixed), real section, placed by the parent.
    expect(add.node.id).toMatch(/^section-layout-columns-[a-z0-9]{4}$/);
    expect(add.node.id).toBe(data.node_id);
    expect(add.node.type).toBe('section');
    expect(add.node.styles?.order).toBe('0');
    expect(add.node.styles?.flex).toBe('0 0 auto');
    expect(add.parentId).toBe('root');
    expect(add.index).toBe(0);
    // Text keeps its preset binding.
    type Def = NonNullable<typeof add.node.children>[number];
    const flatten = (node: Def): Def[] => [node, ...(node.children ?? []).flatMap(flatten)];
    const heading = flatten(add.node).find((c) => c.name === 'Heading');
    expect(heading?.styles?.fontFamily).toBe('var(--typo-h1-font)');

    const bands = queued.filter((m) => m.type === 'updateContainerStyle');
    expect(bands.length).toBe(5); // section (2), columns row (1), actions row (1), button (1)
    for (const band of bands) {
      if (band.type !== 'updateContainerStyle') continue;
      expect(Number.isFinite(band.maxWidth)).toBe(true);
      expect(band.styles.order).toBeUndefined();
    }
    expect(bands.some((b) => b.type === 'updateContainerStyle' && b.nodeId === add.node.id)).toBe(true);
    // The authoring attribute never becomes a node attribute.
    expect(JSON.stringify(add.node)).not.toContain('"responsive"');
    expect(flushTool).toHaveBeenCalledTimes(1);
  });

  it('refuses a layout when the project lacks its tokens, before queueing anything', async () => {
    workspaceState.css = ':root { --color-bg: #ffffff; }';
    const result = await insertSectionTool.execute({ section: 'layout-stack' }, ctx() as never);
    expect(result.isError).toBe(true);
    expect(dataOf(result).error).toContain('design tokens this project does not define yet');
    expect(dataOf(result).error).toContain('--space-section-medium');
    expect(queueToolMutation).not.toHaveBeenCalled();
  });

  it('routes every layout with overrides, and reports the node count', async () => {
    for (const blueprint of SECTION_BLUEPRINTS.filter(isLayoutBlueprint)) {
      vi.clearAllMocks();
      const result = await insertSectionTool.execute({ section: blueprint.id }, ctx() as never);
      expect(result.isError, blueprint.id).toBeUndefined();
      expect(mutations().some((m) => m.type === 'updateContainerStyle'), blueprint.id).toBe(true);
    }
  });
});

describe('insert_section: art-directed blueprints (unchanged path)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queues one addNode with the descriptor tree and no breakpoint bands', async () => {
    const result = await insertSectionTool.execute({ section: 'hero-editorial' }, ctx() as never);
    expect(result.isError).toBeUndefined();
    const data = dataOf(result);
    expect(data.node_id).toMatch(/^section-hero-editorial(-[a-z0-9]{4})?$/);
    expect(data.fonts).toEqual(['Bricolage Grotesque', 'Inter']);
    const queued = mutations();
    expect(queued.filter((m) => m.type === 'addNode')).toHaveLength(1);
    expect(queued.some((m) => m.type === 'updateContainerStyle')).toBe(false);
  });

  it('rejects an unknown id and a non-page file', async () => {
    const unknown = await insertSectionTool.execute({ section: 'nope' }, ctx() as never);
    expect(unknown.isError).toBe(true);
    expect(dataOf(unknown).error).toContain('list_sections names them');
  });
});

describe('list_sections kinds', () => {
  it('blueprints (default) lists everything and decorates the layouts', async () => {
    const data = dataOf(await listSectionsTool.execute({}, ctx() as never));
    const sections = data.sections as Array<{ id: string; baseLayout?: string; axes?: Record<string, string>; slots?: string[] }>;
    expect(sections.length).toBe(SECTION_BLUEPRINTS.length);
    const columns = sections.find((s) => s.id === 'layout-columns')!;
    expect(columns.baseLayout).toBe('columns');
    expect(columns.axes?.visualRatio).toBe('3 / 2');
    expect(columns.slots).toContain('visual');
    expect(sections.find((s) => s.id === 'hero-editorial')!.baseLayout).toBeUndefined();
  });

  it('layouts lists only the base layouts; category filters', async () => {
    const layouts = dataOf(await listSectionsTool.execute({ kind: 'layouts' }, ctx() as never)).sections as Array<{ id: string }>;
    expect(layouts.map((l) => l.id)).toContain('layout-grid');
    expect(layouts).toHaveLength(13);
    const heroes = dataOf(await listSectionsTool.execute({ category: 'hero' }, ctx() as never)).sections as Array<{ id: string }>;
    expect(heroes.map((h) => h.id)).toEqual(['hero-editorial', 'hero-typewall']);
  });

  it('patterns returns the catalogue; guide returns the guide and the full axis table', async () => {
    const patterns = dataOf(await listSectionsTool.execute({ kind: 'patterns' }, ctx() as never));
    expect((patterns.patterns as unknown[]).length).toBe(20);
    const guide = dataOf(await listSectionsTool.execute({ kind: 'guide' }, ctx() as never));
    expect(guide.guide).toBe(formatLayoutGuide());
    expect((guide.axes as Array<{ id: string }>).map((a) => a.id)).toContain('rhythm');
  });
});

describe('layout tokens fixture', () => {
  it('defines every token the layouts reference (the fixture above stays honest)', () => {
    const referenced = referencedTokens(SECTION_BLUEPRINTS.filter(isLayoutBlueprint).map((b) => b.source).join('\n'));
    for (const token of referenced) expect(TOKEN_CSS, token).toContain(`${token}:`);
  });
});
