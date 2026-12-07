// axes.ts - the variation model behind the base layouts.
//
// A base layout fixes the STRUCTURE of a section (what sits beside what).
// Variety comes from axes: independent, token-valued choices an agent applies
// to a layout to fit the brand and to keep neighbouring sections from looking
// alike. Every option carries the inline-style snippet that applies it, so the
// guide an agent reads (formatLayoutGuide) is generated from the same table
// the blueprints demonstrate.

/** The 13 base layouts, in reading order. `summary` is the one-line gloss an
 *  agent-facing list shows; `slots` are the data-id suffixes it fills. */
export const BASE_LAYOUTS: ReadonlyArray<{ id: string; name: string; summary: string; slots: string[] }> = [
  { id: 'stack', name: 'Stack', summary: 'one column, left-aligned text', slots: ['eyebrow', 'heading', 'text', 'actions'] },
  { id: 'stack-centered', name: 'Stack, centred', summary: 'one column, text and actions centred', slots: ['eyebrow', 'heading', 'text', 'actions'] },
  { id: 'auto-width', name: 'Auto width', summary: 'copy and actions on one wrapping row', slots: ['eyebrow', 'heading', 'text', 'actions'] },
  { id: 'columns', name: 'Columns', summary: 'text beside a visual, stacks on mobile', slots: ['eyebrow', 'heading', 'text', 'actions', 'visual'] },
  { id: 'columns-reverse', name: 'Columns, reversed', summary: 'visual first on desktop only', slots: ['eyebrow', 'heading', 'text', 'actions', 'visual'] },
  { id: 'breakout', name: 'Breakout', summary: 'visual runs to the right viewport edge', slots: ['eyebrow', 'heading', 'text', 'actions', 'visual'] },
  { id: 'breakout-reverse', name: 'Breakout, reversed', summary: 'visual runs to the left viewport edge', slots: ['eyebrow', 'heading', 'text', 'actions', 'visual'] },
  { id: 'contain', name: 'Contain', summary: 'text and visual inside a surface panel', slots: ['eyebrow', 'heading', 'text', 'actions', 'visual'] },
  { id: 'contain-reverse', name: 'Contain, reversed', summary: 'surface panel, visual first', slots: ['eyebrow', 'heading', 'text', 'actions', 'visual'] },
  { id: 'sticky-content', name: 'Sticky content', summary: 'sticky visual on the right', slots: ['eyebrow', 'heading', 'text', 'actions', 'visual'] },
  { id: 'sticky-visual', name: 'Sticky visual', summary: 'sticky visual on the left', slots: ['eyebrow', 'heading', 'text', 'actions', 'visual'] },
  { id: 'card', name: 'Card', summary: 'centred text over an image with an overlay', slots: ['eyebrow', 'heading', 'text', 'actions', 'visual'] },
  { id: 'grid', name: 'Grid', summary: '3 / 2 / 1 card grid', slots: ['eyebrow', 'heading', 'items'] },
];

export const BASE_LAYOUT_IDS: readonly string[] = BASE_LAYOUTS.map((l) => l.id);

export function isBaseLayoutId(id: string): boolean {
  return BASE_LAYOUT_IDS.includes(id);
}

export type AxisId = 'alignment' | 'visualRatio' | 'visualTreatment' | 'rhythm' | 'surface' | 'background' | 'columns' | 'textWidth';

/** Axis id -> chosen option value (a partial combination, e.g. a pattern's). */
export type AxisChoices = Partial<Record<AxisId, string>>;

export interface AxisOption {
  /** Stable value an agent names (also what `axes` on a blueprint records). */
  value: string;
  label: string;
  /** Inline-style snippet (JSX object syntax) applying the option. */
  snippet: string;
  /** `responsive` change the option implies, if any. */
  responsive?: string;
}

export interface VariationAxis {
  id: AxisId;
  label: string;
  /** Which node the snippet goes on (slot name or `section`). */
  target: string;
  options: AxisOption[];
  /** One-line gloss for the compact agent guide (formatLayoutGuide); the
   *  default is `value => snippet` per option. */
  guide?: string;
}

/** Rhythm tiers: one token per size, each with a `-md` / `-sm` tier sibling. */
const RHYTHM_TIERS = ['small', 'medium', 'large'] as const;

export const VARIATION_AXES: readonly VariationAxis[] = [
  {
    id: 'alignment',
    label: 'Alignment',
    target: 'text column',
    guide: "alignItems: 'flex-start' | 'center' | 'flex-end' (centre / end also set textAlign on the text)",
    options: [
      { value: 'start', label: 'Start', snippet: "alignItems: 'flex-start'" },
      { value: 'center', label: 'Centre', snippet: "alignItems: 'center', textAlign: 'center'" },
      { value: 'end', label: 'End', snippet: "alignItems: 'flex-end', textAlign: 'right'" },
    ],
  },
  {
    id: 'visualRatio',
    label: 'Visual ratio',
    target: 'visual',
    guide: "aspectRatio: '3 / 2' | '1 / 1' | '16 / 9' | '4 / 5' (portrait: mobile '4 / 3')",
    options: [
      { value: '3 / 2', label: '3:2', snippet: "aspectRatio: '3 / 2'" },
      { value: '1 / 1', label: '1:1', snippet: "aspectRatio: '1 / 1'" },
      { value: '16 / 9', label: '16:9', snippet: "aspectRatio: '16 / 9'" },
      { value: '4 / 5', label: '4:5 portrait', snippet: "aspectRatio: '4 / 5'", responsive: "mobile: { aspectRatio: '4 / 3' }" },
    ],
  },
  {
    id: 'visualTreatment',
    label: 'Visual treatment',
    target: 'visual (full-bleed: the section too)',
    guide:
      "plain => borderRadius: '0px' | rounded => borderRadius: 'var(--radius-main)', overflow: 'hidden' | " +
      "overlay => absolute pinned full-size sibling { backgroundColor: 'var(--color-surface-dark)', opacity: '0.6' } | " +
      "full-bleed => section padding left / right '0px', visual borderRadius '0px'",
    options: [
      { value: 'plain', label: 'Plain', snippet: "borderRadius: '0px'" },
      { value: 'rounded', label: 'Rounded', snippet: "borderRadius: 'var(--radius-main)', overflow: 'hidden'" },
      {
        value: 'overlay',
        label: 'Overlay',
        snippet:
          "add an absolute sibling over the visual: { position: 'absolute', left: '0px', top: '0px', width: '100%', height: '100%', backgroundColor: 'var(--color-surface-dark)', opacity: '0.6' } + data-pinned=\"true\"",
      },
      {
        value: 'full-bleed',
        label: 'Full bleed',
        snippet: "section: { paddingLeft: '0px', paddingRight: '0px' }; visual: { borderRadius: '0px' }",
      },
    ],
  },
  {
    id: 'rhythm',
    label: 'Rhythm',
    target: 'section',
    guide: "paddingTop/paddingBottom: 'var(--space-section-small|medium|large)'; per breakpoint its -md/-sm tier token",
    options: RHYTHM_TIERS.map((tier) => ({
      value: `var(--space-section-${tier})`,
      label: tier.charAt(0).toUpperCase() + tier.slice(1),
      snippet: `paddingTop: 'var(--space-section-${tier})', paddingBottom: 'var(--space-section-${tier})'`,
      responsive: `tablet: { paddingTop: 'var(--space-section-${tier}-md)', paddingBottom: 'var(--space-section-${tier}-md)' }, mobile: { paddingTop: 'var(--space-section-${tier}-sm)', paddingBottom: 'var(--space-section-${tier}-sm)' }`,
    })),
  },
  {
    id: 'surface',
    label: 'Surface',
    target: 'section (inverted also recolours the text)',
    guide:
      "none => 'var(--color-bg)' | panel => 'var(--color-surface-2)' (backgroundColor) | " +
      "card => container { backgroundColor: 'var(--color-surface)', borderRadius: 'var(--radius-main)', boxShadow: 'var(--shadow-card)' } | " +
      "inverted => 'var(--color-surface-dark)' + text 'var(--color-text-light)'",
    options: [
      { value: 'none', label: 'Page background', snippet: "backgroundColor: 'var(--color-bg)'" },
      { value: 'panel', label: 'Panel', snippet: "backgroundColor: 'var(--color-surface-2)'" },
      {
        value: 'card',
        label: 'Card',
        snippet: "on the container: { backgroundColor: 'var(--color-surface)', borderRadius: 'var(--radius-main)', boxShadow: 'var(--shadow-card)', padding: 'var(--space-8)' }",
      },
      {
        value: 'inverted',
        label: 'Inverted',
        snippet:
          "section: { backgroundColor: 'var(--color-surface-dark)' }; heading color: 'var(--color-text-light)'; body color: 'var(--color-text-light)', opacity: '0.72'; eyebrow color: 'var(--color-brand-light)'",
      },
    ],
  },
  {
    id: 'background',
    label: 'Background',
    target: 'section',
    guide:
      "none | color => backgroundColor: 'var(--color-surface-2)' | " +
      "gradient => backgroundImage: 'linear-gradient(180deg, var(--color-brand-light), var(--color-bg))', no backgroundColor",
    options: [
      { value: 'none', label: 'None', snippet: 'no background properties' },
      { value: 'color', label: 'Colour', snippet: "backgroundColor: 'var(--color-surface-2)'" },
      {
        value: 'gradient',
        label: 'Gradient',
        snippet: "backgroundImage: 'linear-gradient(180deg, var(--color-brand-light), var(--color-bg))' - drop backgroundColor (a node carries a colour OR layers, never both)",
      },
    ],
  },
  {
    id: 'columns',
    label: 'Grid columns',
    target: 'grid',
    guide: "gridTemplateColumns: 'repeat(3, 1fr)', tablet 'repeat(2, 1fr)', mobile '1fr' (2: no tablet step; 4: same ladder)",
    options: [
      { value: '2', label: '2', snippet: "gridTemplateColumns: 'repeat(2, 1fr)'", responsive: "mobile: { gridTemplateColumns: '1fr' }" },
      { value: '3', label: '3', snippet: "gridTemplateColumns: 'repeat(3, 1fr)'", responsive: "tablet: { gridTemplateColumns: 'repeat(2, 1fr)' }, mobile: { gridTemplateColumns: '1fr' }" },
      { value: '4', label: '4', snippet: "gridTemplateColumns: 'repeat(4, 1fr)'", responsive: "tablet: { gridTemplateColumns: 'repeat(2, 1fr)' }, mobile: { gridTemplateColumns: '1fr' }" },
    ],
  },
  {
    id: 'textWidth',
    label: 'Text width',
    target: 'text',
    guide: "maxWidth: '44ch' | '60ch' | '72ch'",
    options: [
      { value: '44ch', label: 'Tight', snippet: "maxWidth: '44ch'" },
      { value: '60ch', label: 'Reading', snippet: "maxWidth: '60ch'" },
      { value: '72ch', label: 'Wide', snippet: "maxWidth: '72ch'" },
    ],
  },
];

const AXES_BY_ID = new Map(VARIATION_AXES.map((a) => [a.id, a]));

export function getVariationAxis(id: string): VariationAxis | null {
  return AXES_BY_ID.get(id as AxisId) ?? null;
}

/** True when every id is a known axis and every value one of its options. */
export function isValidAxisChoice(axisId: string, value: string): boolean {
  const axis = AXES_BY_ID.get(axisId as AxisId);
  return !!axis && axis.options.some((o) => o.value === value);
}

/** ~2.5 KB: the guide must stay small enough to inline in a tool result. */
export const LAYOUT_GUIDE_MAX_LENGTH = 2560;

/** The layouts as one compact line. Ids come from the table (so the guide
 *  cannot miss one); paired layouts share a gloss. */
function layoutGlossary(): string {
  const known = new Set(BASE_LAYOUT_IDS);
  const require = (...ids: string[]): string => {
    for (const id of ids) {
      if (!known.has(id)) throw new Error(`layout glossary: unknown base layout "${id}"`);
    }
    return ids.join(' / ');
  };
  return [
    `${require('stack', 'stack-centered')} (1 column: left / centred)`,
    `${require('auto-width')} (copy + actions in a row)`,
    `${require('columns', 'columns-reverse')} (text beside visual; visual first)`,
    `${require('breakout', 'breakout-reverse')} (visual to an edge)`,
    `${require('contain', 'contain-reverse')} (in a panel; visual first)`,
    `${require('sticky-content', 'sticky-visual')} (sticky visual right / left)`,
    `${require('card')} (text over image + overlay)`,
    `${require('grid')} (3/2/1 cards)`,
  ].join('; ');
}

/**
 * Compact plain-text guide for an agent: the base layouts, the axes with
 * their snippets, the composition rules and three worked examples. Imperative,
 * no marketing copy. Generated from the tables so it cannot drift from them.
 */
export function formatLayoutGuide(): string {
  const axes = VARIATION_AXES.map((a) => {
    const opts =
      a.guide ??
      a.options.map((o) => `${o.value} => ${o.snippet}${o.responsive ? ` [${o.responsive}]` : ''}`).join(' | ');
    return `${a.id}${a.id === 'alignment' ? ` (${a.target})` : ''}: ${opts}`;
  }).join('\n');

  return [
    'LAYOUTS (slot = data-id suffix): ' + layoutGlossary(),
    'AXES:',
    axes,
    'RULES',
    '- Pick 2-3 axes for the brand, keep them site-wide, never repeat a base layout in adjacent sections.',
    '- Colour, spacing, radius, shadow: design tokens only.',
    '- Text: fontFamily: var(--typo-<preset>-font) binds the preset (display h1-h6 text-large body text-small).',
    '- Breakpoint overrides: responsive={{ tablet: {...}, mobile: {...} }}; name the tier token (e.g. --space-section-medium-sm).',
    'EXAMPLES',
    '1 Hero over an image: stack-centered; pinned image layer (backgroundImage url, cover) + overlay (var(--color-surface-dark), opacity 0.6); text var(--color-text-light); rhythm large.',
    '2 Feature rows: columns / columns-reverse alternating; visualRatio 16 / 9; visualTreatment rounded; rhythm small; alternate background none / color.',
    '3 Pricing: grid; columns 3; surface card; highlighted item: border 1px solid var(--color-brand), boxShadow var(--shadow-elevated).',
  ].join('\n');
}
