import type * as t from '@babel/types';
import { findAttribute, parseJSX } from '@/code/parsing/ast-utils';
import { findIndexedCodeElement } from '@/code/components/code-component-element-ids';
import { trace } from '@/shared/debug-trace';

export type CmsRebindTarget =
  | { kind: 'text' }
  | { kind: 'attr'; attrName: string }
  | { kind: 'style'; styleProp: string };

const IDENTIFIER_FIELD_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;
const SAFE_BRACKET_FIELD_RE = /^[a-zA-Z0-9_$-]+$/;

function isCleanItemFieldMember(
  expr: t.Expression | t.JSXEmptyExpression | t.PatternLike | null | undefined,
  itemVar: string,
): expr is t.MemberExpression {
  if (!expr || expr.type !== 'MemberExpression') return false;
  if (expr.object.type !== 'Identifier' || expr.object.name !== itemVar) return false;
  if (!expr.computed && expr.property.type === 'Identifier') return true;
  if (expr.computed && expr.property.type === 'StringLiteral') return true;
  return false;
}

function getMemberFieldName(expr: t.MemberExpression): string | null {
  if (!expr.computed && expr.property.type === 'Identifier') {
    return expr.property.name;
  }
  if (expr.computed && expr.property.type === 'StringLiteral') {
    return expr.property.value;
  }
  return null;
}

function findTargetMemberExpression(
  element: t.JSXElement,
  itemVar: string,
  target: CmsRebindTarget,
): t.MemberExpression | null {
  if (target.kind === 'text') {
    for (const child of element.children) {
      if (child.type === 'JSXExpressionContainer' && isCleanItemFieldMember(child.expression, itemVar)) {
        return child.expression;
      }
    }
    return null;
  }

  if (target.kind === 'attr') {
    const attr = findAttribute(element.openingElement, target.attrName);
    if (
      attr?.value?.type === 'JSXExpressionContainer' &&
      isCleanItemFieldMember(attr.value.expression, itemVar)
    ) {
      return attr.value.expression;
    }
    return null;
  }

  // target.kind === 'style'
  const styleAttr = findAttribute(element.openingElement, 'style');
  if (
    styleAttr?.value?.type !== 'JSXExpressionContainer' ||
    styleAttr.value.expression.type !== 'ObjectExpression'
  ) {
    return null;
  }

  const objExpr = styleAttr.value.expression;
  for (let i = objExpr.properties.length - 1; i >= 0; i--) {
    const prop = objExpr.properties[i];
    if (prop.type !== 'ObjectProperty' || prop.computed) continue;
    const keyName =
      prop.key.type === 'Identifier'
        ? prop.key.name
        : prop.key.type === 'StringLiteral'
          ? prop.key.value
          : null;
    if (keyName === target.styleProp) {
      return isCleanItemFieldMember(prop.value, itemVar) ? prop.value : null;
    }
  }
  return null;
}

/**
 * Surgically rebind an `itemVar.field` CMS expression inside a Code Component
 * element (text child, JSX attribute, or inline style property) using AST byte-range
 * string splicing only.
 */
export function rebindCodeComponentCmsFieldSurgical(
  code: string,
  nodeId: string,
  itemVar: string,
  target: CmsRebindTarget,
  newFieldId: string,
): { code: string; changed: boolean } {
  trace.fn('codeComponentCmsRebind.rebind', { nodeId, itemVar, target, newFieldId });

  if (!code || !nodeId || !itemVar || !newFieldId) {
    return { code, changed: false };
  }

  const isDotField = IDENTIFIER_FIELD_RE.test(newFieldId);
  const isBracketField = !isDotField && SAFE_BRACKET_FIELD_RE.test(newFieldId);
  if (!isDotField && !isBracketField) {
    trace.warn('codeComponentCmsRebind.invalidFieldId', { newFieldId });
    return { code, changed: false };
  }

  const ast = parseJSX(code);
  if (!ast) return { code, changed: false };

  const indexed = findIndexedCodeElement(ast, nodeId);
  if (!indexed) {
    trace.warn('codeComponentCmsRebind.nodeNotFound', { nodeId });
    return { code, changed: false };
  }

  const memberExpr = findTargetMemberExpression(indexed.node, itemVar, target);
  if (!memberExpr) {
    return { code, changed: false };
  }

  const currentField = getMemberFieldName(memberExpr);
  if (currentField === newFieldId) {
    return { code, changed: false };
  }

  // Fast-path byte-minimal splice when both current and new fields are dot identifiers:
  // replace ONLY [memberExpr.property.start, memberExpr.property.end].
  if (
    !memberExpr.computed &&
    memberExpr.property.type === 'Identifier' &&
    isDotField &&
    memberExpr.property.start != null &&
    memberExpr.property.end != null
  ) {
    const start = memberExpr.property.start;
    const end = memberExpr.property.end;
    const nextCode = code.slice(0, start) + newFieldId + code.slice(end);
    trace.action('codeComponentCmsRebind.spliced', { nodeId, from: currentField, to: newFieldId });
    return { code: nextCode, changed: nextCode !== code };
  }

  // Bracket/dot conversion splice: replace [memberExpr.object.end, memberExpr.end].
  if (memberExpr.object.end != null && memberExpr.end != null) {
    const start = memberExpr.object.end;
    const end = memberExpr.end;
    const accessor = isDotField ? `.${newFieldId}` : `['${newFieldId}']`;
    const nextCode = code.slice(0, start) + accessor + code.slice(end);
    trace.action('codeComponentCmsRebind.spliced', { nodeId, from: currentField, to: newFieldId });
    return { code: nextCode, changed: nextCode !== code };
  }

  return { code, changed: false };
}
