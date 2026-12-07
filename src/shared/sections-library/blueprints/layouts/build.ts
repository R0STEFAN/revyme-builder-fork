// build.ts — the emitter behind the base-layout blueprints.
//
// The 13 layouts share one wrapper and a handful of parts (text slots, the
// placeholder visual, a button). Writing each source by hand would repeat the
// same 200 lines thirteen times and drift; instead every layout is declared as
// a small node tree here and rendered to the SAME page-dialect JSX the older
// blueprints are written in (one root, literal data-ids, inline camelCase
// styles, quoted `order`, `flex: '0 0 auto'` on flex children).
//
// Two authoring conventions are consumed on insertion:
//   • `responsive={{ tablet: {…}, mobile: {…} }}` — per-breakpoint overrides,
//     lowered to per-node @media bands (never written into a page).
//   • `fontFamily: 'var(--typo-<preset>-font)'` — the reference fragments.insert
//     matches to bind the rest of the typography preset on a text node.

export interface LayoutNode {
  tag: string;
  id: string;
  name?: string;
  /** camelCase CSS → value. `undefined` / '' keys are omitted. */
  styles: Record<string, string | undefined>;
  /** breakpoint key → overrides (raw keys: `tablet`, `mobile`, `md`, `sm`). */
  responsive?: Record<string, Record<string, string>>;
  /** Plain JSX attributes (`data-pinned`, `alt`, …). */
  attrs?: Record<string, string>;
  text?: string;
  children?: LayoutNode[];
}

export type TextPreset = 'display' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'text-large' | 'body' | 'text-small';
export type Styles = Record<string, string | undefined>;

const MAX_LINE = 112;

function quote(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** `'key': 'value'` entries, greedily wrapped to keep the source readable. */
function styleLines(styles: Styles, indent: string): string {
  const entries = Object.entries(styles)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}: ${quote(v as string)}`);
  const lines: string[] = [];
  let line = '';
  for (const entry of entries) {
    const candidate = line ? `${line}, ${entry}` : entry;
    if (line && indent.length + candidate.length + 1 > MAX_LINE) {
      lines.push(line);
      line = entry;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines.map((l) => `${indent}${l},`).join('\n');
}

function responsiveAttr(responsive: Record<string, Record<string, string>>, indent: string): string {
  const parts = Object.entries(responsive).map(
    ([bp, styles]) => `${bp}: { ${Object.entries(styles).map(([k, v]) => `${k}: ${quote(v)}`).join(', ')} }`,
  );
  return `responsive={{ ${parts.join(', ')} }}`.replace(/, (?=[a-z]+: \{)/g, `,\n${indent}  `);
}

function render(node: LayoutNode, depth: number): string {
  const indent = '  '.repeat(depth);
  const attrs = [`data-id="${node.id}"`];
  if (node.name) attrs.push(`data-name="${node.name}"`);
  for (const [key, value] of Object.entries(node.attrs ?? {})) attrs.push(`${key}="${value}"`);
  if (node.styles && Object.values(node.styles).some((v) => v !== undefined && v !== '')) {
    attrs.push(`style={{\n${styleLines(node.styles, `${indent}  `)}\n${indent}}}`);
  }
  if (node.responsive && Object.keys(node.responsive).length > 0) attrs.push(responsiveAttr(node.responsive, indent));
  const open = `<${node.tag} ${attrs.join(' ')}`;
  if (!node.children || node.children.length === 0) {
    if (node.text === undefined) return `${indent}${open}></${node.tag}>`;
    return `${indent}${open}>${node.text}</${node.tag}>`;
  }
  const inner = node.children.map((child) => render(child, depth + 1)).join('\n');
  return `${indent}${open}>\n${inner}\n${indent}</${node.tag}>`;
}

export function renderLayoutSource(root: LayoutNode): string {
  return render(root, 0);
}

/** Raw breakpoint keys → styles, per literal data-id — the `responsive`
 *  attributes of the tree as data. The editor insert path has no ingestion
 *  step to lower the attribute (the page parser drops it), so it reads the
 *  overrides from here instead; sections-blueprints.test.ts checks this stays
 *  equal to what ingestion reads back from the rendered source. */
export function collectResponsiveOverrides(root: LayoutNode): Record<string, Record<string, Record<string, string>>> {
  const out: Record<string, Record<string, Record<string, string>>> = {};
  const walk = (node: LayoutNode) => {
    if (node.responsive && Object.keys(node.responsive).length > 0) out[node.id] = node.responsive;
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return out;
}

// ─── shared parts ────────────────────────────────────────────────────────────

/** Every in-flow child of a FLEX container: position, quoted order, no shrink. */
export function flow(order: number): Styles {
  return { position: 'relative', order: String(order), flex: '0 0 auto' };
}

/** Every in-flow child of a GRID container: position + quoted order
 *  (flex-shrink does not apply to grid items). */
export function cell(order: number): Styles {
  return { position: 'relative', order: String(order) };
}

/** A text node bound to a typography preset. The `--typo-<preset>-font`
 *  reference is what fragments.insert matches to bind the rest of the preset
 *  (and its size tiers); writing the whole set explicitly keeps the editor
 *  drop path, which does not run ingestion, painting the same. */
export function typo(preset: TextPreset, color = 'var(--color-text)'): Styles {
  return {
    margin: '0px',
    fontFamily: `var(--typo-${preset}-font)`,
    fontSize: `var(--typo-${preset}-size)`,
    fontWeight: `var(--typo-${preset}-weight)`,
    lineHeight: `var(--typo-${preset}-line-height)`,
    letterSpacing: `var(--typo-${preset}-spacing)`,
    color,
  };
}

/** Section rhythm: vertical padding by tier, horizontal site margin. Written
 *  as longhands because a spacing value may reference ONE token. */
export const SECTION_PAD: Styles = {
  paddingTop: 'var(--space-section-medium)',
  paddingBottom: 'var(--space-section-medium)',
  paddingLeft: 'var(--space-site-margin)',
  paddingRight: 'var(--space-site-margin)',
};

/** Tablet / mobile tiers of the section rhythm, spelled out per breakpoint —
 *  a tier token never falls back implicitly. */
export const SECTION_PAD_RESPONSIVE = {
  tablet: {
    paddingTop: 'var(--space-section-medium-md)',
    paddingBottom: 'var(--space-section-medium-md)',
  },
  mobile: {
    paddingTop: 'var(--space-section-medium-sm)',
    paddingBottom: 'var(--space-section-medium-sm)',
  },
} as const;

/** The standard section wrapper: rhythm + site margin + optional background. */
export function sectionWrapper(
  id: string,
  name: string,
  opts: {
    children: LayoutNode[];
    /** Horizontal padding off — the content bleeds to the viewport edge. */
    bleed?: boolean;
    minHeight?: string;
    justifyContent?: string;
    alignItems?: string;
    overflow?: string;
    rowGap?: string;
    backgroundColor?: string;
  },
): LayoutNode {
  const { children, bleed, backgroundColor, ...rest } = opts;
  return {
    tag: 'section',
    id,
    name,
    styles: {
      position: 'relative',
      flex: '0 0 auto',
      width: '100%',
      height: 'auto',
      minHeight: rest.minHeight,
      overflow: rest.overflow,
      display: 'flex',
      flexDirection: 'column',
      alignItems: rest.alignItems ?? 'stretch',
      justifyContent: rest.justifyContent,
      rowGap: rest.rowGap ?? 'var(--space-8)',
      ...SECTION_PAD,
      ...(bleed ? { paddingLeft: '0px', paddingRight: '0px' } : {}),
      backgroundColor: backgroundColor ?? 'var(--color-bg)',
    },
    responsive: { ...SECTION_PAD_RESPONSIVE },
    children,
  };
}

/** The content column: capped to the main container and centred in the section. */
export function container(
  id: string,
  children: LayoutNode[],
  extra: Styles = {},
  responsive?: Record<string, Record<string, string>>,
): LayoutNode {
  return {
    tag: 'div',
    id,
    name: 'Container',
    styles: {
      position: 'relative',
      order: '0',
      flex: '0 0 auto',
      width: '100%',
      // px, not var(--container-max-main): min/max sizes accept px/% only
      // (oracle MINMAX_SIZE_UNIT). Same value the token resolves to.
      maxWidth: '1200px',
      height: 'auto',
      margin: '0px auto',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'stretch',
      rowGap: 'var(--space-6)',
      ...extra,
    },
    responsive,
    children,
  };
}

type TextTag = 'p' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';

export function textNode(
  tag: TextTag,
  id: string,
  name: string,
  preset: TextPreset,
  text: string,
  extra: Styles = {},
  order = 0,
): LayoutNode {
  return {
    tag,
    id,
    name,
    text,
    styles: { ...flow(order), ...typo(preset), width: '100%', height: 'auto', ...extra },
  };
}

export function actionsRow(id: string, order = 0): LayoutNode {
  return {
    tag: 'div',
    id,
    name: 'Actions',
    styles: { ...flow(order), display: 'flex', flexDirection: 'row', alignItems: 'center', columnGap: 'var(--space-4)' },
    responsive: {
      mobile: { width: '100%', flexDirection: 'column', alignItems: 'stretch', rowGap: 'var(--space-3)' },
    },
    children: [
      {
        tag: 'button',
        id: `${id}-primary`,
        name: 'Primary action',
        styles: {
          position: 'relative', order: '0', flex: '0 0 auto',
          display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
          paddingTop: 'var(--space-3)', paddingBottom: 'var(--space-3)', paddingLeft: 'var(--space-6)', paddingRight: 'var(--space-6)',
          border: 'none', borderRadius: 'var(--radius-pill)', backgroundColor: 'var(--color-brand)', cursor: 'pointer',
        },
        responsive: { mobile: { width: '100%' } },
        children: [
          {
            tag: 'p',
            id: `${id}-primary-label`,
            name: 'Label',
            text: 'Action',
            styles: { ...flow(0), ...typo('text-small', 'var(--color-brand-text)'), width: 'max-content', height: 'auto', whiteSpace: 'nowrap' },
          },
        ],
      },
    ],
  };
}

/** The placeholder visual: a token-coloured block with an aspect ratio. Swap
 *  the fill for an image, or the node for an `<img>`. */
export function visual(id: string, order: number, opts: { aspectRatio?: string; radius?: string | null; extra?: Styles } = {}): LayoutNode {
  return {
    tag: 'div',
    id,
    name: 'Visual',
    styles: {
      ...cell(order),
      width: '100%',
      height: 'auto',
      aspectRatio: opts.aspectRatio ?? '3 / 2',
      backgroundColor: 'var(--color-surface-3)',
      borderRadius: opts.radius === null ? undefined : (opts.radius ?? 'var(--radius-main)'),
      ...opts.extra,
    },
  };
}

export const COPY = {
  eyebrow: 'Eyebrow',
  heading: 'A heading that states the offer',
  headingShort: 'Heading',
  text: 'One or two sentences that explain the offer, who it is for and what to do next.',
  itemTitle: 'Item title',
  itemText: 'A short description of the item.',
} as const;
