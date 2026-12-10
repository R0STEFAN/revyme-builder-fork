import type { NodePath } from '@babel/traverse';
import * as t from '@babel/types';
import { assignCodeComponentElementIds } from '@/code/components/code-component-element-ids';
import { parseJSX, traverse } from '@/code/parsing/ast-utils';
import { trace } from '@/shared/debug-trace';

export interface MoveSafetyResult {
  allowed: boolean;
  reason?: string;
  blockingVars?: string[];
}

const TS_VALUE_WRAPPERS = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'TSInstantiationExpression',
  'TSParameterProperty',
]);

function collectBindingNames(pattern: t.LVal | t.VoidPattern | null | undefined, out: Set<string>): void {
  if (!pattern) return;
  if (t.isIdentifier(pattern)) {
    out.add(pattern.name);
    return;
  }
  if (t.isRestElement(pattern)) {
    collectBindingNames(pattern.argument, out);
    return;
  }
  if (t.isAssignmentPattern(pattern)) {
    collectBindingNames(pattern.left, out);
    return;
  }
  if (t.isObjectPattern(pattern)) {
    for (const prop of pattern.properties) {
      if (t.isRestElement(prop)) {
        collectBindingNames(prop.argument, out);
      } else if (t.isObjectProperty(prop)) {
        if (t.isLVal(prop.value)) {
          collectBindingNames(prop.value, out);
        }
      }
    }
    return;
  }
  if (t.isArrayPattern(pattern)) {
    for (const elem of pattern.elements) {
      if (elem) collectBindingNames(elem, out);
    }
  }
}

function collectBlockVarNames(block: t.BlockStatement, out: Set<string>): void {
  for (const stmt of block.body) {
    if (t.isVariableDeclaration(stmt)) {
      for (const decl of stmt.declarations) {
        collectBindingNames(decl.id, out);
      }
    } else if (t.isFunctionDeclaration(stmt) && stmt.id) {
      out.add(stmt.id.name);
    }
  }
}

function getTopLevelFunctionNode(path: NodePath<t.JSXElement>): t.Function | null {
  let cur: NodePath | null = path.parentPath;
  let topFn: t.Function | null = null;
  while (cur) {
    if (cur.isFunction()) {
      topFn = cur.node;
    }
    cur = cur.parentPath;
  }
  return topFn;
}

function hasParentJSXElement(path: NodePath<t.JSXElement>): boolean {
  let cur: NodePath | null = path.parentPath;
  while (cur) {
    if (cur.isJSXElement()) return true;
    cur = cur.parentPath;
  }
  return false;
}

function isDescendantPath(ancestor: NodePath<t.JSXElement>, candidate: NodePath<t.JSXElement>): boolean {
  let cur: NodePath | null = candidate.parentPath;
  while (cur) {
    if (cur.node === ancestor.node) return true;
    cur = cur.parentPath;
  }
  return false;
}

/**
 * If `sourcePath` is wrapped in a single-branch JSXExpressionContainer directly
 * inside a JSXElement (e.g. `{cond && <el/>}`), return that container path so
 * any scoped variable referenced in `cond` is also checked.
 */
function getScopeCheckRootPath(sourcePath: NodePath<t.JSXElement>): NodePath {
  const parent = sourcePath.parentPath;
  if (parent?.isJSXExpressionContainer() && parent.parentPath?.isJSXElement()) {
    return parent;
  }
  if (
    parent?.isLogicalExpression() &&
    parent.node.right === sourcePath.node &&
    parent.parentPath?.isJSXExpressionContainer() &&
    parent.parentPath.parentPath?.isJSXElement()
  ) {
    return parent.parentPath;
  }
  return sourcePath;
}

function isInsideTSType(idPath: NodePath<t.Identifier>, stopAt: NodePath): boolean {
  let cur: NodePath | null = idPath.parentPath;
  while (cur && cur !== stopAt) {
    if (cur.node.type.startsWith('TS') && !TS_VALUE_WRAPPERS.has(cur.node.type)) {
      return true;
    }
    cur = cur.parentPath;
  }
  return false;
}

function isBoundInsideSubtree(idPath: NodePath<t.Identifier>, subtreeRoot: NodePath): boolean {
  const binding = idPath.scope.getBinding(idPath.node.name);
  if (!binding) return false;
  let cur: NodePath | null = binding.scope.path;
  while (cur) {
    if (cur.node === subtreeRoot.node) return true;
    cur = cur.parentPath;
  }
  return false;
}

/**
 * Check whether moving `sourceNodeId` under `targetParentId` is scope-safe and
 * structurally valid inside a Code Component.
 */
export function checkStructuralMoveSafety(
  code: string,
  sourceNodeId: string,
  targetParentId: string,
): MoveSafetyResult {
  const ast = parseJSX(code);
  if (!ast) {
    trace.fn('codeComponentStructuralSafety.check', {
      sourceNodeId,
      targetParentId,
      allowed: false,
      reason: 'parse-error',
    });
    return { allowed: false, reason: 'Invalid JSX syntax' };
  }

  const indexed = assignCodeComponentElementIds(ast);
  const sourceIndexed = indexed.find((el) => el.id === sourceNodeId || el.ephemeralId === sourceNodeId);
  const targetIndexed = indexed.find((el) => el.id === targetParentId || el.ephemeralId === targetParentId);

  if (!sourceIndexed || !targetIndexed) {
    trace.fn('codeComponentStructuralSafety.check', {
      sourceNodeId,
      targetParentId,
      allowed: false,
      reason: 'not-found',
    });
    return { allowed: false, reason: 'Source or target element not found' };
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
    return { allowed: false, reason: 'Source or target element not found in AST' };
  }

  const src = sourcePath as NodePath<t.JSXElement>;
  const tgt = targetPath as NodePath<t.JSXElement>;

  if (src.node === tgt.node) {
    return { allowed: false, reason: 'Cannot move an element into itself' };
  }

  if (isDescendantPath(src, tgt)) {
    return { allowed: false, reason: 'Cannot move an element into its own descendant' };
  }

  if (!hasParentJSXElement(src)) {
    return { allowed: false, reason: 'Cannot move the component root element' };
  }

  const p = src.parentPath;
  const isDirectMovableSlot =
    !!p?.isJSXElement() ||
    !!(p?.isJSXExpressionContainer() && p.parentPath?.isJSXElement()) ||
    !!(
      p?.isLogicalExpression() &&
      p.node.right === src.node &&
      p.parentPath?.isJSXExpressionContainer() &&
      p.parentPath.parentPath?.isJSXElement()
    );
  if (!isDirectMovableSlot) {
    return { allowed: false, reason: 'Source element is not a direct movable JSX slot' };
  }

  const sourceTopFn = getTopLevelFunctionNode(src);
  const targetTopFn = getTopLevelFunctionNode(tgt);
  if (!sourceTopFn || !targetTopFn || sourceTopFn !== targetTopFn) {
    return { allowed: false, reason: 'Cannot move elements across separate component functions' };
  }

  // Collect all ancestor nodes of targetPath to identify scopes enclosing sourcePath but NOT targetPath.
  const targetAncestors = new Set<t.Node>();
  for (let cur: NodePath | null = tgt; cur; cur = cur.parentPath) {
    targetAncestors.add(cur.node);
  }

  const scopedVars = new Set<string>();
  for (let cur: NodePath | null = src.parentPath; cur; cur = cur.parentPath) {
    if (targetAncestors.has(cur.node)) continue;

    if (cur.isFunction()) {
      for (const param of cur.node.params) {
        collectBindingNames(param as t.LVal, scopedVars);
      }
      if (t.isBlockStatement(cur.node.body)) {
        collectBlockVarNames(cur.node.body, scopedVars);
      }
    } else if (cur.isBlockStatement()) {
      collectBlockVarNames(cur.node, scopedVars);
    }
  }

  if (scopedVars.size === 0) {
    trace.fn('codeComponentStructuralSafety.check', {
      sourceNodeId,
      targetParentId,
      allowed: true,
    });
    return { allowed: true };
  }

  const checkRoot = getScopeCheckRootPath(src);
  const blockingSet = new Set<string>();

  checkRoot.traverse({
    Identifier(idPath) {
      if (!idPath.isReferencedIdentifier()) return;
      const name = idPath.node.name;
      if (!scopedVars.has(name)) return;
      if (isInsideTSType(idPath, checkRoot)) return;
      if (isBoundInsideSubtree(idPath, checkRoot)) return;
      blockingSet.add(name);
    },
  });

  if (blockingSet.size > 0) {
    const blockingVars = Array.from(blockingSet);
    const reason = `Uses scoped variable(s): ${blockingVars.join(', ')}`;
    trace.fn('codeComponentStructuralSafety.check', {
      sourceNodeId,
      targetParentId,
      allowed: false,
      blockingVars,
    });
    return { allowed: false, reason, blockingVars };
  }

  trace.fn('codeComponentStructuralSafety.check', {
    sourceNodeId,
    targetParentId,
    allowed: true,
  });
  return { allowed: true };
}
