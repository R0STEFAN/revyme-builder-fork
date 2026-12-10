import type { NodePath } from '@babel/traverse';
import * as t from '@babel/types';
import { assignCodeComponentElementIds } from '@/code/components/code-component-element-ids';
import { jsxTagName } from '@/code/oracle/checks/shared';
import { parseJSX, traverse } from '@/code/parsing/ast-utils';
import { trace } from '@/shared/debug-trace';
import { checkStructuralMoveSafety } from './code-component-structural-safety';

type SlotNode = t.JSXElement | t.JSXExpressionContainer;

interface LineContext {
  isOwnLine: boolean;
  lineBreakStart: number;
  lineStart: number;
  indent: string;
}

const SKIP_SLOT_TAGS = new Set(['style', 'script']);

function resolveMovableSlot(
  sourcePath: NodePath<t.JSXElement>,
): { slotNode: SlotNode; sourceParentEl: t.JSXElement } | null {
  const parent = sourcePath.parentPath;
  if (parent?.isJSXElement()) {
    return { slotNode: sourcePath.node, sourceParentEl: parent.node };
  }
  if (parent?.isJSXExpressionContainer() && parent.parentPath?.isJSXElement()) {
    return { slotNode: parent.node, sourceParentEl: parent.parentPath.node };
  }
  if (
    parent?.isLogicalExpression() &&
    parent.node.right === sourcePath.node &&
    parent.parentPath?.isJSXExpressionContainer() &&
    parent.parentPath.parentPath?.isJSXElement()
  ) {
    return { slotNode: parent.parentPath.node, sourceParentEl: parent.parentPath.parentPath.node };
  }
  return null;
}

function containsJSXElement(node: t.Node | null | undefined): boolean {
  if (!node) return false;
  if (t.isJSXElement(node) || t.isJSXFragment(node)) return true;

  let found = false;
  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const val = (node as unknown as Record<string, unknown>)[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === 'object' && 'type' in item && containsJSXElement(item as t.Node)) {
          found = true;
          break;
        }
      }
    } else if (val && typeof val === 'object' && 'type' in val && containsJSXElement(val as t.Node)) {
      found = true;
    }
    if (found) break;
  }
  return found;
}

function collectDirectChildSlots(parentEl: t.JSXElement): SlotNode[] {
  const slots: SlotNode[] = [];
  for (const child of parentEl.children) {
    if (t.isJSXElement(child)) {
      const tag = jsxTagName(child.openingElement.name);
      if (SKIP_SLOT_TAGS.has(tag)) continue;
      slots.push(child);
    } else if (t.isJSXExpressionContainer(child)) {
      if (t.isJSXEmptyExpression(child.expression)) continue;
      if (containsJSXElement(child.expression)) {
        slots.push(child);
      }
    }
  }
  return slots;
}

function getLineContext(text: string, pos: number): LineContext {
  const prevNewline = text.lastIndexOf('\n', pos - 1);
  if (prevNewline === -1) {
    const before = text.slice(0, pos);
    const isOwnLine = /^[ \t]*$/.test(before);
    return { isOwnLine, lineBreakStart: -1, lineStart: 0, indent: isOwnLine ? before : '' };
  }

  const lineStart = prevNewline + 1;
  const lineBreakStart = prevNewline > 0 && text[prevNewline - 1] === '\r' ? prevNewline - 1 : prevNewline;
  const before = text.slice(lineStart, pos);
  const isOwnLine = /^[ \t]*$/.test(before);
  return {
    isOwnLine,
    lineBreakStart,
    lineStart,
    indent: isOwnLine ? before : '',
  };
}

function reindentSnippet(
  snippet: string,
  sourceIndent: string | null,
  targetIndent: string,
  eol: string,
): string {
  if (sourceIndent === null || sourceIndent === targetIndent) {
    return snippet;
  }

  const lines = snippet.split(/\r?\n/);
  if (lines.length <= 1) return snippet;

  const adjusted = [lines[0]];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.length === 0) {
      adjusted.push(line);
    } else if (line.startsWith(sourceIndent)) {
      adjusted.push(targetIndent + line.slice(sourceIndent.length));
    } else {
      adjusted.push(line);
    }
  }
  return adjusted.join(eol);
}

/**
 * Reorder or move a Code Component element using exact AST byte-range string
 * splicing. Never regenerates the whole file with Babel.
 */
export function reorderCodeComponentNodeSurgical(
  code: string,
  nodeId: string,
  targetParentId: string,
  newIndex: number,
): { code: string; moved: boolean; reason?: string } {
  trace.fn('codeComponentReorderSurgical.reorder', { nodeId, targetParentId, newIndex });

  const safety = checkStructuralMoveSafety(code, nodeId, targetParentId);
  if (!safety.allowed) {
    trace.warn('codeComponentReorderSurgical:blocked', { nodeId, targetParentId, reason: safety.reason });
    return { code, moved: false, reason: safety.reason };
  }

  const ast = parseJSX(code);
  if (!ast) {
    return { code, moved: false, reason: 'Invalid JSX syntax' };
  }

  const indexed = assignCodeComponentElementIds(ast);
  const sourceIndexed = indexed.find((el) => el.id === nodeId || el.ephemeralId === nodeId);
  const targetIndexed = indexed.find((el) => el.id === targetParentId || el.ephemeralId === targetParentId);
  if (!sourceIndexed || !targetIndexed) {
    return { code, moved: false, reason: 'Source or target element not found' };
  }

  let sourcePath: NodePath<t.JSXElement> | null = null;
  let targetPath: NodePath<t.JSXElement> | null = null;
  traverse(ast, {
    JSXElement(path) {
      if (path.node === sourceIndexed.node) sourcePath = path;
      if (path.node === targetIndexed.node) targetPath = path;
      if (sourcePath && targetPath) path.stop();
    },
  });

  if (!sourcePath || !targetPath) {
    return { code, moved: false, reason: 'Source or target element not found in AST' };
  }

  const srcPath = sourcePath as NodePath<t.JSXElement>;
  const tgtPath = targetPath as NodePath<t.JSXElement>;

  const movable = resolveMovableSlot(srcPath);
  if (!movable) {
    return { code, moved: false, reason: 'Source element is not a direct movable JSX slot' };
  }

  const targetParentEl = tgtPath.node;
  if (!targetParentEl.closingElement || targetParentEl.openingElement.selfClosing) {
    return { code, moved: false, reason: 'Target parent element cannot contain children' };
  }

  const { slotNode, sourceParentEl } = movable;
  if (slotNode.start == null || slotNode.end == null) {
    return { code, moved: false, reason: 'Missing AST byte offsets for source slot' };
  }

  const targetSlots = collectDirectChildSlots(targetParentEl);
  const sameParent = sourceParentEl === targetParentEl;
  const oldIndex = sameParent ? targetSlots.indexOf(slotNode) : -1;
  const remainingSlots = sameParent ? targetSlots.filter((s) => s !== slotNode) : targetSlots;
  const clampedIndex = Math.max(0, Math.min(newIndex, remainingSlots.length));

  if (sameParent && oldIndex === clampedIndex) {
    return { code, moved: false, reason: 'Element is already at target index' };
  }

  const eol = code.includes('\r\n') ? '\r\n' : '\n';
  const rawSnippet = code.slice(slotNode.start, slotNode.end);
  const sourceLineCtx = getLineContext(code, slotNode.start);
  const sourceIndent = sourceLineCtx.isOwnLine ? sourceLineCtx.indent : null;

  // Remove the source slot (including its own leading line break & indent when on its own line)
  const removeStart =
    sourceLineCtx.isOwnLine && sourceLineCtx.lineBreakStart >= 0
      ? sourceLineCtx.lineBreakStart
      : slotNode.start;
  const removeEnd = slotNode.end;
  const removedLen = removeEnd - removeStart;
  const withoutSource = code.slice(0, removeStart) + code.slice(removeEnd);

  const adjust = (pos: number): number => (pos >= removeEnd ? pos - removedLen : pos);

  let nextCode: string;

  if (remainingSlots.length === 0) {
    const openEnd = adjust(targetParentEl.openingElement.end!);
    const closeStart = adjust(targetParentEl.closingElement.start!);
    const parentStart = adjust(targetParentEl.start!);
    const parentLineCtx = getLineContext(withoutSource, parentStart);
    const parentIndent = parentLineCtx.indent;
    const targetIndent = `${parentIndent}  `;
    const reindented = reindentSnippet(rawSnippet, sourceIndent, targetIndent, eol);

    const inner = withoutSource.slice(openEnd, closeStart);
    if (/^\s*$/.test(inner)) {
      nextCode =
        withoutSource.slice(0, openEnd) +
        `${eol}${targetIndent}${reindented}${eol}${parentIndent}` +
        withoutSource.slice(closeStart);
    } else {
      nextCode =
        withoutSource.slice(0, openEnd) +
        `${eol}${targetIndent}${reindented}` +
        withoutSource.slice(openEnd);
    }
  } else if (clampedIndex < remainingSlots.length) {
    const anchor = remainingSlots[clampedIndex];
    const anchorStart = adjust(anchor.start!);
    const anchorLineCtx = getLineContext(withoutSource, anchorStart);

    if (anchorLineCtx.isOwnLine && anchorLineCtx.lineBreakStart >= 0) {
      const targetIndent = anchorLineCtx.indent;
      const reindented = reindentSnippet(rawSnippet, sourceIndent, targetIndent, eol);
      const insertPos = anchorLineCtx.lineBreakStart;
      nextCode =
        withoutSource.slice(0, insertPos) +
        `${eol}${targetIndent}${reindented}` +
        withoutSource.slice(insertPos);
    } else {
      nextCode =
        withoutSource.slice(0, anchorStart) +
        rawSnippet +
        withoutSource.slice(anchorStart);
    }
  } else {
    const lastSlot = remainingSlots[remainingSlots.length - 1];
    const lastStart = adjust(lastSlot.start!);
    const lastEnd = adjust(lastSlot.end!);
    const lastLineCtx = getLineContext(withoutSource, lastStart);

    if (lastLineCtx.isOwnLine) {
      const targetIndent = lastLineCtx.indent;
      const reindented = reindentSnippet(rawSnippet, sourceIndent, targetIndent, eol);
      nextCode =
        withoutSource.slice(0, lastEnd) +
        `${eol}${targetIndent}${reindented}` +
        withoutSource.slice(lastEnd);
    } else {
      nextCode =
        withoutSource.slice(0, lastEnd) +
        rawSnippet +
        withoutSource.slice(lastEnd);
    }
  }

  if (!parseJSX(nextCode)) {
    trace.error('codeComponentReorderSurgical:parse-failed', { nodeId, targetParentId, newIndex });
    return { code, moved: false, reason: 'Resulting code failed JSX syntax validation' };
  }

  trace.action('codeComponentReorderSurgical:moved', { nodeId, targetParentId, newIndex: clampedIndex });
  return { code: nextCode, moved: true };
}
