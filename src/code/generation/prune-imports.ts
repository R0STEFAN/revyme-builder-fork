// prune-imports.ts — AST-based pruner for unused managed runtime and motion imports.
// Uses source-range splices so untouched code, comments, quotes, semicolons,
// and directive headers stay byte-for-byte identical.

import type { Binding, NodePath, Scope } from '@babel/traverse';
import * as t from '@babel/types';
import { parseJSX, traverse } from '@/code/parsing/ast-utils';
import { trace } from '@/shared/debug-trace';

export const MANAGED_IMPORT_SOURCES: ReadonlySet<string> = new Set([
  '@revyme/runtime',
  'framer-motion',
  'next/link',
  'next/image',
]);

interface SourceEdit {
  start: number;
  end: number;
  text: string;
}

function hasManagedImportSource(code: string): boolean {
  for (const source of MANAGED_IMPORT_SOURCES) {
    if (code.includes(source)) return true;
  }
  return false;
}

function rootIdentifierName(node: t.Node | null | undefined): string | null {
  let cur: t.Node | null | undefined = node;
  while (cur) {
    if (t.isIdentifier(cur)) return cur.name;
    if (t.isTSQualifiedName(cur)) {
      cur = cur.left;
      continue;
    }
    if (t.isMemberExpression(cur)) {
      cur = cur.object;
      continue;
    }
    return null;
  }
  return null;
}

function formatImportSpecifier(
  spec: t.ImportDefaultSpecifier | t.ImportNamespaceSpecifier | t.ImportSpecifier,
): string {
  if (t.isImportDefaultSpecifier(spec)) return spec.local.name;
  if (t.isImportNamespaceSpecifier(spec)) return `* as ${spec.local.name}`;
  const prefix = spec.importKind === 'type' ? 'type ' : '';
  const local = spec.local.name;
  if (t.isStringLiteral(spec.imported)) {
    return `${prefix}${JSON.stringify(spec.imported.value)} as ${local}`;
  }
  const imported = spec.imported.name;
  return imported === local ? `${prefix}${local}` : `${prefix}${imported} as ${local}`;
}

function formatImportDeclaration(
  code: string,
  node: t.ImportDeclaration,
  kept: Array<t.ImportDefaultSpecifier | t.ImportNamespaceSpecifier | t.ImportSpecifier>,
): string {
  const defaultSpec = kept.find((s): s is t.ImportDefaultSpecifier => t.isImportDefaultSpecifier(s));
  const nsSpec = kept.find((s): s is t.ImportNamespaceSpecifier => t.isImportNamespaceSpecifier(s));
  const namedSpecs = kept.filter((s): s is t.ImportSpecifier => t.isImportSpecifier(s));

  const clauses: string[] = [];
  if (defaultSpec) clauses.push(formatImportSpecifier(defaultSpec));
  if (nsSpec) clauses.push(formatImportSpecifier(nsSpec));
  if (namedSpecs.length > 0) {
    clauses.push(`{ ${namedSpecs.map(formatImportSpecifier).join(', ')} }`);
  }

  const sourceRaw =
    node.source.start != null && node.source.end != null
      ? code.slice(node.source.start, node.source.end)
      : `'${node.source.value}'`;

  const rawDecl =
    node.start != null && node.end != null ? code.slice(node.start, node.end) : '';
  const semi = rawDecl.trimEnd().endsWith(';') ? ';' : '';

  return `import ${clauses.join(', ')} from ${sourceRaw}${semi}`;
}

function removalSpanForImport(code: string, start: number, end: number): { start: number; end: number } {
  let lineStart = start;
  while (lineStart > 0 && (code[lineStart - 1] === ' ' || code[lineStart - 1] === '\t')) {
    lineStart--;
  }
  const atLineStart = lineStart === 0 || code[lineStart - 1] === '\n' || code[lineStart - 1] === '\r';

  let afterSpaces = end;
  while (afterSpaces < code.length && (code[afterSpaces] === ' ' || code[afterSpaces] === '\t')) {
    afterSpaces++;
  }
  const atLineEnd =
    afterSpaces === code.length || code[afterSpaces] === '\n' || code[afterSpaces] === '\r';

  if (atLineStart && atLineEnd) {
    let removeEnd = afterSpaces;
    if (code[removeEnd] === '\r') removeEnd++;
    if (code[removeEnd] === '\n') removeEnd++;
    return { start: lineStart, end: removeEnd };
  }

  return { start, end: afterSpaces };
}

/**
 * Remove unreferenced specifiers (or entire import declarations when all
 * specifiers are unused) from managed import sources (`@revyme/runtime`,
 * `framer-motion`, `next/link`, `next/image`).
 */
export function pruneUnusedManagedImports(code: string): string {
  if (!code || !hasManagedImportSource(code)) return code;

  const ast = parseJSX(code);
  if (!ast) return code;

  const managedDeclPaths: NodePath<t.ImportDeclaration>[] = [];
  const tsTypeRefs: Array<{ scope: Scope; name: string }> = [];

  traverse(ast, {
    ImportDeclaration(path: NodePath<t.ImportDeclaration>) {
      if (!MANAGED_IMPORT_SOURCES.has(path.node.source.value)) return;
      if (path.node.specifiers.length === 0) return;
      if (path.node.importKind === 'type') return;
      managedDeclPaths.push(path);
    },
    TSTypeReference(path: NodePath<t.TSTypeReference>) {
      const name = rootIdentifierName(path.node.typeName);
      if (name) tsTypeRefs.push({ scope: path.scope, name });
    },
    TSExpressionWithTypeArguments(path: NodePath<t.TSExpressionWithTypeArguments>) {
      const name = rootIdentifierName(path.node.expression);
      if (name) tsTypeRefs.push({ scope: path.scope, name });
    },
    TSTypeQuery(path: NodePath<t.TSTypeQuery>) {
      const name = rootIdentifierName(path.node.exprName);
      if (name) tsTypeRefs.push({ scope: path.scope, name });
    },
  });

  if (managedDeclPaths.length === 0) return code;

  // @babel/traverse does not register TSTypeReference/TSExpressionWithTypeArguments
  // as runtime references on import bindings, so resolve them explicitly.
  const tsReferencedBindings = new Set<Binding>();
  for (const ref of tsTypeRefs) {
    const binding = ref.scope.getBinding(ref.name);
    if (binding) tsReferencedBindings.add(binding);
  }

  const edits: SourceEdit[] = [];
  let removedDecls = 0;
  let trimmedDecls = 0;

  for (const path of managedDeclPaths) {
    const node = path.node;
    if (node.start == null || node.end == null) continue;

    const kept = node.specifiers.filter((spec) => {
      const binding = path.scope.getBinding(spec.local.name);
      if (!binding) return true;
      return binding.referenced || tsReferencedBindings.has(binding);
    });

    if (kept.length === node.specifiers.length) continue;

    if (kept.length === 0) {
      const span = removalSpanForImport(code, node.start, node.end);
      edits.push({ start: span.start, end: span.end, text: '' });
      removedDecls++;
    } else {
      edits.push({
        start: node.start,
        end: node.end,
        text: formatImportDeclaration(code, node, kept),
      });
      trimmedDecls++;
    }
  }

  if (edits.length === 0) return code;

  edits.sort((a, b) => b.start - a.start);
  let out = code;
  for (const edit of edits) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }

  trace.action('prune-imports:pruned', { removedDecls, trimmedDecls });
  return out;
}
