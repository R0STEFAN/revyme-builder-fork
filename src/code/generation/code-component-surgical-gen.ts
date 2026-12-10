import type * as t from '@babel/types';
import { findAttribute, parseJSX } from '@/code/parsing/ast-utils';
import {
  findIndexedCodeElement,
} from '@/code/components/code-component-element-ids';
import { generateNodeId } from '@/shared/id-utils';
import { trace } from '@/shared/debug-trace';

export interface SurgicalStyleOptions {
  forceDetachDynamic?: boolean;
}

export interface SurgicalMutationResult {
  code: string;
  /** Stable data-id after lazy injection (equals input nodeId if already explicit) */
  resolvedNodeId: string;
  /** True if an ephemeral __cc_N id was promoted to a real data-id */
  mintedDataId: boolean;
  /** Keys skipped because their existing AST value was a dynamic expression */
  skippedDynamicKeys: string[];
}

interface ByteEdit {
  start: number;
  end: number;
  text: string;
}

const VALID_IDENTIFIER_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;

/**
 * Return true if an AST property value in `style={{ ... }}` is a static literal
 * safe to overwrite without losing dynamic JS logic.
 */
export function isStaticStyleAstValue(node: t.Node): boolean {
  if (node.type === 'StringLiteral' || node.type === 'NumericLiteral') {
    return true;
  }
  if (
    node.type === 'UnaryExpression' &&
    node.operator === '-' &&
    node.argument.type === 'NumericLiteral'
  ) {
    return true;
  }
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return true;
  }
  return false;
}

function formatStyleKey(key: string): string {
  if (VALID_IDENTIFIER_RE.test(key)) {
    return key;
  }
  const escaped = key.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  return `'${escaped}'`;
}

function formatStyleValue(val: string): string {
  const escapedBase = val
    .replace(/\\/g, '\\\\')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
  if (val.includes("'")) {
    return `"${escapedBase.replace(/"/g, '\\"')}"`;
  }
  return `'${escapedBase.replace(/'/g, "\\'")}'`;
}

function getObjectPropertyKey(prop: t.ObjectProperty): string | null {
  if (prop.computed) return null;
  if (prop.key.type === 'Identifier') return prop.key.name;
  if (prop.key.type === 'StringLiteral') return prop.key.value;
  if (prop.key.type === 'NumericLiteral') return String(prop.key.value);
  return null;
}

function applyByteEdits(code: string, edits: ByteEdit[]): string {
  if (edits.length === 0) return code;
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let next = code;
  for (const edit of sorted) {
    next = next.slice(0, edit.start) + edit.text + next.slice(edit.end);
  }
  return next;
}

function getLineIndentAt(code: string, offset: number): string {
  let lineStart = offset;
  while (lineStart > 0 && code[lineStart - 1] !== '\n') {
    lineStart--;
  }
  const match = code.slice(lineStart, offset).match(/^[ \t]*/);
  return match ? match[0] : '';
}

function findTrailingCommaEnd(code: string, afterPropEnd: number): number {
  let i = afterPropEnd;
  while (i < code.length && (code[i] === ' ' || code[i] === '\t')) {
    i++;
  }
  return code[i] === ',' ? i + 1 : afterPropEnd;
}

/**
 * Lazily inject a real `data-id="..."` onto the target element if it currently
 * only has an ephemeral `__cc_N` ID. Preserves all surrounding bytes identically.
 */
export function ensureNodeDataIdSurgical(
  code: string,
  nodeId: string,
): { code: string; resolvedNodeId: string; mintedDataId: boolean } {
  trace.fn('code-component-surgical-gen:ensureNodeDataIdSurgical', { nodeId });

  const ast = parseJSX(code);
  if (!ast) {
    return { code, resolvedNodeId: nodeId, mintedDataId: false };
  }

  const el = findIndexedCodeElement(ast, nodeId);
  if (!el) {
    return { code, resolvedNodeId: nodeId, mintedDataId: false };
  }

  if (el.hasExplicitDataId) {
    return { code, resolvedNodeId: el.id, mintedDataId: false };
  }

  const opening = el.node.openingElement;
  const existingAttr = findAttribute(opening, 'data-id');
  const mintedId = generateNodeId('cc');

  if (existingAttr) {
    if (
      existingAttr.value?.type === 'StringLiteral' &&
      existingAttr.value.value.length === 0 &&
      existingAttr.start != null &&
      existingAttr.end != null
    ) {
      const nextCode =
        code.slice(0, existingAttr.start) +
        `data-id="${mintedId}"` +
        code.slice(existingAttr.end);
      return { code: nextCode, resolvedNodeId: mintedId, mintedDataId: true };
    }
    return { code, resolvedNodeId: nodeId, mintedDataId: false };
  }

  const insertAt = el.sourceRange.tagNameEnd;
  const nextCode = code.slice(0, insertAt) + ` data-id="${mintedId}"` + code.slice(insertAt);
  return { code: nextCode, resolvedNodeId: mintedId, mintedDataId: true };
}

function insertObjectEntriesSurgical(
  code: string,
  obj: t.ObjectExpression,
  newEntries: Array<[string, string]>,
): string {
  if (newEntries.length === 0 || obj.start == null || obj.end == null) {
    return code;
  }

  const formattedPairs = newEntries.map(
    ([key, val]) => `${formatStyleKey(key)}: ${formatStyleValue(val)}`,
  );
  const isMultiline = code.slice(obj.start, obj.end).includes('\n');
  const firstSpread = obj.properties.find(
    (p): p is t.SpreadElement => p.type === 'SpreadElement',
  );

  if (firstSpread && firstSpread.start != null) {
    if (isMultiline) {
      const indent = getLineIndentAt(code, firstSpread.start);
      const insertText = formattedPairs.map((pair) => `${pair},\n${indent}`).join('');
      return code.slice(0, firstSpread.start) + insertText + code.slice(firstSpread.start);
    }
    const insertText = `${formattedPairs.join(', ')}, `;
    return code.slice(0, firstSpread.start) + insertText + code.slice(firstSpread.start);
  }

  if (obj.properties.length === 0) {
    return (
      code.slice(0, obj.start + 1) +
      ` ${formattedPairs.join(', ')} ` +
      code.slice(obj.end - 1)
    );
  }

  const lastProp = obj.properties[obj.properties.length - 1];
  if (lastProp.start == null || lastProp.end == null) {
    return code;
  }

  const between = code.slice(lastProp.end, obj.end - 1);
  const commaOffset = between.indexOf(',');
  const hasTrailingComma = commaOffset !== -1 && between.slice(0, commaOffset).trim() === '';

  if (isMultiline) {
    const indent = getLineIndentAt(code, lastProp.start);
    if (hasTrailingComma) {
      const insertAt = lastProp.end + commaOffset + 1;
      const insertText = `\n${indent}${formattedPairs.join(`,\n${indent}`)},`;
      return code.slice(0, insertAt) + insertText + code.slice(insertAt);
    }
    const insertText = `,\n${indent}${formattedPairs.join(`,\n${indent}`)}`;
    return code.slice(0, lastProp.end) + insertText + code.slice(lastProp.end);
  }

  if (hasTrailingComma) {
    const insertAt = lastProp.end + commaOffset + 1;
    const insertText = ` ${formattedPairs.join(', ')}`;
    return code.slice(0, insertAt) + insertText + code.slice(insertAt);
  }

  const insertText = `, ${formattedPairs.join(', ')}`;
  return code.slice(0, lastProp.end) + insertText + code.slice(lastProp.end);
}

/**
 * Surgically update, add, or delete (`''`) inline `style` properties on a Code Component
 * JSX element using exact AST byte-range splicing. Never calls Babel `generate(ast)`.
 * Skips dynamic expression property values unless `options.forceDetachDynamic` is true,
 * and lazily injects `data-id` when the edited element only has an ephemeral `__cc_N` ID.
 */
export function updateCodeComponentStyleSurgical(
  code: string,
  nodeId: string,
  styleChanges: Record<string, string>,
  options?: SurgicalStyleOptions,
): SurgicalMutationResult {
  trace.fn('code-component-surgical-gen:updateCodeComponentStyleSurgical', {
    nodeId,
    keys: Object.keys(styleChanges),
    forceDetachDynamic: options?.forceDetachDynamic,
  });

  const ast = parseJSX(code);
  if (!ast) {
    return {
      code,
      resolvedNodeId: nodeId,
      mintedDataId: false,
      skippedDynamicKeys: [],
    };
  }

  const el = findIndexedCodeElement(ast, nodeId);
  if (!el) {
    return {
      code,
      resolvedNodeId: nodeId,
      mintedDataId: false,
      skippedDynamicKeys: [],
    };
  }

  const opening = el.node.openingElement;
  const styleAttr = findAttribute(opening, 'style');
  const skippedDynamicKeys: string[] = [];
  let nextCode = code;

  if (!styleAttr) {
    // Case A: No existing style attribute
    const nonEmptyEntries = Object.entries(styleChanges).filter(([, val]) => val !== '');
    if (nonEmptyEntries.length === 0 || opening.end == null || opening.name.end == null) {
      return {
        code,
        resolvedNodeId: el.id,
        mintedDataId: false,
        skippedDynamicKeys,
      };
    }

    const entriesStr = nonEmptyEntries
      .map(([k, v]) => `${formatStyleKey(k)}: ${formatStyleValue(v)}`)
      .join(', ');
    let insertAt = opening.selfClosing ? opening.end - 2 : opening.end - 1;
    while (insertAt > opening.name.end && /\s/.test(code[insertAt - 1])) {
      insertAt--;
    }
    nextCode = code.slice(0, insertAt) + ` style={{ ${entriesStr} }}` + code.slice(insertAt);
  } else if (
    styleAttr.value?.type === 'JSXExpressionContainer' &&
    styleAttr.value.expression.type === 'ObjectExpression'
  ) {
    // Case C: style={{ ... }} ObjectExpression
    const obj = styleAttr.value.expression;
    const existingProps = new Map<string, { prop: t.ObjectProperty; index: number }>();

    obj.properties.forEach((prop, index) => {
      if (prop.type !== 'ObjectProperty') return;
      const key = getObjectPropertyKey(prop);
      if (key !== null) {
        existingProps.set(key, { prop, index });
      }
    });

    const edits: ByteEdit[] = [];
    const removedIndices = new Set<number>();
    const newEntries: Array<[string, string]> = [];

    for (const [key, rawVal] of Object.entries(styleChanges)) {
      const existing = existingProps.get(key);
      if (existing) {
        const { prop, index } = existing;
        if (!isStaticStyleAstValue(prop.value) && !options?.forceDetachDynamic) {
          skippedDynamicKeys.push(key);
          continue;
        }
        if (rawVal === '') {
          removedIndices.add(index);
        } else if (prop.shorthand && prop.start != null && prop.end != null) {
          edits.push({
            start: prop.start,
            end: prop.end,
            text: `${formatStyleKey(key)}: ${formatStyleValue(rawVal)}`,
          });
        } else if (prop.value.start != null && prop.value.end != null) {
          edits.push({
            start: prop.value.start,
            end: prop.value.end,
            text: formatStyleValue(rawVal),
          });
        }
      } else if (rawVal !== '') {
        newEntries.push([key, rawVal]);
      }
    }

    if (removedIndices.size > 0 && obj.start != null && obj.end != null) {
      const props = obj.properties;
      const keptCount = props.length - removedIndices.size;

      if (keptCount === 0) {
        edits.push({
          start: obj.start + 1,
          end: obj.end - 1,
          text: newEntries.length > 0 ? '' : ' ',
        });
      } else {
        let idx = 0;
        while (idx < props.length) {
          if (!removedIndices.has(idx)) {
            idx++;
            continue;
          }
          const runStart = idx;
          while (idx + 1 < props.length && removedIndices.has(idx + 1)) {
            idx++;
          }
          const runEnd = idx;

          if (runEnd < props.length - 1) {
            const startOffset = props[runStart].start;
            const endOffset = props[runEnd + 1].start;
            if (startOffset != null && endOffset != null) {
              edits.push({ start: startOffset, end: endOffset, text: '' });
            }
          } else {
            const prevEnd = props[runStart - 1].end;
            const lastEnd = props[runEnd].end;
            if (prevEnd != null && lastEnd != null) {
              edits.push({
                start: prevEnd,
                end: findTrailingCommaEnd(code, lastEnd),
                text: '',
              });
            }
          }
          idx++;
        }
      }
    }

    nextCode = applyByteEdits(code, edits);

    if (newEntries.length > 0) {
      const targetAst = edits.length > 0 ? parseJSX(nextCode) : ast;
      const targetEl = targetAst ? findIndexedCodeElement(targetAst, el.ephemeralId) : null;
      const targetStyleAttr = targetEl
        ? findAttribute(targetEl.node.openingElement, 'style')
        : null;
      if (
        targetStyleAttr?.value?.type === 'JSXExpressionContainer' &&
        targetStyleAttr.value.expression.type === 'ObjectExpression'
      ) {
        nextCode = insertObjectEntriesSurgical(
          nextCode,
          targetStyleAttr.value.expression,
          newEntries,
        );
      }
    }
  } else {
    // Case B: style={expr} where expr is not an ObjectExpression (e.g. style={cardStyle})
    const nonEmptyEntries = Object.entries(styleChanges).filter(([, val]) => val !== '');
    if (nonEmptyEntries.length === 0) {
      return {
        code,
        resolvedNodeId: el.id,
        mintedDataId: false,
        skippedDynamicKeys,
      };
    }

    const entriesStr = nonEmptyEntries
      .map(([k, v]) => `${formatStyleKey(k)}: ${formatStyleValue(v)}`)
      .join(', ');

    if (styleAttr.value?.type === 'JSXExpressionContainer') {
      const expr = styleAttr.value.expression;
      if (expr.type === 'JSXEmptyExpression') {
        if (styleAttr.value.start != null && styleAttr.value.end != null) {
          nextCode =
            code.slice(0, styleAttr.value.start) +
            `{{ ${entriesStr} }}` +
            code.slice(styleAttr.value.end);
        }
      } else if (expr.start != null && expr.end != null) {
        const exprText = code.slice(expr.start, expr.end);
        const spreadTarget = expr.type === 'SequenceExpression' ? `(${exprText})` : exprText;
        nextCode =
          code.slice(0, expr.start) +
          `{ ...${spreadTarget}, ${entriesStr} }` +
          code.slice(expr.end);
      }
    } else if (styleAttr.start != null && styleAttr.end != null) {
      nextCode =
        code.slice(0, styleAttr.start) +
        `style={{ ${entriesStr} }}` +
        code.slice(styleAttr.end);
    }
  }

  if (nextCode === code) {
    return {
      code,
      resolvedNodeId: el.id,
      mintedDataId: false,
      skippedDynamicKeys,
    };
  }

  if (!el.hasExplicitDataId) {
    const injected = ensureNodeDataIdSurgical(nextCode, el.ephemeralId);
    return {
      code: injected.code,
      resolvedNodeId: injected.resolvedNodeId,
      mintedDataId: injected.mintedDataId,
      skippedDynamicKeys,
    };
  }

  return {
    code: nextCode,
    resolvedNodeId: el.id,
    mintedDataId: false,
    skippedDynamicKeys,
  };
}
