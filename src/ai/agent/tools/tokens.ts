// src/ai/agent/tools/tokens.ts
//
// Design tokens and typography presets (audit §6 G3, G4). The agent could
// UPDATE a token that existed and nothing else: no way to create one (so it
// hard-coded hex per node), remove one, give one a dark value, load a web
// font, or make a text style. Every write here is the MCP bridge's / the
// panel's own sequence over the same mutations — `addPresetToken`,
// `updatePresetToken`, `setDarkTokenValue`, `createDefaultTypoTokens`, the
// TypographyPresetControl's apply — so the agent's tokens are the user's tokens.

import { z } from 'zod';
import { getDefaultStore } from 'jotai';
import type { AgentTool, AgentToolResult } from '@/ai/agent';
import { queueToolMutation, flushTool, getToolNodes, isBranchedRun } from '@/ai/agent/workspace';
import { projectFS, projectVersionAtom } from '@/code/project/project-fs';
import { getPresetTokens, ensureGoogleFontImport, getDarkTokenValue } from '@/code/project/preset-ops';
import { scanPresetUsage } from '@/code/stores/preset-store';
import { refreshCanvasTokens } from '@/canvas/node-ops';
import {
  TYPO_SUFFIXES, presetApplyStyles, findTypoToken, RESPONSIVE_PROPS, createDefaultTypoTokens, groupTypoTokens, getTypoTag, getTypoTokenValue,
} from '@/editor/tools/typography-utils';
import type { PresetToken } from '@/shared/types';
import { trace } from '@/shared/debug-trace';
import { validateDimensionPresetTokenWrite } from '@/shared/dimension-presets';

const store = getDefaultStore();

function ok(data: unknown): AgentToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}
function fail(message: string): AgentToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true };
}

const CATEGORIES = ['color', 'typography', 'spacing', 'margin', 'radius', 'shadow', 'border', 'image', 'video', 'other'] as const;
const TOKEN_NAME_RE = /^[a-z][a-z0-9-]*$/;

/** The category a name's prefix implies (`color-brand` → color), as the
 *  tokens panel groups them. */
export function categoryFromName(name: string): PresetToken['category'] | null {
  const m = /^(color|typo|space|margin|radius|shadow|border|image|video)-/.exec(name);
  if (!m) return null;
  return ({ typo: 'typography', space: 'spacing' } as Record<string, PresetToken['category']>)[m[1]] ?? (m[1] as PresetToken['category']);
}

function bump(): void {
  refreshCanvasTokens();
  store.set(projectVersionAtom, (v) => v + 1);
}

export const createTokenTool: AgentTool = {
  name: 'create_token',
  description:
    'Create a design token (a CSS variable in the project\'s presets) — or update it if it exists. Name it kebab-case with its category prefix so it groups in the panel: color-accent, space-section, radius-card, shadow-soft, typo-… ' +
    'Dimension preset values (space-/margin-/radius-) must use px; Margin also supports auto. clamp() is reserved for typography preset tokens. ' +
    'Then use it as var(--name) in styles, so one change follows everywhere. Optional dark_value for dark mode. get_design_tokens lists what exists.',
  inputSchema: {
    name: z.string().describe('kebab-case with category prefix, e.g. "color-accent"'),
    value: z.string().describe('the CSS value, e.g. "#f97316", "24px", "0px 8px 24px rgba(0,0,0,0.12)"'),
    category: z.enum(CATEGORIES).optional().describe('defaults to what the prefix implies'),
    label: z.string().optional().describe('display name in the panel'),
    dark_value: z.string().optional().describe('value in dark mode'),
  },
  category: 'semantic',
  async execute(args, ctx) {
    const name = String(args.name).replace(/^--/, '').trim();
    if (!TOKEN_NAME_RE.test(name)) return fail(`Invalid token name "${name}" — kebab-case only, prefixed with its category (color-/typo-/space-/radius-/shadow-/border-).`);
    const value = String(args.value ?? '').trim();
    if (!value) return fail('A token needs a value.');
    if (isBranchedRun(ctx)) return fail('Tokens are project-wide and are written on the active branch only — run unbranched.');
    const existingTokens = getPresetTokens();
    const existingToken = existingTokens.find((token) => token.name === name);
    const suppliedCategory = args.category as PresetToken['category'] | undefined;
    const validation = validateDimensionPresetTokenWrite(name, value, suppliedCategory, existingTokens);
    if (validation.error) {
      trace.error('agent-tool:create_token:reject-dimension', {
        category: validation.category, tokenName: name, reason: validation.error,
      });
      return fail(`Invalid ${validation.category} preset token "${name}": ${validation.error}`);
    }
    const category = suppliedCategory ?? existingToken?.category ?? validation.category ?? categoryFromName(name) ?? 'other';
    const existing = new Set(existingTokens.map((t) => t.name));
    ctx.ensureCheckpoint();
    if (existing.has(name)) queueToolMutation(ctx, { type: 'updatePresetToken', name, value });
    else queueToolMutation(ctx, { type: 'addPresetToken', token: { name, value, category, ...(args.label ? { label: String(args.label) } : {}) } });
    if (args.dark_value) queueToolMutation(ctx, { type: 'setDarkTokenValue', tokenName: name, darkValue: String(args.dark_value).trim() });
    flushTool(ctx);
    bump();
    trace.action('agent-tool:create_token', { name, category, created: !existing.has(name) });
    return ok({ name, value, category, use_as: `var(--${name})`, created: !existing.has(name) });
  },
};

export const removeTokenTool: AgentTool = {
  name: 'remove_token',
  description: 'Delete a design token. Refused while any element still uses it (a dead var() reference paints nothing) — the reply says where; rebind those first.',
  inputSchema: { name: z.string() },
  category: 'semantic',
  async execute(args, ctx) {
    const name = String(args.name).replace(/^--/, '').trim();
    if (!getPresetTokens().some((t) => t.name === name)) return fail(`No token "${name}". get_design_tokens lists them.`);
    if (isBranchedRun(ctx)) return fail('Tokens are written on the active branch only — run unbranched.');
    const used = scanPresetUsage(projectFS.getSnapshot()).get(name);
    if (used?.length) {
      return fail(`"${name}" is still used by ${used.length} element(s) (e.g. ${used[0].filePath}${used[0].nodeId ? ` · ${used[0].nodeId}` : ''}). Rebind or restyle those first, then remove it.`);
    }
    ctx.ensureCheckpoint();
    queueToolMutation(ctx, { type: 'removePresetToken', name });
    flushTool(ctx);
    bump();
    return ok({ removed: name });
  },
};

export const setDarkTokenTool: AgentTool = {
  name: 'set_dark_token',
  description: 'Give an existing token its DARK-MODE value (`:root.dark`), e.g. color-surface → #0b0b0f. The light value is unchanged.',
  inputSchema: { name: z.string(), dark_value: z.string() },
  category: 'semantic',
  async execute(args, ctx) {
    const name = String(args.name).replace(/^--/, '').trim();
    if (!getPresetTokens().some((t) => t.name === name)) return fail(`No token "${name}". Create it first with create_token.`);
    if (isBranchedRun(ctx)) return fail('Tokens are written on the active branch only — run unbranched.');
    ctx.ensureCheckpoint();
    queueToolMutation(ctx, { type: 'setDarkTokenValue', tokenName: name, darkValue: String(args.dark_value).trim() });
    flushTool(ctx);
    bump();
    return ok({ name, dark_value: String(args.dark_value).trim() });
  },
};

const TYPO_TAGS = ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'span', 'label', 'li'] as const;

export const setTypographyPresetTool: AgentTool = {
  name: 'set_typography_preset',
  description:
    'Create or update a TYPOGRAPHY PRESET (a text style: "Heading", "Body") — one family of tokens the Text Style panel groups (font, weight, size, line-height, spacing, color, and optional responsive size-md / size-sm tiers). ' +
    'name is kebab-case ("heading", "body-large"); tag is the element it renders as; values are keyed by suffix: font, weight, size, line-height (unitless), spacing, color, transform, decoration, shadow, size-md, size-sm, line-height-md, line-height-sm, spacing-md, spacing-sm, min-default, min-md — plus an OPTIONAL text stroke: stroke-width (in em, e.g. "0.015em" — scales with the size on every breakpoint) and stroke-color. ' +
    'Then put it on text with apply_typography_preset. Never hand-write typo-* tokens — the family has to be built as a whole.',
  inputSchema: {
    name: z.string().describe('preset slug, kebab-case, e.g. "heading"'),
    tag: z.enum(TYPO_TAGS).optional().describe('element the preset renders as (default p)'),
    values: z.record(z.string(), z.string()).optional().describe('suffix → value overrides, e.g. {"size":"48px","weight":"700","line-height":"1.1","font":"Inter, sans-serif"}'),
  },
  category: 'semantic',
  async execute(args, ctx) {
    const name = String(args.name).replace(/^--/, '').replace(/^typo-/, '').trim();
    if (!TOKEN_NAME_RE.test(name)) return fail(`set_typography_preset needs a kebab-case name ("heading", "body-large") — got "${name}".`);
    const overrides = (args.values as Record<string, string> | undefined) ?? {};
    const valid = new Set<string>(TYPO_SUFFIXES);
    for (const k of Object.keys(overrides)) if (!valid.has(k)) return fail(`Unknown typography suffix "${k}". Valid: ${TYPO_SUFFIXES.join(', ')}.`);
    if (overrides['line-height'] && /px|em|rem|%/.test(overrides['line-height'])) return fail("line-height must be a unitless ratio ('1.2') — never px.");
    if (overrides['stroke-width'] && !/^\d*\.?\d+em$/.test(overrides['stroke-width'].trim())) return fail("stroke-width is in em ('0.015em') so it scales with the font size — never px.");
    if (isBranchedRun(ctx)) return fail('Presets are written on the active branch only — run unbranched.');
    const tag = String(args.tag ?? overrides.tag ?? 'p');
    const family = createDefaultTypoTokens(name, tag);
    for (const [suffix, value] of Object.entries(overrides)) {
      const tokenName = `typo-${name}-${suffix}`;
      const existing = family.find((t) => t.name === tokenName);
      if (existing) existing.value = String(value);
      else family.push({ name: tokenName, value: String(value), category: 'typography' });
    }
    if (overrides.font) ensureGoogleFontImport(String(overrides.font));
    const current = new Set(getPresetTokens().map((t) => t.name));
    // An existing preset GAINING a stroke: texts already using it hold no reference to the new tokens.
    const strokeAdded = current.has(`typo-${name}-font`) && !current.has(`typo-${name}-stroke-width`) && !!overrides['stroke-width'];
    ctx.ensureCheckpoint();
    for (const t of family) {
      if (current.has(t.name)) queueToolMutation(ctx, { type: 'updatePresetToken', name: t.name, value: t.value });
      else queueToolMutation(ctx, { type: 'addPresetToken', token: t });
    }
    flushTool(ctx);
    bump();
    trace.action('agent-tool:set_typography_preset', { name, tag, tokens: family.length });
    return ok({
      preset: name, tag, tokens: family.map((t) => ({ name: t.name, value: t.value })),
      next: strokeAdded
        ? 'the preset now has a text stroke — apply_typography_preset again on every text already using it (they hold no reference to the new stroke), and on any new text'
        : 'apply_typography_preset on each text node that should use it',
    });
  },
};

const RETAGGABLE = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'span', 'div', 'a', 'label', 'li']);

export const applyTypographyPresetTool: AgentTool = {
  name: 'apply_typography_preset',
  description:
    'Put a typography preset on a text element — the Text Style panel\'s apply: every bound property becomes var(--typo-<preset>-…), the element is retagged to the preset\'s tag (p → h2), and responsive tiers land as breakpoint rules. One call per node. get_design_tokens shows the presets (typography group).',
  inputSchema: { node_id: z.string(), preset: z.string().describe('preset slug, e.g. "heading"') },
  category: 'semantic',
  async execute(args, ctx) {
    const nodeId = String(args.node_id);
    const preset = String(args.preset).replace(/^--/, '').replace(/^typo-/, '').trim();
    const group = groupTypoTokens(getPresetTokens()).find((g) => g.name === preset);
    if (!group) {
      const names = groupTypoTokens(getPresetTokens()).map((g) => g.name);
      return fail(`No typography preset "${preset}".${names.length ? ` Presets: ${names.join(', ')}.` : ' Create one with set_typography_preset.'}`);
    }
    const node = getToolNodes(ctx).get(nodeId);
    if (!node) return fail(`No node "${nodeId}" in the active file.`);
    ctx.ensureCheckpoint();
    // Same patch as the Text Style panel's apply (stale other-preset refs + stroke shorthand cleared).
    const styles = presetApplyStyles(group, node.styles ?? {});
    queueToolMutation(ctx, { type: 'updateStyles', nodeId, styles });
    const presetTag = getTypoTag(group);
    const currentTag = (node.type || '').toLowerCase();
    if (presetTag !== currentTag && RETAGGABLE.has(currentTag)) queueToolMutation(ctx, { type: 'changeTag', nodeId, newTag: presetTag });
    queueToolMutation(ctx, { type: 'clearContainerStyles', nodeId });
    const minDefault = parseInt(getTypoTokenValue(group, 'min-default') || '1200', 10);
    const minMd = parseInt(getTypoTokenValue(group, 'min-md') || '600', 10);
    for (const { tier, maxWidth } of [{ tier: 'md', maxWidth: minDefault - 1 }, { tier: 'sm', maxWidth: minMd - 1 }]) {
      if (maxWidth <= 0) continue;
      const tierStyles: Record<string, string> = {};
      for (const [propSuffix, cssProp] of Object.entries(RESPONSIVE_PROPS)) {
        if (findTypoToken(group, `${propSuffix}-${tier}`)) tierStyles[cssProp] = `var(--typo-${group.name}-${propSuffix}-${tier})`;
      }
      if (Object.keys(tierStyles).length) queueToolMutation(ctx, { type: 'updateContainerStyle', nodeId, maxWidth, styles: tierStyles });
    }
    flushTool(ctx);
    return ok({ node_id: nodeId, preset: group.name, tag: presetTag, bound: Object.keys(styles) });
  },
};

export const setFontTool: AgentTool = {
  name: 'set_font',
  description:
    'Use a web font on an element — and actually LOAD it: a Google Font is imported into the project once (system fonts need nothing). Writes fontFamily on the node. For the whole site, prefer a typography preset with a `font` value (set_typography_preset), then apply it.',
  inputSchema: {
    node_id: z.string(),
    family: z.string().describe('font family, e.g. "Inter", "Playfair Display" — a Google Fonts name, or a system font'),
    fallback: z.string().optional().describe('generic fallback: sans-serif (default), serif, monospace'),
  },
  category: 'semantic',
  async execute(args, ctx) {
    const nodeId = String(args.node_id);
    const family = String(args.family).replace(/['"]/g, '').trim();
    if (!family) return fail('set_font needs a family.');
    if (!getToolNodes(ctx).has(nodeId)) return fail(`No node "${nodeId}" in the active file.`);
    const fallback = String(args.fallback ?? 'sans-serif');
    const value = /\s/.test(family) ? `'${family}', ${fallback}` : `${family}, ${fallback}`;
    ctx.ensureCheckpoint();
    if (!isBranchedRun(ctx)) ensureGoogleFontImport(value);
    queueToolMutation(ctx, { type: 'updateStyles', nodeId, styles: { fontFamily: value } });
    flushTool(ctx);
    bump();
    return ok({ node_id: nodeId, fontFamily: value, loaded: !isBranchedRun(ctx) });
  },
};

/** Re-theme the project's tokens in one call — the panel's own sequence
 *  (update / add token, set dark value) queued for every entry and flushed
 *  once, so it is one undo step. Everything is validated BEFORE the first
 *  mutation is queued: a rejected entry writes nothing. */
export const setTokensBatchTool: AgentTool = {
  name: 'set_tokens_batch',
  description:
    'Set many design tokens at once — re-theme the starter palette in one call instead of one create_token per colour. Same rules as create_token (kebab-case names with their category prefix; space-/margin-/radius- values in px) and the same result: every var(--name) follows at render. ' +
    'Pass the tokens get_design_tokens lists to change them; new names are created. An entry without dark_value keeps the dark value the token already has.',
  inputSchema: {
    tokens: z.array(z.object({
      name: z.string().describe('kebab-case with category prefix, e.g. "color-brand"'),
      value: z.string().describe('the CSS value, e.g. "#0ea5e9", "24px"'),
      dark_value: z.string().optional().describe('value in dark mode'),
      category: z.enum(CATEGORIES).optional().describe('defaults to what the prefix implies'),
    })).min(1).describe('1–60 tokens'),
  },
  category: 'semantic',
  async execute(args, ctx) {
    const entries = Array.isArray(args.tokens) ? args.tokens : [];
    if (entries.length === 0) return fail('set_tokens_batch needs at least one token in `tokens`.');
    if (entries.length > 60) return fail('set_tokens_batch takes up to 60 tokens per call — split the batch.');
    if (isBranchedRun(ctx)) return fail('Tokens are project-wide and are written on the active branch only — run unbranched.');

    const existingTokens = getPresetTokens();
    const seen = new Set<string>();
    const planned: Array<{ name: string; value: string; category: PresetToken['category']; darkValue?: string }> = [];
    for (const raw of entries) {
      const name = String(raw.name ?? '').replace(/^--/, '').trim();
      const value = String(raw.value ?? '').trim();
      if (!TOKEN_NAME_RE.test(name)) return fail(`Invalid token name "${name}" — kebab-case only, prefixed with its category (color-/typo-/space-/radius-/shadow-/border-).`);
      if (!value) return fail(`Token "${name}" needs a value (remove_token deletes a token).`);
      if (/[;{}\n\r]/.test(value)) return fail(`Token "${name}" has an invalid value — a value is one CSS declaration value (no ";", "{" or "}").`);
      if (seen.has(name)) return fail(`Token "${name}" appears twice in the batch.`);
      seen.add(name);
      const suppliedCategory = raw.category as PresetToken['category'] | undefined;
      const validation = validateDimensionPresetTokenWrite(name, value, suppliedCategory, existingTokens);
      if (validation.error) {
        trace.error('agent-tool:set_tokens_batch:reject-dimension', { category: validation.category, tokenName: name, reason: validation.error });
        return fail(`Invalid ${validation.category} preset token "${name}": ${validation.error}`);
      }
      const existingToken = existingTokens.find((token) => token.name === name);
      planned.push({
        name,
        value,
        category: suppliedCategory ?? existingToken?.category ?? validation.category ?? categoryFromName(name) ?? 'other',
        ...(raw.dark_value !== undefined ? { darkValue: String(raw.dark_value).trim() } : {}),
      });
    }

    ctx.ensureCheckpoint();
    const existing = new Set(existingTokens.map((t) => t.name));
    for (const { name, value, category, darkValue } of planned) {
      if (existing.has(name)) queueToolMutation(ctx, { type: 'updatePresetToken', name, value });
      else queueToolMutation(ctx, { type: 'addPresetToken', token: { name, value, category } });
      if (darkValue !== undefined) queueToolMutation(ctx, { type: 'setDarkTokenValue', tokenName: name, darkValue });
      else {
        // `updatePresetToken` mirrors a token that has a dark value into :root.dark;
        // without a new dark value the old one is what the caller meant to keep.
        const keptDark = getDarkTokenValue(name);
        if (keptDark !== null) queueToolMutation(ctx, { type: 'setDarkTokenValue', tokenName: name, darkValue: keptDark });
      }
    }
    flushTool(ctx);
    bump();
    trace.action('agent-tool:set_tokens_batch', { count: planned.length, created: planned.filter((t) => !existing.has(t.name)).length });
    return ok({
      set: planned.length,
      created: planned.filter((t) => !existing.has(t.name)).map((t) => t.name),
      tokens: planned.map((t) => ({ name: t.name, value: t.value, ...(t.darkValue !== undefined ? { dark_value: t.darkValue } : {}) })),
    });
  },
};

/** The presets that read as headings — they take `display_font`, the rest take `body_font`. */
const HEADING_LIKE_PRESET_RE = /^(?:display|h[1-6])$/;
const MIN_SCALED_FONT_SIZE_PX = 8;

/** `76px` × 0.9 → `68.4px` (one decimal, never below 8px); null when the size is not a plain px value. */
function scaledFontSize(value: string, scale: number): string | null {
  const match = value.trim().match(/^(\d+(?:\.\d+)?)px$/);
  if (!match) return null;
  return `${Math.max(MIN_SCALED_FONT_SIZE_PX, Math.round(parseFloat(match[1]) * scale * 10) / 10)}px`;
}

/** `Playfair Display` → `'Playfair Display', sans-serif`; a stack that already has its fallback is kept. */
function fontStackValue(font: string): string {
  const trimmed = font.trim();
  if (trimmed.includes(',') || /^(?:serif|sans-serif|monospace|cursive|fantasy|system-ui)$/i.test(trimmed)) return trimmed;
  const family = trimmed.replace(/^['"]|['"]$/g, '');
  return `${/\s/.test(family) ? `'${family}'` : family}, sans-serif`;
}

export const updateTypographyBatchTool: AgentTool = {
  name: 'update_typography_batch',
  description:
    'Re-theme the project\'s typography presets in one call — the fonts, the text color and/or the whole size scale — without touching their tablet/mobile levels (they are scaled along and never deleted). ' +
    'display and h1–h6 take display_font; body, text-large, text-small and every other preset take body_font. scale multiplies every px size (base, -md, -sm): 0.9 shrinks the scale by 10 %. ' +
    'names limits the call to those presets (default: every preset get_design_tokens lists). Nothing is created — new text styles go through set_typography_preset.',
  inputSchema: {
    names: z.array(z.string()).optional().describe('preset slugs, e.g. ["h1","h2"]; default: all'),
    display_font: z.string().optional().describe('font for display and h1–h6, e.g. "Playfair Display"'),
    body_font: z.string().optional().describe('font for body, text-large, text-small and any other preset'),
    color: z.string().optional().describe('text color for the matched presets, e.g. "#0f172a"'),
    dark_color: z.string().optional().describe('their dark-mode text color'),
    scale: z.number().positive().optional().describe('size multiplier, e.g. 0.9'),
    weight: z.number().int().min(100).max(900).optional().describe('font weight for the matched presets'),
  },
  category: 'semantic',
  async execute(args, ctx) {
    const displayFont = args.display_font !== undefined ? fontStackValue(String(args.display_font)) : undefined;
    const bodyFont = args.body_font !== undefined ? fontStackValue(String(args.body_font)) : undefined;
    const color = args.color !== undefined ? String(args.color).trim() : undefined;
    const darkColor = args.dark_color !== undefined ? String(args.dark_color).trim() : undefined;
    const scale = args.scale !== undefined ? Number(args.scale) : undefined;
    const weight = args.weight !== undefined ? Number(args.weight) : undefined;
    if (displayFont === '' || bodyFont === '' || color === '' || darkColor === '') return fail('update_typography_batch needs a non-empty value for each option it is given.');
    if ([displayFont, bodyFont, color, darkColor, scale, weight].every((value) => value === undefined)) {
      return fail('update_typography_batch needs at least one of display_font, body_font, color, dark_color, scale, weight.');
    }
    if (scale !== undefined && (!Number.isFinite(scale) || scale <= 0)) return fail('scale must be a positive number, e.g. 0.9.');
    if (weight !== undefined && !Number.isInteger(weight)) return fail('weight must be an integer font weight, e.g. 600.');
    if (isBranchedRun(ctx)) return fail('Presets are written on the active branch only — run unbranched.');

    const groups = groupTypoTokens(getPresetTokens());
    const requested = Array.isArray(args.names) ? args.names.map((name) => String(name).replace(/^--/, '').replace(/^typo-/, '').trim()) : undefined;
    const unknown = (requested ?? []).filter((name) => !groups.some((group) => group.name === name));
    if (unknown.length > 0) {
      const names = groups.map((g) => g.name);
      return fail(`No typography preset ${unknown.map((n) => `"${n}"`).join(', ')}.${names.length ? ` Presets: ${names.join(', ')}.` : ''}`);
    }
    const targets = requested ? groups.filter((group) => requested.includes(group.name)) : groups;

    const writes: Array<{ name: string; value: string }> = [];
    const darkWrites: Array<{ tokenName: string; darkValue: string }> = [];
    const updated: string[] = [];
    const unscaled: string[] = [];
    const fonts = new Set<string>();
    for (const group of targets) {
      const touched: string[] = [];
      const set = (suffix: string, value: string) => {
        writes.push({ name: `typo-${group.name}-${suffix}`, value });
        touched.push(suffix);
      };
      const font = HEADING_LIKE_PRESET_RE.test(group.name) ? displayFont : bodyFont;
      if (font && findTypoToken(group, 'font')) {
        set('font', font);
        fonts.add(font);
      }
      if (weight !== undefined && findTypoToken(group, 'weight')) set('weight', String(weight));
      if (color && findTypoToken(group, 'color')) set('color', color);
      if (scale !== undefined) {
        for (const suffix of ['size', 'size-md', 'size-sm']) {
          const token = findTypoToken(group, suffix);
          if (!token) continue;
          const scaled = scaledFontSize(token.value, scale);
          if (scaled === null) unscaled.push(token.name);
          else set(suffix, scaled);
        }
      }
      if (touched.length > 0) updated.push(group.name);
    }

    // Same order as set_typography_preset: the font import lands before the token writes are queued.
    for (const font of fonts) ensureGoogleFontImport(font);
    ctx.ensureCheckpoint();
    for (const { name, value } of writes) queueToolMutation(ctx, { type: 'updatePresetToken', name, value });
    for (const group of targets) {
      if (!findTypoToken(group, 'color')) continue;
      const tokenName = `typo-${group.name}-color`;
      if (darkColor !== undefined) {
        darkWrites.push({ tokenName, darkValue: darkColor });
        continue;
      }
      // `updatePresetToken` mirrors a token that has a dark value into :root.dark as the
      // light color; put back the one it had, which is what the caller meant to keep.
      const keptDark = getDarkTokenValue(tokenName);
      if (keptDark !== null && writes.some((write) => write.name === tokenName)) darkWrites.push({ tokenName, darkValue: keptDark });
    }
    for (const write of darkWrites) queueToolMutation(ctx, { type: 'setDarkTokenValue', ...write });
    flushTool(ctx);
    bump();
    trace.action('agent-tool:update_typography_batch', { presets: updated, tokens: writes.length });
    return ok({
      updated: updated,
      tokens_written: writes.length,
      ...(unscaled.length ? { not_scaled: unscaled, note: 'these sizes are not plain px (clamp/vw) — set them with set_typography_preset' } : {}),
      next: 'text already bound to a preset follows at render; apply_typography_preset puts one on new text',
    });
  },
};

export const TOKEN_TOOLS: AgentTool[] = [createTokenTool, removeTokenTool, setDarkTokenTool, setTypographyPresetTool, applyTypographyPresetTool, setFontTool, setTokensBatchTool, updateTypographyBatchTool];
