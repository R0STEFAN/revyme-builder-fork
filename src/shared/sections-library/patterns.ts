// patterns.ts — section patterns distilled from common marketing sections.
//
// A pattern is NOT code and NOT a finished blueprint: it is the plain-language
// structure of a familiar section (which slots it has, how they are arranged)
// paired with the base layout it is built on and a partial axis combination.
// The agent reads a pattern, inserts the base layout (list_sections kind
// 'layouts' / insert_section) and adapts it — the point of the model is that
// twenty sections come from thirteen skeletons plus axes, not twenty templates.
//
// The descriptions are original structural notes; no markup is copied from any
// block library.

import { isBaseLayoutId, type AxisChoices } from './axes';
import type { SectionCategory } from './types';

export interface SectionPattern {
  /** Stable kebab-case id. */
  id: string;
  /** The section category the finished section belongs to. */
  type: SectionCategory;
  name: string;
  /** Ordered plain-language description of the content slots and how they
   *  are arranged (top to bottom, left to right). */
  structure: string[];
  /** The base layout the pattern is built on (one of the 13 ids). */
  baseLayout: string;
  /** Partial axis choices the pattern implies. */
  axes: AxisChoices;
  /** Named content slots the agent fills (data-id suffixes in the layout). */
  slots: string[];
}

export const SECTION_PATTERNS: readonly SectionPattern[] = [
  {
    id: 'hero-center-logo-row',
    type: 'hero',
    name: 'Hero, centred, with a logo row',
    structure: [
      'Centred eyebrow, large heading, one sentence of supporting text and two actions (primary, secondary).',
      'A short trust line under the actions.',
      'A single row of four to six customer logos, evenly spaced and muted, at the bottom of the section.',
    ],
    baseLayout: 'stack-centered',
    axes: { rhythm: 'var(--space-section-large)', surface: 'none', background: 'none', textWidth: '60ch' },
    slots: ['eyebrow', 'heading', 'text', 'actions', 'logos'],
  },
  {
    id: 'hero-side-visual',
    type: 'hero',
    name: 'Hero with a side visual',
    structure: [
      'Left: eyebrow, heading, one sentence, an action row, then a small row of stats or proof points.',
      'Right: the product shot or key image, rounded, filling its column.',
      'Stacks with the text first on mobile.',
    ],
    baseLayout: 'columns',
    axes: { visualRatio: '4 / 5', visualTreatment: 'rounded', rhythm: 'var(--space-section-medium)', surface: 'none', background: 'none' },
    slots: ['eyebrow', 'heading', 'text', 'actions', 'visual', 'stats'],
  },
  {
    id: 'hero-full-height-background',
    type: 'hero',
    name: 'Full-height hero with a background',
    structure: [
      'A background image layer pinned to the section, covered edge to edge.',
      'A dark overlay layer over it so the text keeps contrast.',
      'Centred eyebrow, heading, one sentence and one or two actions in light text, vertically centred.',
      'Optional scroll cue at the bottom.',
    ],
    baseLayout: 'card',
    axes: { visualTreatment: 'overlay', rhythm: 'var(--space-section-large)', background: 'none', textWidth: '60ch' },
    slots: ['eyebrow', 'heading', 'text', 'actions', 'visual'],
  },
  {
    id: 'feature-grid',
    type: 'features',
    name: 'Feature grid',
    structure: [
      'Section header: eyebrow and heading, left-aligned or centred, with an optional one-line intro.',
      'A grid of three or six cards; each card has an icon, a short title and two lines of text.',
      'Three columns on desktop, two on tablet, one on mobile.',
    ],
    baseLayout: 'grid',
    axes: { columns: '3', surface: 'card', rhythm: 'var(--space-section-medium)', background: 'none' },
    slots: ['eyebrow', 'heading', 'items'],
  },
  {
    id: 'feature-list-icons',
    type: 'features',
    name: 'Feature list with icons',
    structure: [
      'Section header: eyebrow and heading.',
      'A vertical list of rows; each row is an icon in a small circle on the left and a title plus one sentence on the right.',
      'Rows separated by hairline borders.',
    ],
    baseLayout: 'stack',
    axes: { alignment: 'start', rhythm: 'var(--space-section-medium)', surface: 'none', textWidth: '60ch' },
    slots: ['eyebrow', 'heading', 'items'],
  },
  {
    id: 'feature-rows-alternating',
    type: 'features',
    name: 'Alternating feature rows',
    structure: [
      'Two to four rows, each with a heading, one or two paragraphs and an optional link on one side and an image on the other.',
      'Alternate the sides row by row: text left, then text right.',
      'Stacked rows always put the text first.',
    ],
    baseLayout: 'columns-reverse',
    axes: { visualRatio: '16 / 9', visualTreatment: 'rounded', rhythm: 'var(--space-section-small)', background: 'none' },
    slots: ['eyebrow', 'heading', 'text', 'actions', 'visual'],
  },
  {
    id: 'cta-centered',
    type: 'cta',
    name: 'Call to action, centred',
    structure: [
      'A short heading, one sentence and one primary action, all centred.',
      'No visual; the surface colour or a gradient carries the emphasis.',
    ],
    baseLayout: 'stack-centered',
    axes: { rhythm: 'var(--space-section-large)', surface: 'inverted', background: 'none', textWidth: '44ch' },
    slots: ['eyebrow', 'heading', 'text', 'actions'],
  },
  {
    id: 'cta-side-image',
    type: 'cta',
    name: 'Call to action with a side image',
    structure: [
      'Left: heading, one sentence and an action row.',
      'Right: an image that runs to the viewport edge.',
      'Stacks with the text first on mobile.',
    ],
    baseLayout: 'breakout-reverse',
    axes: { visualRatio: '3 / 2', visualTreatment: 'full-bleed', rhythm: 'var(--space-section-medium)', background: 'none' },
    slots: ['eyebrow', 'heading', 'text', 'actions', 'visual'],
  },
  {
    id: 'cta-card',
    type: 'cta',
    name: 'Call to action card',
    structure: [
      'A single surface panel spanning the container.',
      'Text on one side: heading, one sentence, an action.',
      'An image or colour block filling the other side (leading on desktop).',
    ],
    baseLayout: 'contain-reverse',
    axes: { surface: 'panel', rhythm: 'var(--space-section-medium)', background: 'none' },
    slots: ['eyebrow', 'heading', 'text', 'actions', 'visual'],
  },
  {
    id: 'pricing-highlighted',
    type: 'pricing',
    name: 'Pricing cards with a highlighted plan',
    structure: [
      'Section header: eyebrow, heading and an optional billing toggle line.',
      'Three plan cards in a row: plan name, price with period, one-line description, a list of four to six included features and a button.',
      'The middle plan uses the inverted surface and the brand button; the others use plain cards.',
    ],
    baseLayout: 'grid',
    axes: { columns: '3', surface: 'card', rhythm: 'var(--space-section-medium)', background: 'none' },
    slots: ['eyebrow', 'heading', 'items'],
  },
  {
    id: 'pricing-horizontal',
    type: 'pricing',
    name: 'Horizontal pricing card',
    structure: [
      'A single wide card.',
      'Left: plan name, price and description.',
      'Middle: the included features as two short columns.',
      'Right: the action button.',
      'Collapses to a stack on mobile.',
    ],
    baseLayout: 'contain',
    axes: { surface: 'card', rhythm: 'var(--space-section-small)', background: 'none' },
    slots: ['eyebrow', 'heading', 'text', 'actions', 'items'],
  },
  {
    id: 'testimonial-cards',
    type: 'testimonials',
    name: 'Testimonial cards',
    structure: [
      'Section header: eyebrow and heading.',
      'Three cards, each with a short quote, then the author: avatar, name and role.',
      'Optional star rating or the company logo above the quote.',
    ],
    baseLayout: 'grid',
    axes: { columns: '3', surface: 'card', rhythm: 'var(--space-section-medium)', background: 'none' },
    slots: ['eyebrow', 'heading', 'items'],
  },
  {
    id: 'logo-strip',
    type: 'features',
    name: 'Customer logo strip',
    structure: [
      'One optional line of text introducing the logos.',
      'A single row of five to seven logos, evenly distributed and muted.',
      'Wraps to two rows on narrow screens.',
    ],
    baseLayout: 'auto-width',
    axes: { rhythm: 'var(--space-section-small)', surface: 'none', background: 'none' },
    slots: ['heading', 'logos'],
  },
  {
    id: 'team-grid',
    type: 'features',
    name: 'Team grid',
    structure: [
      'Section header: eyebrow and heading.',
      'A grid of people; each entry is a square portrait, a name and a role.',
      'Four columns on desktop, two on tablet, one on mobile.',
    ],
    baseLayout: 'grid',
    axes: { columns: '4', surface: 'none', rhythm: 'var(--space-section-medium)', background: 'none' },
    slots: ['eyebrow', 'heading', 'items'],
  },
  {
    id: 'faq-list',
    type: 'features',
    name: 'FAQ list',
    structure: [
      'Section header: eyebrow and heading.',
      'A narrow column of question rows; each row shows the question and expands to the answer.',
      'Width capped to a reading measure and centred.',
    ],
    baseLayout: 'stack-centered',
    axes: { alignment: 'center', rhythm: 'var(--space-section-medium)', surface: 'none', textWidth: '60ch' },
    slots: ['eyebrow', 'heading', 'items'],
  },
  {
    id: 'featured-posts',
    type: 'features',
    name: 'Blog and featured posts',
    structure: [
      'Section header: eyebrow and heading, with a link to all posts at the end of the same row.',
      'One large featured post: wide image, title, excerpt and date.',
      'Two or three smaller posts beside or below it.',
    ],
    baseLayout: 'columns',
    axes: { visualRatio: '16 / 9', visualTreatment: 'rounded', rhythm: 'var(--space-section-medium)', background: 'none' },
    slots: ['eyebrow', 'heading', 'actions', 'items'],
  },
  {
    id: 'newsletter-signup',
    type: 'cta',
    name: 'Newsletter signup',
    structure: [
      'Heading and one sentence on the left.',
      'An email input and a subscribe button side by side on the right, inside a form.',
      'A short privacy note under the form.',
      'Stacks on mobile.',
    ],
    baseLayout: 'auto-width',
    axes: { rhythm: 'var(--space-section-small)', surface: 'panel', background: 'none' },
    slots: ['heading', 'text', 'form'],
  },
  {
    id: 'contact-form',
    type: 'cta',
    name: 'Contact form',
    structure: [
      'Left column: heading, one sentence, and contact details (email, phone, address) as a small stack.',
      'Right column: a form with name, email and message fields and a submit button.',
      'Stacks with the details first on mobile.',
    ],
    baseLayout: 'columns',
    axes: { visualTreatment: 'plain', rhythm: 'var(--space-section-medium)', surface: 'none', background: 'none' },
    slots: ['eyebrow', 'heading', 'text', 'form'],
  },
  {
    id: 'footer-link-columns',
    type: 'footer',
    name: 'Footer with link columns',
    structure: [
      'Top row: brand name or logo with a short description on the left; three or four link columns (product, company, resources, legal) on the right.',
      'Bottom row: copyright on the left and social links on the right, separated by a hairline border.',
    ],
    baseLayout: 'auto-width',
    axes: { rhythm: 'var(--space-section-large)', surface: 'inverted', background: 'none' },
    slots: ['brand', 'columns', 'copyright', 'social'],
  },
  {
    id: 'stats-row',
    type: 'features',
    name: 'Stats row',
    structure: [
      'An optional short heading.',
      'Three or four stats in one row: a large number with a label under it.',
      'Evenly distributed; wraps to two columns on tablet and one on mobile.',
    ],
    baseLayout: 'auto-width',
    axes: { alignment: 'center', rhythm: 'var(--space-section-small)', surface: 'panel', background: 'none' },
    slots: ['heading', 'stats'],
  },
];

/** Every pattern, in catalogue order — copies, so a caller cannot mutate the catalogue. */
export function listSectionPatterns(): SectionPattern[] {
  return SECTION_PATTERNS.map((p) => ({ ...p, structure: [...p.structure], slots: [...p.slots], axes: { ...p.axes } }));
}

/** Patterns that build on a given base layout. */
export function patternsForLayout(layoutId: string): SectionPattern[] {
  return listSectionPatterns().filter((p) => p.baseLayout === layoutId);
}

/** True when a pattern points at a real layout; used by the guard test. */
export function hasValidBaseLayout(pattern: SectionPattern): boolean {
  return isBaseLayoutId(pattern.baseLayout);
}
