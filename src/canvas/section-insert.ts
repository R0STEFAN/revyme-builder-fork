// section-insert.ts — Sections-library insert path.
//
// A blueprint is page-dialect JSX source (shared/sections-library). Insert
// parses it with the REAL parser inside a minimal page scaffold, converts
// the parsed nodes to a flat ClipboardNode tree, and hands it to
// `insertNodes()` — the same paste-engine pipe Ctrl+V uses. That buys id
// regeneration, smart placement (sibling of the selected section, or
// visible-center canvas drop when nothing is selected), undo, and full
// panel editability with zero blueprint-specific write paths.
//
// Fonts: font-preload only scans the project on load/page-switch, so a
// blueprint that introduces a new Google font would paint in the fallback
// stack until reload. Each blueprint declares its families; insert loads
// them into the canvas iframe (loadGoogleFont) AND heals the globals.css
// @import (ensureGoogleFontImport) so preview/publish resolve them too.
//
// Base layouts (category `layout`, src/shared/sections-library/axes.ts):
// their source carries the authoring-only `responsive={{ … }}` attribute.
// The page parser DROPS that attribute (it never reaches a page from here),
// so the overrides are read from `blueprint.responsiveOverrides` — the same
// data the source was rendered from — and carried as `responsiveBands` on
// the clipboard nodes: the paste engine's own channel for per-breakpoint
// overrides (it re-injects one `updateContainerStyle` per band under the new
// id, exactly like a duplicate). The toolbar DRAG path builds
// NewNodeDescriptors, which have no band channel: a dragged layout lands
// with its desktop styles only (traced below); the click / paste path is
// the complete one.

import { getDefaultStore } from 'jotai';
import { parseJSXToNodes, type CanvasNode } from '@/code/parsing/parser';
import type { ClipboardNode } from '@/code/features/paste-engine/types';
import { insertNodes } from '@/canvas/insertion-bridge';
import type { ToolbarItem } from '@/canvas/drag/toolbar-item-config';
import {
  getSectionBlueprint,
  isLayoutBlueprint,
  wrapBlueprintInPage,
  sectionItemId,
  type SectionBlueprint,
} from '@/shared/sections-library';
import { loadGoogleFont } from '@/shared/font-loader';
import { ensureGoogleFontImport } from '@/code/project/preset-ops';
import { generateNodeId } from '@/shared/id-utils';
import { DEFAULT_BREAKPOINT_STARTS } from '@/shared/constants';
import { viewportsConfigAtom } from '@/code/stores/viewport-store';
import type { NewNodeDescriptor, ViewportConfig } from '@/shared/types';
import { trace } from '@/shared/debug-trace';

/** `md` / `sm` are aliases for the standard tablet / mobile viewports. */
const BREAKPOINT_ALIASES: Record<string, string> = { md: 'tablet', sm: 'mobile' };

/**
 * The band width (the viewport's stored width) a raw `responsive` key writes
 * to: a viewport id or label, the md / sm aliases, or a pixel width. Resolved
 * against the ACTIVE page's viewports so the band matches the page's own
 * breakpoints; a page that declares none gets the standard set, the same ones
 * fragments.insert declares for a `responsive` fragment.
 */
export function breakpointBandWidth(key: string, viewports: ViewportConfig[] = getDefaultStore().get(viewportsConfigAtom)): number {
  const raw = key.trim();
  const canonical = BREAKPOINT_ALIASES[raw.toLowerCase()] ?? raw.toLowerCase();
  const byName = viewports.find((v) => v.id.toLowerCase() === canonical || (v.label ?? '').toLowerCase() === canonical);
  if (byName) return byName.width;
  if (/^-?\d+(?:\.\d+)?(?:px)?$/i.test(raw)) {
    const px = Number.parseFloat(raw);
    return viewports.find((v) => v.width === px || v.designWidth === px)?.width ?? px;
  }
  const standard = DEFAULT_BREAKPOINT_STARTS[canonical as keyof typeof DEFAULT_BREAKPOINT_STARTS];
  return standard ?? DEFAULT_BREAKPOINT_STARTS.tablet;
}

/** A layout blueprint's `responsive` overrides as paste-engine bands, keyed
 *  by the blueprint's literal data-ids (the clipboard nodes keep those ids —
 *  the paste engine remaps them). */
export function blueprintResponsiveBands(blueprint: SectionBlueprint): Map<string, ClipboardNode['responsiveBands']> {
  const out = new Map<string, ClipboardNode['responsiveBands']>();
  const overrides = blueprint.responsiveOverrides ?? {};
  const viewports = getDefaultStore().get(viewportsConfigAtom);
  for (const [nodeId, breakpoints] of Object.entries(overrides)) {
    const bands = Object.entries(breakpoints)
      .filter(([, styles]) => Object.keys(styles).length > 0)
      .map(([breakpoint, styles]) => ({ maxWidth: breakpointBandWidth(breakpoint, viewports), styles }));
    if (bands.length > 0) out.set(nodeId, bands);
  }
  return out;
}

/** Families with a real Google Fonts face. System stacks (ui-monospace,
 *  Menlo, …) and generic keywords need no loading and must not be sent to
 *  the fonts API. Blueprints only list loadable families, but guard anyway. */
const GENERIC_FAMILIES = new Set([
  'sans-serif', 'serif', 'monospace', 'system-ui', 'ui-monospace', 'ui-serif', 'ui-sans-serif',
]);

/** Parse a blueprint's scaffolded source once and hand back the section
 *  root + the full node map. Null on parse failure / missing root — both
 *  library-authoring bugs, caught in CI by the oracle test, so runtime
 *  just traces and bails. */
function parseBlueprint(blueprint: SectionBlueprint): { root: CanvasNode; nodes: Map<string, CanvasNode> } | null {
  let parsed: Map<string, CanvasNode>;
  try {
    parsed = parseJSXToNodes(wrapBlueprintInPage(blueprint.source));
  } catch (err) {
    trace.error('section-insert:parse-failed', { id: blueprint.id, message: (err as Error).message });
    return null;
  }
  const scaffoldRoot = parsed.get('root');
  const rootId = scaffoldRoot?.children[0];
  const rootNode = rootId ? parsed.get(rootId) : undefined;
  if (!rootNode) {
    trace.error('section-insert:no-section-root', { id: blueprint.id });
    return null;
  }
  return { root: rootNode, nodes: parsed };
}

/** Load the blueprint's Google fonts into the canvas + heal the globals.css
 *  @import (see module header). Called at drag start AND click insert. */
function loadBlueprintFonts(blueprint: SectionBlueprint): void {
  for (const family of blueprint.fonts) {
    if (GENERIC_FAMILIES.has(family)) continue;
    void loadGoogleFont(family);
    ensureGoogleFontImport(family);
  }
}

/**
 * Parse a blueprint's source into the flat ClipboardNode list insertNodes
 * expects (root first, parentId null on the root). Returns [] on
 * library-authoring bugs (see parseBlueprint).
 */
export function blueprintToClipboardNodes(blueprint: SectionBlueprint): ClipboardNode[] {
  const result = parseBlueprint(blueprint);
  if (!result) return [];
  const { root: rootNode, nodes: parsed } = result;
  const bands = blueprintResponsiveBands(blueprint);

  const out: ClipboardNode[] = [];
  const walk = (nodeId: string, isRoot: boolean) => {
    const node = parsed.get(nodeId);
    if (!node) return;
    out.push({
      id: node.id,
      type: node.type,
      parentId: isRoot ? null : node.parentId,
      children: [...node.children],
      order: node.order ?? 0,
      styles: { ...node.styles },
      attrs: { ...node.attrs },
      name: node.name,
      textContent: node.textContent,
      hasMixedContent: node.hasMixedContent,
      isCanvasNode: false,
      ...(isRoot ? { computedDimensions: { ...blueprint.canvasSize } } : {}),
      // Per-breakpoint overrides the parser cannot see (it drops the
      // `responsive` attribute) — re-injected under the new ids on paste.
      ...(bands.has(node.id) ? { responsiveBands: bands.get(node.id) } : {}),
    });
    for (const childId of node.children) walk(childId, false);
  };
  walk(rootNode.id, true);
  return out;
}

/**
 * Insert a library section onto the active page. Returns the created root
 * ids ([] on failure). Placement follows the paste rules: with a section
 * selected the blueprint lands as its sibling; with nothing selected it
 * drops at visible-center (materialised to `canvasSize` px).
 */
export function insertSectionBlueprint(blueprintId: string): string[] {
  const blueprint = getSectionBlueprint(blueprintId);
  if (!blueprint) {
    trace.error('section-insert:unknown-blueprint', { blueprintId });
    return [];
  }

  loadBlueprintFonts(blueprint);

  const nodes = blueprintToClipboardNodes(blueprint);
  if (nodes.length === 0) return [];

  const created = insertNodes(nodes);
  trace.action('section-insert:inserted', {
    blueprintId,
    nodeCount: nodes.length,
    createdRoots: created,
  });
  return created;
}

// ─── Toolbar drag path ──────────────────────────────────────────────────────
//
// The Insert panel drags sections exactly like every other element card.
// A blueprint converts to a ToolbarItem (same shape the plugin SDK's
// startLayoutDrag builds), so the DragCoordinator's toolbar strategy does
// the rest: ghost, drop lines, reparent, layout normalisation, addNode.

/** data-id prefix per tag class — matches the friendly-name conventions the
 *  toolbar catalogue uses (`frame-…`, `text-…`, `shape-…`). */
function idPrefixForTag(tag: string): string {
  if (tag === 'div') return 'frame';
  if (/^(p|span|h[1-6])$/.test(tag)) return 'text';
  if (tag === 'svg' || tag === 'path') return 'shape';
  return tag;
}

/** Rebuild a parsed subtree as a NewNodeDescriptor with FRESH ids. The
 *  toolbar path (unlike paste) uses descriptor ids verbatim, so every drop
 *  must mint new ones or a second insert would collide. */
function toDescriptor(node: CanvasNode, nodes: Map<string, CanvasNode>): NewNodeDescriptor {
  return {
    tag: node.type,
    id: generateNodeId(idPrefixForTag(node.type)),
    name: node.name || undefined,
    styles: { ...node.styles },
    attrs: Object.keys(node.attrs).length > 0 ? { ...node.attrs } : undefined,
    textContent: node.textContent || undefined,
    children: node.children.length > 0
      ? node.children.map((childId) => toDescriptor(nodes.get(childId)!, nodes))
      : undefined,
  };
}

/**
 * Build the ToolbarItem for a section blueprint drag. Parsed fresh per drag
 * start (cheap — a few ms) and the children factory mints new ids on every
 * call. Also loads the blueprint's fonts, since a drag IS insert intent.
 * Null on unknown id or authoring bugs (traced in parseBlueprint).
 */
export function blueprintToToolbarItem(blueprintId: string): ToolbarItem | null {
  const blueprint = getSectionBlueprint(blueprintId);
  if (!blueprint) {
    trace.error('section-insert:unknown-blueprint', { blueprintId });
    return null;
  }
  const result = parseBlueprint(blueprint);
  if (!result) return null;
  const { root, nodes } = result;

  loadBlueprintFonts(blueprint);

  // A dragged layout cannot carry its per-breakpoint overrides (see the
  // module header): say so in the trace rather than failing the drop.
  if (isLayoutBlueprint(blueprint) && Object.keys(blueprint.responsiveOverrides ?? {}).length > 0) {
    trace.action('section-insert:drag-responsive-bands-dropped', { id: blueprint.id });
  }

  // The strategy owns the root's drop context: it re-derives position for
  // canvas/absolute drops and the reorder machinery owns flow order — a
  // carried `order: '0'` from the blueprint would only fight it.
  const rootStyles = { ...root.styles };
  delete rootStyles.order;

  return {
    id: sectionItemId(blueprint.id),
    elementType: root.type,
    name: root.name || blueprint.name,
    defaultStyles: rootStyles,
    defaultAttrs: Object.keys(root.attrs).length > 0 ? { ...root.attrs } : undefined,
    textContent: root.textContent || undefined,
    children: root.children.length > 0
      ? () => root.children.map((childId) => toDescriptor(nodes.get(childId)!, nodes))
      : undefined,
    ghostSize: {
      width: parseInt(blueprint.canvasSize.width, 10) || 1280,
      height: parseInt(blueprint.canvasSize.height, 10) || 400,
    },
  };
}

// ─── Agent path (insert_fragment tree) ──────────────────────────────────────

/** The shape the in-app `insert_fragment` tool takes (FragmentNodeInput in
 *  ai/agent/tools/insert-fragment.ts), declared structurally so the canvas
 *  layer does not import agent types. */
export interface BlueprintFragmentNode {
  tag: string;
  id: string;
  name?: string;
  styles: Record<string, string>;
  /** Raw breakpoint key -> overrides; the tool writes one band per key. */
  responsive?: Record<string, Record<string, string>>;
  attrs?: Record<string, string>;
  text?: string;
  children?: BlueprintFragmentNode[];
}

function randomSuffix(): string {
  return Math.random().toString(36).slice(2, 6);
}

/**
 * A layout blueprint as an `insert_fragment` tree with FRESH ids, so the
 * agent's insert_section reuses the fragment tool's own responsive plumbing
 * (one `updateContainerStyle` per breakpoint) instead of a blueprint-specific
 * write path. `usedIds` (the page's existing data-ids) keeps the minted ids
 * collision-free. The root's `order` is dropped: its place among the page's
 * sections is the placement's decision, never the blueprint's.
 */
export function blueprintToFragmentTree(blueprint: SectionBlueprint, usedIds: Iterable<string> = []): BlueprintFragmentNode {
  const result = parseBlueprint(blueprint);
  if (!result) {
    trace.error('section-insert:fragment-tree-unparseable', { id: blueprint.id });
    return { tag: 'section', id: `section-${blueprint.id}`, styles: { position: 'relative' } };
  }
  const taken = new Set(usedIds);
  const overrides = blueprint.responsiveOverrides ?? {};
  const rootId = result.root.id;

  const convert = (node: CanvasNode, isRoot: boolean): BlueprintFragmentNode => {
    // Blueprint ids are stable, a page may already hold a copy: suffix every id.
    let id = `${node.id}-${randomSuffix()}`;
    while (taken.has(id)) id = `${node.id}-${randomSuffix()}`;
    taken.add(id);
    const styles = { ...node.styles };
    if (isRoot) delete styles.order;
    const responsive = overrides[node.id];
    return {
      tag: node.type,
      id,
      name: node.name || undefined,
      styles,
      ...(responsive && Object.keys(responsive).length > 0 ? { responsive } : {}),
      ...(Object.keys(node.attrs).length > 0 ? { attrs: { ...node.attrs } } : {}),
      ...(node.textContent ? { text: node.textContent } : {}),
      ...(node.children.length > 0 ? { children: node.children.map((childId) => convert(result.nodes.get(childId)!, false)) } : {}),
    };
  };

  trace.action('section-insert:fragment-tree', { id: blueprint.id, rootId });
  return convert(result.root, true);
}
