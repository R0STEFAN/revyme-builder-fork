import type * as t from '@babel/types';
import { findAttribute, traverse } from '@/code/parsing/ast-utils';
import { jsxTagName } from '@/code/oracle/checks/shared';
import { trace } from '@/shared/debug-trace';

export const CC_EPHEMERAL_PREFIX = '__cc_';

const SKIP_TAGS = new Set([
  'style',
  'script',
  'Fragment',
  'React.Fragment',
  'AnimatePresence',
  'LayoutGroup',
  'MotionConfig',
  'Suspense',
  'StrictMode',
]);

const NON_INSPECTABLE_SVG_TAGS = new Set([
  'defs',
  'linearGradient',
  'radialGradient',
  'stop',
  'clipPath',
  'mask',
  'filter',
]);

const DOM_FORWARDING_COMPONENT_TAGS = new Set([
  'Link',
  'Image',
  'MotionLink',
]);

export interface IndexedCodeElement {
  id: string;
  ephemeralId: string;
  hasExplicitDataId: boolean;
  tagName: string;
  index: number;
  node: t.JSXElement;
  sourceRange: {
    elStart: number;
    elEnd: number;
    openStart: number;
    openEnd: number;
    tagNameEnd: number;
  };
}

export function isEphemeralCodeComponentId(id: string): boolean {
  return id.startsWith(CC_EPHEMERAL_PREFIX);
}

export function isInspectableCodeJsxTag(tagName: string): boolean {
  if (!tagName || SKIP_TAGS.has(tagName)) return false;

  if (tagName.startsWith('motion.')) {
    const base = tagName.slice('motion.'.length);
    return !SKIP_TAGS.has(base) && !NON_INSPECTABLE_SVG_TAGS.has(base) && !/^fe[A-Z]/.test(base);
  }

  if (/^[a-z]/.test(tagName)) {
    if (NON_INSPECTABLE_SVG_TAGS.has(tagName) || /^fe[A-Z]/.test(tagName)) return false;
    return true;
  }

  return DOM_FORWARDING_COMPONENT_TAGS.has(tagName);
}

/**
 * Walk a JSX AST in deterministic pre-order and assign stable ephemeral IDs
 * (`__cc_<index>`) for inspectable elements, preserving any existing static `data-id`.
 */
export function assignCodeComponentElementIds(ast: t.File): IndexedCodeElement[] {
  const result: IndexedCodeElement[] = [];

  traverse(ast, {
    JSXElement(path) {
      const { node } = path;
      const opening = node.openingElement;
      const tagName = jsxTagName(opening.name);
      if (!isInspectableCodeJsxTag(tagName)) return;

      const index = result.length;
      const ephemeralId = `${CC_EPHEMERAL_PREFIX}${index}`;
      const dataIdAttr = findAttribute(opening, 'data-id');
      const staticDataId =
        dataIdAttr?.value?.type === 'StringLiteral' && dataIdAttr.value.value.length > 0
          ? dataIdAttr.value.value
          : null;

      result.push({
        id: staticDataId ?? ephemeralId,
        ephemeralId,
        hasExplicitDataId: staticDataId !== null,
        tagName,
        index,
        node,
        sourceRange: {
          elStart: node.start ?? 0,
          elEnd: node.end ?? 0,
          openStart: opening.start ?? 0,
          openEnd: opening.end ?? 0,
          tagNameEnd: opening.name.end ?? 0,
        },
      });
    },
  });

  trace.fn('codeComponentElementIds.assign', { count: result.length });
  return result;
}

export function findIndexedCodeElement(
  ast: t.File,
  idOrEphemeral: string,
): IndexedCodeElement | null {
  if (!idOrEphemeral) return null;
  const elements = assignCodeComponentElementIds(ast);
  return elements.find((el) => el.id === idOrEphemeral || el.ephemeralId === idOrEphemeral) ?? null;
}
