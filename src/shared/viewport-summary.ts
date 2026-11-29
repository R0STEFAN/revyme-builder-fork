export interface BoxBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type ViewportFoldPlace = 'in' | 'partly' | 'below' | 'above' | 'aside';

export interface ViewportSummaryBox extends BoxBounds {
  x?: number;
  y?: number;
  right?: number;
  bottom?: number;
}

export interface ViewportSummaryItem {
  nodeId: string | null;
  role: string;
  name: string;
  place: ViewportFoldPlace;
  box: ViewportSummaryBox;
}

export interface SemanticElementDescriptor {
  tag: string;
  roleAttr?: string | null;
  ariaHidden?: string | null;
  ariaLabel?: string | null;
  labelledbyText?: string | null;
  alt?: string | null;
  title?: string | null;
  placeholder?: string | null;
  href?: string | null;
  inputType?: string | null;
  valueAttr?: string | null;
  text?: string | null;
  directText?: string | null;
  hasChildElements?: boolean;
}

const MAX_NAME_LENGTH = 160;

const LANDMARK_OR_CONTAINER_ROLES = new Set([
  'banner',
  'navigation',
  'contentinfo',
  'main',
  'complementary',
  'region',
  'article',
  'form',
  'list',
  'table',
  'row',
  'dialog',
  'figure',
]);

function collapseWhitespace(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.replace(/\s+/g, ' ').trim();
}

function capName(name: string): string {
  if (name.length <= MAX_NAME_LENGTH) return name;
  return `${name.slice(0, MAX_NAME_LENGTH - 1)}…`;
}

/**
 * Classify a viewport-normalized bounding box relative to `[0, viewportWidth] x [0, foldHeight]`.
 */
export function classifyFoldPlacement(
  box: BoxBounds,
  viewportWidth: number,
  foldHeight: number,
): ViewportFoldPlace {
  const right = box.left + box.width;
  const bottom = box.top + box.height;

  const isHorizontallyOutside =
    box.left >= viewportWidth || (box.width > 0 ? right <= 0 : box.left < 0);
  if (isHorizontallyOutside) {
    return 'aside';
  }

  const isAbove = box.height > 0 ? bottom <= 0 : box.top < 0;
  if (isAbove) {
    return 'above';
  }

  if (box.top >= foldHeight) {
    return 'below';
  }

  if (box.left >= 0 && right <= viewportWidth && box.top >= 0 && bottom <= foldHeight) {
    return 'in';
  }

  return 'partly';
}

/**
 * Map explicit `role` or implicit HTML ARIA role + accessible name.
 * Returns `null` when an element is hidden, presentational, decorative, or a
 * nameless non-semantic layout wrapper.
 */
export function resolveSemanticRoleAndName(
  desc: SemanticElementDescriptor,
): { role: string; name: string } | null {
  if (desc.ariaHidden === 'true') return null;

  const explicitRoleRaw = collapseWhitespace(desc.roleAttr).toLowerCase();
  const explicitRole = explicitRoleRaw ? explicitRoleRaw.split(/\s+/)[0] : '';
  if (explicitRole === 'presentation' || explicitRole === 'none') {
    return null;
  }

  const tag = desc.tag.toLowerCase();
  const explicitLabel =
    collapseWhitespace(desc.ariaLabel) ||
    collapseWhitespace(desc.labelledbyText);

  let role = explicitRole;
  if (!role) {
    switch (tag) {
      case 'button':
        role = 'button';
        break;
      case 'a':
        role = desc.href !== null && desc.href !== undefined ? 'link' : 'generic';
        break;
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        role = 'heading';
        break;
      case 'img':
        role = 'img';
        break;
      case 'svg':
        role = explicitLabel || collapseWhitespace(desc.title) ? 'img' : '';
        if (!role) return null;
        break;
      case 'input': {
        const inputType = (desc.inputType || 'text').toLowerCase();
        if (inputType === 'hidden') return null;
        if (inputType === 'button' || inputType === 'submit' || inputType === 'reset' || inputType === 'image') {
          role = 'button';
        } else if (inputType === 'checkbox') {
          role = 'checkbox';
        } else if (inputType === 'radio') {
          role = 'radio';
        } else if (inputType === 'search') {
          role = 'searchbox';
        } else if (inputType === 'number') {
          role = 'spinbutton';
        } else if (inputType === 'range') {
          role = 'slider';
        } else {
          role = 'textbox';
        }
        break;
      }
      case 'textarea':
        role = 'textbox';
        break;
      case 'select':
        role = 'combobox';
        break;
      case 'nav':
        role = 'navigation';
        break;
      case 'header':
        role = 'banner';
        break;
      case 'footer':
        role = 'contentinfo';
        break;
      case 'main':
        role = 'main';
        break;
      case 'aside':
        role = 'complementary';
        break;
      case 'article':
        role = 'article';
        break;
      case 'form':
        role = 'form';
        break;
      case 'section':
        role = explicitLabel ? 'region' : 'generic';
        break;
      case 'ul':
      case 'ol':
      case 'menu':
        role = 'list';
        break;
      case 'li':
        role = 'listitem';
        break;
      case 'p':
        role = 'paragraph';
        break;
      case 'table':
        role = 'table';
        break;
      case 'tr':
        role = 'row';
        break;
      case 'th':
        role = 'columnheader';
        break;
      case 'td':
        role = 'cell';
        break;
      case 'dialog':
        role = 'dialog';
        break;
      case 'blockquote':
        role = 'blockquote';
        break;
      case 'figure':
        role = 'figure';
        break;
      case 'figcaption':
        role = 'caption';
        break;
      default:
        role = 'generic';
        break;
    }
  }

  const buttonInputValue =
    tag === 'input' && ['button', 'submit', 'reset'].includes((desc.inputType || '').toLowerCase())
      ? collapseWhitespace(desc.valueAttr)
      : '';

  const labelCandidate =
    explicitLabel ||
    collapseWhitespace(desc.alt) ||
    collapseWhitespace(desc.title) ||
    collapseWhitespace(desc.placeholder) ||
    buttonInputValue;

  let name = labelCandidate;
  if (!name && !LANDMARK_OR_CONTAINER_ROLES.has(role)) {
    if (role === 'generic' && !explicitRole && desc.hasChildElements) {
      name = collapseWhitespace(desc.directText);
    } else {
      name = collapseWhitespace(desc.text);
    }
  }

  // Keep summary lightweight by dropping nameless layout-only wrappers unless
  // an explicit ARIA role was authored on the element.
  if (role === 'generic' && !explicitRole && !name) {
    return null;
  }

  return {
    role,
    name: capName(name),
  };
}

export function summarizeFoldCounts(items: ReadonlyArray<{ place: ViewportFoldPlace }>): {
  total: number;
  in: number;
  partly: number;
  below: number;
  above: number;
  aside: number;
} {
  const counts = {
    total: items.length,
    in: 0,
    partly: 0,
    below: 0,
    above: 0,
    aside: 0,
  };
  for (const item of items) {
    counts[item.place] += 1;
  }
  return counts;
}
