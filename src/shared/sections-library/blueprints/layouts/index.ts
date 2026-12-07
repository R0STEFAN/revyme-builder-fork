// blueprints/layouts/index.ts — the 13 base-layout blueprints.
//
// Ported from the Stacki/Lumos `ContentWrapper` idea: a section is a small
// structural skeleton (what sits beside what, what bleeds, what sticks) plus
// token-valued variation axes (sections-library/axes.ts). Each blueprint here
// is the skeleton with placeholder slots — NOT a finished design. Insert it,
// then fill the slots and apply 2–3 axes.
//
// Dialect notes shared by every source (emitted by ./build.ts):
//   • one `<section>` root; vertical rhythm via --space-section-medium
//     (+ -md / -sm tiers per breakpoint), horizontal --space-site-margin,
//     content capped at the main container width;
//   • the root carries no `order` — its place among the page's sections is
//     decided by the insertion, never by the blueprint;
//   • text nodes reference `var(--typo-<preset>-*)` so fragments.insert binds
//     the project's typography preset (and its size tiers);
//   • colours / spacing / radius / shadows only via design tokens;
//   • `responsive={{ tablet: {…}, mobile: {…} }}` on every node whose layout
//     changes (lowered to @media bands on insert).

import type { SectionBlueprint } from '../../types';
import type { AxisChoices } from '../../axes';
import {
  COPY,
  actionsRow,
  cell,
  collectResponsiveOverrides,
  container,
  flow,
  renderLayoutSource,
  sectionWrapper,
  textNode,
  visual,
  type LayoutNode,
  type Styles,
} from './build';

const SLOTS_TEXT = ['eyebrow', 'heading', 'text', 'actions'];
const SLOTS_COLUMNS = [...SLOTS_TEXT, 'visual'];

function blueprint(id: string, name: string, description: string, root: LayoutNode, axes: AxisChoices, slots: string[], height: string): SectionBlueprint {
  return {
    id: `layout-${id}`,
    name,
    category: 'layout',
    description,
    fonts: [],
    source: renderLayoutSource(root),
    canvasSize: { width: '1280px', height },
    baseLayout: id,
    axes,
    slots,
    responsiveOverrides: collectResponsiveOverrides(root),
  };
}

/** Left-aligned copy: eyebrow, heading, optional text, optional actions. */
function copyStack(id: string, opts: { eyebrow?: boolean; text?: boolean; actions?: boolean; order?: number; extra?: Styles } = {}): LayoutNode {
  const children: LayoutNode[] = [];
  let order = 0;
  if (opts.eyebrow !== false) {
    children.push(textNode('p', `${id}-eyebrow`, 'Eyebrow', 'text-small', COPY.eyebrow, { textTransform: 'uppercase', color: 'var(--color-brand)' }, order++));
  }
  children.push(textNode('h1', `${id}-heading`, 'Heading', 'h1', COPY.heading, {}, order++));
  if (opts.text !== false) {
    children.push(textNode('p', `${id}-text`, 'Text', 'body', COPY.text, { maxWidth: '60ch', color: 'var(--color-text-muted)' }, order++));
  }
  if (opts.actions) children.push(actionsRow(`${id}-actions`, order));
  return {
    tag: 'div',
    id,
    name: 'Copy',
    styles: { ...(opts.order === undefined ? flow(0) : cell(opts.order)), display: 'flex', flexDirection: 'column', alignItems: 'flex-start', rowGap: 'var(--space-5)', ...opts.extra },
    children,
  };
}

/** Centred copy for the single-column layouts. */
function centeredStack(id: string): LayoutNode {
  const eyebrow = textNode('p', `${id}-eyebrow`, 'Eyebrow', 'text-small', COPY.eyebrow, { textAlign: 'center', textTransform: 'uppercase', color: 'var(--color-brand)' }, 0);
  const heading = textNode('h1', `${id}-heading`, 'Heading', 'h1', COPY.heading, { textAlign: 'center', maxWidth: '24ch' }, 1);
  const text = textNode('p', `${id}-text`, 'Text', 'text-large', COPY.text, { textAlign: 'center', maxWidth: '60ch', color: 'var(--color-text-muted)' }, 2);
  const actions = actionsRow(`${id}-actions`, 3);
  return { tag: 'div', id, name: 'Copy', styles: { ...flow(0), display: 'flex', flexDirection: 'column', alignItems: 'center', rowGap: 'var(--space-5)' }, children: [eyebrow, heading, text, actions] };
}

/** The two-column row the column layouts share. */
function columnRow(id: string, opts: { reverse?: boolean; align?: string; visualExtra?: Styles; visualResponsive?: Record<string, Record<string, string>> } = {}): LayoutNode {
  const copy = copyStack(`${id}-copy`, { order: opts.reverse ? 1 : 0, actions: true });
  const media = visual(`${id}-visual`, opts.reverse ? 0 : 1, { extra: { alignSelf: 'center', ...opts.visualExtra } });
  if (opts.visualResponsive) media.responsive = opts.visualResponsive;
  // Reversed: the visual leads on desktop only — mobile puts the copy back on top.
  if (opts.reverse) {
    copy.responsive = { mobile: { order: '0' } };
    media.responsive = { ...(media.responsive ?? {}), mobile: { ...(media.responsive?.mobile ?? {}), order: '1' } };
  }
  return {
    tag: 'div',
    id,
    name: 'Columns',
    styles: {
      ...flow(0),
      width: '100%',
      height: 'auto',
      display: 'grid',
      gridTemplateColumns: '1fr 1fr',
      alignItems: opts.align ?? 'center',
      columnGap: 'var(--space-gutter)',
      rowGap: 'var(--space-6)',
    },
    responsive: { mobile: { gridTemplateColumns: '1fr' } },
    children: opts.reverse ? [media, copy] : [copy, media],
  };
}

/** The bleed row: copy stays inside the container half, the visual runs to
 *  the viewport edge and gets only inner corners. */
function breakoutRow(id: string, reverse: boolean): LayoutNode {
  const copy = copyStack(`${id}-copy`, { actions: true });
  copy.styles = { ...flow(0), width: '100%', maxWidth: '600px' };
  const innerCorner = reverse
    ? { borderTopRightRadius: 'var(--radius-main)', borderBottomRightRadius: 'var(--radius-main)' }
    : { borderTopLeftRadius: 'var(--radius-main)', borderBottomLeftRadius: 'var(--radius-main)' };
  const media: LayoutNode = {
    tag: 'div',
    id: `${id}-visual`,
    name: 'Visual',
    styles: {
      position: 'relative',
      order: String(reverse ? 0 : 1),
      flex: '0 0 50%',
      width: 'auto',
      height: 'auto',
      aspectRatio: '3 / 2',
      backgroundColor: 'var(--color-surface-3)',
      ...innerCorner,
    },
    responsive: { mobile: { width: '100%', flex: '0 0 auto' } },
  };
  const cellStyles: Styles = reverse
    ? { ...cell(1), display: 'flex', flexDirection: 'row', justifyContent: 'flex-start', alignItems: 'center', paddingLeft: 'var(--space-gutter)', paddingRight: 'var(--space-site-margin)' }
    : { ...cell(0), display: 'flex', flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', paddingLeft: 'var(--space-site-margin)', paddingRight: 'var(--space-gutter)' };
  const textCell: LayoutNode = {
    tag: 'div',
    id: `${id}-text-cell`,
    name: 'Text cell',
    styles: { ...cellStyles, flex: '1 0 0px', width: 'auto', height: 'auto' },
    // Stacked: the copy takes the full width with the site margin on both sides.
    responsive: { mobile: { width: '100%', flex: '0 0 auto', paddingRight: 'var(--space-site-margin)' } },
    children: [copy],
  };
  return {
    tag: 'div',
    id,
    name: reverse ? 'Breakout, reversed' : 'Breakout',
    styles: {
      ...flow(0),
      width: '100%',
      height: 'auto',
      display: 'flex',
      flexDirection: reverse ? 'row-reverse' : 'row',
      alignItems: 'center',
      columnGap: 'var(--space-gutter)',
    },
    responsive: { mobile: { flexDirection: 'column', rowGap: 'var(--space-6)' } },
    children: reverse ? [media, textCell] : [textCell, media],
  };
}

/** The surface panel: copy padded inside, the visual fills the other half. */
function containPanel(id: string, reverse: boolean): LayoutNode {
  const copy = copyStack(`${id}-copy`, { actions: true });
  const textCell: LayoutNode = {
    tag: 'div',
    id: `${id}-text-cell`,
    name: 'Text cell',
    styles: { ...cell(reverse ? 1 : 0), display: 'flex', flexDirection: 'column', justifyContent: 'center', padding: 'var(--space-6)' },
    responsive: { mobile: { order: '0', padding: 'var(--space-6-sm)' } },
    children: [copy],
  };
  const media = visual(`${id}-visual`, reverse ? 0 : 1, { radius: null });
  // In the panel the visual fills its half (grid stretch); stacked it needs its own height.
  media.styles = { ...media.styles, aspectRatio: undefined };
  media.responsive = reverse
    ? { mobile: { order: '1', aspectRatio: '16 / 9' } }
    : { mobile: { aspectRatio: '16 / 9' } };
  return {
    tag: 'div',
    id,
    name: reverse ? 'Panel, reversed' : 'Panel',
    styles: {
      ...flow(0),
      width: '100%',
      height: 'auto',
      display: 'grid',
      gridTemplateColumns: '1fr 1fr',
      backgroundColor: 'var(--color-surface-2)',
      borderRadius: 'var(--radius-main)',
      overflow: 'hidden',
    },
    responsive: { mobile: { gridTemplateColumns: '1fr' } },
    children: reverse ? [media, textCell] : [textCell, media],
  };
}

/** Sticky pair: the visual sticks while the copy scrolls (desktop only). */
function stickyRow(id: string, visualFirst: boolean): LayoutNode {
  const copy = copyStack(`${id}-copy`, { order: visualFirst ? 1 : 0, actions: true });
  const media = visual(`${id}-visual`, visualFirst ? 0 : 1, {
    extra: { alignSelf: 'flex-start' },
  });
  media.styles = { ...media.styles, position: 'sticky', top: '0px' };
  if (visualFirst) {
    copy.responsive = { mobile: { order: '0' } };
    media.responsive = { mobile: { order: '1', position: 'relative' } };
  } else {
    media.responsive = { mobile: { position: 'relative' } };
  }
  return {
    tag: 'div',
    id,
    name: 'Columns',
    styles: {
      ...flow(0),
      width: '100%',
      height: 'auto',
      display: 'grid',
      gridTemplateColumns: '1fr 1fr',
      alignItems: 'start',
      columnGap: 'var(--space-gutter)',
      rowGap: 'var(--space-6)',
    },
    responsive: { mobile: { gridTemplateColumns: '1fr' } },
    children: visualFirst ? [media, copy] : [copy, media],
  };
}

function absoluteLayer(id: string, name: string, extra: Styles): LayoutNode {
  return {
    tag: 'div',
    id,
    name,
    attrs: { 'data-pinned': 'true' },
    styles: { position: 'absolute', left: '0px', top: '0px', width: '100%', height: '100%', ...extra },
  };
}

const CARD_TEXT = { color: 'var(--color-text-light)' } as const;

export const LAYOUT_BLUEPRINTS: SectionBlueprint[] = [
  // 1. stack
  blueprint(
    'stack',
    'Layout — Stack',
    'Base layout: one column, copy left-aligned, capped to the container. For intros, text-led sections and anywhere a visual would compete with the words. Axes: alignment, rhythm, surface, background, textWidth.',
    sectionWrapper('section-layout-stack', 'Layout — Stack', {
      children: [container('lay-stack-container', [copyStack('lay-stack-copy', { actions: true })])],
    }),
    { alignment: 'start', rhythm: 'var(--space-section-medium)', surface: 'none', background: 'none', textWidth: '60ch' },
    SLOTS_TEXT,
    '520px',
  ),

  // 2. stack-centered
  blueprint(
    'stack-centered',
    'Layout — Stack, centred',
    'Base layout: one column with eyebrow, heading, text and actions centred. The default for heroes, CTAs and section intros. Axes: rhythm, surface, background, textWidth; alignment is the layout.',
    sectionWrapper('section-layout-stack-centered', 'Layout — Stack, centred', {
      children: [container('lay-stack-centered-container', [centeredStack('lay-stack-centered-copy')], { alignItems: 'center' })],
    }),
    { alignment: 'center', rhythm: 'var(--space-section-medium)', surface: 'none', background: 'none', textWidth: '60ch' },
    SLOTS_TEXT,
    '560px',
  ),

  // 3. auto-width
  blueprint(
    'auto-width',
    'Layout — Auto width',
    'Base layout: copy hugs its content on the left, actions sit at the end of the same row and the row wraps when tight. For section headers with a link or button on the right. Axes: alignment, rhythm, surface, background.',
    sectionWrapper('section-layout-auto-width', 'Layout — Auto width', {
      children: [
        container('lay-auto-width-container', [copyStack('lay-auto-width-copy', { text: false }), actionsRow('lay-auto-width-actions', 1)], {
          flexDirection: 'row',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'flex-end',
          columnGap: 'var(--space-gutter)',
          rowGap: 'var(--space-5)',
        }, {
          mobile: { flexDirection: 'column', justifyContent: 'flex-start', alignItems: 'stretch' },
        }),
      ],
    }),
    { alignment: 'start', rhythm: 'var(--space-section-small)', surface: 'none', background: 'none', textWidth: '60ch' },
    ['eyebrow', 'heading', 'actions'],
    '320px',
  ),

  // 4. columns
  blueprint(
    'columns',
    'Layout — Columns',
    'Base layout: copy beside a visual in two equal columns; stacks with the copy first on mobile. The workhorse for feature and detail rows. Axes: alignment, visualRatio, visualTreatment, rhythm, surface, background.',
    sectionWrapper('section-layout-columns', 'Layout — Columns', {
      children: [container('lay-columns-container', [columnRow('lay-columns')])],
    }),
    { alignment: 'start', visualRatio: '3 / 2', visualTreatment: 'rounded', rhythm: 'var(--space-section-medium)', surface: 'none', background: 'none' },
    SLOTS_COLUMNS,
    '640px',
  ),

  // 5. columns-reverse
  blueprint(
    'columns-reverse',
    'Layout — Columns, reversed',
    'Base layout: as columns, but the visual leads on desktop while mobile still puts the copy first. Alternate it with columns for feature rows. Axes: visualRatio, visualTreatment, rhythm, surface, background.',
    sectionWrapper('section-layout-columns-reverse', 'Layout — Columns, reversed', {
      children: [container('lay-columns-reverse-container', [columnRow('lay-columns-reverse', { reverse: true })])],
    }),
    { alignment: 'start', visualRatio: '3 / 2', visualTreatment: 'rounded', rhythm: 'var(--space-section-medium)', surface: 'none', background: 'none' },
    SLOTS_COLUMNS,
    '640px',
  ),

  // 6. breakout
  blueprint(
    'breakout',
    'Layout — Breakout',
    'Base layout: the visual runs past the container to the right viewport edge and keeps only its inner corners rounded; the copy stays inside the container. For product shots that need width. Axes: visualRatio, visualTreatment (full-bleed), rhythm, background.',
    sectionWrapper('section-layout-breakout', 'Layout — Breakout', {
      bleed: true,
      children: [breakoutRow('lay-breakout', false)],
    }),
    { alignment: 'start', visualRatio: '3 / 2', visualTreatment: 'full-bleed', rhythm: 'var(--space-section-medium)', surface: 'none', background: 'none' },
    SLOTS_COLUMNS,
    '640px',
  ),

  // 7. breakout-reverse
  blueprint(
    'breakout-reverse',
    'Layout — Breakout, reversed',
    'Base layout: the breakout mirrored — the visual runs to the left viewport edge. Axes: visualRatio, visualTreatment (full-bleed), rhythm, background.',
    sectionWrapper('section-layout-breakout-reverse', 'Layout — Breakout, reversed', {
      bleed: true,
      children: [breakoutRow('lay-breakout-reverse', true)],
    }),
    { alignment: 'start', visualRatio: '3 / 2', visualTreatment: 'full-bleed', rhythm: 'var(--space-section-medium)', surface: 'none', background: 'none' },
    SLOTS_COLUMNS,
    '640px',
  ),

  // 8. contain
  blueprint(
    'contain',
    'Layout — Contain',
    'Base layout: copy and visual inside one surface panel with the main radius; the copy is padded, the visual fills its half. For feature highlights and CTAs that need their own surface. Axes: visualRatio, rhythm, surface, background.',
    sectionWrapper('section-layout-contain', 'Layout — Contain', {
      children: [container('lay-contain-container', [containPanel('lay-contain', false)])],
    }),
    { alignment: 'start', visualRatio: '16 / 9', visualTreatment: 'plain', rhythm: 'var(--space-section-medium)', surface: 'panel', background: 'none' },
    SLOTS_COLUMNS,
    '520px',
  ),

  // 9. contain-reverse
  blueprint(
    'contain-reverse',
    'Layout — Contain, reversed',
    'Base layout: the surface panel with the visual leading on desktop. Axes: visualRatio, rhythm, surface, background.',
    sectionWrapper('section-layout-contain-reverse', 'Layout — Contain, reversed', {
      children: [container('lay-contain-reverse-container', [containPanel('lay-contain-reverse', true)])],
    }),
    { alignment: 'start', visualRatio: '16 / 9', visualTreatment: 'plain', rhythm: 'var(--space-section-medium)', surface: 'panel', background: 'none' },
    SLOTS_COLUMNS,
    '520px',
  ),

  // 10. sticky-content
  blueprint(
    'sticky-content',
    'Layout — Sticky content',
    'Base layout: copy on the left, a visual on the right that sticks to the top of the viewport while the copy scrolls past (desktop only; static on mobile). Give the copy several paragraphs so there is scroll distance. Axes: visualRatio, visualTreatment, rhythm, surface.',
    sectionWrapper('section-layout-sticky-content', 'Layout — Sticky content', {
      children: [container('lay-sticky-content-container', [stickyRow('lay-sticky-content', false)])],
    }),
    { alignment: 'start', visualRatio: '4 / 5', visualTreatment: 'rounded', rhythm: 'var(--space-section-medium)', surface: 'none', background: 'none' },
    SLOTS_COLUMNS,
    '720px',
  ),

  // 11. sticky-visual
  blueprint(
    'sticky-visual',
    'Layout — Sticky visual',
    'Base layout: the sticky visual on the left and the copy scrolling past on the right. Axes: visualRatio, visualTreatment, rhythm, surface.',
    sectionWrapper('section-layout-sticky-visual', 'Layout — Sticky visual', {
      children: [container('lay-sticky-visual-container', [stickyRow('lay-sticky-visual', true)])],
    }),
    { alignment: 'start', visualRatio: '4 / 5', visualTreatment: 'rounded', rhythm: 'var(--space-section-medium)', surface: 'none', background: 'none' },
    SLOTS_COLUMNS,
    '720px',
  ),

  // 12. card
  blueprint(
    'card',
    'Layout — Card',
    'Base layout: centred copy over a full-bleed visual darkened by an overlay, at least 560px tall. Swap the visual layer for an image. For image-led heroes and closing CTAs. Axes: visualTreatment (overlay), rhythm, background, textWidth.',
    sectionWrapper('section-layout-card', 'Layout — Card', {
      minHeight: '560px',
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
      children: [
        absoluteLayer('lay-card-visual', 'Visual', { backgroundColor: 'var(--color-surface-3)' }),
        absoluteLayer('lay-card-overlay', 'Overlay', { backgroundColor: 'var(--color-surface-dark)', opacity: '0.6' }),
        {
          tag: 'div',
          id: 'lay-card-copy',
          name: 'Copy',
          styles: { ...flow(0), width: '100%', maxWidth: '720px', height: 'auto', display: 'flex', flexDirection: 'column', alignItems: 'center', rowGap: 'var(--space-5)' },
          children: [
            textNode('p', 'lay-card-eyebrow', 'Eyebrow', 'text-small', COPY.eyebrow, { textAlign: 'center', textTransform: 'uppercase', ...CARD_TEXT }, 0),
            textNode('h1', 'lay-card-heading', 'Heading', 'display', COPY.heading, { textAlign: 'center', ...CARD_TEXT }, 1),
            textNode('p', 'lay-card-text', 'Text', 'text-large', COPY.text, { textAlign: 'center', maxWidth: '60ch', ...CARD_TEXT }, 2),
            actionsRow('lay-card-actions', 3),
          ],
        },
      ],
    }),
    { alignment: 'center', visualTreatment: 'overlay', rhythm: 'var(--space-section-medium)', background: 'none', textWidth: '60ch' },
    SLOTS_COLUMNS,
    '560px',
  ),

  // 13. grid
  blueprint(
    'grid',
    'Layout — Grid',
    'Base layout: a section header over a card grid — three columns on desktop, two on tablet, one on mobile. For features, pricing, team, posts. Axes: columns, rhythm, surface (per item), background.',
    sectionWrapper('section-layout-grid', 'Layout — Grid', {
      children: [
        container('lay-grid-container', [
          {
            tag: 'div',
            id: 'lay-grid-header',
            name: 'Header',
            styles: { ...flow(0), display: 'flex', flexDirection: 'column', alignItems: 'flex-start', rowGap: 'var(--space-4)' },
            children: [
              textNode('p', 'lay-grid-eyebrow', 'Eyebrow', 'text-small', COPY.eyebrow, { textTransform: 'uppercase', color: 'var(--color-brand)' }, 0),
              textNode('h2', 'lay-grid-heading', 'Heading', 'h2', COPY.headingShort, {}, 1),
            ],
          },
          {
            tag: 'div',
            id: 'lay-grid-items',
            name: 'Items',
            styles: {
              ...flow(1),
              width: '100%',
              height: 'auto',
              display: 'grid',
              gridTemplateColumns: 'repeat(3, 1fr)',
              columnGap: 'var(--space-gutter)',
              rowGap: 'var(--space-6)',
            },
            responsive: { tablet: { gridTemplateColumns: 'repeat(2, 1fr)' }, mobile: { gridTemplateColumns: '1fr' } },
            children: [1, 2, 3].map((n) => ({
              tag: 'div',
              id: `lay-grid-item-${n}`,
              name: `Item ${n}`,
              styles: {
                ...cell(n - 1),
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'flex-start',
                rowGap: 'var(--space-4)',
                padding: 'var(--space-6)',
                backgroundColor: 'var(--color-surface)',
                border: '1px solid var(--color-border)',
                borderRadius: 'var(--radius-main)',
                boxShadow: 'var(--shadow-card)',
              },
              responsive: { mobile: { padding: 'var(--space-6-sm)' } },
              children: [
                textNode('h3', `lay-grid-item-${n}-title`, 'Title', 'h3', COPY.itemTitle, {}, 0),
                textNode('p', `lay-grid-item-${n}-text`, 'Text', 'body', COPY.itemText, { color: 'var(--color-text-muted)' }, 1),
              ],
            })),
          },
        ]),
      ],
    }),
    { alignment: 'start', rhythm: 'var(--space-section-medium)', surface: 'card', background: 'none', columns: '3' },
    ['eyebrow', 'heading', 'items'],
    '620px',
  ),
];
