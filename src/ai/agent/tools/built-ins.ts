// src/ai/agent/tools/built-ins.ts
//
// The Insert panel's built-in code components — ~90 ready-made effects
// (AuroraBackground, AnimatedCounter, TypingEffect, VideoText, …) — were
// invisible to the agent (audit §10 G2): it rebuilt from scratch what one
// drop provides. `list_built_in_components` browses the same registry the
// panel installs from; `add_built_in_component` installs and places one.

import { z } from 'zod';
import { getDefaultStore } from 'jotai';
import type { AgentTool, AgentToolResult, ToolContext } from '@/ai/agent';
import { isBranchedRun } from '@/ai/agent/workspace';
import { projectFS, projectVersionAtom, listBuiltInCodeComponents, installBuiltInCodeComponent } from '@/code/project/project-fs';
import { addComponentInstanceTool, queueOrderWrites } from './semantic-structure';
import { queueToolMutation, flushTool, getToolNodes, readToolFile, resolveToolFile } from '@/ai/agent/workspace';
import {
  SECTION_BLUEPRINTS,
  VARIATION_AXES,
  formatLayoutGuide,
  getSectionBlueprint,
  isLayoutBlueprint,
  listSectionPatterns,
  missingDesignTokens,
  missingTokensMessage,
  type SectionBlueprint,
} from '@/shared/sections-library';
import { blueprintToFragmentTree, blueprintToToolbarItem } from '@/canvas/section-insert';
import { insertFragmentTool } from './insert-fragment';
import { seedFlowChild, type NodeMap } from './flow-placement';
import { isPageClientFile } from '@/code/project/active-file-store';
import { trace } from '@/shared/debug-trace';
import type { NewNodeDescriptor } from '@/shared/types';

function ok(data: unknown): AgentToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}
function fail(message: string): AgentToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true };
}

export const listBuiltInComponentsTool: AgentTool = {
  name: 'list_built_in_components',
  description:
    'Browse the ready-made code components the Insert panel offers (backgrounds, text effects, counters, embeds, 3D, …) — one line each: tag, what it does, whether the project already has it. Prefer one of these over writing an effect from scratch. Optional `query` filters by words.',
  inputSchema: { query: z.string().optional() },
  category: 'read',
  async execute(args) {
    const q = String(args.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const all = listBuiltInCodeComponents();
    const hits = q.length ? all.filter((c) => q.every((w) => `${c.tag} ${c.label} ${c.comment}`.toLowerCase().includes(w))) : all;
    return ok({ count: hits.length, components: hits.map((c) => ({ tag: c.tag, label: c.label, comment: c.comment, installed: c.installed })) });
  },
};

export const addBuiltInComponentTool: AgentTool = {
  name: 'add_built_in_component',
  description:
    'Install one of the built-in code components into the project (if not already there) and place an instance of it inside `parent_id` — the Insert panel drop. Its controls are then settable with set_component_prop (get_component lists them).',
  inputSchema: { tag: z.string().describe('the component tag from list_built_in_components, e.g. "AuroraBackground"'), parent_id: z.string().optional(), props: z.record(z.string(), z.unknown()).optional() },
  category: 'semantic',
  async execute(args, ctx) {
    const tag = String(args.tag);
    if (isBranchedRun(ctx)) return fail('add_built_in_component works on the active branch only — run unbranched.');
    const installed = installBuiltInCodeComponent(projectFS, tag);
    if (installed === null) return fail(`"${tag}" is not a built-in component. list_built_in_components shows them.`);
    if (installed) getDefaultStore().set(projectVersionAtom, (v) => v + 1);
    ctx.ensureCheckpoint();
    const placed = await addComponentInstanceTool.execute({ name: tag, ...(args.parent_id ? { parent_id: args.parent_id } : {}), ...(args.props ? { props: args.props } : {}) }, ctx);
    if (placed.isError) return placed;
    const data = JSON.parse((placed.content[0] as { text: string }).text);
    return ok({ ...data, installed: installed === true, path: `components/${tag}.tsx` });
  },
};

// ─── Sections library ────────────────────────────────────────────────────────
//
// Art-directed section blueprints (headers, heroes) the Insert panel drags in.
// Each is page-dialect JSX validated by the oracle in CI, with its fonts. The
// agent gets the same descriptor tree the drop path builds.
//
// Base layouts (category `layout`) are the adaptive half of the library:
// structural skeletons plus variation axes (sections-library/axes.ts) and a
// catalogue of section patterns built on them. list_sections `kind` selects
// what to read; insert_section places a layout through the fragment tool so
// its `responsive` overrides land as real breakpoint bands.

type AddNodeChild = { id: string; type: string; name?: string; styles: Record<string, string>; attrs?: Record<string, string>; textContent?: string; children?: AddNodeChild[] };
const toDef = (d: NewNodeDescriptor): AddNodeChild => ({ id: d.id ?? '', type: d.tag, name: d.name, styles: d.styles, attrs: d.attrs, textContent: d.textContent, children: d.children?.map(toDef) });

const SECTION_KINDS = ['blueprints', 'layouts', 'patterns', 'guide'] as const;
type SectionKind = (typeof SECTION_KINDS)[number];

const blueprintSummary = (b: (typeof SECTION_BLUEPRINTS)[number]) => ({
  id: b.id,
  name: b.name,
  category: b.category,
  description: b.description,
  fonts: b.fonts,
  ...(b.baseLayout ? { baseLayout: b.baseLayout, axes: b.axes ?? {}, slots: b.slots ?? [] } : {}),
});

export const listSectionsTool: AgentTool = {
  name: 'list_sections',
  description:
    'The Sections library. kind "blueprints" (default): ready-made sections (headers, heroes) and the base layouts. ' +
    'kind "layouts": only the base layouts — structural skeletons with their variation axes and slots; insert one, then adapt it. ' +
    'kind "patterns": common marketing sections (hero, feature grid, pricing, …) each mapped to a base layout and axes. ' +
    'kind "guide": the layout guide — layouts, axis snippets, composition rules, worked examples. ' +
    'Insert with insert_section; then edit like any layer.',
  inputSchema: {
    kind: z.enum(SECTION_KINDS).optional().describe('blueprints | layouts | patterns | guide'),
    category: z.string().optional().describe('header | hero | layout | … (blueprints and layouts only)'),
  },
  category: 'read',
  async execute(args) {
    const kind: SectionKind = (args.kind as SectionKind | undefined) ?? 'blueprints';
    if (kind === 'guide') {
      const guide = formatLayoutGuide();
      return ok({ kind, guide, axes: VARIATION_AXES.map((a) => ({ id: a.id, target: a.target, options: a.options.map((o) => ({ value: o.value, snippet: o.snippet, responsive: o.responsive })) })) });
    }
    if (kind === 'patterns') {
      const patterns = listSectionPatterns();
      return ok({ kind, count: patterns.length, patterns });
    }
    const list = SECTION_BLUEPRINTS.filter((b) => (kind === 'layouts' ? isLayoutBlueprint(b) : true) && (!args.category || b.category === args.category));
    return ok({ kind, sections: list.map(blueprintSummary) });
  },
};

export const insertSectionTool: AgentTool = {
  name: 'insert_section',
  description:
    'Insert a Sections-library blueprint (list_sections) into the page as a real section — the Insert panel\'s drop: the section\'s elements, styles and Google fonts land as editable layers. ' +
    'A base layout (id layout-*) inserts with its breakpoint overrides as real responsive bands; fill its slots and apply 2–3 axes from the layout guide afterwards. ' +
    'parent_id defaults to the page root; index places it among the root\'s sections (0 = first, e.g. a header).',
  inputSchema: { section: z.string().describe('blueprint id from list_sections, e.g. "hero-editorial" or "layout-columns"'), parent_id: z.string().optional(), index: z.number().optional() },
  category: 'semantic',
  async execute(args, ctx) {
    const blueprint = getSectionBlueprint(String(args.section));
    if (!blueprint) return fail(`No section "${args.section}". list_sections names them: ${SECTION_BLUEPRINTS.map((b) => b.id).join(', ')}.`);
    if (!isPageClientFile(resolveToolFile(ctx))) return fail('Sections are inserted on a page — set_page a page first.');
    const nodes = getToolNodes(ctx);
    const parentId = (args.parent_id as string | undefined) ?? 'root';
    const parent = nodes.get(parentId);
    if (!parent) return fail(`No node "${parentId}" in the active file.`);
    if (isLayoutBlueprint(blueprint)) {
      const missing = missingDesignTokens(blueprint.source, readToolFile(ctx, 'app/globals.css'));
      if (missing.length > 0) return fail(missingTokensMessage(blueprint.id, missing));
      return insertLayoutBlueprint(blueprint, parentId, nodes, args.index as number | undefined, ctx);
    }
    const item = blueprintToToolbarItem(blueprint.id);
    if (!item) return fail(`The "${blueprint.id}" blueprint could not be parsed.`);
    const children = item.children ? item.children() : [];
    const placed = seedFlowChild({ ...item.defaultStyles }, parent, nodes, args.index as number | undefined);
    const id = children.length && children[0].id ? `section-${blueprint.id}-${Math.random().toString(36).slice(2, 6)}` : `section-${blueprint.id}`;
    ctx.ensureCheckpoint();
    queueToolMutation(ctx, { type: 'addNode', parentId, index: args.index as number | undefined, node: { id, type: item.elementType, name: item.name, styles: placed.styles, attrs: item.defaultAttrs, textContent: item.textContent, children: children.map(toDef) } });
    queueOrderWrites(ctx, placed.siblings);
    flushTool(ctx);
    trace.action('agent-tool:insert_section', { id, blueprint: blueprint.id, parentId });
    return ok({ node_id: id, section: blueprint.id, name: blueprint.name, fonts: blueprint.fonts, elements: 1 + countDefs(children.map(toDef)) });
  },
};

/**
 * Base layouts go through `insert_fragment`: the same tree the editor path
 * builds (blueprintToFragmentTree — real parser, fresh ids, the layout's
 * `responsive` overrides attached per node), placed by the fragment tool,
 * which validates styles against the project's tokens and writes one
 * breakpoint band per override. No blueprint-specific write path.
 */
async function insertLayoutBlueprint(
  blueprint: SectionBlueprint,
  parentId: string,
  nodes: NodeMap,
  index: number | undefined,
  ctx: ToolContext,
): Promise<AgentToolResult> {
  const tree = blueprintToFragmentTree(blueprint, nodes.keys());
  const placed = await insertFragmentTool.execute({ parent_id: parentId, ...(index !== undefined ? { index } : {}), fragment: tree }, ctx);
  if (placed.isError) return placed;
  const data = JSON.parse((placed.content[0] as { text: string }).text) as { root_id?: string; node_ids?: string[]; count?: number };
  trace.action('agent-tool:insert_section', { id: data.root_id, blueprint: blueprint.id, parentId, layout: blueprint.baseLayout });
  return ok({
    node_id: data.root_id,
    node_ids: data.node_ids,
    section: blueprint.id,
    name: blueprint.name,
    baseLayout: blueprint.baseLayout,
    slots: blueprint.slots ?? [],
    axes: blueprint.axes ?? {},
    fonts: blueprint.fonts,
    elements: data.count,
  });
}

function countDefs(defs: AddNodeChild[]): number {
  return defs.reduce((n, d) => n + 1 + countDefs(d.children ?? []), 0);
}

export const BUILT_IN_TOOLS: AgentTool[] = [listBuiltInComponentsTool, addBuiltInComponentTool, listSectionsTool, insertSectionTool];
