// packages/automation-core/src/operations/fragments.ts
import { z } from 'zod';
import type { Operation, FileChange, Snapshot, OperationContext, Issue } from '../contracts';
import { defaultRegistry } from '../registry';
import { parseJSXToNodes, type CanvasNode } from '@/code/parsing/parser';
import { addNodeInCode, updateNodeInCode, removeNodeInCode, type AddNodeDef } from '@/code/generation/generator-crud';
import { ensureNamedImport, findTagClose } from '@/code/generation/generator-utils';
import { parseCssClassRules } from '@/code/parsing/css-rules-parser';
import { updateClassRuleInCode } from '@/code/generation/class-style-gen';
import { SVG_SHAPE_TAGS, VIEWPORT_GAP } from '@/shared/constants';
import type { ViewportConfig } from '@/shared/types';
import { trace } from '@/shared/debug-trace';
import { ingestJSXNodes } from '../ingestion/jsx';
import { IdManager } from '../ingestion/ids';
import { IngestionReporter } from '../ingestion/report';
import type { IngestedNode } from '../ingestion/tree';
import { ensureComponentImport } from './components';
import { BUILT_IN_COMPONENTS } from '@/code/project/project-fs';
import { parsePresetTokens } from '@/code/generation/preset-gen';
import { groupTypographyPresets, upsertTypographyResponsiveBlock, type TypoPreset } from './typography';

import { parseCanvasConfig, updateCanvasConfigInCode, defaultViewports, defaultPositions } from '@/code/project/canvas-config';
import { isStartModelLadder } from '@/code/project/breakpoint-ladder';
import { updateContainerQueryStyle } from '@/code/generation/generator-styles';
import { DEFAULT_VIEWPORTS } from './viewports';
import { BREAKPOINT_ALIASES, resolveBreakpointWidth, resolveProjectViewports } from './styles';
import { wireFormSubmitInCode, FORM_ROUTE_PATH, FORM_ROUTE_CONTENT } from '@/code/generation/form-gen';
const FRAMEWORK_COMPONENTS: Record<string, { module: string; defaultSpec: string }> = {
  Link: { module: 'next/link', defaultSpec: 'Link' },
  Image: { module: 'next/image', defaultSpec: 'Image' },
};

function getTargetFile(snapshot: Snapshot, filePath?: string): { path: string; code: string } {
  let target = filePath;
  if (!target) {
    for (const key of snapshot.files.keys()) {
      if (key.endsWith('page.client.tsx') || key === 'page.client.tsx') {
        target = key;
        break;
      }
    }
    if (!target) {
      for (const key of snapshot.files.keys()) {
        if (key.endsWith('page.tsx') || key === 'page.tsx') {
          target = key;
          break;
        }
      }
    }
  }
  if (!target || !snapshot.files.has(target)) {
    throw new Error(`FILE_NOT_FOUND: Target file "${target || 'default page'}" not found in snapshot`);
  }
  return { path: target, code: snapshot.files.get(target)! };
}

function ensureFlowChildOrder(code: string, parentId: string, resequence = false): string {
  const nodes = parseJSXToNodes(code);
  const parent = nodes.get(parentId);
  const display = parent?.styles.display;
  if (!parent || !['flex', 'inline-flex', 'grid', 'inline-grid'].includes(display || '')) return code;

  const flowChildren = parent.children
    .map((childId) => nodes.get(childId))
    .filter((child): child is CanvasNode => !!child && child.styles.position !== 'absolute' && child.styles.position !== 'fixed');

  let nextCode = code;
  if (resequence) {
    flowChildren.forEach((child, idx) => {
      const targetOrder = String(idx);
      const existing = child.styles.order;
      const isPlainOrMissing = existing === undefined || existing === '' || /^-?\d+$/.test(existing);
      if (isPlainOrMissing && existing !== targetOrder) {
        nextCode = updateNodeInCode(nextCode, child.id, { order: targetOrder });
      }
    });
    return nextCode;
  }

  const explicitOrders = flowChildren
    .map((child) => Number(child.styles.order))
    .filter(Number.isFinite);
  let flowOrder = explicitOrders.length ? Math.max(...explicitOrders) + 1 : 0;
  for (const child of flowChildren) {
    if (child.styles.order === undefined || child.styles.order === '') {
      nextCode = updateNodeInCode(nextCode, child.id, { order: String(flowOrder) });
      flowOrder++;
    }
  }
  return nextCode;
}

/** Recursively collect all component tags used in the ingested tree */
function collectComponentTags(nodes: IngestedNode[]): Set<string> {
  const componentTags = new Set<string>();
  function walk(node: IngestedNode) {
    const firstChar = node.tag.charAt(0);
    if (firstChar >= 'A' && firstChar <= 'Z') {
      componentTags.add(node.tag);
    }
    // Also if <a> with href is used, it will be mapped to <Link>
    if (node.tag === 'a' && node.props?.href !== undefined) {
      componentTags.add('Link');
    }
    if (node.children) {
      for (const child of node.children) {
        walk(child);
      }
    }
  }
  for (const n of nodes) {
    walk(n);
  }
  return componentTags;
}

function resolvePresetForNode(
  node: IngestedNode,
  attrs: Record<string, string>,
  styles: Record<string, string>,
  presets: TypoPreset[]
): TypoPreset | null {
  if (presets.length === 0) return null;

  // 1. Explicit preset attributes: preset="...", data-typography-preset="...", typographyPreset="...", typography="..."
  const explicit =
    attrs['preset'] ||
    attrs['data-typography-preset'] ||
    attrs['typographyPreset'] ||
    attrs['typography'];
  if (explicit) {
    if (explicit.toLowerCase() === 'none') return null;
    const clean = explicit.replace(/^--/, '').replace(/^typo-/, '').trim();
    const found = presets.find((p) => p.name === clean);
    if (found) return found;
  }

  // 2. Check if styles already reference a preset var (--typo-<name>-font)
  const ff = styles.fontFamily || '';
  const match = ff.match(/var\(--typo-([a-zA-Z0-9_-]+)-font\)/);
  if (match) {
    const found = presets.find((p) => p.name === match[1]);
    if (found) return found;
  }

  // 3. Smart SSOT inference for semantic text tags when custom presets exist
  const tag = node.tag.toLowerCase();
  const TEXT_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'span']);
  if (TEXT_TAGS.has(tag)) {
    // If the element carries explicit custom typography (e.g. custom color or non-token fontSize),
    // do not clobber it with an inferred preset unless explicitly requested via preset="...".
    const hasExplicitCustomType =
      (styles.fontSize && !styles.fontSize.startsWith('var(--typo-')) ||
      (styles.color && !styles.color.startsWith('var(--typo-') && !styles.color.startsWith('var(--color-'));
    if (hasExplicitCustomType) {
      return null;
    }

    // Prefer custom presets over generic starter presets ('heading', 'body')
    const customPresets = presets.filter((p) => p.name !== 'heading' && p.name !== 'body');
    const candidatePool = customPresets.length > 0 ? customPresets : presets;

    // Spans with mono font or uppercase telemetry
    if (tag === 'span' && (styles.fontFamily?.includes('mono') || styles.textTransform === 'uppercase')) {
      const monoPreset = candidatePool.find(
        (p) => p.name.includes('mono') || p.name.includes('telemetry') || p.tag === 'span'
      );
      if (monoPreset) return monoPreset;
    }

    // Match by tag
    const tagMatches = candidatePool.filter((p) => p.tag === tag);
    if (tagMatches.length === 1) {
      return tagMatches[0];
    }
    if (tagMatches.length > 1) {
      if (styles.fontFamily) {
        const fontMatch = tagMatches.find(
          (p) => p.values.font === styles.fontFamily || styles.fontFamily.includes(p.name)
        );
        if (fontMatch) return fontMatch;
      }
      return tagMatches[0];
    }
  }

  return null;
}

function escapeJsxPlainText(text: string): string {
  return text
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\{/g, '&#123;')
    .replace(/\}/g, '&#125;');
}

/** One breakpoint's overrides of one ingested node, keyed by the RAW breakpoint key. */
interface ResponsiveOverride {
  nodeId: string;
  breakpoint: string;
  styles: Record<string, string>;
}

/** Collect the `responsive` overrides of every node in the ingested tree. */
function collectResponsiveOverrides(nodes: IngestedNode[]): ResponsiveOverride[] {
  const overrides: ResponsiveOverride[] = [];
  function walk(node: IngestedNode) {
    if (node.responsive) {
      for (const [breakpoint, styles] of Object.entries(node.responsive)) {
        if (!styles || Object.keys(styles).length === 0) continue;
        const flat: Record<string, string> = {};
        for (const [k, v] of Object.entries(styles)) flat[k] = String(v);
        overrides.push({ nodeId: node.id, breakpoint, styles: flat });
      }
    }
    if (node.children) {
      for (const child of node.children) walk(child);
    }
  }
  for (const n of nodes) walk(n);
  return overrides;
}

/** The viewports a fragment's breakpoint keys may resolve to: the target page's
 *  own viewports, plus the standard desktop/tablet/mobile set for any the page
 *  does not declare yet (the insert declares them before applying overrides). */
function responsiveBreakpointCandidates(viewports: ViewportConfig[]): ViewportConfig[] {
  const candidates = [...viewports];
  for (const stdVp of DEFAULT_VIEWPORTS) {
    const declared = viewports.some(
      (v) =>
        v.id.toLowerCase() === stdVp.id.toLowerCase() ||
        v.label.toLowerCase() === stdVp.name.toLowerCase() ||
        v.width === stdVp.width ||
        v.designWidth === stdVp.width
    );
    if (!declared) candidates.push({ id: stdVp.id, label: stdVp.name, width: stdVp.width, isPrimary: false, order: 0, x: 0, y: 0 });
  }
  return candidates;
}

/** Resolve a raw `responsive` breakpoint key to the width its band is keyed by
 *  (the viewport's stored `width`): a viewport id or label, case-insensitive,
 *  the `md`/`sm` aliases, or a pixel width naming the viewport's band top or
 *  drawn start. Unlike resolveBreakpointWidth there is no default — a key that
 *  names no viewport returns undefined so the caller can report and skip it. */
function resolveResponsiveBreakpointWidth(
  breakpoint: string,
  candidates: ViewportConfig[],
  code: string,
  snapshot: Snapshot
): number | undefined {
  const trimmed = breakpoint.trim();
  if (/^-?\d+(?:\.\d+)?(?:px)?$/i.test(trimmed)) {
    const parsed = Number.parseFloat(trimmed);
    const matched = candidates.find((v) => v.width === parsed || v.designWidth === parsed);
    return matched ? matched.width : undefined;
  }
  const lower = trimmed.toLowerCase();
  const canonical = BREAKPOINT_ALIASES[lower] ?? lower;
  const known = candidates.some(
    (v) => v.id.toLowerCase() === canonical || (v.label ?? '').toLowerCase() === canonical
  );
  if (!known) return undefined;
  return resolveBreakpointWidth(canonical, code, snapshot);
}

/** Ensure the page's @canvas block declares the standard viewports (desktop,
 *  tablet, mobile). Pages that already declare viewports are always completed;
 *  a page with no block or an empty list is only given one when `force` is set
 *  (a fragment that carried `responsive` overrides needs the tiles). */
function ensureStandardViewportsInCode(code: string, force: boolean): string {
  const canvas = parseCanvasConfig(code);
  const hasViewports = Boolean(canvas?.viewports && canvas.viewports.length > 0);
  if (!hasViewports && !force) return code;

  let viewports: ViewportConfig[] = hasViewports ? [...canvas!.viewports] : defaultViewports({ single: true });
  let positions = hasViewports ? { ...canvas!.positions } : defaultPositions(viewports);
  let changed = false;

  const startModel = isStartModelLadder(viewports);
  const primaryVp = viewports.find((v) => v.isPrimary) ?? viewports[0];
  const standardViewports: Array<{ id: string; label: string; width: number; designWidth?: number }> = startModel
    ? defaultViewports().map((vp) =>
        vp.id === 'tablet' && primaryVp && primaryVp.width > (vp.designWidth ?? vp.width)
          ? { id: vp.id, label: vp.label, width: primaryVp.width - 1, designWidth: vp.designWidth }
          : { id: vp.id, label: vp.label, width: vp.width, ...(vp.designWidth ? { designWidth: vp.designWidth } : {}) },
      )
    : DEFAULT_VIEWPORTS.map((vp) => ({ id: vp.id, label: vp.name, width: vp.width }));

  for (const stdVp of standardViewports) {
    const exists = viewports.some(
      (v) =>
        v.id.toLowerCase() === stdVp.id.toLowerCase() ||
        v.label.toLowerCase() === stdVp.label.toLowerCase() ||
        v.width === stdVp.width ||
        v.designWidth === stdVp.width ||
        (stdVp.designWidth !== undefined && (v.designWidth === stdVp.designWidth || v.width === stdVp.designWidth)),
    );
    if (!exists) {
      const rightmost = viewports.reduce((right, v) => {
        const pos = positions[v.id] ?? { x: 0, y: 0 };
        const renderedW = v.designWidth ?? v.width;
        return Math.max(right, pos.x + renderedW);
      }, 0);

      const added: ViewportConfig = {
        id: stdVp.id,
        label: stdVp.label,
        width: stdVp.width,
        ...(stdVp.designWidth !== undefined ? { designWidth: stdVp.designWidth } : {}),
        isPrimary: false,
        order: Math.max(-1, ...viewports.map((v) => v.order ?? 0)) + 1,
        x: rightmost + VIEWPORT_GAP,
        y: 0,
      };
      viewports.push(added);
      positions[stdVp.id] = { x: added.x, y: added.y };
      changed = true;
    }
  }

  if (changed) {
    return updateCanvasConfigInCode(code, { viewports, positions });
  }
  return code;
}

/** Write the fragment's `responsive` overrides as per-node @media bands. The
 *  bands are keyed by the resolved viewport width and bounded with the page's
 *  own viewport widths, exactly like a panel write on a replica. Keys that
 *  name no viewport are reported and skipped. */
function applyResponsiveOverridesInCode(
  code: string,
  overrides: ResponsiveOverride[],
  snapshot: Snapshot,
  reporter: IngestionReporter
): string {
  if (overrides.length === 0) return code;
  const viewports = resolveProjectViewports(code, snapshot);
  const viewportWidths = [...new Set(viewports.map((v) => v.width))].sort((a, b) => b - a);
  const candidates = responsiveBreakpointCandidates(viewports);

  let nextCode = code;
  let applied = 0;
  for (const override of overrides) {
    const width = resolveResponsiveBreakpointWidth(override.breakpoint, candidates, code, snapshot);
    if (width === undefined) {
      reporter.recordIssue(
        'UNRESOLVED_RESPONSIVE_BREAKPOINT',
        [override.nodeId, override.breakpoint],
        `responsive key "${override.breakpoint}" on node "${override.nodeId}" matches no viewport of the page; its styles were skipped.`
      );
      continue;
    }
    nextCode = updateContainerQueryStyle(nextCode, override.nodeId, width, override.styles, { viewportWidths });
    applied++;
  }

  if (applied > 0) {
    trace.action('fragments.insert:responsive-overrides', { applied, skipped: overrides.length - applied, viewportWidths });
  }
  return nextCode;
}

/** Convert IngestedNode to generator AddNodeDef recursively */
function ingestedToNodeDef(
  node: IngestedNode,
  presets: TypoPreset[] = [],
  responsiveRulesMap: Map<string, string[]> = new Map()
): AddNodeDef {
  const styles: Record<string, string> = {};
  if (node.styles) {
    for (const [k, v] of Object.entries(node.styles)) {
      styles[k] = String(v);
    }
  }

  // Revyme Invariant: Newly inserted styled nodes must carry explicit position
  // to avoid dropping out of flow or leaking master absolute styles.
  const isSvgChild = SVG_SHAPE_TAGS.has(node.tag);
  if (!styles.position && !isSvgChild) {
    styles.position = 'relative';
  }

  // MINMAX_SIZE_UNIT: size panel min/max fields only accept concrete px or % values
  for (const dim of ['minWidth', 'maxWidth', 'minHeight', 'maxHeight']) {
    if (styles[dim] && styles[dim].includes('var(--dp-spacing-max)')) {
      styles[dim] = styles[dim].replace(/var\(--dp-spacing-max\)/g, '1360px');
    }
  }

  const attrs: Record<string, string> = {};
  if (node.props) {
    for (const [k, v] of Object.entries(node.props)) {
      if (k === 'data-id' || k === 'style' || k === 'data-name') continue;
      attrs[k] = String(v);
    }
  }

  // Resolve and bind typography preset (SSOT)
  const matchedPreset = resolvePresetForNode(node, attrs, styles, presets);
  if (matchedPreset) {
    // Strip temporary preset attributes from node attrs
    delete attrs['preset'];
    delete attrs['data-typography-preset'];
    delete attrs['typographyPreset'];
    delete attrs['typography'];

    const cleanName = matchedPreset.name;
    const hadExplicitFontSize = Boolean(styles.fontSize && !styles.fontSize.startsWith('var(--typo-'));
    // Preserve explicit inline typography overrides (e.g. color: 'var(--color-accent)')
    // when binding a preset via fontFamily token or preset="..." attribute.
    if (!styles.fontFamily) styles.fontFamily = `var(--typo-${cleanName}-font)`;
    if (!styles.fontSize) styles.fontSize = `var(--typo-${cleanName}-size)`;
    if (!styles.fontWeight) styles.fontWeight = `var(--typo-${cleanName}-weight)`;
    if (!styles.color) styles.color = `var(--typo-${cleanName}-color)`;
    if (!styles.lineHeight) styles.lineHeight = `var(--typo-${cleanName}-line-height)`;
    if (!styles.letterSpacing) styles.letterSpacing = `var(--typo-${cleanName}-spacing)`;
    if (!styles.textTransform) styles.textTransform = `var(--typo-${cleanName}-transform)`;
    if (!styles.textDecoration) styles.textDecoration = `var(--typo-${cleanName}-decoration)`;
    if (!styles.textShadow) styles.textShadow = `var(--typo-${cleanName}-shadow)`;

    if (matchedPreset.values['stroke-width']) {
      if (!styles.WebkitTextStrokeWidth) styles.WebkitTextStrokeWidth = `var(--typo-${cleanName}-stroke-width)`;
      if (!styles.WebkitTextStrokeColor) styles.WebkitTextStrokeColor = `var(--typo-${cleanName}-stroke-color)`;
      delete styles.WebkitTextStroke;
    }

    // Collect responsive tiers if present (skip when node explicitly specifies its own fontSize)
    if (!hadExplicitFontSize && (matchedPreset.responsiveTiers.md?.size || matchedPreset.responsiveTiers.sm?.size)) {
      const minDefault = Number(matchedPreset.values['min-default'] || 1200);
      const minMd = Number(matchedPreset.values['min-md'] || 600);
      const rules: string[] = [];
      if (matchedPreset.responsiveTiers.md?.size) {
        rules.push(
          `@media (max-width: ${minDefault - 1}px) { [data-id="${node.id}"] { font-size: var(--typo-${cleanName}-size-md) !important; } }`
        );
      }
      if (matchedPreset.responsiveTiers.sm?.size) {
        rules.push(
          `@media (max-width: ${minMd - 1}px) { [data-id="${node.id}"] { font-size: var(--typo-${cleanName}-size-sm) !important; } }`
        );
      }
      if (rules.length > 0) {
        responsiveRulesMap.set(node.id, rules);
      }
    }
  }

  // Pin absolute nodes explicitly per Oracle rule PIN_ABSOLUTE_NODE
  if (styles.position === 'absolute' && !attrs['data-pinned']) {
    attrs['data-pinned'] = 'true';
  }

  // Ensure form elements satisfy Oracle rules (destination and field naming)
  const lowerTag = node.tag.toLowerCase();
  if (lowerTag === 'form' || lowerTag === 'motion.form') {
    if (!attrs['data-form']) {
      attrs['data-form'] = '{"sendTo":[{"id":"default","type":"email","recipient":"team@example.com","subject":"New Form Submission"}]}';
    }
  }

  if (
    lowerTag === 'input' ||
    lowerTag === 'textarea' ||
    lowerTag === 'select' ||
    lowerTag === 'motion.input' ||
    lowerTag === 'motion.textarea' ||
    lowerTag === 'motion.select'
  ) {
    if (!attrs['name']) {
      attrs['name'] = (node.props?.name as string) || (node.props?.type as string) || (node.props?.id as string) || 'field';
    }
  }

  // Oracle PAGE_LINK_NOT_NEXTLINK: a navigating link on a page must be Next.js <Link>
  let tag = node.tag;
  if (tag === 'a' && (attrs.href !== undefined || node.props?.href !== undefined)) {
    tag = 'Link';
  }

  const children: AddNodeDef[] = [];
  if (node.children && node.children.length > 0) {
    for (const child of node.children) {
      children.push(ingestedToNodeDef(child, presets, responsiveRulesMap));
    }
  }

  return {
    id: node.id,
    type: tag,
    name: node.name || (node.props?.['data-name'] as string) || (tag.charAt(0).toUpperCase() + tag.slice(1)),
    styles,
    attrs: Object.keys(attrs).length > 0 ? attrs : undefined,
    textContent: node.text ? escapeJsxPlainText(node.text) : undefined,
    children: children.length > 0 ? children : undefined,
  };
}

/** Collect all node IDs generated/used in the ingested tree */
function collectNodeIds(nodes: IngestedNode[]): string[] {
  const ids: string[] = [];
  function walk(n: IngestedNode) {
    ids.push(n.id);
    if (n.children) {
      for (const c of n.children) walk(c);
    }
  }
  for (const n of nodes) walk(n);
  return ids;
}

/** Collect all form node IDs generated/used in the ingested tree */
function collectFormIds(nodes: IngestedNode[]): string[] {
  const formIds: string[] = [];
  function walk(n: IngestedNode) {
    const t = n.tag.toLowerCase();
    if (t === 'form' || t === 'motion.form') {
      formIds.push(n.id);
    }
    if (n.children) {
      for (const c of n.children) walk(c);
    }
  }
  for (const n of nodes) walk(n);
  return formIds;
}

export const fragmentsInsertInputSchema = z.object({
  targetFile: z.string().optional().describe('Target page file path (defaults to page.client.tsx or primary page)'),
  filePath: z.string().optional().describe('Alias for targetFile'),
  parentId: z.string().min(1).optional().describe('Parent container data-id to insert fragment into (e.g. "root"). Optional when targetId is provided.'),
  targetId: z.string().min(1).optional().describe('Reference node data-id for relative placement (used with "where").'),
  where: z.enum(['before', 'after', 'prepend', 'append', 'inside']).optional().describe('Placement relative to targetId (or inside parentId): "before" / "after" sibling of targetId, or "prepend" / "append" / "inside" container.'),
  fragment: z.string().min(1).describe('JSX fragment string containing HTML tags and/or Design Components. Standard CSS units (px, rem, em, %, clamp()) and native lists (ul/ol/li) are supported and auto-healed on ingestion. A `responsive={{ tablet: {…}, mobile: {…} }}` attribute on any element writes per-breakpoint style overrides (keys: viewport id/label, md/sm, or a pixel width).'),
  css: z.string().optional().describe('Optional unlayered CSS class rules or keyframes to merge cleanly into app/globals.css (default) or the target page <style> block.'),
  cssTarget: z.enum(['globals', 'page']).optional().describe('Destination for optional css payload: "globals" (app/globals.css, default) or "page" (page <style> block).'),
  insertIndex: z.number().int().nonnegative().optional().describe('Zero-based child index to insert at (appends at end if omitted)'),
});

export const fragmentsInsertOperation: Operation<
  z.infer<typeof fragmentsInsertInputSchema>,
  {
    rootId: string;
    insertedIds: string[];
    targetFile: string;
    changes: FileChange[];
    /** Non-blocking ingestion issues (skipped `responsive` values or breakpoint keys). */
    warnings: Issue[];
  }
> = {
  name: 'fragments.insert',
  description: 'Insert a semantic JSX fragment (HTML elements and/or Design Components) into a container or relative to targetId ("before", "after", "prepend", "append", "inside"). Automatically mints data-ids and auto-heals inline styles for one-shot Oracle compliance.',
  category: 'fragments',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T07',
  inputSchema: fragmentsInsertInputSchema,
  async execute(snapshot, input) {
    const targetFilePath = input.targetFile || input.filePath;
    const { path, code: initialCode } = getTargetFile(snapshot, targetFilePath);
    let targetCode = initialCode;

    const existingNodes = parseJSXToNodes(targetCode);

    let resolvedParentId: string;
    let insertBeforeId: string | undefined;
    let initialIndex: number | undefined = input.insertIndex;
    let needsResequence = false;

    if (input.targetId) {
      const targetNode = existingNodes.get(input.targetId);
      if (!targetNode) {
        throw new Error(`TARGET_NOT_FOUND: Target node "${input.targetId}" not found in "${path}"`);
      }
      const where = input.where ?? (input.parentId ? 'after' : 'inside');
      if (where === 'before' || where === 'after') {
        const parentId = targetNode.parentId || input.parentId;
        if (!parentId || !existingNodes.has(parentId)) {
          throw new Error(`PARENT_NOT_FOUND: Cannot insert "${where}" node "${input.targetId}" without a valid parent in "${path}"`);
        }
        resolvedParentId = parentId;
        const parentNode = existingNodes.get(parentId)!;
        const targetIdx = parentNode.children.indexOf(input.targetId);
        if (where === 'before') {
          insertBeforeId = input.targetId;
          initialIndex = undefined;
        } else {
          insertBeforeId =
            targetIdx !== -1 && targetIdx + 1 < parentNode.children.length
              ? parentNode.children[targetIdx + 1]
              : undefined;
          initialIndex = undefined;
        }
        needsResequence = true;
      } else if (where === 'prepend') {
        resolvedParentId = input.targetId;
        initialIndex = 0;
        needsResequence = true;
      } else {
        resolvedParentId = input.targetId;
        if (initialIndex !== undefined) needsResequence = true;
      }
    } else {
      if (!input.parentId) {
        throw new Error('PARENT_NOT_FOUND: Either "parentId" or "targetId" must be provided for fragments.insert');
      }
      if (!existingNodes.has(input.parentId)) {
        throw new Error(`PARENT_NOT_FOUND: Parent node "${input.parentId}" not found in "${path}"`);
      }
      if (input.where === 'before' || input.where === 'after') {
        throw new Error(`TARGET_REQUIRED: Placement "where: '${input.where}'" requires "targetId"`);
      }
      resolvedParentId = input.parentId;
      if (input.where === 'prepend') {
        initialIndex = 0;
        needsResequence = true;
      } else if (initialIndex !== undefined) {
        needsResequence = true;
      }
    }

    const idManager = new IdManager(existingNodes.keys());
    const reporter = new IngestionReporter();
    const ingestedNodes = ingestJSXNodes(input.fragment, idManager, {}, reporter);

    if (ingestedNodes.length === 0) {
      const issues = reporter.getIssues().map((i) => i.message).join('; ');
      throw new Error(`INVALID_FRAGMENT: Failed to parse JSX fragment. ${issues || 'No valid root JSX elements found.'}`);
    }

    // A fragment that carries `responsive` overrides needs the standard tiles:
    // declare them BEFORE the nodes are added so the bands are keyed and
    // bounded by the widths the page ends up with.
    const responsiveOverrides = collectResponsiveOverrides(ingestedNodes);
    if (responsiveOverrides.length > 0) {
      targetCode = ensureStandardViewportsInCode(targetCode, true);
    }

    const changes: FileChange[] = [];

    // Resolve component tags used inside the fragment
    const compTags = collectComponentTags(ingestedNodes);
    for (const tag of compTags) {
      // Check for Next.js framework components first
      if (FRAMEWORK_COMPONENTS[tag]) {
        const fw = FRAMEWORK_COMPONENTS[tag];
        targetCode = ensureNamedImport(targetCode, fw.module, [], { ensureDefault: fw.defaultSpec });
        continue;
      }

      const compPath = `components/${tag}.tsx`;
      const compExists = snapshot.files.has(compPath) || snapshot.files.has(`src/${compPath}`);

      if (!compExists) {
        const builtIn = BUILT_IN_COMPONENTS.find(([p]) => p === compPath);
        if (builtIn) {
          changes.push({
            path: builtIn[0],
            beforeHash: null,
            content: builtIn[1],
          });
        } else {
          throw new Error(
            `COMPONENT_NOT_FOUND: Component "<${tag}>" referenced in JSX fragment was not found in "components/". ` +
            `Create it first using "components.create" or "codeFiles.submit", or use standard HTML tags.`
          );
        }
      }

      targetCode = ensureComponentImport(targetCode, tag);
    }

    // Ensure framer-motion import if motion tags are present
    if (input.fragment.includes('<motion.')) {
      targetCode = ensureNamedImport(targetCode, 'framer-motion', ['motion']);
    }

    const globalsCSS = snapshot.files.get('app/globals.css') ?? '';
    const typographyPresets = groupTypographyPresets(parsePresetTokens(globalsCSS));
    const responsiveRulesMap = new Map<string, string[]>();

    // Insert nodes sequentially into resolved parent
    let currentIndex = initialIndex;
    for (const node of ingestedNodes) {
      const nodeDef = ingestedToNodeDef(node, typographyPresets, responsiveRulesMap);
      targetCode = addNodeInCode(targetCode, resolvedParentId, nodeDef, currentIndex, insertBeforeId);
      if (currentIndex !== undefined) {
        currentIndex++;
      }
    }

    targetCode = ensureFlowChildOrder(targetCode, resolvedParentId, needsResequence);

    // Per-breakpoint overrides authored as `responsive={{ … }}` → @media bands
    targetCode = applyResponsiveOverridesInCode(targetCode, responsiveOverrides, snapshot, reporter);

    // Wire submit handlers on any inserted forms and ensure the relay route exists
    const formIds = collectFormIds(ingestedNodes);
    if (formIds.length > 0) {
      for (const fId of formIds) {
        targetCode = wireFormSubmitInCode(targetCode, fId);
      }
      if (!snapshot.files.has(FORM_ROUTE_PATH)) {
        changes.push({
          path: FORM_ROUTE_PATH,
          beforeHash: null,
          content: FORM_ROUTE_CONTENT,
        });
      }
    }

    if (responsiveRulesMap.size > 0) {
      for (const [nodeId, rules] of responsiveRulesMap.entries()) {
        targetCode = upsertTypographyResponsiveBlock(targetCode, nodeId, rules.join('\n'));
      }
    }

    // Ensure canvas declared viewports cover standard responsive breakpoints (tablet 810, mobile 390)
    // if the page includes responsive styles/rules. Pages that already declare
    // viewports are always completed; a `responsive` fragment forced this above.
    if (responsiveOverrides.length === 0) {
      targetCode = ensureStandardViewportsInCode(targetCode, false);
    }

    if (input.css && input.css.trim()) {
      const cssDest = input.cssTarget ?? 'globals';
      if (cssDest === 'page') {
        targetCode = mergeCssIntoPageCode(targetCode, input.css);
      } else {
        const nextGlobals = mergeUnlayeredCssIntoTarget(globalsCSS, input.css);
        if (nextGlobals !== globalsCSS) {
          changes.push({
            path: 'app/globals.css',
            beforeHash: null,
            content: nextGlobals,
          });
        }
      }
    }

    changes.unshift({
      path,
      beforeHash: null,
      content: targetCode,
    });

    return {
      rootId: ingestedNodes[0].id,
      insertedIds: collectNodeIds(ingestedNodes),
      targetFile: path,
      changes,
      // Non-blocking: an unparseable `responsive` value or a breakpoint key that
      // names no viewport is skipped and reported here, never a plan issue.
      warnings: reporter.getIssues(),
    };
  },
};

defaultRegistry.register(fragmentsInsertOperation);
defaultRegistry.registerAlias('fragment.insert', 'fragments.insert');
defaultRegistry.registerAlias('fragments.create', 'fragments.insert');
defaultRegistry.registerAlias('sections.insertFragment', 'fragments.insert');

export const fragmentsReplaceInputSchema = z.object({
  targetFile: z.string().optional().describe('Target page file path (defaults to page.client.tsx or primary page)'),
  filePath: z.string().optional().describe('Alias for targetFile'),
  targetId: z.string().min(1).describe('Existing node data-id to atomically replace in place'),
  fragment: z.string().min(1).describe('Replacement JSX fragment string (HTML tags and/or Design Components). Auto-healed on ingestion.'),
  css: z.string().optional().describe('Optional unlayered CSS class rules or keyframes to merge cleanly into app/globals.css (default) or the target page <style> block.'),
  cssTarget: z.enum(['globals', 'page']).optional().describe('Destination for optional css payload: "globals" (app/globals.css, default) or "page" (page <style> block).'),
});

export const fragmentsReplaceOperation: Operation<
  z.infer<typeof fragmentsReplaceInputSchema>,
  {
    rootId: string;
    insertedIds: string[];
    replacedId: string;
    targetFile: string;
    changes: FileChange[];
    warnings: Issue[];
  }
> = {
  name: 'fragments.replace',
  description: 'Atomically replace an existing node (identified by targetId) in place with a new JSX fragment, preserving sibling position and cleaning up old node styles/hooks.',
  category: 'fragments',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T07',
  inputSchema: fragmentsReplaceInputSchema,
  async execute(snapshot, input, context) {
    const targetFilePath = input.targetFile || input.filePath;
    const { path, code: initialCode } = getTargetFile(snapshot, targetFilePath);
    const existingNodes = parseJSXToNodes(initialCode);
    const targetNode = existingNodes.get(input.targetId);

    if (!targetNode) {
      throw new Error(`TARGET_NOT_FOUND: Target node "${input.targetId}" not found in "${path}"`);
    }

    const parentId = targetNode.parentId;
    if (!parentId || !existingNodes.has(parentId)) {
      throw new Error(`PARENT_NOT_FOUND: Cannot replace root node "${input.targetId}" without a parent container in "${path}"`);
    }

    const insertResult = await fragmentsInsertOperation.execute(
      snapshot,
      {
        targetFile: path,
        parentId,
        targetId: input.targetId,
        where: 'before',
        fragment: input.fragment,
        ...(input.css !== undefined ? { css: input.css } : {}),
        ...(input.cssTarget !== undefined ? { cssTarget: input.cssTarget } : {}),
      },
      context
    );

    const updatedChanges = insertResult.changes.map((change) => {
      if (change.path !== path || change.content === null) return change;
      let nextContent = removeNodeInCode(change.content, input.targetId);
      nextContent = ensureFlowChildOrder(nextContent, parentId, true);
      return {
        ...change,
        content: nextContent,
      };
    });

    return {
      rootId: insertResult.rootId,
      insertedIds: insertResult.insertedIds,
      replacedId: input.targetId,
      targetFile: path,
      changes: updatedChanges,
      warnings: insertResult.warnings,
    };
  },
};

defaultRegistry.register(fragmentsReplaceOperation);
defaultRegistry.registerAlias('fragment.replace', 'fragments.replace');

const PAGE_STYLE_BLOCK_REGEX = /(<style\b[^>]*>\s*\{[`'])([\s\S]*?)([`']\}\s*<\/style>)/s;

function stripEmptyAtBlocks(css: string): string {
  let current = css;
  let changed = true;
  while (changed) {
    changed = false;
    current = current.replace(/@(?:media|layer)\b[^{;]*\{([^{}]*)\}/gi, (full, inner: string) => {
      if (inner.replace(/\/\*[\s\S]*?\*\//g, '').trim() === '') {
        changed = true;
        return '';
      }
      return full;
    });
  }
  return current;
}

function mergeUnlayeredCssIntoTarget(existingCss: string, incomingCss: string): string {
  const parsedRules = parseCssClassRules(incomingCss, '__fragment__', 'globals');
  let nextCss = existingCss;

  for (const rule of parsedRules) {
    const cleanStyles: Record<string, string> = {};
    for (const [k, v] of Object.entries(rule.styles)) {
      cleanStyles[k] = v.replace(/\s*!important\s*$/i, '').trim();
    }
    nextCss = updateClassRuleInCode(nextCss, rule.selector, cleanStyles, {
      ...(rule.mediaMaxWidth !== undefined ? { mediaMaxWidth: rule.mediaMaxWidth } : {}),
    });
  }

  // Extract any non-class CSS (e.g., @keyframes, :root, element rules) cleanly.
  let remainder = incomingCss;
  const byEndDesc = [...parsedRules].sort((a, b) => b.range.start - a.range.start);
  for (const rule of byEndDesc) {
    remainder = remainder.slice(0, rule.range.start) + remainder.slice(rule.range.end);
  }
  remainder = stripEmptyAtBlocks(remainder);

  if (remainder.replace(/\/\*[\s\S]*?\*\//g, '').trim().length > 0) {
    const trimmedRemainder = remainder.trim().replace(/\s*!important\b/gi, '');
    if (trimmedRemainder && !nextCss.includes(trimmedRemainder)) {
      nextCss = nextCss.trim().length > 0
        ? `${nextCss.replace(/\s+$/, '')}\n\n${trimmedRemainder}\n`
        : `${trimmedRemainder}\n`;
    }
  }

  return nextCss;
}

function mergeCssIntoPageCode(pageCode: string, incomingCss: string): string {
  const match = PAGE_STYLE_BLOCK_REGEX.exec(pageCode);
  if (match) {
    const [fullMatch, prefix, existingCSS, suffix] = match;
    const nextCSS = mergeUnlayeredCssIntoTarget(existingCSS, incomingCss);
    if (nextCSS === existingCSS) return pageCode;
    return (
      pageCode.slice(0, match.index) +
      prefix +
      nextCSS +
      suffix +
      pageCode.slice(match.index + fullMatch.length)
    );
  }

  const nextCSS = mergeUnlayeredCssIntoTarget('', incomingCss);
  if (!nextCSS.trim()) return pageCode;

  const retIdx = pageCode.search(/\breturn\s*[(<]/);
  const idIdx = pageCode.indexOf('data-id="', retIdx === -1 ? 0 : retIdx);
  if (idIdx !== -1) {
    const gt = findTagClose(pageCode, idIdx);
    if (gt !== -1 && pageCode[gt - 1] !== '/') {
      return pageCode.slice(0, gt + 1) + `\n  <style>{\`\n${nextCSS}\`}</style>` + pageCode.slice(gt + 1);
    }
  }
  const rootCloseMatch = pageCode.match(/\}\}>\s*\n/);
  if (!rootCloseMatch || rootCloseMatch.index === undefined) return pageCode;
  const insertIdx = rootCloseMatch.index + rootCloseMatch[0].length;
  return pageCode.slice(0, insertIdx) + `  <style>{\`\n${nextCSS}\`}</style>\n` + pageCode.slice(insertIdx);
}
