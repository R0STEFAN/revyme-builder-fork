// code-component-prop-path.ts — Immutable prop-path updates and JSX attribute
// read/write helpers for inline `data-prop` editing in Code Components.

import type * as t from '@babel/types';
import { findAttribute, findFirstElementByDataId, parseJSX, traverse } from '../parsing/ast-utils';
import { formatStringAttr, writeTagAttr } from '../components/jsx-tag-attrs';
import { trace } from '@/shared/debug-trace';

export type PropPathSegment = string | number;

/**
 * Parse a `data-prop` path such as `'headline'`, `'hero.title'`, or
 * `'items[1].title'` into ordered object keys and array indices.
 */
export function parsePropPath(propPath: string): PropPathSegment[] {
  const trimmed = propPath.trim();
  if (!trimmed) return [];
  const segments: PropPathSegment[] = [];
  const tokenRe = /([^.[\]]+)|\[(\d+|"[^"]*"|'[^']*')\]/g;
  let match: RegExpExecArray | null;
  let consumed = 0;
  while ((match = tokenRe.exec(trimmed)) !== null) {
    // Allow dot separators between tokens; reject malformed gaps.
    const gap = trimmed.slice(consumed, match.index);
    if (gap && gap !== '.') return [];
    consumed = match.index + match[0].length;
    if (match[2] !== undefined) {
      const inner = match[2];
      if (/^\d+$/.test(inner)) {
        segments.push(Number(inner));
      } else {
        segments.push(inner.slice(1, -1));
      }
    } else if (match[1] !== undefined) {
      segments.push(match[1]);
    }
  }
  if (consumed !== trimmed.length) return [];
  return segments;
}

/**
 * Immutably set `propPath` to `nextValue` on a props object, supporting both
 * flat props (`'headline'`) and indexed array paths (`'items[1].title'`).
 */
export function applyPropPathUpdate<T extends Record<string, any>>(
  props: T,
  propPath: string,
  nextValue: unknown,
): T {
  const segments = parsePropPath(propPath);
  if (segments.length === 0) return props;

  const setAt = (cur: any, idx: number): any => {
    const seg = segments[idx];
    const isLast = idx === segments.length - 1;
    if (typeof seg === 'number') {
      const arr = Array.isArray(cur) ? [...cur] : [];
      arr[seg] = isLast ? nextValue : setAt(arr[seg], idx + 1);
      return arr;
    }
    const obj = cur && typeof cur === 'object' && !Array.isArray(cur) ? { ...cur } : {};
    obj[seg] = isLast ? nextValue : setAt(obj[seg], idx + 1);
    return obj;
  };

  return setAt(props, 0) as T;
}

/** Read a nested value by `propPath` from a props record, or `undefined`. */
export function readPropPathValue(
  props: Record<string, any> | undefined | null,
  propPath: string,
): unknown {
  if (!props || typeof props !== 'object') return undefined;
  const segments = parsePropPath(propPath);
  if (segments.length === 0) return undefined;
  let cur: any = props;
  for (const seg of segments) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[seg as any];
  }
  return cur;
}

/** Evaluate a static Babel expression literal (strings, numbers, booleans, null, arrays, objects). */
function evaluateStaticExpression(expr: any): unknown {
  if (!expr) return undefined;
  switch (expr.type) {
    case 'StringLiteral':
    case 'NumericLiteral':
    case 'BooleanLiteral':
      return expr.value;
    case 'NullLiteral':
      return null;
    case 'TemplateLiteral':
      if (expr.expressions?.length > 0) return undefined;
      return expr.quasis.map((q: any) => q.value.cooked).join('');
    case 'UnaryExpression':
      if (expr.operator === '-' && expr.argument?.type === 'NumericLiteral') {
        return -expr.argument.value;
      }
      return undefined;
    case 'ArrayExpression': {
      const out: unknown[] = [];
      for (const el of expr.elements) {
        if (!el) return undefined;
        const v = evaluateStaticExpression(el);
        if (v === undefined) return undefined;
        out.push(v);
      }
      return out;
    }
    case 'ObjectExpression': {
      const obj: Record<string, unknown> = {};
      for (const prop of expr.properties) {
        if (prop.type !== 'ObjectProperty' || prop.computed) return undefined;
        const key =
          prop.key.type === 'Identifier'
            ? prop.key.name
            : prop.key.type === 'StringLiteral' || prop.key.type === 'NumericLiteral'
              ? String(prop.key.value)
              : null;
        if (key === null) return undefined;
        const val = evaluateStaticExpression(prop.value);
        if (val === undefined) return undefined;
        obj[key] = val;
      }
      return obj;
    }
    default:
      return undefined;
  }
}

function resolveExpressionNodeAtPath(rootExpr: any, tailSegments: PropPathSegment[]): any {
  let cur = rootExpr;
  for (const seg of tailSegments) {
    if (!cur) return null;
    if (typeof seg === 'number') {
      if (cur.type !== 'ArrayExpression') return null;
      cur = cur.elements?.[seg] ?? null;
    } else {
      if (cur.type !== 'ObjectExpression') return null;
      let found: any = null;
      for (const prop of cur.properties) {
        if (prop.type !== 'ObjectProperty' || prop.computed) continue;
        const key =
          prop.key.type === 'Identifier'
            ? prop.key.name
            : prop.key.type === 'StringLiteral' || prop.key.type === 'NumericLiteral'
              ? String(prop.key.value)
              : null;
        if (key === seg) {
          found = prop.value;
          break;
        }
      }
      cur = found;
    }
  }
  return cur;
}

function extractTranslationCallKey(expr: any): string | null {
  if (!expr || expr.type !== 'CallExpression') return null;
  const callee = expr.callee;
  if (callee?.type === 'Identifier') {
    if (callee.name === 'useResponsiveText') return null;
  } else if (
    callee?.type === 'MemberExpression' &&
    callee.object?.type === 'Identifier' &&
    callee.property?.type === 'Identifier' &&
    callee.property.name === 'raw'
  ) {
    // Allow t.raw('key')
  } else {
    return null;
  }
  const arg = expr.arguments?.[0];
  return arg?.type === 'StringLiteral' ? arg.value : null;
}

/**
 * Inspect `code` for the element with `data-id={nodeId}` and check if the prop
 * (or nested array/object field) at `propPath` is bound to `{t('key')}`.
 */
export function detectInstancePropTranslationKey(
  code: string,
  nodeId: string,
  propPath: string,
): string | null {
  const segments = parsePropPath(propPath);
  if (segments.length === 0) return null;
  const rootProp = String(segments[0]);
  const ast = parseJSX(code);
  if (!ast) return null;

  let key: string | null = null;
  findFirstElementByDataId(ast, nodeId, (path) => {
    const attr = findAttribute(path.node.openingElement, rootProp);
    if (attr?.value?.type === 'JSXExpressionContainer') {
      const targetExpr =
        segments.length === 1
          ? attr.value.expression
          : resolveExpressionNodeAtPath(attr.value.expression, segments.slice(1));
      key = extractTranslationCallKey(targetExpr);
    }
    path.stop();
  });
  return key;
}

/**
 * Read the static literal value of `propPath` on the instance tag with `data-id={nodeId}`,
 * or `undefined` when absent / non-static.
 */
export function readInstancePropPathValueInCode(
  code: string,
  nodeId: string,
  propPath: string,
): unknown {
  const segments = parsePropPath(propPath);
  if (segments.length === 0) return undefined;
  const rootProp = String(segments[0]);
  const ast = parseJSX(code);
  if (!ast) return undefined;

  let result: unknown = undefined;
  findFirstElementByDataId(ast, nodeId, (path) => {
    const attr = findAttribute(path.node.openingElement, rootProp);
    if (!attr) {
      path.stop();
      return;
    }
    if (segments.length === 1) {
      if (attr.value?.type === 'StringLiteral') {
        result = attr.value.value;
      } else if (attr.value?.type === 'JSXExpressionContainer') {
        result = evaluateStaticExpression(attr.value.expression);
      } else if (attr.value == null) {
        result = true;
      }
    } else if (attr.value?.type === 'JSXExpressionContainer') {
      const rootVal = evaluateStaticExpression(attr.value.expression);
      if (rootVal && typeof rootVal === 'object') {
        result = readPropPathValue({ [rootProp]: rootVal }, propPath);
      }
    }
    path.stop();
  });
  return result;
}

/** Read the namespace string passed to `useTranslations('ns')` in `code`, if any. */
export function readTranslationNamespaceInCode(code: string): string | null {
  const ast = parseJSX(code);
  if (!ast) return null;
  let ns: string | null = null;
  traverse(ast, {
    CallExpression(path) {
      const callee = path.node.callee;
      if (callee.type === 'Identifier' && callee.name === 'useTranslations') {
        const arg = path.node.arguments?.[0];
        if (arg?.type === 'StringLiteral') {
          ns = arg.value;
          path.stop();
        }
      }
    },
  });
  return ns;
}

/**
 * Update a Code Component instance's prop at `propPath` (flat `'headline'` or
 * nested `'items[1].title'`) inside JSX `code`, preserving surrounding formatting.
 */
export function updateCodeComponentPropPathInCode(
  code: string,
  nodeId: string,
  propPath: string,
  nextValue: unknown,
  fallbackRootValue?: unknown,
): string {
  const segments = parsePropPath(propPath);
  if (segments.length === 0) return code;
  const rootProp = String(segments[0]);

  const ast = parseJSX(code);
  if (!ast) return code;

  let openingSpan: { start: number; end: number } | null = null;
  let openingNode: t.JSXOpeningElement | null = null;
  findFirstElementByDataId(ast, nodeId, (path) => {
    const opening = path.node.openingElement;
    if (opening.start != null && opening.end != null) {
      openingSpan = { start: opening.start, end: opening.end };
      openingNode = opening;
    }
    path.stop();
  });

  if (!openingSpan || !openingNode) {
    trace.action('code-component-prop-path:node-not-found', { nodeId, propPath });
    return code;
  }

  const { start, end } = openingSpan;
  const tagContent = code.slice(start, end);

  let attrText: string;
  if (segments.length === 1) {
    attrText =
      typeof nextValue === 'string'
        ? formatStringAttr(rootProp, nextValue)
        : `${rootProp}={${JSON.stringify(nextValue)}}`;
  } else {
    const existingAttr = findAttribute(openingNode, rootProp);
    let currentRoot: unknown = undefined;
    if (existingAttr?.value?.type === 'JSXExpressionContainer') {
      currentRoot = evaluateStaticExpression(existingAttr.value.expression);
    }
    if (currentRoot === undefined && fallbackRootValue !== undefined) {
      currentRoot = fallbackRootValue;
    }
    const updatedContainer = applyPropPathUpdate(
      { [rootProp]: currentRoot },
      propPath,
      nextValue,
    );
    attrText = `${rootProp}={${JSON.stringify(updatedContainer[rootProp])}}`;
  }

  const nextTag = writeTagAttr(tagContent, rootProp, attrText);
  if (nextTag === null) {
    trace.error('code-component-prop-path:write-failed', { nodeId, propPath });
    return code;
  }

  trace.action('code-component-prop-path:updated', { nodeId, propPath });
  return code.slice(0, start) + nextTag + code.slice(end);
}
