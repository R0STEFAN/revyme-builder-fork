import * as t from '@babel/types';
import type { NodePath } from '@babel/traverse';
import { parseJSX, traverse } from '@/code/parsing/ast-utils';
import { jsxTagName } from '@/code/oracle/checks/shared';
import { trace } from '@/shared/debug-trace';

export type VisualEditabilityLevel = 0 | 1 | 2;

export interface CodeComponentVisualReport {
  level: VisualEditabilityLevel;
  reason: string;
  editableElementCount: number;
  hasCssClasses: boolean;
  hasCmsBindings: boolean;
  supportsStructuralReorder: boolean;
}

const WEBGL_PACKAGES = new Set([
  'three',
  '@splinetool/runtime',
  '@react-three/fiber',
  'ogl',
]);

const EXCLUDED_EDITABLE_TAGS = new Set([
  'style',
  'script',
  'canvas',
  'Fragment',
  'React.Fragment',
  'AnimatePresence',
  'LayoutGroup',
  'MotionConfig',
]);

const NON_STATIC_CHILD_TAGS = new Set(['style', 'script']);

function isEditableTag(tag: string): boolean {
  if (!tag || EXCLUDED_EDITABLE_TAGS.has(tag)) return false;
  if (tag.startsWith('motion.')) return true;
  return /^[a-z]/.test(tag);
}

function isWebGLImportSource(source: string): boolean {
  return WEBGL_PACKAGES.has(source) || source.startsWith('three/');
}

function hasAttribute(opening: t.JSXOpeningElement, name: string): boolean {
  return opening.attributes.some(
    (attr) =>
      attr.type === 'JSXAttribute' &&
      attr.name.type === 'JSXIdentifier' &&
      attr.name.name === name,
  );
}

function containsJSX(node: t.Node | null | undefined): boolean {
  if (!node) return false;
  let found = false;
  t.traverseFast(node, (sub) => {
    if (found) return;
    if (t.isJSXElement(sub) || t.isJSXFragment(sub)) {
      found = true;
    }
  });
  return found;
}

function getCalleeName(callee: t.Expression | t.V8IntrinsicIdentifier): string {
  if (t.isIdentifier(callee)) return callee.name;
  if (t.isMemberExpression(callee) && t.isIdentifier(callee.property)) {
    return callee.property.name;
  }
  return '';
}

function collectTopLevelDecls(program: t.Program): Map<string, t.Node> {
  const decls = new Map<string, t.Node>();
  for (const stmt of program.body) {
    if (t.isFunctionDeclaration(stmt) && stmt.id) {
      decls.set(stmt.id.name, stmt);
    } else if (t.isVariableDeclaration(stmt)) {
      for (const d of stmt.declarations) {
        if (t.isIdentifier(d.id) && d.init) {
          decls.set(d.id.name, d.init);
        }
      }
    } else if (t.isExportNamedDeclaration(stmt) && stmt.declaration) {
      if (t.isFunctionDeclaration(stmt.declaration) && stmt.declaration.id) {
        decls.set(stmt.declaration.id.name, stmt.declaration);
      } else if (t.isVariableDeclaration(stmt.declaration)) {
        for (const d of stmt.declaration.declarations) {
          if (t.isIdentifier(d.id) && d.init) {
            decls.set(d.id.name, d.init);
          }
        }
      }
    }
  }
  return decls;
}

function unwrapComponentFunction(
  node: t.Node,
  decls: Map<string, t.Node>,
  visited = new Set<string>(),
): t.Function | null {
  if (t.isFunction(node)) return node;
  if (t.isIdentifier(node)) {
    if (visited.has(node.name)) return null;
    visited.add(node.name);
    const resolved = decls.get(node.name);
    return resolved ? unwrapComponentFunction(resolved, decls, visited) : null;
  }
  if (t.isCallExpression(node)) {
    const calleeName = getCalleeName(node.callee);
    if (
      calleeName === 'withResponsiveProps' ||
      calleeName === 'memo' ||
      calleeName === 'forwardRef'
    ) {
      for (const arg of node.arguments) {
        if (t.isNode(arg)) {
          const fn = unwrapComponentFunction(arg, decls, visited);
          if (fn) return fn;
        }
      }
    }
    return null;
  }
  if (
    t.isParenthesizedExpression(node) ||
    t.isTSAsExpression(node) ||
    t.isTSSatisfiesExpression(node)
  ) {
    return unwrapComponentFunction(node.expression, decls, visited);
  }
  return null;
}

function findMainComponentFunction(program: t.Program): t.Function | null {
  const decls = collectTopLevelDecls(program);

  for (const stmt of program.body) {
    if (t.isExportDefaultDeclaration(stmt)) {
      const fn = unwrapComponentFunction(stmt.declaration, decls);
      if (fn) return fn;
    }
  }

  for (const node of decls.values()) {
    if (
      t.isCallExpression(node) &&
      getCalleeName(node.callee) === 'withResponsiveProps'
    ) {
      const fn = unwrapComponentFunction(node, decls);
      if (fn) return fn;
    }
  }

  for (const stmt of program.body) {
    if (t.isExportNamedDeclaration(stmt) && stmt.declaration) {
      const fn = unwrapComponentFunction(stmt.declaration, decls);
      if (fn) return fn;
    }
  }

  return null;
}

function countDirectJSXReturns(fnPath: NodePath<t.Function>): number {
  const fnNode = fnPath.node;
  if (t.isArrowFunctionExpression(fnNode) && !t.isBlockStatement(fnNode.body)) {
    return containsJSX(fnNode.body) ? 1 : 0;
  }

  let count = 0;
  fnPath.traverse({
    Function(innerPath) {
      innerPath.skip();
    },
    ReturnStatement(retPath) {
      if (retPath.node.argument && containsJSX(retPath.node.argument)) {
        count += 1;
      }
    },
  });
  return count;
}

function makeReport(
  level: VisualEditabilityLevel,
  reason: string,
  editableElementCount: number,
  hasCssClasses: boolean,
  hasCmsBindings: boolean,
  supportsStructuralReorder: boolean,
): CodeComponentVisualReport {
  trace.fn('visual-editability:analyze', {
    level,
    editableElementCount,
    hasCssClasses,
    hasCmsBindings,
  });
  return {
    level,
    reason,
    editableElementCount,
    hasCssClasses,
    hasCmsBindings,
    supportsStructuralReorder,
  };
}

/**
 * Classifies a Code Component's source into visual editability Level 0, 1, or 2
 * without mutating the source or adding restrictions to authored code.
 */
export function analyzeCodeComponentVisualMode(
  code: string,
): CodeComponentVisualReport {
  const trimmed = code.trim();
  if (/^https?:\/\//.test(trimmed)) {
    return makeReport(0, 'cdn-component', 0, false, false, false);
  }

  const ast = parseJSX(code);
  if (!ast) {
    return makeReport(0, 'syntax-error', 0, false, false, false);
  }

  let hasWebGLImport = false;
  let hasCmsBindings = false;
  let editableElementCount = 0;
  let dangerousHtmlCount = 0;
  let canvasCount = 0;
  let hasCssClasses = false;
  let hasMultiChildStaticContainer = false;
  let mainReturnCount = 0;

  const mainFnNode = findMainComponentFunction(ast.program);

  traverse(ast, {
    ImportDeclaration(path) {
      const source = path.node.source.value;
      if (isWebGLImportSource(source)) {
        hasWebGLImport = true;
      }
      if (/^@\/cms\/.+\.json$/.test(source)) {
        hasCmsBindings = true;
      }
    },
    Function(path) {
      if (mainFnNode && path.node === mainFnNode) {
        mainReturnCount = countDirectJSXReturns(path);
      }
    },
    JSXElement(path) {
      const opening = path.node.openingElement;
      const tag = jsxTagName(opening.name);

      if (tag === 'style' || hasAttribute(opening, 'className')) {
        hasCssClasses = true;
      }

      if (tag === 'canvas') {
        canvasCount += 1;
      }

      if (isEditableTag(tag)) {
        editableElementCount += 1;
        if (hasAttribute(opening, 'dangerouslySetInnerHTML')) {
          dangerousHtmlCount += 1;
        }
      }

      if (!hasMultiChildStaticContainer) {
        let directChildElements = 0;
        for (const child of path.node.children) {
          if (child.type === 'JSXElement') {
            const childTag = jsxTagName(child.openingElement.name);
            if (!NON_STATIC_CHILD_TAGS.has(childTag)) {
              directChildElements += 1;
              if (directChildElements >= 2) {
                hasMultiChildStaticContainer = true;
                break;
              }
            }
          }
        }
      }
    },
  });

  if (editableElementCount === 0) {
    const reason =
      hasWebGLImport || canvasCount > 0
        ? 'canvas-or-webgl-only'
        : 'no-editable-jsx';
    return makeReport(0, reason, 0, hasCssClasses, hasCmsBindings, false);
  }

  if (hasWebGLImport && editableElementCount <= 2) {
    return makeReport(
      0,
      'webgl-wrapper-only',
      editableElementCount,
      hasCssClasses,
      hasCmsBindings,
      false,
    );
  }

  const otherEditableCount = editableElementCount - dangerousHtmlCount;
  const hasOnlyDangerousHtml =
    dangerousHtmlCount > 0 && otherEditableCount < 2;
  if (hasOnlyDangerousHtml) {
    return makeReport(
      0,
      'imperative-inner-html',
      editableElementCount,
      hasCssClasses,
      hasCmsBindings,
      false,
    );
  }

  if (
    editableElementCount >= 2 &&
    hasMultiChildStaticContainer &&
    mainReturnCount <= 1
  ) {
    return makeReport(
      2,
      'full-visual-and-structural-editability',
      editableElementCount,
      hasCssClasses,
      hasCmsBindings,
      true,
    );
  }

  return makeReport(
    1,
    'dynamic-or-single-branch-layout',
    editableElementCount,
    hasCssClasses,
    hasCmsBindings,
    false,
  );
}
